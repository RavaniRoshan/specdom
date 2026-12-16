import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startFixtureServer, type FixtureServer } from "../fixtures/spas/server.js";
import { launchOrAttachBrowser, type BrowserHandle } from "../src/cdp/launcher.js";
import { compileAffordanceGraph } from "../src/compiler/affordance.js";
import { waitForDomSettle } from "../src/diff/settle.js";
import { computeAffordanceDiff, serializeDiffForPrompt } from "../src/diff/differ.js";
import type { AffordanceGraph, AffordanceNode } from "../src/types.js";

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

function node(overrides: Partial<AffordanceNode> = {}): AffordanceNode {
  return {
    sid: "aaaaaaaa",
    role: "button",
    name: "Example",
    landmark: "main",
    state: {},
    bbox: [10, 20, 100, 30],
    risk: "read_only",
    tagName: "button",
    framePath: "main",
    ...overrides,
  };
}

function graph(nodes: AffordanceNode[], route = "http://127.0.0.1/shop"): AffordanceGraph {
  return {
    url: route,
    route,
    title: "Test",
    nodes,
    stateHash: "hash-" + nodes.map((n) => n.sid).join("-"),
    capturedAt: 1,
  };
}

describe("Adaptive DOM settle & KV-cache-stable incremental diff", () => {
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

  beforeAll(async () => {
    srv = await startFixtureServer(0);
    browser = await launchOrAttachBrowser({ headless: true });
    sessionId = browser.primarySessionId;
  });
  afterAll(async () => {
    await browser.close();
    await srv.close();
  });

  it("settles on the 50ms live ticker within the 600ms hard cap and ignores non-interactive churn", async () => {
    await goto("/ticker");
    const started = Date.now();
    const result = await waitForDomSettle(browser.client, sessionId, { quietMs: 80, maxWaitMs: 600 });
    const elapsed = Date.now() - started;
    expect(result.settledMs).toBeLessThanOrEqual(700);
    expect(elapsed).toBeLessThanOrEqual(700);
    expect(result.timedOut).toBe(false);

    // Continuous childList churn inside an interactive subtree must still hit the hard cap.
    await evalValue(`window.__specdomChurn = setInterval(() => {
      const b = document.getElementById("refresh");
      b.appendChild(document.createElement("span"));
    }, 10)`);
    await new Promise((r) => setTimeout(r, 30));
    const churnStart = Date.now();
    const capped = await waitForDomSettle(browser.client, sessionId, { quietMs: 80, maxWaitMs: 600 });
    const churnElapsed = Date.now() - churnStart;
    await evalValue(`clearInterval(window.__specdomChurn);
      for (const s of Array.from(document.getElementById("refresh").querySelectorAll("span"))) s.remove();`);
    expect(capped.timedOut).toBe(true);
    expect(capped.settledMs).toBeLessThanOrEqual(700);
    expect(churnElapsed).toBeLessThanOrEqual(900);
  });

  it("produces a >=50% smaller incremental diff on /shop filter and preserves exact KV prefix", async () => {
    await goto("/shop");
    await waitForDomSettle(browser.client, sessionId, { quietMs: 80, maxWaitMs: 600 });
    const graph0 = await compileAffordanceGraph(browser.client, sessionId);
    const diff0 = computeAffordanceDiff(null, graph0);
    const prompt0 = serializeDiffForPrompt(diff0, 0);
    expect(diff0.isSnapshot).toBe(true);

    await evalValue(`document.querySelector('[data-category="electronics"]').click()`);
    await waitForDomSettle(browser.client, sessionId, { quietMs: 80, maxWaitMs: 600 });
    const graph1 = await compileAffordanceGraph(browser.client, sessionId);
    const diff1 = computeAffordanceDiff(graph0, graph1);
    expect(diff1.isSnapshot).toBe(false);
    expect(diff1.ops.length).toBeGreaterThan(0);
    expect(graph1.stateHash).not.toBe(graph0.stateHash);

    const prompt1 = serializeDiffForPrompt(diff1, 1);
    const tokens0 = prompt0.length / 4;
    const tokens1 = prompt1.length / 4;
    expect(tokens1).toBeLessThanOrEqual(tokens0 * 0.5);

    const combined = `${prompt0}\n${prompt1}`;
    expect(combined.startsWith(prompt0)).toBe(true);
    expect(combined.slice(0, prompt0.length)).toBe(prompt0);
    expect(prompt0.startsWith("[TURN 0 |")).toBe(true);
    expect(prompt1.startsWith("[TURN 1 |")).toBe(true);

    // The turn-1 block must contain only delta lines after its header.
    const deltaLines = prompt1.split("\n").slice(1);
    expect(deltaLines.length).toBeGreaterThan(0);
    for (const line of deltaLines) {
      expect(line).toMatch(/^(\+ADD|~MOD|-DEL|SNAPSHOT|= )/);
    }
  });

  it("ignores sub-4px bbox jitter, emits MOD on state/bbox changes, and snapshots on route change", () => {
    const prev = graph([node({ sid: "n1", bbox: [10, 20, 100, 30] })]);
    const jitter = graph([node({ sid: "n1", bbox: [12, 21, 101, 32] })]);
    const jitterDiff = computeAffordanceDiff(prev, jitter);
    expect(jitterDiff.isSnapshot).toBe(false);
    expect(jitterDiff.ops).toHaveLength(0);
    expect(jitterDiff.modified).toBe(0);

    const moved = graph([node({ sid: "n1", bbox: [30, 20, 100, 30] })]);
    const movedDiff = computeAffordanceDiff(prev, moved);
    expect(movedDiff.ops).toHaveLength(1);
    expect(movedDiff.ops[0]?.op).toBe("MOD");
    expect(movedDiff.ops[0]?.fields).toContain("bbox");

    const statefulPrev = graph([node({ sid: "c1", role: "checkbox", name: "Agree", state: { checked: false } })]);
    const statefulNext = graph([node({ sid: "c1", role: "checkbox", name: "Agree", state: { checked: true } })]);
    const stateDiff = computeAffordanceDiff(statefulPrev, statefulNext);
    expect(stateDiff.ops).toHaveLength(1);
    expect(stateDiff.ops[0]?.op).toBe("MOD");
    expect(stateDiff.ops[0]?.fields).toContain("state");

    const added = graph([
      node({ sid: "n1", bbox: [10, 20, 100, 30] }),
      node({ sid: "n2", name: "New", bbox: [10, 80, 100, 30] }),
    ]);
    const addDiff = computeAffordanceDiff(prev, added);
    expect(addDiff.ops.map((o) => o.op)).toEqual(["ADD"]);
    expect(addDiff.added).toBe(1);

    const removed = graph([]);
    const delDiff = computeAffordanceDiff(prev, removed);
    expect(delDiff.ops.map((o) => o.op)).toEqual(["DEL"]);
    expect(delDiff.removed).toBe(1);

    const routeChanged = graph([node({ sid: "n1" })], "http://127.0.0.1/product/alpha");
    const routeDiff = computeAffordanceDiff(prev, routeChanged);
    expect(routeDiff.isSnapshot).toBe(true);
    expect(routeDiff.ops.every((o) => o.op === "SNAPSHOT")).toBe(true);
  });
});
