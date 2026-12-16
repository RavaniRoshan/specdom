# SpecDOM Final Verification Report

- Generated: 2026-12-16T15:27:37Z
- Verifier: `scripts/go-verifier/main.go` (run via `pnpm verify`)
- Duration: 76.26s
- Overall: **PASS**

## Stop Conditions

| Check | Result | Detail |
| --- | --- | --- |
| Required files exist and are non-empty | PASS | 15 required files present |
| DATA.md documents all 10 fields + copy-paste prompt; README documents pnpm bench/SpecDOMFull | PASS | all documented fields and README markers found |
| pnpm typecheck exits 0 with zero errors | PASS | exit 0 in 2.69s |
| pnpm test exits 0 with 100% tests passing | PASS | 9 test files, 24 tests passed in 43.79s |
| pnpm bench runs live benchmark and meets thresholds | PASS | run fb585a5b-46d8-40f1-9ffa-f29805e5b540: prompt reduction 80.08%, p50 diff 106.50 ms vs full 49.00 ms (win 57.50 ms), leaked 0, all modes 100% completion |
| Fresh benchmark outputs (JSONL/SQLite/report) satisfy schema and thresholds | PASS | 66 JSONL rows mirrored in SQLite, report PASS lines verified |
| Committed data/bench_runs.jsonl satisfies 10-field schema | PASS | 66 rows, run 0d8222dc-5149-4110-b13a-fab90e74e2c5, 3 modes x 5 SPAs, zero leaked mutations |
| Committed benchmark meets >=50% token reduction, 0 leaks, positive p50 win | PASS | prompt reduction 80.08%, leaked 0, p50 diff 104.00 ms vs full 49.00 ms (win 55.00 ms) |
| Committed data/specdom.db mirrors JSONL schema and rows | PASS | step_metrics has all 10 columns, 66 rows, matching run_id, 0 leaks |
| Committed data/bench_report.md contains real run ID and PASS thresholds | PASS | run ID matches JSONL, all modes 100% complete, 4 threshold PASS lines, 0 FAIL |
| README.md embeds only the real measured numbers from committed data | PASS | README table, prompt reduction 80.08%, p50 win 55.00 ms, and run ID match committed telemetry |

## Live Command Outputs

### pnpm typecheck (exit 0, 2.69s)

Command: `pnpm typecheck`

```text
> specdom@0.1.0 typecheck /home/shiva/browser
> tsc --noEmit
```

### pnpm test (exit 0, 43.79s)

Command: `pnpm test`

```text
> specdom@0.1.0 test /home/shiva/browser
> vitest run


 RUN  v3.2.7 /home/shiva/browser

 ✓ tests/bench-runner.test.ts (1 test) 28644ms
   ✓ 3-way local benchmark harness > measures all modes across 5 SPAs, meets stop thresholds, and writes valid JSONL/SQLite/Markdown telemetry  28642ms
 ✓ tests/speculator-engine.test.ts (5 tests) 5970ms
   ✓ Two-tier drafter & speculative execution engine > pre-executes a predicted read-only action and returns a cached hit in <50ms  849ms
   ✓ Two-tier drafter & speculative execution engine > recycles shadow tabs cleanly across 20 consecutive misses with zero leaked listeners  3808ms
   ✓ Two-tier drafter & speculative execution engine > refuses mutating/denylisted nodes and firewall-blocks DELETE triggered by a read_only node  482ms
 ✓ tests/runtime-mcp.test.ts (2 tests) 2131ms
   ✓ SpecDOMRuntime & stdio MCP server > runs a full 4-step /shop journey with incremental diffs, >=1 speculative hit, and primary-only checkout  1310ms
   ✓ SpecDOMRuntime & stdio MCP server > serves specdom_observe/act/stats/reset over JSON-RPC MCP tools/list and tools/call  820ms
 ✓ tests/firewall.test.ts (2 tests) 1368ms
   ✓ Isolated ShadowPool & CDP Fetch Mutation Firewall > hydrates cookies/storage, isolates context, and blocks POST/PUT/PATCH/DELETE with zero server leaks  599ms
   ✓ Isolated ShadowPool & CDP Fetch Mutation Firewall > bounds the pool to maxSize=2 and disposes every target and browser context  480ms
 ✓ tests/rebinder.test.ts (3 tests) 1357ms
   ✓ 3-tier stale-ref rebinder & CDP action executor > rebinds via Tier 2 after /grid sort replaces tbody and shifts row labels  404ms
   ✓ 3-tier stale-ref rebinder & CDP action executor > executes direct type, click, and navigate actions via real CDP input  440ms
 ✓ tests/diff.test.ts (3 tests) 1283ms
   ✓ Adaptive DOM settle & KV-cache-stable incremental diff > settles on the 50ms live ticker within the 600ms hard cap and ignores non-interactive churn  825ms
 ✓ tests/cdp-client.test.ts (2 tests) 803ms
   ✓ Raw CDP client & launcher > launches local headless Chromium, runs Page.navigate, and evaluates via Runtime.evaluate  414ms
   ✓ Raw CDP client & launcher > attaches to an existing debugging port (Edge WebView2 attachment simulation)  388ms
 ✓ tests/compiler.test.ts (5 tests) 482ms
 ✓ tests/fixtures-server.test.ts (1 test) 14ms

 Test Files  9 passed (9)
      Tests  24 passed (24)
   Start at  15:26:20
   Duration  43.10s (transform 233ms, setup 0ms, collect 829ms, tests 42.05s, environment 0ms, prepare 65ms)
```

### pnpm bench (fresh run) (exit 0, 29.72s)

Command: `pnpm bench -- --out-dir /tmp/specdom-verify-bench-821321922 --think-ms 400`

```text
> specdom@0.1.0 bench /home/shiva/browser
> tsx src/cli/index.ts bench -- --out-dir /tmp/specdom-verify-bench-821321922 --think-ms 400

{
  "runId": "fb585a5b-46d8-40f1-9ffa-f29805e5b540",
  "simulatedThinkMs": 400,
  "modes": [
    {
      "mode": "baseline_a11y",
      "meanPromptTokens": 529.27,
      "p50LatencyMs": 105,
      "p95LatencyMs": 154,
      "leakedMutations": 0,
      "completionRate": 1
    },
    {
      "mode": "specdom_diff",
      "meanPromptTokens": 105.05,
      "p50LatencyMs": 106.5,
      "p95LatencyMs": 146.45,
      "leakedMutations": 0,
      "completionRate": 1
    },
    {
      "mode": "specdom_full",
      "meanPromptTokens": 105.45,
      "p50LatencyMs": 49,
      "p95LatencyMs": 144.5,
      "leakedMutations": 0,
      "completionRate": 1
    }
  ],
  "promptReductionPct": 80.08,
  "p50ImprovementMs": 57.5,
  "leakedMutations": 0,
  "outputs": {
    "jsonl": "/tmp/specdom-verify-bench-821321922/bench_runs.jsonl",
    "sqlite": "/tmp/specdom-verify-bench-821321922/specdom.db",
    "report": "/tmp/specdom-verify-bench-821321922/bench_report.md"
  }
}
```
