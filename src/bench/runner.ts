import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFixtureServer, type FixtureServer } from "../../fixtures/spas/server.js";
import { SpecDOMRuntime } from "../runtime.js";
import type {
  AffordanceGraph,
  AgentAction,
  BenchMetric,
  BenchMode,
  BenchModeSummary,
  BenchSpa,
  BenchSummary,
} from "../types.js";

export interface BenchmarkOptions {
  outputDir: string;
  simulatedThinkMs: number;
}

interface TaskStepContext {
  graph: AffordanceGraph | null;
  memory: Record<string, unknown>;
  baseUrl: string;
}

interface TaskStep {
  resolve(ctx: TaskStepContext): AgentAction;
  expectedMutations?: number;
}

interface TaskDefinition {
  spa: BenchSpa;
  steps: TaskStep[];
  completion: string;
  afterStep?: (graph: AffordanceGraph, memory: Record<string, unknown>) => void;
}

interface ModeConfig {
  mode: BenchMode;
  label: string;
  disableSpeculation: boolean;
  baselineAx: boolean;
}

const MODE_CONFIGS: ModeConfig[] = [
  {
    mode: "baseline_a11y",
    label: "BaselineFullA11y",
    disableSpeculation: true,
    baselineAx: true,
  },
  {
    mode: "specdom_diff",
    label: "SpecDOMDiffOnly",
    disableSpeculation: true,
    baselineAx: false,
  },
  {
    mode: "specdom_full",
    label: "SpecDOMFull",
    disableSpeculation: false,
    baselineAx: false,
  },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clickByName(name: string): TaskStep {
  return {
    resolve(ctx: TaskStepContext): AgentAction {
      if (!ctx.graph) throw new Error(`No graph available to resolve "${name}"`);
      const node = ctx.graph.nodes.find((n) => n.name === name);
      if (!node) {
        throw new Error(
          `Node "${name}" not found on ${ctx.graph.url}. Available: ${ctx.graph.nodes
            .map((n) => n.name)
            .join(", ")}`,
        );
      }
      return { type: "click", sid: node.sid };
    },
  };
}

function navigate(path: string): TaskStep {
  return {
    resolve(ctx: TaskStepContext): AgentAction {
      return { type: "navigate", url: `${ctx.baseUrl}${path}` };
    },
  };
}

function buildTasks(): TaskDefinition[] {
  return [
    {
      spa: "shop",
      steps: [
        navigate("/shop"),
        clickByName("Filter: Electronics"),
        clickByName("View Alpha"),
        { ...clickByName("Checkout"), expectedMutations: 1 },
      ],
      completion: `document.getElementById("status").textContent === "Order placed"`,
    },
    {
      spa: "ticker",
      steps: [
        navigate("/ticker"),
        clickByName("Markets"),
        clickByName("Alerts"),
        clickByName("Overview"),
        clickByName("Markets"),
      ],
      completion:
        `document.getElementById("panel-markets").hidden === false && ` +
        `document.getElementById("tab-markets").getAttribute("aria-selected") === "true" && ` +
        `document.getElementById("status").textContent === "Viewing Markets"`,
    },
    {
      spa: "shadow",
      steps: [
        navigate("/shadow"),
        clickByName("Enable Telemetry"),
        clickByName("Rotate Keys"),
        clickByName("Frame Action"),
        clickByName("Save Preferences"),
      ],
      completion:
        `document.getElementById("status").textContent === "Preferences saved" && ` +
        `(() => { const f = document.getElementById("same-origin-frame"); ` +
        `try { return Boolean(f.contentDocument) && ` +
        `f.contentDocument.getElementById("frame-status").textContent === "Frame action done"; } ` +
        `catch (e) { return false; } })()`,
    },
    {
      spa: "grid",
      steps: [
        navigate("/grid"),
        clickByName("Open product details for Alpha in catalog"),
        clickByName("Sort by Price"),
        {
          resolve(ctx: TaskStepContext): AgentAction {
            const sid = ctx.memory.betaSid;
            if (typeof sid !== "string") throw new Error("Missing saved Beta sid");
            return { type: "click", sid };
          },
        },
      ],
      afterStep: (graph, memory) => {
        if (typeof memory.betaSid === "string") return;
        const beta = graph.nodes.find(
          (n) => n.name === "Open product details for Beta in catalog",
        );
        if (beta) memory.betaSid = beta.sid;
      },
      completion:
        `document.getElementById("grid-detail").hidden === false && ` +
        `document.getElementById("grid-detail-text").textContent === "Beta details"`,
    },
    {
      spa: "modal",
      steps: [
        navigate("/modal"),
        clickByName("Open Wizard"),
        clickByName("Next Step"),
        { ...clickByName("Confirm Plan"), expectedMutations: 1 },
      ],
      completion:
        `document.getElementById("status").textContent === "Setup complete" && ` +
        `document.getElementById("overlay").hidden === true`,
    },
  ];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sorted[lower] ?? 0;
  const high = sorted[upper] ?? low;
  return low + (high - low) * (position - lower);
}

function computeModeSummary(mode: BenchMode, rows: BenchMetric[], completed: number, tasks: number): BenchModeSummary {
  const modeRows = rows.filter((row) => row.mode === mode);
  const n = Math.max(1, modeRows.length);
  const meanPromptTokens = round2(
    modeRows.reduce((sum, row) => sum + row.prompt_tokens_est, 0) / n,
  );
  const latencies = modeRows.map((row) => row.action_latency_ms).sort((a, b) => a - b);
  const leakedMutations = modeRows.reduce((sum, row) => sum + row.leaked_mutations, 0);
  return {
    mode,
    meanPromptTokens,
    p50LatencyMs: round2(percentile(latencies, 0.5)),
    p95LatencyMs: round2(percentile(latencies, 0.95)),
    leakedMutations,
    completionRate: round2(tasks === 0 ? 0 : completed / tasks),
  };
}

export function benchmarkThresholdFailures(summary: BenchSummary): string[] {
  const failures: string[] = [];
  const byMode = new Map(summary.modes.map((m) => [m.mode, m]));
  for (const mode of MODE_CONFIGS) {
    const m = byMode.get(mode.mode);
    if (!m) {
      failures.push(`Missing mode summary: ${mode.label}`);
      continue;
    }
    if (m.completionRate < 1) {
      failures.push(
        `${mode.label} completion rate ${(m.completionRate * 100).toFixed(2)}% < 100%`,
      );
    }
  }
  if (summary.promptReductionPct < 50) {
    failures.push(
      `Prompt token reduction ${summary.promptReductionPct.toFixed(2)}% < 50%`,
    );
  }
  if (summary.leakedMutations !== 0) {
    failures.push(`Leaked speculative mutations = ${summary.leakedMutations} (expected 0)`);
  }
  if (!(summary.p50ImprovementMs > 0)) {
    failures.push(
      `p50 latency improvement ${summary.p50ImprovementMs.toFixed(2)} ms is not positive`,
    );
  }
  return failures;
}

function buildMarkdownReport(
  summary: BenchSummary,
  rows: BenchMetric[],
  modeStatus: Map<string, Array<{ spa: BenchSpa; completed: boolean }>>,
): string {
  const byMode = new Map(summary.modes.map((m) => [m.mode, m]));
  const labelOf = (mode: BenchMode): string =>
    MODE_CONFIGS.find((config) => config.mode === mode)?.label ?? mode;
  const lines: string[] = [];
  lines.push("# SpecDOM 3-Way Local Benchmark Report");
  lines.push("");
  lines.push(`- Run ID: \`${summary.runId}\``);
  lines.push(`- Generated: ${new Date().toISOString()}`);
  lines.push(`- Simulated think time: ${summary.simulatedThinkMs} ms`);
  lines.push("- Browser: local headless Chromium/Edge via CDP (no cloud services)");
  lines.push(
    "- Modes: BaselineFullA11y (full AX tree snapshot each step, serial), SpecDOMDiffOnly (incremental diff, no speculation), SpecDOMFull (incremental diff + speculative execution)",
  );
  lines.push("");
  lines.push("## Mode Summary");
  lines.push("");
  lines.push(
    "| Mode | Completion rate | Mean prompt tokens/step | p50 action latency (ms) | p95 action latency (ms) | Leaked mutations |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const mode of MODE_CONFIGS) {
    const m = byMode.get(mode.mode);
    if (!m) continue;
    lines.push(
      `| ${mode.label} | ${(m.completionRate * 100).toFixed(2)}% | ${m.meanPromptTokens.toFixed(2)} | ${m.p50LatencyMs.toFixed(2)} | ${m.p95LatencyMs.toFixed(2)} | ${m.leakedMutations} |`,
    );
  }
  lines.push("");
  lines.push("## Threshold Checks");
  lines.push("");
  const baseline = byMode.get("baseline_a11y");
  const diffOnly = byMode.get("specdom_diff");
  const full = byMode.get("specdom_full");
  const pass = (ok: boolean): string => (ok ? "PASS" : "FAIL");
  const allComplete = summary.modes.every((m) => m.completionRate >= 1);
  lines.push(
    `- All modes achieve 100% task completion: **${pass(allComplete)}**`,
  );
  lines.push(
    `- Prompt token reduction (SpecDOMFull vs BaselineFullA11y): **${summary.promptReductionPct.toFixed(2)}%** (target >= 50%) — **${pass(summary.promptReductionPct >= 50)}**`,
  );
  lines.push(
    `- Leaked mutating HTTP requests during speculation: **${summary.leakedMutations}** (target 0) — **${pass(summary.leakedMutations === 0)}**`,
  );
  lines.push(
    `- p50 action latency (SpecDOMDiffOnly - SpecDOMFull): **${summary.p50ImprovementMs.toFixed(2)} ms** ` +
      `(SpecDOMDiffOnly ${diffOnly?.p50LatencyMs.toFixed(2) ?? "n/a"} ms vs SpecDOMFull ${full?.p50LatencyMs.toFixed(2) ?? "n/a"} ms) — **${pass(summary.p50ImprovementMs > 0)}**`,
  );
  lines.push(
    `- Mean prompt tokens/step (BaselineFullA11y ${baseline?.meanPromptTokens.toFixed(2) ?? "n/a"} vs SpecDOMFull ${full?.meanPromptTokens.toFixed(2) ?? "n/a"})`,
  );
  lines.push("");
  lines.push("## Per-SPA Task Completion");
  lines.push("");
  lines.push(`| Mode | Spa | Completed | Steps | Hits | Misses | Skipped mutating |`);
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const mode of MODE_CONFIGS) {
    const results = modeStatus.get(mode.mode) ?? [];
    for (const result of results) {
      const stepRows = rows.filter((r) => r.mode === mode.mode && r.spa === result.spa);
      const hits = stepRows.filter((r) => r.speculation_status === "hit").length;
      const misses = stepRows.filter((r) => r.speculation_status === "miss").length;
      const skipped = stepRows.filter((r) => r.speculation_status === "skipped_mutating").length;
      lines.push(
        `| ${mode.label} | ${result.spa} | ${result.completed ? "yes" : "no"} | ${stepRows.length} | ${hits} | ${misses} | ${skipped} |`,
      );
    }
  }
  lines.push("");
  lines.push("## Raw Telemetry");
  lines.push("");
  lines.push("- `data/bench_runs.jsonl`: one JSON object per step with the 10-field schema documented in `DATA.md`.");
  lines.push("- `data/specdom.db`: SQLite table `step_metrics` mirroring the JSONL rows.");
  lines.push("");
  return lines.join("\n");
}

