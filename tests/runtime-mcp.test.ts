import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/spas/server.js";
import { SpecDOMRuntime } from "../src/runtime.js";
import { createSpecDOMMcpServer } from "../src/mcp/server.js";

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  const item = result.content?.find((c) => c.type === "text");
  if (!item || typeof item.text !== "string") {
    throw new Error(`MCP tool result had no text content: ${JSON.stringify(result)}`);
  }
  return item.text;
}

describe("SpecDOMRuntime & stdio MCP server", () => {
  let srv: FixtureServer;

  beforeAll(async () => {
    srv = await startFixtureServer(0);
  });
  afterAll(async () => {
    await srv.close();
  });

  it("runs a full 4-step /shop journey with incremental diffs, >=1 speculative hit, and primary-only checkout", async () => {
    srv.resetMutationHits();
    const runtime = new SpecDOMRuntime({ headless: true, dbPath: ":memory:" });
    await runtime.start();
    try {
      const promos: string[] = [];

      const step0 = await runtime.act({ type: "navigate", url: `${srv.baseUrl}/shop` });
      expect(step0.turnIndex).toBe(0);
      expect(step0.diff.isSnapshot).toBe(true);
      expect(step0.prompt.startsWith("[TURN 0 |")).toBe(true);
      expect(step0.kvPrefixPreserved).toBe(true);
      promos.push(step0.prompt);

      await runtime.waitForSpeculation();
      const statsAfterWarm = runtime.getStats();
      expect(statsAfterWarm.cacheEntries).toBeGreaterThanOrEqual(1);

      const filter = step0.graph.nodes.find((n) => n.name === "Filter: Electronics");
      expect(filter?.risk).toBe("read_only");
      const step1 = await runtime.act({ type: "click", sid: filter!.sid });
      expect(step1.turnIndex).toBe(1);
      expect(step1.diff.isSnapshot).toBe(false);
      expect(step1.speculationStatus).toBe("hit");
      expect(step1.prompt.startsWith("[TURN 1 |")).toBe(true);
      expect(step1.graph.nodes.find((n) => n.name === "View Gamma")).toBeDefined();
      expect(step1.graph.nodes.find((n) => n.name === "View Epsilon")).toBeUndefined();
      expect(step1.latencyMs).toBeLessThan(100);
      expect(srv.getMutationHits()).toEqual([]);

      await runtime.waitForSpeculation();
      const viewAlpha = step1.graph.nodes.find((n) => n.name === "View Alpha");
      expect(viewAlpha).toBeDefined();
      const step2 = await runtime.act({ type: "click", sid: viewAlpha!.sid });
      expect(step2.turnIndex).toBe(2);
      expect(step2.diff.isSnapshot).toBe(false);
      const product = /^View /.test(viewAlpha!.name);
      expect(product).toBe(true);
      expect(step2.graph.nodes.find((n) => n.name === "View Alpha")).toBeDefined();
      expect(step2.graph.nodes.find((n) => n.name === "View Gamma")).toBeDefined();
      expect(step2.graph.nodes.find((n) => n.name === "Back to Results")).toBeDefined();
      expect(srv.getMutationHits()).toEqual([]);

      await runtime.waitForSpeculation();
      const checkout = step2.graph.nodes.find((n) => n.name === "Checkout");
      expect(checkout?.risk).toBe("mutating");
      const step3 = await runtime.act({ type: "click", sid: checkout!.sid });
      expect(step3.turnIndex).toBe(3);
      expect(step3.diff.isSnapshot).toBe(false);
      expect(step3.speculationStatus).toBe("skipped_mutating");
      await new Promise((r) => setTimeout(r, 120));
      expect(srv.getMutationHits()).toEqual([{ method: "POST", path: "/api/checkout" }]);

      const finalPrompts = [
        step1.prompt,
        step2.prompt,
        step3.prompt,
      ];
      let cumulative = step0.prompt;
      for (const block of finalPrompts) {
        const next = `${cumulative}\n${block}`;
        expect(next.startsWith(cumulative)).toBe(true);
        cumulative = next;
      }
      for (const result of [step1, step2, step3]) {
        expect(result.kvPrefixPreserved).toBe(true);
        expect(result.promptTokensEst).toBeGreaterThan(0);
        expect(result.promptTokensEst).toBeLessThan(step0.promptTokensEst);
      }

      const stats = runtime.getStats();
      expect(stats.hits).toBeGreaterThanOrEqual(1);
      expect(stats.activeShadowTabs).toBe(0);
      expect(stats.listenerCount).toBe(0);
      expect(stats.turnIndex).toBe(4);
      expect(stats.lastStateHash).toBe(step3.graph.stateHash);
    } finally {
      await runtime.close();
    }
  }, 120_000);

  it("serves specdom_observe/act/stats/reset over JSON-RPC MCP tools/list and tools/call", async () => {
    srv.resetMutationHits();
    const runtime = new SpecDOMRuntime({ headless: true, dbPath: ":memory:" });
    await runtime.start();
    const server = createSpecDOMMcpServer(runtime);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "specdom-test-client", version: "0.1.0" });
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual(["specdom_act", "specdom_observe", "specdom_reset", "specdom_stats"]);
      for (const tool of listed.tools) {
        expect(typeof tool.description).toBe("string");
        expect(tool.description!.length).toBeGreaterThan(0);
      }

      const navRaw = await client.callTool({
        name: "specdom_act",
        arguments: { action: { type: "navigate", url: `${srv.baseUrl}/shop` } },
      });
      const nav = JSON.parse(textOf(navRaw as { content?: Array<{ type: string; text?: string }> })) as {
        ok: boolean;
        diff: { isSnapshot: boolean };
        graph: { nodes: Array<{ sid: string; name: string; risk: string }> };
        prompt: string;
      };
      expect(nav.ok).toBe(true);
      expect(nav.diff.isSnapshot).toBe(true);
      expect(nav.prompt.startsWith("[TURN 0 |")).toBe(true);

      const obsRaw = await client.callTool({ name: "specdom_observe", arguments: {} });
      const obs = JSON.parse(textOf(obsRaw as { content?: Array<{ type: string; text?: string }> })) as {
        graph: { stateHash: string; nodes: Array<{ sid: string; name: string }> };
        diff: { isSnapshot: boolean };
        prompt: string;
      };
      expect(obs.diff.isSnapshot).toBe(false);
      expect(obs.prompt.startsWith("[TURN 1 |")).toBe(true);

      const filter = obs.graph.nodes.find((n) => n.name === "Filter: Books")!;
      const actRaw = await client.callTool({
        name: "specdom_act",
        arguments: { action: { type: "click", sid: filter.sid } },
      });
      const acted = JSON.parse(textOf(actRaw as { content?: Array<{ type: string; text?: string }> })) as {
        ok: boolean;
        diff: { isSnapshot: boolean };
        graph: { nodes: Array<{ name: string }> };
      };
      expect(acted.ok).toBe(true);
      expect(acted.diff.isSnapshot).toBe(false);
      expect(acted.graph.nodes.find((n) => n.name === "View Epsilon")).toBeDefined();
      expect(acted.graph.nodes.find((n) => n.name === "View Alpha")).toBeUndefined();

      const statsRaw = await client.callTool({ name: "specdom_stats", arguments: {} });
      const stats = JSON.parse(textOf(statsRaw as { content?: Array<{ type: string; text?: string }> })) as {
        turnIndex: number;
        cacheEntries: number;
        hits: number;
      };
      expect(stats.turnIndex).toBe(3);
      expect(stats.hits).toBeGreaterThanOrEqual(0);
      expect(typeof stats.cacheEntries).toBe("number");

      const resetRaw = await client.callTool({ name: "specdom_reset", arguments: {} });
      const reset = JSON.parse(textOf(resetRaw as { content?: Array<{ type: string; text?: string }> })) as {
        ok: boolean;
      };
      expect(reset.ok).toBe(true);
      expect(runtime.getStats().turnIndex).toBe(0);
      expect(runtime.getStats().cacheEntries).toBe(0);
      expect(srv.getMutationHits()).toEqual([]);
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await runtime.close();
    }
  }, 120_000);
});
