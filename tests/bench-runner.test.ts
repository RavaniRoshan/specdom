import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runBenchmarkSuite } from "../src/bench/runner.js";
import type { BenchMode } from "../src/types.js";

const EXPECTED_FIELDS = [
  "run_id",
  "mode",
  "spa",
  "step_idx",
  "prompt_tokens_est",
  "kv_prefix_preserved",
  "speculation_status",
  "action_latency_ms",
  "leaked_mutations",
  "rebound_tier",
].sort();

const MODES: BenchMode[] = ["baseline_a11y", "specdom_diff", "specdom_full"];
const SPAS = ["shop", "ticker", "shadow", "grid", "modal"];
const STATUSES = ["hit", "miss", "skipped_mutating", "disabled"];

describe("3-way local benchmark harness", () => {
  it("measures all modes across 5 SPAs, meets stop thresholds, and writes valid JSONL/SQLite/Markdown telemetry", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "specdom-bench-"));
    try {
      const summary = await runBenchmarkSuite({ outputDir: outDir, simulatedThinkMs: 400 });

      expect(summary.runId).toMatch(/^[0-9a-f-]{36}$/);
      expect(summary.simulatedThinkMs).toBe(400);
      const modes = new Map(summary.modes.map((m) => [m.mode, m]));
      expect(Array.from(modes.keys()).sort()).toEqual([...MODES].sort());

      for (const mode of MODES) {
        const m = modes.get(mode)!;
        expect(m.completionRate).toBe(1);
        expect(m.meanPromptTokens).toBeGreaterThan(0);
        expect(m.p50LatencyMs).toBeGreaterThan(0);
        expect(m.p95LatencyMs).toBeGreaterThanOrEqual(m.p50LatencyMs);
        expect(m.leakedMutations).toBe(0);
      }

      const baseline = modes.get("baseline_a11y")!;
      const diffOnly = modes.get("specdom_diff")!;
      const full = modes.get("specdom_full")!;
      expect(summary.promptReductionPct).toBeGreaterThanOrEqual(50);
      expect(summary.promptReductionPct).toBeCloseTo(
        (1 - full.meanPromptTokens / baseline.meanPromptTokens) * 100,
        0,
      );
      expect(summary.leakedMutations).toBe(0);
      expect(full.leakedMutations).toBe(0);
      expect(full.p50LatencyMs).toBeLessThan(diffOnly.p50LatencyMs);
      expect(summary.p50ImprovementMs).toBeGreaterThan(0);

      const paths = summary.outputs;
      expect(paths.jsonl).toBe(join(outDir, "bench_runs.jsonl"));
      expect(paths.sqlite).toBe(join(outDir, "specdom.db"));
      expect(paths.report).toBe(join(outDir, "bench_report.md"));
      expect(existsSync(paths.jsonl)).toBe(true);
      expect(existsSync(paths.sqlite)).toBe(true);
      expect(existsSync(paths.report)).toBe(true);

      const lines = readFileSync(paths.jsonl, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.length).toBe(66);
      for (const row of lines) {
        expect(Object.keys(row).sort()).toEqual(EXPECTED_FIELDS);
        expect(row.run_id).toBe(summary.runId);
        expect(MODES).toContain(row.mode);
        expect(SPAS).toContain(row.spa);
        expect(Number.isInteger(row.step_idx)).toBe(true);
        expect(row.step_idx as number).toBeGreaterThanOrEqual(0);
        expect(Number.isInteger(row.prompt_tokens_est)).toBe(true);
        expect(row.prompt_tokens_est as number).toBeGreaterThan(0);
        expect(typeof row.kv_prefix_preserved).toBe("boolean");
        expect(STATUSES).toContain(row.speculation_status);
        expect(typeof row.action_latency_ms).toBe("number");
        expect(row.action_latency_ms as number).toBeGreaterThanOrEqual(0);
        expect(row.leaked_mutations).toBe(0);
        expect([0, 1, 2, 3]).toContain(row.rebound_tier);
      }

      const fullRows = lines.filter((r) => r.mode === "specdom_full");
      expect(fullRows.some((r) => r.speculation_status === "hit")).toBe(true);
      expect(fullRows.some((r) => r.speculation_status === "skipped_mutating")).toBe(true);
      expect(fullRows.filter((r) => r.leaked_mutations !== 0)).toEqual([]);
      expect(fullRows.some((r) => r.rebound_tier === 2)).toBe(true);
      expect(
        lines
          .filter((r) => r.mode !== "specdom_full")
          .every((r) => r.speculation_status === "disabled"),
      ).toBe(true);
      expect(
        lines
          .filter((r) => r.mode !== "baseline_a11y")
          .every((r) => r.kv_prefix_preserved === true),
      ).toBe(true);
      const baselineRows = lines.filter((r) => r.mode === "baseline_a11y");
      expect(baselineRows.some((r) => r.kv_prefix_preserved === false)).toBe(true);
      for (const spa of SPAS) {
        for (const mode of MODES) {
          const rows = lines.filter((r) => r.spa === spa && r.mode === mode);
          expect(rows.length).toBeGreaterThan(0);
          expect(rows.map((r) => r.step_idx)).toEqual(rows.map((_, i) => i));
        }
      }

      const db = new DatabaseSync(paths.sqlite);
      try {
        const cols = db.prepare("PRAGMA table_info(step_metrics)").all() as Array<{ name: string }>;
        expect(cols.map((c) => c.name).sort()).toEqual(EXPECTED_FIELDS);
        const countRow = db.prepare("SELECT COUNT(*) AS n FROM step_metrics").get() as { n: number };
        expect(countRow.n).toBe(66);
        for (const mode of MODES) {
          const avg = db
            .prepare("SELECT AVG(prompt_tokens_est) AS mean FROM step_metrics WHERE mode = ?")
            .get(mode) as { mean: number };
          expect(avg.mean).toBeCloseTo(modes.get(mode)!.meanPromptTokens, 1);
        }
        const leakRow = db
          .prepare("SELECT SUM(leaked_mutations) AS total FROM step_metrics WHERE mode = ?")
          .get("specdom_full") as { total: number };
        expect(leakRow.total).toBe(0);
        const hitRow = db
          .prepare(
            "SELECT COUNT(*) AS n FROM step_metrics WHERE mode = ? AND speculation_status = ?",
          )
          .get("specdom_full", "hit") as { n: number };
        expect(hitRow.n).toBeGreaterThan(0);
      } finally {
        db.close();
      }

      const report = readFileSync(paths.report, "utf8");
      expect(report).toContain(summary.runId);
      expect(report).toContain("BaselineFullA11y");
      expect(report).toContain("SpecDOMDiffOnly");
      expect(report).toContain("SpecDOMFull");
      expect(report).toContain("Prompt token reduction");
      expect(report).toContain(`${summary.promptReductionPct.toFixed(2)}%`);

      const dataMd = readFileSync(new URL("../DATA.md", import.meta.url), "utf8");
      for (const field of EXPECTED_FIELDS) {
        expect(dataMd).toContain(field);
      }
      expect(dataMd.toLowerCase()).toContain("copy-paste");
      const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
      expect(readme).toContain("pnpm bench");
      expect(readme).toContain("SpecDOMFull");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 300_000);
});