export async function runBenchmarkSuite(opts: BenchmarkOptions): Promise<BenchSummary> {
  const { outputDir, simulatedThinkMs } = opts;
  const thinkMs = Math.max(0, Math.floor(simulatedThinkMs));
  mkdirSync(outputDir, { recursive: true });

  const jsonlPath = join(outputDir, "bench_runs.jsonl");
  const sqlitePath = join(outputDir, "specdom.db");
  const reportPath = join(outputDir, "bench_report.md");

  const runId = randomUUID();
  const tasks = buildTasks();
  const rows: BenchMetric[] = [];
  const modeStatus = new Map<string, Array<{ spa: BenchSpa; completed: boolean }>>();

  let srv: FixtureServer | null = null;
  try {
    srv = await startFixtureServer(0);
    const server = srv;

    for (const config of MODE_CONFIGS) {
      const runtime = new SpecDOMRuntime({
        headless: true,
        dbPath: ":memory:",
        disableSpeculation: config.disableSpeculation,
      });
      await runtime.start();
      const statuses: Array<{ spa: BenchSpa; completed: boolean }> = [];
      modeStatus.set(config.mode, statuses);
      try {
        for (const task of tasks) {
          server.resetMutationHits();
          const memory: Record<string, unknown> = {};
          let graph: AffordanceGraph | null = null;
          let baselinePreviousPrompt: string | null = null;
          let totalExpectedMutations = 0;
          const taskRowIndices: number[] = [];

          for (let stepIdx = 0; stepIdx < task.steps.length; stepIdx++) {
            const step = task.steps[stepIdx]!;
            const action = step.resolve({ graph, memory, baseUrl: server.baseUrl });
            const hitsBefore = server.getMutationHits().length;

            const result = await runtime.act(action);
            graph = result.graph;
            task.afterStep?.(graph, memory);

            const expectedMutations = step.expectedMutations ?? 0;
            totalExpectedMutations += expectedMutations;
            const hitsAfter = server.getMutationHits().slice(hitsBefore).length;
            const leaked = Math.max(0, hitsAfter - expectedMutations);

            let promptTokens: number;
            let kvPrefixPreserved: boolean;
            if (config.baselineAx) {
              const ax = await runtime.captureAccessibilityPrompt();
              promptTokens = ax.promptTokensEst;
              kvPrefixPreserved =
                baselinePreviousPrompt === null
                  ? true
                  : ax.prompt.startsWith(baselinePreviousPrompt);
              baselinePreviousPrompt = ax.prompt;
            } else {
              promptTokens = result.promptTokensEst;
              kvPrefixPreserved = result.kvPrefixPreserved;
            }

            const row: BenchMetric = {
              run_id: runId,
              mode: config.mode,
              spa: task.spa,
              step_idx: stepIdx,
              prompt_tokens_est: promptTokens,
              kv_prefix_preserved: kvPrefixPreserved,
              speculation_status: result.speculationStatus,
              action_latency_ms: round2(result.latencyMs),
              leaked_mutations: leaked,
              rebound_tier: result.reboundTier,
            };
            taskRowIndices.push(rows.length);
            rows.push(row);

            if (stepIdx < task.steps.length - 1 && thinkMs > 0) {
              await sleep(thinkMs);
            }
          }

          await runtime.waitForSpeculation();
          const completed = Boolean(await runtime.evaluate(task.completion));
          statuses.push({ spa: task.spa, completed });

          // Reconcile any mutations that arrived asynchronously (e.g., during
          // speculative background work) against the expected primary actions.
          await sleep(20);
          const totalHits = server.getMutationHits().length;
          const totalExcess = Math.max(0, totalHits - totalExpectedMutations);
          const alreadyLeaked = taskRowIndices.reduce(
            (sum, index) => sum + (rows[index]?.leaked_mutations ?? 0),
            0,
          );
          if (totalExcess > alreadyLeaked && taskRowIndices.length > 0) {
            const lastIndex = taskRowIndices[taskRowIndices.length - 1]!;
            rows[lastIndex]!.leaked_mutations += totalExcess - alreadyLeaked;
          }
        }
      } finally {
        await runtime.close();
      }
    }
  } finally {
    if (srv) await srv.close();
  }

  // Persist raw JSONL telemetry.
  writeFileSync(
    jsonlPath,
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
    "utf8",
  );

  // Persist mirrored SQLite telemetry.
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec("DROP TABLE IF EXISTS step_metrics");
    db.exec(
      "CREATE TABLE step_metrics (" +
        "run_id TEXT NOT NULL, " +
        "mode TEXT NOT NULL, " +
        "spa TEXT NOT NULL, " +
        "step_idx INTEGER NOT NULL, " +
        "prompt_tokens_est INTEGER NOT NULL, " +
        "kv_prefix_preserved INTEGER NOT NULL, " +
        "speculation_status TEXT NOT NULL, " +
        "action_latency_ms REAL NOT NULL, " +
        "leaked_mutations INTEGER NOT NULL, " +
        "rebound_tier INTEGER NOT NULL)",
    );
    const insert = db.prepare(
      "INSERT INTO step_metrics (" +
        "run_id, mode, spa, step_idx, prompt_tokens_est, kv_prefix_preserved, " +
        "speculation_status, action_latency_ms, leaked_mutations, rebound_tier" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    db.exec("BEGIN");
    for (const row of rows) {
      insert.run(
        row.run_id,
        row.mode,
        row.spa,
        row.step_idx,
        row.prompt_tokens_est,
        row.kv_prefix_preserved ? 1 : 0,
        row.speculation_status,
        row.action_latency_ms,
        row.leaked_mutations,
        row.rebound_tier,
      );
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }

  const completedPerMode = new Map<string, number>();
  for (const config of MODE_CONFIGS) {
    const statuses = modeStatus.get(config.mode) ?? [];
    completedPerMode.set(config.mode, statuses.filter((s) => s.completed).length);
  }

  const modeSummaries = MODE_CONFIGS.map((config) =>
    computeModeSummary(config.mode, rows, completedPerMode.get(config.mode) ?? 0, tasks.length),
  );

  const baseline = modeSummaries.find((m) => m.mode === "baseline_a11y")!;
  const diffOnly = modeSummaries.find((m) => m.mode === "specdom_diff")!;
  const full = modeSummaries.find((m) => m.mode === "specdom_full")!;
  const promptReductionPct = round2(
    baseline.meanPromptTokens > 0
      ? (1 - full.meanPromptTokens / baseline.meanPromptTokens) * 100
      : 0,
  );
  const p50ImprovementMs = round2(diffOnly.p50LatencyMs - full.p50LatencyMs);
  const leakedMutations = rows.reduce((sum, row) => sum + row.leaked_mutations, 0);

  const summary: BenchSummary = {
    runId,
    simulatedThinkMs: thinkMs,
    modes: modeSummaries,
    promptReductionPct,
    p50ImprovementMs,
    leakedMutations,
    outputs: {
      jsonl: jsonlPath,
      sqlite: sqlitePath,
      report: reportPath,
    },
  };

  writeFileSync(reportPath, buildMarkdownReport(summary, rows, modeStatus), "utf8");
  return summary;
}
