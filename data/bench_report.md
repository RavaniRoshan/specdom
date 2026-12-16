# SpecDOM 3-Way Local Benchmark Report

- Run ID: `3b4d8ef7-97d2-4258-91c9-837b78f6adfe`
- Generated: 2026-12-16T15:18:35.350Z
- Simulated think time: 400 ms
- Browser: local headless Chromium/Edge via CDP (no cloud services)
- Modes: BaselineFullA11y (full AX tree snapshot each step, serial), SpecDOMDiffOnly (incremental diff, no speculation), SpecDOMFull (incremental diff + speculative execution)

## Mode Summary

| Mode | Completion rate | Mean prompt tokens/step | p50 action latency (ms) | p95 action latency (ms) | Leaked mutations |
| --- | --- | --- | --- | --- | --- |
| BaselineFullA11y | 100.00% | 529.27 | 106.00 | 209.60 | 0 |
| SpecDOMDiffOnly | 100.00% | 105.05 | 105.00 | 158.20 | 0 |
| SpecDOMFull | 100.00% | 105.45 | 49.50 | 162.45 | 0 |

## Threshold Checks

- All modes achieve 100% task completion: **PASS**
- Prompt token reduction (SpecDOMFull vs BaselineFullA11y): **80.08%** (target >= 50%) — **PASS**
- Leaked mutating HTTP requests during speculation: **0** (target 0) — **PASS**
- p50 action latency (SpecDOMDiffOnly - SpecDOMFull): **55.50 ms** (SpecDOMDiffOnly 105.00 ms vs SpecDOMFull 49.50 ms) — **PASS**
- Mean prompt tokens/step (BaselineFullA11y 529.27 vs SpecDOMFull 105.45)

## Per-SPA Task Completion

| Mode | Spa | Completed | Steps | Hits | Misses | Skipped mutating |
| --- | --- | --- | --- | --- | --- | --- |
| BaselineFullA11y | shop | yes | 4 | 0 | 0 | 0 |
| BaselineFullA11y | ticker | yes | 5 | 0 | 0 | 0 |
| BaselineFullA11y | shadow | yes | 5 | 0 | 0 | 0 |
| BaselineFullA11y | grid | yes | 4 | 0 | 0 | 0 |
| BaselineFullA11y | modal | yes | 4 | 0 | 0 | 0 |
| SpecDOMDiffOnly | shop | yes | 4 | 0 | 0 | 0 |
| SpecDOMDiffOnly | ticker | yes | 5 | 0 | 0 | 0 |
| SpecDOMDiffOnly | shadow | yes | 5 | 0 | 0 | 0 |
| SpecDOMDiffOnly | grid | yes | 4 | 0 | 0 | 0 |
| SpecDOMDiffOnly | modal | yes | 4 | 0 | 0 | 0 |
| SpecDOMFull | shop | yes | 4 | 1 | 1 | 1 |
| SpecDOMFull | ticker | yes | 5 | 4 | 0 | 0 |
| SpecDOMFull | shadow | yes | 5 | 4 | 0 | 0 |
| SpecDOMFull | grid | yes | 4 | 1 | 2 | 0 |
| SpecDOMFull | modal | yes | 4 | 1 | 1 | 1 |

## Raw Telemetry

- `data/bench_runs.jsonl`: one JSON object per step with the 10-field schema documented in `DATA.md`.
- `data/specdom.db`: SQLite table `step_metrics` mirroring the JSONL rows.
