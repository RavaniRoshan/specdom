import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startFixtureServer, type FixtureServer } from "../fixtures/spas/server.js";
import { launchOrAttachBrowser, type BrowserHandle } from "../src/cdp/launcher.js";
import { ShadowPool } from "../src/cdp/shadow-pool.js";
import { MutationFirewall } from "../src/speculator/firewall.js";
import { compileAffordanceGraph } from "../src/compiler/affordance.js";
import { waitForDomSettle } from "../src/diff/settle.js";
import { executeAction } from "../src/rebind/rebinder.js";
import type { CDPClient } from "../src/cdp/client.js";

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch {
      // keep polling until deadline
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

async function evalOn<T>(
  client: CDPClient,
  sessionId: string,
  expression: string,
  awaitPromise = false,
): Promise<T> {
  const params: Record<string, unknown> = { expression, returnByValue: true };
  if (awaitPromise) params.awaitPromise = true;
  const r = await client.send<{ result?: { value?: T } }>("Runtime.evaluate", params, sessionId);
  return r.result?.value as T;
}

describe("Isolated ShadowPool & CDP Fetch Mutation Firewall", () => {
  let srv: FixtureServer;
  let browser: BrowserHandle;
  let primarySessionId: string;

  async function gotoPrimary(path: string): Promise<void> {
    const url = `${srv.baseUrl}${path}`;
    await browser.client.send("Page.navigate", { url }, primarySessionId);
    await waitFor(async () => {
      return (
        (await evalOn<boolean>(
          browser.client,
          primarySessionId,
          `document.readyState === "complete" && location.href === ${JSON.stringify(url)}`,
        )) === true
      );
    });
    await waitForDomSettle(browser.client, primarySessionId, { quietMs: 80, maxWaitMs: 600 });
  }

  beforeAll(async () => {
    srv = await startFixtureServer(0);
    browser = await launchOrAttachBrowser({ headless: true });
    primarySessionId = browser.primarySessionId;
  });
  afterAll(async () => {
    await browser.close();
    await srv.close();
  });

  it("hydrates cookies/storage, isolates context, and blocks POST/PUT/PATCH/DELETE with zero server leaks", async () => {
    await gotoPrimary("/shop");
    srv.resetMutationHits();
    await evalOn(
      browser.client,
      primarySessionId,
      `localStorage.setItem("specdom_test", "hydrated"); document.cookie = "specdom_cookie=abc; path=/"; "ok"`,
    );

    const pool = new ShadowPool(browser.client, { maxSize: 2 });
    const firewall = new MutationFirewall();
    const tab = await pool.acquire(primarySessionId);
    try {
      expect(pool.activeCount).toBe(1);
      expect(tab.url).toBe(`${srv.baseUrl}/shop`);
      expect(await evalOn<string>(browser.client, tab.sessionId, "document.title")).toBe("Shop SPA");
      expect(await evalOn<string | null>(browser.client, tab.sessionId, `localStorage.getItem("specdom_test")`)).toBe(
        "hydrated",
      );
      expect(await evalOn<string>(browser.client, tab.sessionId, "document.cookie")).toContain("specdom_cookie=abc");

      // Mutating the shadow storage must not leak into the primary context.
      await evalOn(
        browser.client,
        tab.sessionId,
        `localStorage.setItem("specdom_test", "shadow-only"); "ok"`,
      );
      expect(await evalOn<string | null>(browser.client, primarySessionId, `localStorage.getItem("specdom_test")`)).toBe(
        "hydrated",
      );

      const blocked: Array<{ method: string; url: string }> = [];
      await firewall.attach(browser.client, tab.sessionId, (method, url) => {
        blocked.push({ method, url });
      });
      expect(firewall.listenerCount()).toBe(1);

      const shadowGraph = await compileAffordanceGraph(browser.client, tab.sessionId);
      const checkout = shadowGraph.nodes.find((n) => n.name === "Checkout");
      expect(checkout?.risk).toBe("mutating");

      await executeAction(
        browser.client,
        tab.sessionId,
        { type: "click", sid: checkout!.sid },
        shadowGraph,
      );
      await waitFor(async () => blocked.some((b) => b.method === "POST" && b.url.includes("/api/checkout")));
      await waitFor(
        async () =>
          (await evalOn<string>(browser.client, tab.sessionId, `document.getElementById("status").textContent`)) ===
          "Checkout failed",
      );
      expect(await evalOn<string>(browser.client, tab.sessionId, `document.getElementById("status").textContent`)).toBe(
        "Checkout failed",
      );
      expect(srv.getMutationHits()).toEqual([]);

      const mutationResults = await evalOn<Record<string, string>>(
        browser.client,
        tab.sessionId,
        `(async () => {
          const results = {};
          const calls = [["DELETE", "/api/order"], ["PUT", "/api/profile"], ["PATCH", "/api/profile"]];
          for (const [method, url] of calls) {
            try {
              await fetch(url, { method, headers: { "content-type": "application/json" }, body: method === "DELETE" ? undefined : "{}" });
              results[method] = "ok";
            } catch (e) {
              results[method] = "blocked";
            }
          }
          return results;
        })()`,
        true,
      );
      expect(mutationResults).toEqual({ DELETE: "blocked", PUT: "blocked", PATCH: "blocked" });
      await waitFor(async () => blocked.length >= 4);
      const methods = new Set(blocked.map((b) => b.method));
      expect(methods).toEqual(new Set(["POST", "DELETE", "PUT", "PATCH"]));
      expect(srv.getMutationHits()).toEqual([]);

      // GET requests must pass through the firewall untouched.
      const getOk = await evalOn<boolean>(
        browser.client,
        tab.sessionId,
        `fetch("/api/catalog").then((r) => r.json()).then((j) => j.ok === true)`,
        true,
      );
      expect(getOk).toBe(true);

      // A read-only filter click works inside the shadow tab and leaves the primary untouched.
      const filter = shadowGraph.nodes.find((n) => n.name === "Filter: Electronics");
      const filtered = await executeAction(
        browser.client,
        tab.sessionId,
        { type: "click", sid: filter!.sid },
        shadowGraph,
      );
      expect(filtered.graph.nodes.find((n) => n.name === "View Gamma")).toBeDefined();
      const primaryGraph = await compileAffordanceGraph(browser.client, primarySessionId);
      expect(primaryGraph.nodes.find((n) => n.name === "View Epsilon")).toBeDefined();
      expect(primaryGraph.nodes.find((n) => n.name === "View Gamma")).toBeUndefined();
      expect(srv.getMutationHits()).toEqual([]);

      await firewall.detach(browser.client, tab.sessionId);
      expect(firewall.listenerCount()).toBe(0);
      expect(browser.client.listenerCount("Fetch.requestPaused")).toBe(0);
    } finally {
      await firewall.detach(browser.client, tab.sessionId);
      await pool.release(tab);
      await pool.disposeAll();
      await evalOn(
        browser.client,
        primarySessionId,
        `localStorage.removeItem("specdom_test"); document.cookie = "specdom_cookie=; path=/; max-age=0"; "ok"`,
      );
    }
    expect(pool.activeCount).toBe(0);
  }, 60_000);

  it("bounds the pool to maxSize=2 and disposes every target and browser context", async () => {
    await gotoPrimary("/shop");
    const pool = new ShadowPool(browser.client, { maxSize: 2 });
    const first = await pool.acquire(primarySessionId);
    const second = await pool.acquire(primarySessionId);
    expect(pool.activeCount).toBe(2);
    const third = await pool.acquire(primarySessionId);
    expect(pool.activeCount).toBe(2);
    expect(third.sessionId).not.toBe(first.sessionId);
    expect(third.sessionId).not.toBe(second.sessionId);

    const targetsBefore = await browser.client.send<{ targetInfos: Array<{ targetId: string }> }>(
      "Target.getTargets",
    );
    expect(targetsBefore.targetInfos.some((t) => t.targetId === first.targetId)).toBe(false);
    expect(targetsBefore.targetInfos.some((t) => t.targetId === second.targetId)).toBe(true);
    expect(targetsBefore.targetInfos.some((t) => t.targetId === third.targetId)).toBe(true);

    await pool.disposeAll();
    expect(pool.activeCount).toBe(0);
    const targetsAfter = await browser.client.send<{ targetInfos: Array<{ targetId: string }> }>(
      "Target.getTargets",
    );
    for (const tab of [first, second, third]) {
      expect(targetsAfter.targetInfos.some((t) => t.targetId === tab.targetId)).toBe(false);
    }
  }, 60_000);
});
