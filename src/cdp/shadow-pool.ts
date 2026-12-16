import type { CDPClient } from "./client.js";

export interface ShadowTab {
  sessionId: string;
  targetId: string;
  browserContextId: string;
  url: string;
}

export interface ShadowPoolOptions {
  maxSize?: number;
}

interface CookieParam {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expires?: number;
  sameSite?: string;
}

interface StorageSnapshot {
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

interface FormValue {
  value: string;
  checked: boolean;
}

const READ_FORM_VALUES = `(() => {
  return Array.from(document.querySelectorAll("input, textarea, select")).map((el) => ({
    value: el.value,
    checked: "checked" in el ? Boolean(el.checked) : false
  }));
})()`;

function restoreFormValues(values: FormValue[]): void {
  const elements = Array.from(document.querySelectorAll("input, textarea, select"));
  for (let i = 0; i < elements.length && i < values.length; i++) {
    const el = elements[i] as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    const snapshot = values[i]!;
    try {
      el.value = snapshot.value;
      if ("checked" in el) (el as HTMLInputElement).checked = snapshot.checked;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } catch {
      // Ignore elements whose value cannot be assigned.
    }
  }
}

const READ_STORAGE = `(() => {
  try {
    return {
      localStorage: Object.fromEntries(Object.entries(window.localStorage)),
      sessionStorage: Object.fromEntries(Object.entries(window.sessionStorage))
    };
  } catch (e) {
    return { localStorage: {}, sessionStorage: {} };
  }
})()`;

function restoreStorage(ls: Record<string, string>, ss: Record<string, string>): void {
  try {
    localStorage.clear();
    for (const key of Object.keys(ls)) localStorage.setItem(key, ls[key]!);
    sessionStorage.clear();
    for (const key of Object.keys(ss)) sessionStorage.setItem(key, ss[key]!);
  } catch {
    // Storage is unavailable on opaque origins such as about:blank.
  }
}

async function waitForReady(
  client: CDPClient,
  sessionId: string,
  url: string | null,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const expression =
        url === null
          ? `document.readyState === "complete"`
          : `document.readyState === "complete" && location.href === ${JSON.stringify(url)}`;
      const response = await client.send<{ result?: { value?: boolean } }>(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        sessionId,
      );
      if (response.result?.value === true) return;
    } catch {
      // Execution context is swapped mid-navigation; poll again.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Shadow target did not reach ready state${url ? ` for ${url}` : ""}`);
}

export class ShadowPool {
  private readonly client: CDPClient;
  private readonly maxSize: number;
  private readonly active = new Map<string, ShadowTab>();

  constructor(client: CDPClient, opts: ShadowPoolOptions = {}) {
    this.client = client;
    this.maxSize = Math.max(1, opts.maxSize ?? 2);
  }

  get activeCount(): number {
    return this.active.size;
  }

  get maxTabs(): number {
    return this.maxSize;
  }

  async acquire(primarySessionId: string): Promise<ShadowTab> {
    while (this.active.size >= this.maxSize) {
      const oldest = this.active.values().next().value as ShadowTab | undefined;
      if (!oldest) break;
      await this.release(oldest);
    }

    const urlResponse = await this.client.send<{ result?: { value?: string } }>(
      "Runtime.evaluate",
      { expression: "location.href", returnByValue: true },
      primarySessionId,
    );
    const url = urlResponse.result?.value ?? "about:blank";
    const isHttp = url.startsWith("http://") || url.startsWith("https://");

    let storage: StorageSnapshot = { localStorage: {}, sessionStorage: {} };
    let formValues: FormValue[] = [];
    let cookies: CookieParam[] = [];
    if (isHttp) {
      const [storageResponse, formResponse, cookieResponse] = await Promise.all([
        this.client.send<{ result?: { value?: StorageSnapshot } }>(
          "Runtime.evaluate",
          { expression: READ_STORAGE, returnByValue: true },
          primarySessionId,
        ),
        this.client.send<{ result?: { value?: FormValue[] } }>(
          "Runtime.evaluate",
          { expression: READ_FORM_VALUES, returnByValue: true },
          primarySessionId,
        ),
        this.client.send<{ cookies?: CookieParam[] }>(
          "Network.getCookies",
          { urls: [url] },
          primarySessionId,
        ),
      ]);
      if (storageResponse.result?.value) storage = storageResponse.result.value;
      if (formResponse.result?.value) formValues = formResponse.result.value;
      cookies = (cookieResponse.cookies ?? []).map((cookie) => {
        const mapped: CookieParam = {
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
        };
        if (cookie.expires !== undefined && cookie.expires > 0) mapped.expires = cookie.expires;
        if (cookie.sameSite !== undefined) mapped.sameSite = cookie.sameSite;
        return mapped;
      });
    }

    const { browserContextId } = await this.client.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      { disposeOnDetach: true },
    );
    let targetId: string | null = null;
    try {
      const created = await this.client.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
        browserContextId,
      });
      targetId = created.targetId;
      const { sessionId } = await this.client.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      if (isHttp) {
        if (cookies.length > 0) {
          await this.client.send("Network.setCookies", { cookies }, sessionId);
        }
        await this.client.send("Page.navigate", { url }, sessionId);
        await waitForReady(this.client, sessionId, url);

        const storageKeys =
          Object.keys(storage.localStorage).length + Object.keys(storage.sessionStorage).length;
        if (storageKeys > 0) {
          const restoreExpr = `(() => { const __name = (fn) => fn; return (${restoreStorage.toString()})(${JSON.stringify(storage.localStorage)}, ${JSON.stringify(storage.sessionStorage)}); })()`;
          await this.client.send(
            "Runtime.evaluate",
            { expression: restoreExpr, returnByValue: true },
            sessionId,
          );
          await this.client.send("Page.reload", {}, sessionId);
          await waitForReady(this.client, sessionId, url);
        }
      }

      const hasFormState = formValues.some(
        (entry) => entry.value !== "" || entry.checked,
      );
      if (hasFormState) {
        const restoreFormExpr = `(() => { const __name = (fn) => fn; return (${restoreFormValues.toString()})(${JSON.stringify(formValues)}); })()`;
        await this.client.send(
          "Runtime.evaluate",
          { expression: restoreFormExpr, returnByValue: true },
          sessionId,
        );
      }

      const tab: ShadowTab = { sessionId, targetId, browserContextId, url };
      this.active.set(sessionId, tab);
      return tab;
    } catch (err) {
      if (targetId !== null) {
        try {
          await this.client.send("Target.closeTarget", { targetId });
        } catch {
          // Best-effort cleanup of a partially created target.
        }
      }
      try {
        await this.client.send("Target.disposeBrowserContext", { browserContextId });
      } catch {
        // Best-effort cleanup of a partially created context.
      }
      throw err;
    }
  }

  async release(tab: ShadowTab): Promise<void> {
    if (!this.active.delete(tab.sessionId)) return;
    await this.closeTab(tab);
  }

  async disposeAll(): Promise<void> {
    const tabs = Array.from(this.active.values());
    this.active.clear();
    await Promise.all(tabs.map((tab) => this.closeTab(tab)));
  }

  private async closeTab(tab: ShadowTab): Promise<void> {
    try {
      await this.client.send("Target.closeTarget", { targetId: tab.targetId });
    } catch {
      // Target may already be closed.
    }
    try {
      await this.client.send("Target.disposeBrowserContext", {
        browserContextId: tab.browserContextId,
      });
    } catch {
      // Browser context may already be disposed.
    }
  }
}
