import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SpecDOMRuntime } from "../runtime.js";
import type { AgentAction } from "../types.js";

const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), sid: z.string() }),
  z.object({ type: z.literal("type"), sid: z.string(), text: z.string() }),
  z.object({ type: z.literal("select"), sid: z.string(), value: z.string() }),
  z.object({ type: z.literal("navigate"), url: z.string() }),
  z.object({
    type: z.literal("scroll"),
    direction: z.enum(["up", "down"]),
    amount: z.number().optional(),
  }),
]);

function jsonContent(value: unknown): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

async function runTool(fn: () => unknown): Promise<{
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}> {
  try {
    return jsonContent(await fn());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
    };
  }
}

export function createSpecDOMMcpServer(runtime: SpecDOMRuntime): McpServer {
  const server = new McpServer({ name: "specdom", version: "0.1.0" });

  server.registerTool(
    "specdom_observe",
    {
      title: "Observe page affordances",
      description:
        "Compile the current page's semantic affordance graph and return an incremental diff plus KV-cache-stable prompt block.",
      inputSchema: {},
    },
    async () => runTool(() => runtime.observe()),
  );

  server.registerTool(
    "specdom_act",
    {
      title: "Execute browser action",
      description:
        "Execute a semantic browser action (click, type, select, navigate, scroll), using speculative cache hits and stale-ref rebinding.",
      inputSchema: { action: actionSchema },
    },
    async (args) =>
      runTool(() => {
        const action = args.action as AgentAction;
        return runtime.act(action);
      }),
  );

  server.registerTool(
    "specdom_stats",
    {
      title: "Speculation and runtime statistics",
      description:
        "Return runtime turn index and speculative execution statistics (hits, misses, blocked mutations, listener counts).",
      inputSchema: {},
    },
    async () => runTool(() => runtime.getStats()),
  );

  server.registerTool(
    "specdom_reset",
    {
      title: "Reset runtime state",
      description:
        "Abort speculative work, clear cached branches, and reset turn history without closing the browser session.",
      inputSchema: {},
    },
    async () => runTool(() => runtime.reset()),
  );

  return server;
}
