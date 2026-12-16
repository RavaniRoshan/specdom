import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSpecDOMMcpServer } from "../mcp/server.js";
import { SpecDOMRuntime } from "../runtime.js";

function flagValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === name) return args[i + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

async function runServe(args: string[]): Promise<void> {
  const dbPath = flagValue(args, "--db") ?? "data/specdom.db";
  const runtime = new SpecDOMRuntime({ headless: true, dbPath });
  await runtime.start();
  const server = createSpecDOMMcpServer(runtime);
  const transport = new StdioServerTransport();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.close().catch(() => {});
    await runtime.close().catch(() => {});
  };
  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });
  transport.onclose = () => {
    void shutdown();
  };
  await server.connect(transport);
}

async function runAttach(args: string[]): Promise<void> {
  const portRaw = flagValue(args, "--port") ?? "9222";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`Invalid --port value: ${portRaw}`);
  }
  const runtime = new SpecDOMRuntime({ attachPort: port });
  await runtime.start();
  try {
    const observed = await runtime.observe();
    console.log(
      JSON.stringify(
        {
          url: observed.graph.url,
          title: observed.graph.title,
          stateHash: observed.graph.stateHash,
          nodes: observed.graph.nodes.length,
          prompt: observed.prompt,
        },
        null,
        2,
      ),
    );
  } finally {
    await runtime.close();
  }
}

async function runBench(args: string[]): Promise<void> {
  const outputDir = flagValue(args, "--out-dir") ?? "data";
  const thinkRaw = flagValue(args, "--think-ms") ?? "400";
  const simulatedThinkMs = Number.parseInt(thinkRaw, 10);
  if (!Number.isFinite(simulatedThinkMs) || simulatedThinkMs < 0) {
    throw new Error(`Invalid --think-ms value: ${thinkRaw}`);
  }
  const { runBenchmarkSuite } = await import("../bench/runner.js");
  const summary = await runBenchmarkSuite({ outputDir, simulatedThinkMs });
  console.log(JSON.stringify(summary, null, 2));
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "serve") {
    await runServe(rest);
    return;
  }
  if (command === "attach") {
    await runAttach(rest);
    return;
  }
  if (command === "bench") {
    await runBench(rest);
    return;
  }
  const usage =
    "Usage: specdom <serve|bench|attach> [options]\n" +
    "  serve              Start stdio MCP server\n" +
    "  bench              Run 3-way local benchmark suite\n" +
    "  attach --port 9222 Attach to an existing Chromium/WebView2 debugging port";
  if (command === "--help" || command === "-h" || command === undefined) {
    console.log(usage);
    return;
  }
  throw new Error(`Unknown command: ${command}\n${usage}`);
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
