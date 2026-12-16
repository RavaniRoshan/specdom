import type { CDPClient } from "../cdp/client.js";

interface SettleResponse {
  settledMs: number;
  timedOut: boolean;
}

interface EvaluateResponse {
  result?: { value?: SettleResponse };
  exceptionDetails?: unknown;
}

function settleInPage(quietMs: number, maxWaitMs: number): Promise<SettleResponse> {
  return new Promise((resolve) => {
    const start = performance.now();
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    let observer: MutationObserver | null = null;
    let done = false;

    function finish(timedOut: boolean): void {
      if (done) return;
      done = true;
      if (quietTimer !== null) clearTimeout(quietTimer);
      if (hardTimer !== null) clearTimeout(hardTimer);
      if (observer) observer.disconnect();
      resolve({ settledMs: Math.round(performance.now() - start), timedOut });
    }

    function elementFor(node: Node | null): Element | null {
      if (!node) return null;
      if (node.nodeType === 1) return node as Element;
      return node.parentElement;
    }

    function isVolatile(node: Node | null): boolean {
      let el = elementFor(node);
      let guard = 0;
      while (el && guard++ < 30) {
        if (el.getAttribute("aria-live") === "off") return true;
        if (el.classList.contains("ticker") || el.classList.contains("volatile")) return true;
        el = el.parentElement;
      }
      return false;
    }

    function isInteractive(node: Node | null): boolean {
      const el = elementFor(node);
      if (!el) return false;
      return (
        el.closest(
          'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="link"], [role="textbox"], [role="checkbox"], [role="combobox"], [role="radio"], [role="switch"], [role="menuitem"], [contenteditable="true"]',
        ) !== null
      );
    }

    function isRelevant(mutation: MutationRecord): boolean {
      const target = mutation.target;
      if (isVolatile(target)) return false;
      if (mutation.type === "characterData") {
        return isInteractive(target.parentNode);
      }
      if (mutation.type === "attributes") {
        const name = mutation.attributeName ?? "";
        const tracked =
          name.startsWith("aria-") ||
          name === "disabled" ||
          name === "hidden" ||
          name === "class" ||
          name === "value";
        if (!tracked) return false;
        if (isInteractive(target)) return true;
        if (
          name === "aria-expanded" ||
          name === "aria-selected" ||
          name === "aria-checked" ||
          name === "aria-disabled"
        ) {
          return true;
        }
        return false;
      }
      if (mutation.type === "childList") {
        if (isInteractive(target)) return true;
        for (const added of Array.from(mutation.addedNodes)) {
          if (added.nodeType === 1) return true;
        }
        for (const removed of Array.from(mutation.removedNodes)) {
          if (removed.nodeType === 1) return true;
        }
        return false;
      }
      return true;
    }

    function armQuietTimer(): void {
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish(false), quietMs);
    }

    observer = new MutationObserver((records) => {
      for (const record of records) {
        if (isRelevant(record)) {
          armQuietTimer();
          return;
        }
      }
    });
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });

    armQuietTimer();
    hardTimer = setTimeout(() => finish(true), maxWaitMs);
  });
}

export async function waitForDomSettle(
  client: CDPClient,
  sessionId: string,
  opts?: { quietMs?: number; maxWaitMs?: number },
): Promise<SettleResponse> {
  const quietMs = Math.max(0, Math.floor(opts?.quietMs ?? 80));
  const maxWaitMs = Math.max(quietMs, Math.floor(opts?.maxWaitMs ?? 600));
  const expression = `(() => { const __name = (fn) => fn; return (${settleInPage.toString()})(${quietMs}, ${maxWaitMs}); })()`;
  const response = await client.send<EvaluateResponse>(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  );
  const value = response.result?.value;
  if (!value) {
    throw new Error(`DOM settle evaluation returned no value: ${JSON.stringify(response.exceptionDetails ?? null)}`);
  }
  return value;
}
