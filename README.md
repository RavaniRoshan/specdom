<div align="center">

<img src="docs/assets/banner.svg" alt="SpecDOM — see less, predict more, never leak a mutation" width="100%" />

# SpecDOM

**The browser runtime for AI agents that refuse to wait.**

SpecDOM turns live pages into compact semantic diffs, predicts the next action, and executes it early in isolated shadow tabs — with a CDP firewall that makes side effects impossible.

<p>
  <a href="https://ravaniroshan.github.io/specdom/"><img alt="Website" src="https://img.shields.io/badge/website-live-b6ff3d?style=for-the-badge&logo=githubpages&logoColor=07090c" /></a>
  <a href="https://github.com/RavaniRoshan/specdom"><img alt="GitHub" src="https://img.shields.io/badge/github-source-151b17?style=for-the-badge&logo=github&logoColor=ffffff" /></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522.12-3c873a?style=for-the-badge&logo=node.js&logoColor=white" />
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-5.7-3178c6?style=for-the-badge&logo=typescript&logoColor=white" />
  <img alt="MCP ready" src="https://img.shields.io/badge/MCP-ready-8b5cf6?style=for-the-badge" />
  <img alt="Local first" src="https://img.shields.io/badge/local--first-zero%20API%20keys-b6ff3d?style=for-the-badge&logoColor=07090c" />
</p>

<p>
  <a href="#quickstart"><b>Quickstart</b></a> ·
  <a href="#benchmark"><b>Benchmark</b></a> ·
  <a href="#architecture"><b>Architecture</b></a> ·
  <a href="DATA.md"><b>Data contract</b></a> ·
  <a href="https://ravaniroshan.github.io/specdom/"><b>Live site</b></a>
</p>

</div>

---

> **80.08% fewer prompt tokens. 0 leaked mutations. 55 ms faster p50.**
> Measured on real headless Chromium across five adversarial SPAs.
> No SaaS. No API keys. No cloud browser.

## The problem with browser agents

Most agents re-read the whole page after every click. That means the same buttons, the same labels, and the same accessibility tree — again and again. It burns context, destroys KV-cache prefixes, and still breaks the moment a table re-renders.

SpecDOM takes a different route:

| | Full snapshot agent | **SpecDOM** |
| --- | --- | --- |
| **Context per turn** | Entire page, every time | Append-only semantic diff |
| **Stale refs** | Break after re-render | 3-tier automatic rebinding |
| **Next action** | Wait for the model | Pre-executed in a shadow tab |
| **Side effects** | One bad click away | Fetch firewall blocks every non-GET |
| **Cloud dependency** | Usually | **None** |

## What happens on every turn

```text
        observe                    diff                     predict
┌─────────────────────┐   ┌─────────────────────┐   ┌─────────────────────┐
│  Chromium / WebView │──▶│  Semantic affordance│──▶│  Agent sees only    │
│  via raw CDP        │   │  graph + delta      │   │  what changed       │
└─────────────────────┘   └─────────────────────┘   └──────────┬──────────┘
                                                               │
        act                        hit                     ┌───▼──────────┐
┌─────────────────────┐   ┌─────────────────────┐         │ Speculation  │
│  Primary target     │◀──│  Cached observation │◀────────│ engine       │
│  executes for real  │   │  returns instantly  │         │ (shadow tab) │
└─────────────────────┘   └─────────────────────┘         └───┬──────────┘
                                                               │
                                                     ┌─────────▼─────────┐
                                                     │ Mutation Firewall │
                                                     │ GET / HEAD only   │
                                                     └───────────────────┘
```

**01 — Compile.** Raw CDP walks open Shadow DOM, same-origin iframes, paint order, and opaque cross-origin frames into stable semantic affordances.

**02 — Diff.** The next prompt is an append-only `ADD / MOD / DEL` delta. Bbox jitter is suppressed. KV-cache prefixes stay intact.

**03 — Speculate.** A deterministic two-tier drafter predicts the next read-only action and runs it inside an isolated browser context with storage, cookies, and form values hydrated.

**04 — Guard.** Every shadow request passes through a Fetch-level firewall. `POST`, `PUT`, `PATCH`, and `DELETE` are failed before they touch the network.

## Benchmark

`pnpm bench` runs a deterministic 3-way suite against five offline SPAs: `shop`, `ticker`, `shadow`, `grid`, and `modal`. Every number below is measured from a real local headless Chromium run — no mocked CDP, no synthetic latency, no invented metrics.

<!-- BENCH_TABLE_START -->
Measured by `pnpm bench` (`simulatedThinkMs = 400`, run ID
`0d8222dc-5149-4110-b13a-fab90e74e2c5`, 2026-12-16) on local headless
Chromium across all five offline SPAs (22 steps per mode):

| Mode | Completion | Mean prompt tokens/step | p50 latency (ms) | p95 latency (ms) | Leaked mutations |
| --- | --- | --- | --- | --- | --- |
| BaselineFullA11y | 100.00% | 529.27 | 103.50 | 152.95 | 0 |
| SpecDOMDiffOnly | 100.00% | 105.05 | 104.00 | 152.15 | 0 |
| SpecDOMFull | 100.00% | 105.45 | 49.00 | 153.45 | 0 |

- Prompt token reduction (`SpecDOMFull` vs `BaselineFullA11y`): **80.08%**
  (target >= 50% — PASS).
- Leaked mutating HTTP requests during speculation: **0** (target 0 — PASS).
- p50 action latency improvement (`SpecDOMDiffOnly` − `SpecDOMFull`):
  **55.00 ms** (104.00 ms vs 49.00 ms — PASS).
- Speculation outcomes in `SpecDOMFull`: 11 hits, 4 misses, 2 skipped
  mutating, 5 initial navigations; all 22 steps completed in every mode.
