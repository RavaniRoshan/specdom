import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startFixtureServer, type FixtureServer } from "../fixtures/spas/server.js";
import { launchOrAttachBrowser, type BrowserHandle } from "../src/cdp/launcher.js";
import { compileAffordanceGraph } from "../src/compiler/affordance.js";
import { waitForDomSettle } from "../src/diff/settle.js";
import { executeAction, StaleRefError } from "../src/rebind/rebinder.js";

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

describe("3-tier stale-ref rebinder & CDP action executor", () => {
  let srv: FixtureServer;
  let browser: BrowserHandle;
  let sessionId: string;

  async function goto(path: string): Promise<void> {
    const url = `${srv.baseUrl}${path}`;
    await browser.client.send("Page.navigate", { url }, sessionId);
    await waitFor(async () => {
      const r = await browser.client.send<{ result: { value: boolean } }>(
        "Runtime.evaluate",
        {
          expression: `document.readyState === "complete" && location.href === ${JSON.stringify(url)}`,
          returnByValue: true,
        },
        sessionId,
      );
      return r.result.value === true;
    });
    await waitForDomSettle(browser.client, sessionId, { quietMs: 80, maxWaitMs: 600 });
  }

  async function evalValue<T>(expression: string): Promise<T> {
    const r = await browser.client.send<{ result: { value: T } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
    );
    return r.result.value;
  }

  beforeAll(async () => {
    srv = await startFixtureServer(0);
    browser = await launchOrAttachBrowser({ headless: true });
    sessionId = browser.primarySessionId;
  });
  afterAll(async () => {
    await browser.close();
    await srv.close();
  });

  it("rebinds via Tier 2 after /grid sort replaces tbody and shifts row labels", async () => {
    await goto("/grid");
    const lastGraph = await compileAffordanceGraph(browser.client, sessionId);
    const beta = lastGraph.nodes.find((n) => n.name.startsWith("Open product details for Beta "));
    expect(beta).toBeDefined();
    expect(beta?.name).toBe("Open product details for Beta in catalog");

    await evalValue(`document.getElementById("sort-price").click()`);
    await waitForDomSettle(browser.client, sessionId, { quietMs: 80, maxWaitMs: 600 });
    const sorted = await compileAffordanceGraph(browser.client, sessionId);
    expect(sorted.nodes.find((n) => n.sid === beta!.sid)).toBeUndefined();
    expect(sorted.nodes.find((n) => n.name === "Open product details for Beta in catalog sorted")).toBeDefined();

    const result = await executeAction(
      browser.client,
      sessionId,
      { type: "click", sid: beta!.sid },
      lastGraph,
    );
    expect(result.ok).toBe(true);
    expect([2, 3]).toContain(result.reboundTier);
    expect(result.reboundTier).toBe(2);
    expect(await evalValue<string>(`document.getElementById("grid-detail-text").textContent`)).toBe("Beta details");
    expect(await evalValue<boolean>(`document.getElementById("grid-detail").hidden`)).toBe(false);
    expect(result.diff.isSnapshot).toBe(false);
    expect(result.graph.nodes.find((n) => n.name === "Close Details")).toBeDefined();
  });

  it("throws StaleRefError with up to 3 nearest candidates when the target is removed", async () => {
    await goto("/grid");
    const lastGraph = await compileAffordanceGraph(browser.client, sessionId);
    const temp = lastGraph.nodes.find((n) => n.name === "Temporary Action");
    expect(temp).toBeDefined();

    await evalValue(`document.getElementById("temporary").remove()`);
    await waitForDomSettle(browser.client, sessionId, { quietMs: 80, maxWaitMs: 600 });

    let caught: unknown;
    try {
      await executeAction(browser.client, sessionId, { type: "click", sid: temp!.sid }, lastGraph);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StaleRefError);
    const stale = caught as StaleRefError;
    expect(stale.candidates.length).toBeGreaterThan(0);
    expect(stale.candidates.length).toBeLessThanOrEqual(3);
    for (const candidate of stale.candidates) {
      expect(candidate.sid).toMatch(/^[0-9a-f]{8}$/);
      expect(candidate.name).not.toBe("Temporary Action");
    }
    expect(stale.message).toContain("Stale ref");
  });

  it("executes direct type, click, and navigate actions via real CDP input", async () => {
    await goto("/shop");
    const graph0 = await compileAffordanceGraph(browser.client, sessionId);
    const search = graph0.nodes.find((n) => n.name === "Search products");
    expect(search?.role).toBe("textbox");

    const typed = await executeAction(
      browser.client,
      sessionId,
      { type: "type", sid: search!.sid, text: "Alpha" },
      graph0,
    );
    expect(typed.reboundTier).toBe(0);
    expect(await evalValue<string>(`document.getElementById("search").value`)).toBe("Alpha");

    const apply = typed.graph.nodes.find((n) => n.name === "Apply Search");
    expect(apply).toBeDefined();
    const clicked = await executeAction(
      browser.client,
      sessionId,
      { type: "click", sid: apply!.sid },
      typed.graph,
    );
    expect(clicked.reboundTier).toBe(0);
    expect(clicked.graph.nodes.find((n) => n.name === "View Alpha")).toBeDefined();
    expect(clicked.graph.nodes.find((n) => n.name === "View Epsilon")).toBeUndefined();
    expect(clicked.diff.isSnapshot).toBe(false);

    const navigated = await executeAction(
      browser.client,
      sessionId,
      { type: "navigate", url: `${srv.baseUrl}/modal` },
      clicked.graph,
    );
    expect(navigated.reboundTier).toBe(0);
    expect(navigated.graph.url).toBe(`${srv.baseUrl}/modal`);
    expect(navigated.diff.isSnapshot).toBe(true);
    expect(navigated.graph.nodes.find((n) => n.name === "Open Wizard")).toBeDefined();
  });
});
