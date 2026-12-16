import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startFixtureServer, type FixtureServer } from "../fixtures/spas/server.js";
import { launchOrAttachBrowser, type BrowserHandle } from "../src/cdp/launcher.js";
import {
  compileAffordanceGraph,
  computeSemanticId,
  classifyActionRisk,
} from "../src/compiler/affordance.js";
import type { AffordanceGraph } from "../src/types.js";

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

describe("Semantic Affordance-Graph Compiler", () => {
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
  }

  async function evalValue<T>(expression: string): Promise<T> {
    const r = await browser.client.send<{ result: { value: T } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
    );
    return r.result.value;
  }

  async function compile(): Promise<AffordanceGraph> {
    return compileAffordanceGraph(browser.client, sessionId);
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

  it("computeSemanticId is deterministic and ordinal-sensitive", () => {
    const a = computeSemanticId("button", "View Alpha", "main", 0);
    const b = computeSemanticId("button", "View Alpha", "main", 0);
    const c = computeSemanticId("button", "View Alpha", "main", 1);
    expect(a).toMatch(/^[0-9a-f]{8}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("classifyActionRisk applies deterministic heuristics", () => {
    expect(classifyActionRisk({ role: "button", name: "Delete Account", tagName: "button" })).toBe("mutating");
    expect(
      classifyActionRisk({ role: "button", name: "Continue", tagName: "button", inputType: "submit" }),
    ).toBe("mutating");
    expect(classifyActionRisk({ role: "checkbox", name: "Remember me", tagName: "input", inputType: "checkbox" })).toBe(
      "stateful_local",
    );
    expect(classifyActionRisk({ role: "link", name: "Next", tagName: "a" })).toBe("read_only");
  });

  it("traverses nested open Shadow DOM and same-origin iframe, and emits opaque cross-origin iframe", async () => {
    await goto("/shadow");
    await waitFor(async () => {
      return evalValue<boolean>(
        `Array.from(document.querySelectorAll('iframe')).every((f) => {
          let doc = null;
          try { doc = f.contentDocument; } catch (e) { return true; }
          if (!doc) return true;
          return doc.readyState === "complete" && !!doc.querySelector("button");
        })`,
      );
    });
    const graph = await compile();
    const names = graph.nodes.map((n) => n.name);
    expect(names).toContain("Enable Telemetry");
    expect(names).toContain("Rotate Keys");
    expect(names).toContain("Frame Action");
    expect(names).not.toContain("Cross Origin Secret");

    const opaque = graph.nodes.filter((n) => n.role === "iframe_opaque");
    expect(opaque).toHaveLength(1);
    expect(opaque[0]?.name).toBe("Partner Widget");
    expect(opaque[0]?.sid).toMatch(/^[0-9a-f]{8}$/);

    const rotate = graph.nodes.find((n) => n.name === "Rotate Keys");
    expect(rotate?.framePath).toContain("#shadow");
    expect(rotate?.framePath).toContain("advanced-panel");
    const frameAction = graph.nodes.find((n) => n.name === "Frame Action");
    expect(frameAction?.framePath).toContain("iframe");

    const sids = graph.nodes.map((n) => n.sid);
    expect(new Set(sids).size).toBe(sids.length);
    for (const node of graph.nodes) {
      expect(node.sid).toMatch(/^[0-9a-f]{8}$/);
      expect(node.bbox).toHaveLength(4);
      for (const value of node.bbox) expect(Number.isInteger(value)).toBe(true);
    }
  });

  it("prunes background buttons occluded by the z-index modal overlay on /modal", async () => {
    await goto("/modal");
    const before = await compile();
    expect(before.nodes.find((n) => n.name === "Background Action")).toBeDefined();

    await evalValue(`document.getElementById("open-wizard").click()`);
    await waitFor(async () => evalValue<boolean>(`document.getElementById("overlay").hidden === false`));

    const graph = await compile();
    expect(graph.nodes.find((n) => n.name === "Background Action")).toBeUndefined();
    expect(graph.nodes.find((n) => n.name === "Background Secondary")).toBeUndefined();
    expect(graph.nodes.find((n) => n.name === "Open Wizard")).toBeUndefined();
    const next = graph.nodes.find((n) => n.name === "Next Step");
    const close = graph.nodes.find((n) => n.name === "Close Wizard");
    expect(next).toBeDefined();
    expect(close).toBeDefined();
    expect(next?.landmark).toBe("dialog");
  });

  it("classifies /shop checkout as mutating and filters/pagination as read_only", async () => {
    await goto("/shop");
    const graph = await compile();
    const checkout = graph.nodes.find((n) => n.name === "Checkout");
    expect(checkout?.role).toBe("button");
    expect(checkout?.risk).toBe("mutating");
    const filter = graph.nodes.find((n) => n.name === "Filter: Electronics");
    expect(filter?.risk).toBe("read_only");
    const next = graph.nodes.find((n) => n.name === "Next");
    expect(next?.risk).toBe("read_only");
    expect(graph.nodes.find((n) => n.name === "View Alpha")).toBeDefined();
    expect(graph.stateHash).toMatch(/^[0-9a-f]{64}$/);

    // Deterministic sorting by (landmark, bbox.y, bbox.x, sid)
    const sorted = graph.nodes.slice().sort((a, b) => {
      if (a.landmark !== b.landmark) return a.landmark < b.landmark ? -1 : 1;
      if (a.bbox[1] !== b.bbox[1]) return a.bbox[1] - b.bbox[1];
      if (a.bbox[0] !== b.bbox[0]) return a.bbox[0] - b.bbox[0];
      return a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0;
    });
    expect(graph.nodes.map((n) => n.sid)).toEqual(sorted.map((n) => n.sid));
  });
});