<!-- BENCH_TABLE_END -->

```text
Prompt tokens per step

BaselineFullA11y   ████████████████████████████████████████  529.27
SpecDOMDiffOnly    ████████                                       105.05
SpecDOMFull        ████████                                       105.45
```

The full raw telemetry lives in [`data/bench_report.md`](data/bench_report.md), [`data/bench_runs.jsonl`](data/bench_runs.jsonl), and [`data/specdom.db`](data/specdom.db). The schema and an agent copy-paste contract are in [`DATA.md`](DATA.md).

## Quickstart

**Requirements:** Node.js >= 22.12, pnpm, and a local Chromium / Chrome / Edge install discoverable by `playwright-core`.

```bash
git clone https://github.com/RavaniRoshan/specdom.git
cd specdom
pnpm install

pnpm typecheck     # strict TypeScript, zero errors
pnpm test          # 24 tests, real headless Chromium
pnpm bench         # 3-way benchmark + local telemetry

pnpm serve         # stdio MCP server
pnpm attach --port 9222
pnpm verify        # Go stop-condition verifier
```

### Connect an MCP client

`pnpm serve` speaks stdio MCP. Point your client at the command and you get four tools:

| Tool | What it does |
| --- | --- |
| `specdom_observe` | Compile the current page and return an append-only semantic diff |
| `specdom_act` | Execute `click`, `type`, `select`, `navigate`, or `scroll` |
| `specdom_stats` | Inspect hits, misses, aborts, cache size, shadow tabs, and listeners |
| `specdom_reset` | Drain speculation, clear state, and return to a clean session |

## Architecture

```mermaid
flowchart LR
    B["Chromium / WebView2"] -->|"raw CDP"| C["Affordance compiler"]
    C --> D["Semantic diff"]
    D --> A["LLM / MCP agent"]
    A -->|"action"| R["3-tier rebinder"]
    R --> B
    A -.->|"predict"| S["Shadow pool"]
    S --> F["Mutation firewall"]
    F -->|"GET / HEAD / OPTIONS only"| B
    S -.->|"cached hit"| D
```

| Layer | Responsibility |
| --- | --- |
| **CDP core** | Raw WebSocket client, Chromium launcher, attach-port discovery, shadow context pool |
| **Compiler** | Shadow DOM traversal, same-origin iframe flattening, cross-origin placeholders, paint-order occlusion |
| **Diff engine** | Bounded MutationObserver settle (600 ms hard cap), stable IDs, append-only prompt log |
| **Rebinder** | Exact → structural/name → semantic → positional recovery after SPA re-renders |
| **Speculator** | Two-tier drafter, LRU cache, abort waves, storage/form hydration, per-route denylist |
| **Firewall** | CDP Fetch interception; fails every speculative mutation before it reaches the server |
| **Surfaces** | `SpecDOMRuntime`, stdio MCP server, CLI, 3-way benchmark harness |

## Tested against the nasty stuff

These are not unit-test toys. Each case runs against real Chromium and real pages:

- **Open Shadow DOM + same-origin iframe + opaque cross-origin iframe** — compiled in one graph, with cross-origin content represented as a safe placeholder.
- **Table re-render after sort** — a stale `tbody` ref is rebound through Tier 2 semantic matching and clicks the intended row.
- **Mutation Firewall** — a `read_only` button that secretly fires `DELETE` is blocked with **zero server hits**.
- **Live ticker** — a 50 ms interval churner is ignored by the settle observer; every action finishes under the **600 ms** cap.
- **20+ consecutive misses** — shadow tabs are aborted, recycled, and disposed with **zero leaked listeners**.

```bash
# The verifier re-runs the entire stop-condition contract:
pnpm verify
```

It executes typecheck, the full real-browser test suite, and a fresh benchmark; then validates the JSONL/SQLite schema, README numbers, and committed telemetry. The report is written to [`data/verification_report.md`](data/verification_report.md).

## Project map

```text
src/cdp/          raw CDP client, launcher/attach, shadow target pool
src/compiler/     affordance extraction + graph compiler
src/diff/         bounded settle + semantic diff/prompt serialization
src/rebind/       3-tier stale-ref rebinding + CDP action executor
src/speculator/   deterministic drafter, speculative engine, mutation firewall
src/bench/        3-way benchmark harness + SQLite/JSONL/Markdown writers
src/mcp/          MCP tool registrations
src/cli/          serve / attach / bench
src/runtime.ts    SpecDOMRuntime orchestration
fixtures/spas/    offline fixture server + five adversarial SPAs
tests/            Vitest unit + real-headless-Chromium integration tests
docs/             marketing site (GitHub Pages)
scripts/          Go stop-condition verifier
```

## Design rules

- **Local-first by default.** No cloud browser, no telemetry service, no API keys required to run tests or benchmarks.
- **Real browsers or it doesn't count.** Integration tests launch headless Chromium and talk raw CDP. CDP is never mocked.
- **Speculation is disposable.** Shadow tabs are isolated, abortable, and single-use. The primary target is the only source of truth.
- **Mutations are never speculative.** Read-only actions may race ahead. Anything that can change server state waits for an explicit `act()`.
- **Prompts are append-only.** Stable IDs, sorted serialization, and delta output keep the KV-cache prefix warm.

---

<div align="center">

### Stop re-reading the page.

**Observe less. Predict more. Ship agents that feel instant.**

<a href="https://ravaniroshan.github.io/specdom/"><b>Explore the live site</b></a> ·
<a href="https://github.com/RavaniRoshan/specdom"><b>Star the repo</b></a> ·
<a href="https://github.com/RavaniRoshan/specdom/issues"><b>Open an issue</b></a>

<sub>Built local-first. No SaaS. No API keys. No cloud browser.</sub>

</div>
