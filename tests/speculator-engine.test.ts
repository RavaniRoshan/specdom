import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startFixtureServer, type FixtureServer } from "../fixtures/spas/server.js";
import { launchOrAttachBrowser, type BrowserHandle } from "../src/cdp/launcher.js";
import { compileAffordanceGraph } from "../src/compiler/affordance.js";
import { waitForDomSettle } from "../src/diff/settle.js";
import { executeAction } from "../src/rebind/rebinder.js";
import {
  DeterministicDrafter,
  canonicalActionSig,
  type ActionDrafter,
} from "../src/speculator/drafter.js";
import { SpeculationEngine } from "../src/speculator/engine.js";
import type { AffordanceGraph, AgentAction } from "../src/types.js";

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

describe("Two-tier drafter & speculative execution engine", () => {
  let srv: FixtureServer;
  let browser: BrowserHandle;
  let primarySessionId: string;

  async function gotoShop(): Promise<AffordanceGraph> {
    srv.resetMutationHits();
    const url = `${srv.baseUrl}/shop`;
    await browser.client.send("Page.navigate", { url }, primarySessionId);
    await waitFor(async () => {
      const r = await browser.client.send<{ result?: { value?: boolean } }>(
        "Runtime.evaluate",
        {
          expression: `document.readyState === "complete" && location.href === ${JSON.stringify(url)}`,
          returnByValue: true,
        },
        primarySessionId,
      );
      return r.result?.value === true;
    });
    await waitForDomSettle(browser.client, primarySessionId, { quietMs: 80, maxWaitMs: 600 });
    return compileAffordanceGraph(browser.client, primarySessionId);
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

  it("DeterministicDrafter predicts UI flows, uses Markov transitions, and refuses mutating nodes", async () => {
    const graph = await gotoShop();
    const drafter = new DeterministicDrafter({ dbPath: ":memory:" });
    const search = graph.nodes.find((n) => n.name === "Search products")!;
    const checkout = graph.nodes.find((n) => n.name === "Checkout")!;
    const apply = graph.nodes.find((n) => n.name === "Apply Search")!;
    const viewAlpha = graph.nodes.find((n) => n.name === "View Alpha")!;
    expect(checkout.risk).toBe("mutating");

    const predictions = await drafter.predict(
      graph,
      [{ type: "type", sid: search.sid, text: "Alpha" }],
      5,
    );
    expect(predictions.length).toBeGreaterThan(0);
    expect(predictions.length).toBeLessThanOrEqual(5);
    const sigs = predictions.map(canonicalActionSig);
    expect(sigs).toContain(canonicalActionSig({ type: "click", sid: apply.sid }));
    expect(sigs).not.toContain(canonicalActionSig({ type: "click", sid: checkout.sid }));
    for (const action of predictions) {
      if (action.type === "click") {
        const node = graph.nodes.find((n) => n.sid === action.sid);
        expect(node?.risk).not.toBe("mutating");
      }
    }

    const onlyMutating: AffordanceGraph = { ...graph, nodes: [checkout], stateHash: "mut-only" };
    expect(await drafter.predict(onlyMutating, [], 3)).toEqual([]);

    drafter.recordTransition(
      graph.route,
      "*",
      canonicalActionSig({ type: "click", sid: viewAlpha.sid }),
    );
    const markovPreds = await drafter.predict(graph, [], 3);
    expect(markovPreds.length).toBeGreaterThan(0);
    expect(canonicalActionSig(markovPreds[0]!)).toBe(
      canonicalActionSig({ type: "click", sid: viewAlpha.sid }),
    );
    drafter.close();
  });

  it("pre-executes a predicted read-only action and returns a cached hit in <50ms", async () => {
    const graph0 = await gotoShop();
    const search = graph0.nodes.find((n) => n.name === "Search products")!;
    const typed = await executeAction(
      browser.client,
      primarySessionId,
      { type: "type", sid: search.sid, text: "Alpha" },
      graph0,
    );
    const graph1 = typed.graph;
    const history: AgentAction[] = [{ type: "type", sid: search.sid, text: "Alpha" }];
    const drafter = new DeterministicDrafter({ dbPath: ":memory:" });
    const engine = new SpeculationEngine(browser.client, {
      drafter,
      maxPredictions: 3,
      poolMaxSize: 2,
    });
    try {
      const apply = graph1.nodes.find((n) => n.name === "Apply Search")!;
      const predictedClick: AgentAction = { type: "click", sid: apply.sid };
      const predictions = await drafter.predict(graph1, history, 3);
      expect(predictions.map(canonicalActionSig)).toContain(canonicalActionSig(predictedClick));

      srv.resetMutationHits();
      engine.prefetch(primarySessionId, graph1, history);
      await engine.waitForIdle();
      const before = engine.getStats();
      expect(before.cacheEntries).toBeGreaterThanOrEqual(1);
      expect(before.activeShadowTabs).toBe(0);
      expect(before.listenerCount).toBe(0);
      expect(browser.client.listenerCount("Fetch.requestPaused")).toBe(0);
      expect(srv.getMutationHits()).toEqual([]);

      const started = performance.now();
      const entry = await engine.tryConsume(graph1.stateHash, predictedClick);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(50);
      expect(entry).not.toBeNull();
      expect(entry!.stateHash).toBe(graph1.stateHash);
      expect(entry!.actionSig).toBe(canonicalActionSig(predictedClick));
      expect(entry!.diff.isSnapshot).toBe(false);
      expect(entry!.graph.nodes.find((n) => n.name === "View Alpha")).toBeDefined();
      expect(entry!.graph.nodes.find((n) => n.name === "View Epsilon")).toBeUndefined();
      expect(engine.getStats().hits).toBe(1);

      const primaryAfter = await compileAffordanceGraph(browser.client, primarySessionId);
      expect(primaryAfter.nodes.find((n) => n.name === "View Epsilon")).toBeDefined();
      expect(srv.getMutationHits()).toEqual([]);
    } finally {
      drafter.close();
      await engine.abortAll();
    }
  });

  it("recycles shadow tabs cleanly across 20 consecutive misses with zero leaked listeners", async () => {
    const graph = await gotoShop();
    const viewAlpha = graph.nodes.find((n) => n.name === "View Alpha")!;
    const filterBooks = graph.nodes.find((n) => n.name === "Filter: Books")!;
    const predicted: AgentAction = { type: "click", sid: viewAlpha.sid };
    const drafter: ActionDrafter = {
      async predict() {
        return [predicted];
      },
    };
    const engine = new SpeculationEngine(browser.client, {
      drafter,
      maxPredictions: 1,
      poolMaxSize: 2,
    });
    try {
      srv.resetMutationHits();
      for (let i = 0; i < 20; i++) {
        engine.prefetch(primarySessionId, graph, []);
        await engine.waitForIdle();
        expect(engine.getStats().cacheEntries).toBe(1);
        expect(engine.getStats().activeShadowTabs).toBe(0);
        const miss = await engine.tryConsume(graph.stateHash, {
          type: "click",
          sid: filterBooks.sid,
        });
        expect(miss).toBeNull();
        expect(engine.getStats().activeShadowTabs).toBe(0);
      }
      const stats = engine.getStats();
      expect(stats.misses).toBe(20);
      expect(stats.hits).toBe(0);
      expect(stats.activeShadowTabs).toBe(0);
      expect(stats.listenerCount).toBe(0);
      expect(stats.cacheEntries).toBe(0);
      expect(browser.client.listenerCount("Fetch.requestPaused")).toBe(0);
      expect(browser.client.listenerCount()).toBe(0);
      expect(srv.getMutationHits()).toEqual([]);
    } finally {
      await engine.abortAll();
    }
  }, 120_000);

  it("refuses mutating/denylisted nodes and firewall-blocks DELETE triggered by a read_only node", async () => {
    const graph = await gotoShop();
    const checkout = graph.nodes.find((n) => n.name === "Checkout")!;
    const sync = graph.nodes.find((n) => n.name === "Sync Status")!;
    const viewAlpha = graph.nodes.find((n) => n.name === "View Alpha")!;
    expect(checkout.risk).toBe("mutating");
    expect(sync.risk).toBe("read_only");

    const drafter: ActionDrafter = {
      async predict() {
        return [
          { type: "click", sid: checkout.sid },
          { type: "click", sid: viewAlpha.sid },
        ];
      },
    };
    const engine = new SpeculationEngine(browser.client, {
      drafter,
      maxPredictions: 3,
      poolMaxSize: 2,
    });
    try {
      srv.resetMutationHits();
      engine.prefetch(primarySessionId, graph, []);
      await engine.waitForIdle();
      expect(engine.getStats().cacheEntries).toBe(1);
      const hit = await engine.tryConsume(graph.stateHash, {
        type: "click",
        sid: viewAlpha.sid,
      });
      expect(hit).not.toBeNull();
      expect(srv.getMutationHits()).toEqual([]);

      const syncDrafter: ActionDrafter = {
        async predict() {
          return [{ type: "click", sid: sync.sid }];
        },
      };
      const engine2 = new SpeculationEngine(browser.client, {
        drafter: syncDrafter,
        maxPredictions: 1,
        poolMaxSize: 2,
      });
      try {
        engine2.prefetch(primarySessionId, graph, []);
        await engine2.waitForIdle();
        const s2 = engine2.getStats();
        expect(s2.blockedMutations).toBe(1);
        expect(s2.cacheEntries).toBe(0);
        expect(s2.activeShadowTabs).toBe(0);
        expect(s2.listenerCount).toBe(0);
        expect(browser.client.listenerCount("Fetch.requestPaused")).toBe(0);
        expect(engine2.isDenylisted(graph.route, sync.sid)).toBe(true);
        expect(engine2.getStats().denylistSize).toBe(1);
        expect(srv.getMutationHits()).toEqual([]);
        expect(
          await engine2.tryConsume(graph.stateHash, { type: "click", sid: sync.sid }),
        ).toBeNull();

        const beforeBlocked = engine2.getStats().blockedMutations;
        engine2.prefetch(primarySessionId, graph, []);
        await engine2.waitForIdle();
        const after = engine2.getStats();
        expect(after.blockedMutations).toBe(beforeBlocked);
        expect(after.activeShadowTabs).toBe(0);
        expect(after.cacheEntries).toBe(0);
        expect(after.speculativeRuns).toBe(2);
      } finally {
        await engine2.abortAll();
      }

      engine.markNonSpeculatable(graph.route, viewAlpha.sid);
      expect(engine.isDenylisted(graph.route, viewAlpha.sid)).toBe(true);
      engine.prefetch(primarySessionId, graph, []);
      await engine.waitForIdle();
      expect(engine.getStats().cacheEntries).toBe(0);
      expect(srv.getMutationHits()).toEqual([]);
    } finally {
      await engine.abortAll();
    }
  });

  it("cancels an in-flight speculative wave when a new prefetch starts", async () => {
    const graph = await gotoShop();
    const viewAlpha = graph.nodes.find((n) => n.name === "View Alpha")!;
    const predicted: AgentAction = { type: "click", sid: viewAlpha.sid };
    const drafter: ActionDrafter = {
      async predict() {
        return [predicted];
      },
    };
    const engine = new SpeculationEngine(browser.client, {
      drafter,
      maxPredictions: 1,
      poolMaxSize: 2,
    });
    try {
      engine.prefetch(primarySessionId, graph, []);
      engine.prefetch(primarySessionId, graph, []);
      await engine.waitForIdle();
      const stats = engine.getStats();
      expect(stats.aborts).toBeGreaterThanOrEqual(1);
      expect(stats.activeShadowTabs).toBe(0);
      expect(stats.listenerCount).toBe(0);
      expect(stats.cacheEntries).toBe(1);
      await engine.abortAll();
      expect(engine.getStats().cacheEntries).toBe(0);
      expect(engine.getStats().activeShadowTabs).toBe(0);
    } finally {
      await engine.abortAll();
    }
  });
});
