# SpecDOM: Semantic DOM-Diff Compiler & Speculative Browser Action Engine

For agentic workers (Claude Code / Codex): Execute this plan task-by-task in strict TDD order. Every task uses checkbox (- [ ]) tracking, exact TypeScript interfaces, failing-first test assertions, and mandatory verification commands. Do not skip verification gates or mock benchmark measurements.

Goal: Build SpecDOM, a local-first, cross-platform (Windows + WSL/Linux/macOS) CDP/WebView2 browser runtime that compiles live SPAs into compact, KV-cache-stable incremental semantic affordance diffs and overlaps LLM thinking latency with side-effect-safe speculative browser action execution.

Architecture: SpecDOM connects directly to Chromium, Microsoft Edge, or Edge WebView2 over raw Chrome DevTools Protocol (CDP) WebSockets, managing a Primary Page Target alongside a Mutation-Firewalled Shadow Speculation Pool. A deterministic Affordance-Graph Compiler merges DOMSnapshot, Accessibility.getFullAXTree, Shadow DOM traversal, and paint-order elementFromPoint occlusion pruning into stable semantic nodes, emits append-only +ADD / ~MOD / -DEL diffs, and feeds a two-tier Speculative Action Engine that pre-executes predicted read-only actions in isolated shadow tabs while blocking all mutating network/DOM side effects via CDP Fetch interception.

Tech Stack: TypeScript 5.7+ (ESM, strict mode), Node.js 22+ (node:sqlite / vitest), raw CDP WebSocket client (ws), stdio MCP SDK (@modelcontextprotocol/sdk), Playwright (playwright-core strictly for launching local Chromium/Edge in tests and running the baseline comparator), zero external SaaS or cloud databases.

Global Constraints

Runtime & OS: Node.js >=22.12.0, pnpm >=9.0, runs natively on Windows 11 (PowerShell/CMD) and Ubuntu WSL/Linux with zero native C++ build toolchains required.

Local-First, Zero-Auth: Zero cloud telemetry, zero user accounts, zero external databases; all benchmark logs and transition graphs persist in local JSONL and SQLite (./data/specdom.db).

Hard Speculation Safety Invariant: Speculative branches MUST NEVER emit mutating HTTP requests (POST, PUT, PATCH, DELETE), execute destructive form submissions, or leak cookies/localStorage mutations back to the Primary Target on a miss.

Token & Latency Targets: Incremental diffs must reduce per-step prompt tokens by at least 50% vs. full accessibility snapshots on consecutive SPA steps; speculative hits must execute in <150 ms wall-clock time from LLM action emission to returned AffordanceDiff.

No Fake Benchmarks: All benchmark comparisons must run against real headless Chromium/Edge instances serving the bundled offline SPA benchmark suite (fixtures/spas/) and record raw per-step metrics.

Review Focus (5 High-Risk Failure Modes Pinned by Tests)

Shadow DOM & Nested Iframe Blindness: Web components (open Shadow roots) and same-origin iframes must be traversed and flattened into the affordance graph with scoped frame/shadow paths; cross-origin iframes must emit a single explicit opaque placeholder node rather than crashing traversal. (Pinned in Task 3)

React/SPA Reconciliation Ref Staleness: When an SPA re-renders and replaces DOM nodes between snapshot and click, SpecDOM must automatically rebind via 3-tier fallback (exact semantic ID -> role + normalized name + landmark -> bounding-box proximity) before returning a typed StaleRefError. (Pinned in Task 5)

Speculative Side-Effect Leakage: A speculated click on a button that triggers a POST /api/order or DELETE via fetch()/XMLHttpRequest must be intercepted by the CDP Fetch Mutation Firewall, aborted immediately inside the shadow target, marked non_speculatable, and never reach the server. (Pinned in Task 6)

Infinite MutationObserver Churn: Pages with 60fps CSS animations, live stock/crypto tickers, or blinking cursors must never hang the adaptive DOM settle detector; settle must exit deterministically at the 600 ms hard cap while ignoring attribute/text mutations on non-interactive volatile nodes. (Pinned in Task 4)

Speculative Branch Desync on LLM Miss: When the primary LLM chooses an action different from the pre-executed speculative branch, the shadow target must be aborted and recycled cleanly, leaving zero dangling CDP listeners, zero memory leaks across 50+ turns, and untouched primary page state. (Pinned in Task 7)

## Part 1: Anti-Slop Repository Charter (CLAUDE.md)

Write the following verbatim to CLAUDE.md in the repository root before writing any application code (kept under 70 lines to prevent instruction degradation):

```markdown
# CLAUDE.md — SpecDOM Engineering Law

## 1. Think Before Coding
- State non-obvious assumptions and tradeoffs in 2–3 lines before editing files.
- Prefer deterministic algorithms (hashing, graph diffs, CDP Fetch interception) over extra LLM calls.
- If a requirement is ambiguous, check `SPEC.md` and `PLAN.md` first; never invent unrequested features.

## 2. Simplicity First (Zero Speculative Bloat)
- Write the minimum TypeScript required to satisfy the current task's interface and tests.
- No abstract factory hierarchies, dependency injection containers, or config frameworks for single-use code.
- No speculative `try/catch` blocks that swallow errors silently; fail loudly with typed errors at system boundaries only.
- Self-check before committing: if 200 lines can be written cleanly in 60, rewrite it.

## 3. Surgical Changes
- Every modified line must trace directly to the active task checkbox.
- Match existing ESM import style (`.js` extensions in TS imports), strict TypeScript types (`noImplicitAny`, `exactOptionalPropertyTypes`), and naming conventions.
- Never refactor unrelated files or delete working tests during a feature task.

## 4. Goal-Driven TDD Execution
- Strict loop for every task: Write failing test -> Run `pnpm test <file>` (confirm FAIL) -> Write minimal implementation -> Run `pnpm test <file>` (confirm PASS) -> Run `pnpm typecheck` -> `git commit`.
- Never claim a task is complete without pasting/checking actual command exit codes.
- Never fake, hardcode, or extrapolate benchmark numbers.
```

## Part 2: Complete System Architecture (SPEC.md)

### 2.1 Problem & 1-Sentence Hook

Browser-use agents are slow and expensive because they re-serialize entire screenshots or verbose accessibility trees on every turn and wait serially for every page transition; SpecDOM compiles live SPAs into KV-cache-stable incremental affordance diffs and hides browser latency via Mutation-Firewalled speculative action execution over local CDP/WebView2.

### 2.2 High-Level Data Flow

```mermaid
flowchart LR
    LLM["Primary Agent / LLM"] -->|"1. Action + Thinking Stream"| Orchestrator["SpecDOM Runtime"]
    Orchestrator -->|"2. Emit Append-Only Diff"| LLM
    Orchestrator --> Primary["Primary CDP Target"]
    Orchestrator --> Drafter["2-Tier Speculative Drafter"]
    Drafter -->|"Top-k Read-Only Predictions"| Shadow["Shadow Target Pool"]
    Shadow --> Firewall["CDP Fetch Mutation Firewall"]
    Firewall -->|"GET Allowed"| Server["Web App / SPA"]
    Firewall -->|"POST/PUT/DELETE Aborted"| Blocked["Abort + Mark Non-Speculatable"]
    Primary --> Compiler["Affordance-Graph Compiler"]
    Shadow --> Compiler
    Compiler --> Diff["Incremental Diff Engine"]
    Diff --> Cache["Speculation Cache"]
    Cache -->|"Hit: <150ms Commit"| Orchestrator
```

### 2.3 Core Subsystems & Exact Contracts

#### Subsystem A: Direct CDP Transport & Windows WebView2 Bridge (src/cdp/)

Connects to any Chromium/Edge/WebView2 instance via raw WebSocket (ws://127.0.0.1:<port>/devtools/browser/...) without requiring Playwright at runtime.

Supports attaching to existing Microsoft Edge WebView2 apps launched with --remote-debugging-port=9222 (Windows-native bridge) as well as spawning isolated local Chromium/Edge instances.

Maintains a single PrimaryTarget session and a bounded ShadowPool (maxSize = 2) created via Target.createBrowserContext({ disposeOnDetach: true }) so speculative cookies, localStorage, and DOM state are completely isolated from the Primary Target.

#### Subsystem B: Semantic Affordance-Graph Compiler (src/compiler/)

Captures minimal raw browser state in parallel: Accessibility.getFullAXTree + a single injected Runtime.evaluate script that walks open Shadow DOMs and same-origin iframes to collect interactive elements, bounding rects, form values, and paint-order visibility (document.elementFromPoint center-point occlusion test).

Occlusion Pruning: Drops any element completely covered by a higher z-index modal/overlay or outside reasonable interaction bounds (width < 2 || height < 2 || opacity === 0).

Deterministic Semantic IDs (sid): Computed as sha256(role + "|" + normalizedName + "|" + landmarkPath + "|" + disambiguatorIndex).slice(0, 8). Unlike sequential integers ([1], [2]), semantic IDs remain stable when unrelated DOM siblings are inserted, maximizing diff compactness and KV-cache hits.

Output Schema (AffordanceNode):

- sid: string (8-char stable semantic ID)
- role: string (ARIA/HTML role: button, link, textbox, combobox, checkbox, tab, menuitem, iframe_opaque)
- name: string (truncated to 80 chars, whitespace-normalized)
- landmark: string (nearest semantic container: nav, main, dialog, form, header, footer)
- state: { disabled?: boolean; checked?: boolean; expanded?: boolean; selected?: boolean; value?: string }
- bbox: [number, number, number, number] ([x, y, w, h] rounded to integer px)
- risk: "read_only" | "stateful_local" | "mutating" (classified deterministically from tag/type/ARIA/text heuristics: e.g., type="submit", text matching /delete|pay|buy|confirm|submit|remove|checkout/i -> "mutating")

#### Subsystem C: Adaptive DOM Settle & KV-Cache-Stable Incremental Diff (src/diff/)

Adaptive Settle (waitForDomSettle): Installs a lightweight MutationObserver on interactive subtrees (childList, attributes filtered to aria-*, disabled, hidden, class, value). Resolves after 80 ms of quiet or at a 600 ms hard timeout—explicitly ignoring pure text churn inside aria-live="off" ticker/timer nodes.

Diff Computation (computeAffordanceDiff):

- Turn 0 (or full URL origin/pathname change): emits a full SNAPSHOT block sorted deterministically by (landmark, bbox.y, bbox.x, sid).
- Consecutive same-route turns: emits ONLY +ADD <sid> ..., ~MOD <sid> ..., -DEL <sid> lines.

KV-Cache Prefix Stability: Instead of mutating or re-rendering earlier turn messages, SpecDOM formats every turn as an append-only delta block ([TURN N | URL | STATE_HASH]\n+ADD ...\n~MOD ...\n-DEL ...), keeping the prompt prefix byte-identical across turns so frontier LLM KV caches hit on 80%+ of prompt tokens.

#### Subsystem D: Mutation-Firewalled Speculative Action Engine (src/speculator/)

Two-Tier Speculative Drafter:

- Tier 1 (Zero-Cost Deterministic Transition & Heuristic Predictor — default, 0 ms, $0): Combines (a) a local SQLite Markov transition graph ((routePattern, prevActionSig) -> nextActionSig weighted by frequency) and (b) deterministic UI flow priors (e.g., after typing into a search/filter textbox, predict clicking the adjacent search/apply button or first result link; on paginated tables, predict Next page; on tabbed dashboards, predict the next unvisited tab).
- Tier 2 (Optional Fast Local/API Drafter): Pluggable ActionDrafter interface supporting Ollama (qwen2.5:3b / llama3.2:3b) or any fast OpenAI-compatible endpoint when enabled via --drafter=llm.

CDP Fetch Mutation Firewall: Before a shadow target executes any speculated action, SpecDOM enables Fetch.enable({ patterns: [{ urlPattern: "*" }] }) on the shadow session.

- GET, HEAD, OPTIONS requests -> Fetch.continueRequest.
- POST, PUT, PATCH, DELETE requests -> immediately Fetch.failRequest({ errorReason: "BlockedByClient" }), abort the speculative branch, and add (routePattern, sid) to the local nonSpeculatable denylist.

Static pre-check: any node with risk === "mutating" is rejected before touching the shadow pool.

Speculative Sync & Commit Protocol:

Shadow tab clones the Primary Target's current URL, cookies (Network.getCookies -> Network.setCookies), and localStorage/sessionStorage snapshot, executes the predicted read-only action, runs waitForDomSettle + compileAffordanceGraph + computeAffordanceDiff, and stores the resulting SpeculationEntry in an in-memory LRU cache keyed by (primaryStateHash, actionSig).

On LLM Hit: SpecDOM immediately returns the pre-compiled AffordanceDiff to the LLM (<150 ms perceived latency) while asynchronously fast-forwarding the Primary Target to match (or swapping the shadow target into primary if it was a pure read-only navigation with identical auth state) and immediately launching the next speculative wave.

On LLM Miss: Evicts the shadow entry, resets the shadow tab to about:blank, and executes the LLM's actual action on the Primary Target with zero leaked side effects.

#### Subsystem E: 3-Tier Stale-Ref Rebinding (src/rebind/)

When executing an action on sid fails because the DOM node detached during an SPA re-render:

- Tier 1: Re-query exact sid in fresh snapshot.
- Tier 2: Match (role, normalizedName, landmark) with token Jaccard similarity >= 0.8.
- Tier 3: Match same role within <= 24 px Euclidean distance of previous bbox center.

If all tiers fail, return a structured StaleRefError containing the top 3 nearest candidate nodes so the LLM recovers in one turn.

#### Subsystem F: Offline SPA Benchmark Suite & Telemetry (fixtures/spas/, src/bench/)

Five realistic, self-contained local HTTP SPAs (no internet flakiness, 100% reproducible on any machine):

- shop-spa: Multi-facet e-commerce catalog with search, price/category filters, product detail navigation, and a mutating POST /api/checkout button (tests speculation hits on filters/nav + Mutation Firewall abort on checkout).
- ticker-dashboard: Live telemetry dashboard updating DOM text every 50 ms with tabbed views (tests adaptive DOM settle under continuous mutation churn).
- shadow-settings: Web Components settings portal with nested open Shadow DOMs and an embedded iframe (tests Shadow DOM + iframe compiler).
- data-grid: 200-row paginated/sortable table with React-like full-tbody re-renders on sort (tests KV-cache diff savings + stale-ref rebinding).
- modal-wizard: Multi-step form with z-index overlay modals covering background buttons (tests paint-order occlusion pruning).

Baseline Comparator: Runs the exact same tasks using (1) BaselineFullA11y (naive full accessibility tree every step, serial execution) vs. (2) SpecDOMDiffOnly (incremental diff, no speculation) vs. (3) SpecDOMFull (incremental diff + speculative execution).

Outputs: Local SQLite DB (./data/specdom.db), raw JSONL (./data/bench_runs.jsonl), and an auto-generated Markdown report (./data/bench_report.md).

## Part 3: Repository File Map

| Path | Responsibility |
| --- | --- |
| CLAUDE.md | Anti-slop behavioral charter (<70 lines) |
| package.json / tsconfig.json / vitest.config.ts | Node 22 ESM, strict TS, Vitest config |
| src/types.ts | Shared types: AffordanceNode, AffordanceGraph, AffordanceDiff, AgentAction, SpeculationEntry, BenchMetrics |
| src/cdp/client.ts | Minimal raw WebSocket CDP client (send, on, off, session multiplexing) |
| src/cdp/launcher.ts | Local Chromium/Edge launcher + Windows Edge WebView2 --remote-debugging-port attacher |
| src/cdp/shadow-pool.ts | Isolated BrowserContext shadow tab pool + state hydration (cookies, localStorage, URL) |
| src/compiler/extract-script.ts | Browser-injected JS walker (Shadow DOM, same-origin iframes, elementFromPoint occlusion, bounding boxes) |
| src/compiler/affordance.ts | Merges AXTree + DOM walker into sorted AffordanceGraph with deterministic sid & risk classification |
| src/diff/settle.ts | Adaptive MutationObserver DOM settle (80ms quiet / 600ms cap / volatile ticker filter) |
| src/diff/differ.ts | Computes +ADD / ~MOD / -DEL diffs + append-only KV-cache-stable prompt serializer |
| src/rebind/rebinder.ts | 3-tier stale-ref resolver + CDP action executor (click, type, select, navigate, scroll) |
| src/speculator/firewall.ts | CDP Fetch Mutation Firewall (blocks POST/PUT/PATCH/DELETE, maintains nonSpeculatable denylist) |
| src/speculator/drafter.ts | Tier-1 deterministic Markov + UI-flow predictor & Tier-2 pluggable LLM ActionDrafter interface |
| src/speculator/engine.ts | Speculative pre-execution orchestrator, LRU SpeculationCache, hit/miss commit & eviction |
| src/runtime.ts | Top-level SpecDOMRuntime combining Primary Target, Compiler, Differ, Rebinder, and Speculator |
| src/mcp/server.ts | Stdio MCP server exposing specdom_observe, specdom_act, specdom_stats, specdom_reset |
| src/cli/index.ts | CLI (specdom serve, specdom bench, specdom attach --port 9222) |
| fixtures/spas/server.ts | Zero-dependency node:http server hosting all 5 benchmark SPAs + mutating API spy endpoints |
| src/bench/runner.ts | 3-way benchmark harness (BaselineFullA11y vs SpecDOMDiffOnly vs SpecDOMFull) + SQLite/JSONL/MD export |

## Part 4: Bite-Sized TDD Implementation Plan

### Task 1: Project Scaffolding, Strict Types & Local SPA Test Server

Files:

Create: CLAUDE.md, package.json, tsconfig.json, vitest.config.ts, src/types.ts, fixtures/spas/server.ts

Test: tests/fixtures-server.test.ts

Interfaces:

Produces:

- src/types.ts: AffordanceNode, AffordanceGraph, AffordanceDiff, DiffOp, AgentAction, ActionResult, SpeculationEntry, SpeculationStats
- fixtures/spas/server.ts: startFixtureServer(port?: number): Promise<{ baseUrl: string; getMutationHits(): Array<{ method: string; path: string }>; resetMutationHits(): void; close(): Promise<void> }>

- [ ] Step 1: Write the failing test (tests/fixtures-server.test.ts)

```ts
import { describe, it, expect, afterEach } from "vitest";
import { startFixtureServer } from "../fixtures/spas/server.js";

describe("Fixture SPA Server", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { if (close) await close(); });

  it("serves all 5 SPAs and records mutating API calls", async () => {
    const srv = await startFixtureServer(0);
    close = srv.close;
    for (const path of ["/shop", "/ticker", "/shadow", "/grid", "/modal"]) {
      const res = await fetch(`${srv.baseUrl}${path}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<!DOCTYPE html>");
    }
    const post = await fetch(`${srv.baseUrl}/api/checkout`, { method: "POST" });
    expect(post.status).toBe(200);
    expect(srv.getMutationHits()).toEqual([{ method: "POST", path: "/api/checkout" }]);
  });
});
```

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/fixtures-server.test.ts
Expected: FAIL (module not found)

- [ ] Step 3: Create CLAUDE.md, config files, src/types.ts, and fixtures/spas/server.ts
Implement the 5 self-contained HTML/JS SPAs directly inside fixtures/spas/server.ts (or companion .html files loaded via fs.readFileSync) with real interactive controls, 50ms ticker interval on /ticker, open Shadow DOM + iframe on /shadow, 200-row sortable/paginated table on /grid, z-index modal covering background buttons on /modal, and POST /api/checkout spy endpoint on /shop.

- [ ] Step 4: Run test and typecheck
Run: pnpm test tests/fixtures-server.test.ts && pnpm typecheck
Expected: PASS

- [ ] Step 5: Commit

```bash
git add CLAUDE.md package.json tsconfig.json vitest.config.ts src/types.ts fixtures/ tests/fixtures-server.test.ts
git commit -m "chore: scaffold SpecDOM workspace, core types, and 5 offline SPA fixtures"
```

### Task 2: Raw CDP WebSocket Client & Chromium/WebView2 Launcher

Files:

Create: src/cdp/client.ts, src/cdp/launcher.ts

Test: tests/cdp-client.test.ts

Interfaces:

Produces:

- CDPClient: connect(wsUrl: string): Promise<CDPClient>, send<T>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>, on(event: string, handler: (params: any, sessionId?: string) => void): void, off(...), close(): Promise<void>
- launchOrAttachBrowser(opts: { attachPort?: number; headless?: boolean }): Promise<{ client: CDPClient; primarySessionId: string; targetId: string; close(): Promise<void> }>

- [ ] Step 1: Write the failing test (tests/cdp-client.test.ts)
Test launching local headless Chromium, navigating to baseUrl/shop via Page.navigate, evaluating document.title via Runtime.evaluate, and verifying attachPort discovers /json/version on an existing debugging port (simulating Edge WebView2 attachment).

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/cdp-client.test.ts
Expected: FAIL

- [ ] Step 3: Implement src/cdp/client.ts and src/cdp/launcher.ts
Use ws with monotonically increasing integer request IDs, promise map with configurable timeout (10_000 ms), and sessionId routing for flattened CDP sessions (Target.attachToTarget({ flatten: true })). For launching, resolve playwright-core's bundled Chromium executable path or system Edge/Chrome binary on Windows/Linux.

- [ ] Step 4: Run test and typecheck
Run: pnpm test tests/cdp-client.test.ts && pnpm typecheck
Expected: PASS

- [ ] Step 5: Commit

```bash
git add src/cdp/client.ts src/cdp/launcher.ts tests/cdp-client.test.ts
git commit -m "feat(cdp): add raw WebSocket CDP client and Chromium/WebView2 launcher"
```

### Task 3: Semantic Affordance-Graph Compiler (Shadow DOM, Iframes & Occlusion Pruning)

Files:

Create: src/compiler/extract-script.ts, src/compiler/affordance.ts

Test: tests/compiler.test.ts

Interfaces:

Consumes: CDPClient

Produces:

- compileAffordanceGraph(client: CDPClient, sessionId: string): Promise<AffordanceGraph>
- computeSemanticId(role: string, name: string, landmark: string, ordinal: number): string
- classifyActionRisk(node: Pick<AffordanceNode, "role" | "name" | "tagName" | "inputType">): "read_only" | "stateful_local" | "mutating"

- [ ] Step 1: Write the failing tests (tests/compiler.test.ts)
Include three concrete assertions pinning Review Focus #1 and occlusion pruning:

On /shadow: extracts buttons inside nested open Shadow DOMs and same-origin iframes with valid sids, and represents a cross-origin iframe as a single role: "iframe_opaque" node without throwing.

On /modal: when the modal is open, background buttons occluded by the z-index overlay are pruned (nodes.find(n => n.name === "Background Action") is undefined), while modal buttons are present.

On /shop: "Checkout" / type="submit" is classified risk: "mutating", while "Filter: Electronics" and pagination links are classified risk: "read_only".

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/compiler.test.ts
Expected: FAIL

- [ ] Step 3: Implement src/compiler/extract-script.ts and src/compiler/affordance.ts
Run Accessibility.getFullAXTree and Runtime.evaluate(EXTRACT_SCRIPT, { returnByValue: true }) in parallel. Use document.elementFromPoint(cx, cy) (checking Shadow root's shadowRoot.elementFromPoint recursively when inside a Shadow DOM) for occlusion pruning. Sort output deterministically by (landmark, bbox[1], bbox[0], sid) and compute stateHash = sha256(canonicalJson).

- [ ] Step 4: Run test and typecheck
Run: pnpm test tests/compiler.test.ts && pnpm typecheck
Expected: PASS

- [ ] Step 5: Commit

```bash
git add src/compiler/ tests/compiler.test.ts
git commit -m "feat(compiler): add Shadow DOM, iframe, and paint-order occluded affordance compiler"
```

### Task 4: Adaptive DOM Settle & KV-Cache-Stable Incremental Diff Engine

Files:

Create: src/diff/settle.ts, src/diff/differ.ts

Test: tests/diff.test.ts

Interfaces:

Consumes: CDPClient, AffordanceGraph

Produces:

- waitForDomSettle(client: CDPClient, sessionId: string, opts?: { quietMs?: number; maxWaitMs?: number }): Promise<{ settledMs: number; timedOut: boolean }>
- computeAffordanceDiff(prev: AffordanceGraph | null, next: AffordanceGraph): AffordanceDiff
- serializeDiffForPrompt(diff: AffordanceDiff, turnIndex: number): string

- [ ] Step 1: Write the failing tests (tests/diff.test.ts)
Include assertions pinning Review Focus #4 and KV-cache prefix stability:

- On /ticker (50ms live price updates): waitForDomSettle(client, sessionId, { quietMs: 80, maxWaitMs: 600 }) resolves in <= 700 ms without hanging.
- Applying a filter on /shop produces an incremental AffordanceDiff whose serialized token count (text.length / 4) is at least 50% smaller than Turn 0's full snapshot.
- Appending Turn 1's serialized diff to Turn 0's prompt preserves the exact byte prefix of Turn 0 (turn1Prompt.startsWith(turn0Prompt) === true).

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/diff.test.ts
Expected: FAIL

- [ ] Step 3: Implement src/diff/settle.ts and src/diff/differ.ts
Map prev.nodes and next.nodes by sid; emit ADD for new sid, DEL for removed sid, and MOD only when name, state, or risk changed (ignoring sub-4px layout jitter in bbox so minor scroll/font shifts don't bloat diffs).

- [ ] Step 4: Run test and typecheck
Run: pnpm test tests/diff.test.ts && pnpm typecheck
Expected: PASS

- [ ] Step 5: Commit

```bash
git add src/diff/ tests/diff.test.ts
git commit -m "feat(diff): add bounded MutationObserver settle and KV-cache-stable incremental differ"
```

### Task 5: 3-Tier Stale-Ref Rebinder & Action Executor

Files:

Create: src/rebind/rebinder.ts

Test: tests/rebinder.test.ts

Interfaces:

Consumes: CDPClient, compileAffordanceGraph, waitForDomSettle

Produces:

- executeAction(client: CDPClient, sessionId: string, action: AgentAction, lastGraph: AffordanceGraph): Promise<ActionResult>
- StaleRefError (typed error carrying candidates: AffordanceNode[])

- [ ] Step 1: Write the failing tests (tests/rebinder.test.ts)
Pin Review Focus #2:

- On /grid, capture lastGraph, trigger a table sort that replaces <tbody> DOM nodes and shifts minor label text, then call executeAction with the old sid -> verify Tier-2/Tier-3 rebinding succeeds (result.reboundTier is 2 or 3) and clicks the intended control.
- When a target button is completely removed from the DOM, executeAction throws StaleRefError with up to 3 nearest candidate nodes instead of hanging or clicking (0, 0).

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/rebinder.test.ts
Expected: FAIL

- [ ] Step 3: Implement src/rebind/rebinder.ts
Dispatch real CDP input events (Input.dispatchMouseEvent at resolved bounding-box center, Input.insertText for type, Page.navigate for navigate), always running waitForDomSettle afterward.

- [ ] Step 4: Run test and typecheck
Run: pnpm test tests/rebinder.test.ts && pnpm typecheck
Expected: PASS

- [ ] Step 5: Commit

```bash
git add src/rebind/ tests/rebinder.test.ts
git commit -m "feat(rebind): add 3-tier stale-ref rebinding and CDP action executor"
```

### Task 6: Isolated Shadow Pool & CDP Fetch Mutation Firewall

Files:

Create: src/cdp/shadow-pool.ts, src/speculator/firewall.ts

Test: tests/firewall.test.ts

Interfaces:

Consumes: CDPClient

Produces:

- ShadowPool: acquire(primarySessionId: string): Promise<ShadowTab>, release(tab: ShadowTab): Promise<void>, disposeAll(): Promise<void>
- MutationFirewall: attach(client: CDPClient, sessionId: string, onBlocked: (method: string, url: string) => void): Promise<void>, detach(client: CDPClient, sessionId: string): Promise<void>

- [ ] Step 1: Write the failing test (tests/firewall.test.ts)
Pin Review Focus #3:

Acquire a ShadowTab hydrated from /shop, attach MutationFirewall, and click the Checkout button (which triggers fetch("/api/checkout", { method: "POST" })).

Assert onBlocked was called with ("POST", expect.stringContaining("/api/checkout")) AND srv.getMutationHits() is [] (strict zero-leak proof).

Assert GET requests (e.g., filtering products) succeed normally inside the shadow tab.

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/firewall.test.ts
Expected: FAIL

- [ ] Step 3: Implement src/cdp/shadow-pool.ts and src/speculator/firewall.ts
Create each shadow tab in an isolated BrowserContext (Target.createBrowserContext), copy cookies + localStorage from Primary, enable Fetch.enable({ patterns: [{ urlPattern: "*" }] }), and on Fetch.requestPaused call Fetch.continueRequest ONLY for GET | HEAD | OPTIONS, calling Fetch.failRequest({ requestId, errorReason: "BlockedByClient" }) for all other methods.

- [ ] Step 4: Run test and typecheck
Run: pnpm test tests/firewall.test.ts && pnpm typecheck
Expected: PASS

- [ ] Step 5: Commit

```bash
git add src/cdp/shadow-pool.ts src/speculator/firewall.ts tests/firewall.test.ts
git commit -m "feat(speculator): add isolated shadow target pool and CDP Fetch mutation firewall"
```

### Task 7: Two-Tier Speculative Drafter & Speculative Execution Engine

Files:

Create: src/speculator/drafter.ts, src/speculator/engine.ts

Test: tests/speculator-engine.test.ts

Interfaces:

Consumes: ShadowPool, MutationFirewall, compileAffordanceGraph, computeAffordanceDiff, executeAction

Produces:

- ActionDrafter: predict(graph: AffordanceGraph, history: AgentAction[], maxK: number): Promise<AgentAction[]>
- DeterministicDrafter (implements ActionDrafter, backed by SQLite transition table + UI flow heuristics)
- SpeculationEngine: prefetch(primarySessionId: string, graph: AffordanceGraph, history: AgentAction[]): void, tryConsume(stateHash: string, action: AgentAction): Promise<SpeculationEntry | null>, abortAll(): Promise<void>, getStats(): SpeculationStats

- [ ] Step 1: Write the failing tests (tests/speculator-engine.test.ts)
Pin Review Focus #5 and hit latency:

- Speculative Hit: On /shop, after typing into search, trigger engine.prefetch(...), wait for shadow completion, then call engine.tryConsume(graph.stateHash, predictedClickAction) -> returns a valid SpeculationEntry in <50 ms with pre-compiled AffordanceDiff, incrementing stats.hits.
- Speculative Miss & Zero Leak: Call engine.tryConsume(graph.stateHash, differentAction) -> returns null, increments stats.misses, aborts/recycles shadow tabs, and running 20 consecutive miss cycles leaves activeShadowTabs === 0 and zero leaked event listeners.
- Mutating Action Refusal: DeterministicDrafter and SpeculationEngine never speculate on any node with risk === "mutating" or present in the nonSpeculatable denylist.

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/speculator-engine.test.ts
Expected: FAIL

- [ ] Step 3: Implement src/speculator/drafter.ts and src/speculator/engine.ts
Use AbortController per speculative wave so a new turn immediately cancels in-flight shadow work. Store completed entries in an LRU map (maxEntries = 16) keyed by ${stateHash}:${canonicalActionSig(action)}.

- [ ] Step 4: Run test and typecheck
Run: pnpm test tests/speculator-engine.test.ts && pnpm typecheck
Expected: PASS

- [ ] Step 5: Commit

```bash
git add src/speculator/drafter.ts src/speculator/engine.ts tests/speculator-engine.test.ts
git commit -m "feat(speculator): add two-tier drafter and abort-safe speculative execution engine"
```

### Task 8: Unified SpecDOMRuntime, CLI & Stdio MCP Server

Files:

Create: src/runtime.ts, src/mcp/server.ts, src/cli/index.ts

Test: tests/runtime-mcp.test.ts

Interfaces:

Consumes: launchOrAttachBrowser, compileAffordanceGraph, computeAffordanceDiff, executeAction, SpeculationEngine

Produces:

- SpecDOMRuntime: start(), observe(), act(action: AgentAction), getStats(), close()
- MCP tools: specdom_observe, specdom_act, specdom_stats, specdom_reset

- [ ] Step 1: Write the failing test (tests/runtime-mcp.test.ts)
Run a full 4-step end-to-end journey on /shop through SpecDOMRuntime (navigate -> filter -> click product -> attempt checkout), verifying: (a) incremental diffing activates on steps 2–4, (b) at least 1 speculative hit occurs on the read-only filter/product flow, (c) checkout executes ONLY on the Primary Target after explicit act(), and (d) MCP server responds validly to JSON-RPC tools/list and tools/call.

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/runtime-mcp.test.ts
Expected: FAIL

- [ ] Step 3: Implement src/runtime.ts, src/mcp/server.ts, and src/cli/index.ts
On a speculative hit inside runtime.act(), return the pre-compiled AffordanceDiff immediately and fast-forward the Primary Target in the background (awaiting sync before any subsequent mutating action so state is strictly linearized).

- [ ] Step 4: Run test and typecheck
Run: pnpm test tests/runtime-mcp.test.ts && pnpm typecheck
Expected: PASS

- [ ] Step 5: Commit

```bash
git add src/runtime.ts src/mcp/ src/cli/ tests/runtime-mcp.test.ts
git commit -m "feat(runtime): integrate SpecDOMRuntime, CLI, and stdio MCP server"
```

### Task 9: 3-Way Local Benchmark Harness & DATA.md Reproducibility Substrate

Files:

Create: src/bench/runner.ts, DATA.md, README.md

Test: tests/bench-runner.test.ts

Interfaces:

Consumes: SpecDOMRuntime, startFixtureServer

Produces:

- runBenchmarkSuite(opts: { outputDir: string; simulatedThinkMs: number }): Promise<BenchSummary>

Outputs: data/specdom.db, data/bench_runs.jsonl, data/bench_report.md

- [ ] Step 1: Write the failing test (tests/bench-runner.test.ts)
Run runBenchmarkSuite({ outputDir: tmpDir, simulatedThinkMs: 400 }) across all 5 SPAs comparing BaselineFullA11y vs. SpecDOMDiffOnly vs. SpecDOMFull. Assert:

- All 3 modes achieve 100% task completion on the deterministic offline suite.
- SpecDOMFull reduces mean prompt tokens/step by >= 50% vs. BaselineFullA11y.
- SpecDOMFull achieves 0 leaked mutations on POST /api/checkout during speculation and measurably lower p50 action latency than SpecDOMDiffOnly when simulatedThinkMs = 400.
- bench_runs.jsonl, specdom.db, and bench_report.md are generated with valid schemas.

- [ ] Step 2: Run test to verify it fails
Run: pnpm test tests/bench-runner.test.ts
Expected: FAIL

- [ ] Step 3: Implement src/bench/runner.ts, DATA.md, and README.md
Document every column in bench_runs.jsonl and specdom.db inside DATA.md with a copy-paste prompt for other AI agents. Populate README.md with the real measured benchmark table produced by running pnpm bench.

- [ ] Step 4: Run full test suite, typecheck, and live benchmark
Run: pnpm test && pnpm typecheck && pnpm bench
Expected: ALL tests PASS, zero type errors, and data/bench_report.md written with real measured numbers.

- [ ] Step 5: Commit

```bash
git add src/bench/ DATA.md README.md tests/bench-runner.test.ts
git commit -m "feat(bench): add 3-way local benchmark harness, SQLite telemetry, and DATA.md"
```

## Part 5: Benchmark Output Schema (DATA.md Contract)

Every benchmark run writes one JSON object per step to ./data/bench_runs.jsonl and mirrors it into SQLite (./data/specdom.db, table step_metrics):

| Field | Type | Description |
| --- | --- | --- |
| run_id | string | UUID for the benchmark execution |
| mode | "baseline_a11y" \| "specdom_diff" \| "specdom_full" | Runtime configuration under test |
| spa | "shop" \| "ticker" \| "shadow" \| "grid" \| "modal" | Offline SPA fixture name |
| step_idx | number | Zero-based turn index |
| prompt_tokens_est | number | Estimated tokens (Math.ceil(chars / 4)) |
| kv_prefix_preserved | boolean | True if prior turn prompt bytes were untouched |
| speculation_status | "hit" \| "miss" \| "skipped_mutating" \| "disabled" | Speculator outcome for the step |
| action_latency_ms | number | Wall-clock ms from action call to returned observation |
| leaked_mutations | number | Server-recorded non-GET hits during speculation (must be 0) |
| rebound_tier | 0 \| 1 \| 2 \| 3 | 0 = direct hit; 1-3 = stale-ref rebinding tier used |

## Part 6: Autonomous Goal-Mode Prompt for Claude Code / Codex

Copy and paste the block below directly into Claude Code or Codex inside a fresh empty directory (mkdir specdom && cd specdom && git init) to build, test, and benchmark the entire project autonomously:

```text
GOAL MODE — AUTONOMOUS BUILD: SpecDOM (Semantic DOM-Diff Compiler & Speculative Browser Action Engine)

You are building `SpecDOM` from scratch in this repository using `specdom-development-plan.md` as your authoritative architecture and TDD implementation plan.

OPERATING RULES:
1. First, read `specdom-development-plan.md` completely and create `CLAUDE.md` verbatim from Part 1 before writing any code.
2. Execute Tasks 1 through 9 strictly in order. For EVERY task:
   - Write the failing Vitest test first and run `pnpm test <file>` to confirm it fails.
   - Write the minimal, clean TypeScript implementation matching the exact `Interfaces` block.
   - Run `pnpm test <file> && pnpm typecheck` until both pass with exit code 0.
   - Create a clean atomic `git commit` after every passing task.
3. Enforce all 5 Review Focus failure modes with real headless Chromium tests (never mock CDP or fake DOMs for integration tests):
   - Open Shadow DOM + same-origin iframe traversal + cross-origin opaque placeholder.
   - 3-tier stale-ref rebinding after SPA tbody re-renders.
   - CDP Fetch Mutation Firewall blocking POST/PUT/PATCH/DELETE inside shadow tabs with verified 0 server mutation leaks.
   - Bounded adaptive MutationObserver DOM settle on a 50ms live ticker page (never hangs past 600ms).
   - Clean shadow-tab abort and recycling across 20+ consecutive speculative misses with zero leaked listeners.
4. Keep the stack strictly local-first (Node 22+, TypeScript ESM, `ws`, `@modelcontextprotocol/sdk`, `node:sqlite`, `playwright-core` only for local browser launch/baseline). Zero external SaaS, zero API keys required to run tests or benchmarks.
5. After Task 9 passes, run `pnpm test && pnpm typecheck && pnpm bench` end-to-end. Inspect the real measured numbers in `data/bench_report.md` and embed ONLY those real measured numbers into `README.md`.

STOP CONDITIONS (DO NOT STOP EARLY):
You are finished ONLY when ALL of the following are verified by live command output:
- `pnpm typecheck` exits 0 with zero errors.
- `pnpm test` exits 0 with 100% passing unit + real-browser integration tests across Tasks 1–9.
- `pnpm bench` exits 0 and confirms:
  (a) >= 50% prompt token reduction (`SpecDOMFull` vs `BaselineFullA11y`),
  (b) 0 leaked mutating HTTP requests during speculation,
  (c) measurable p50 action-latency win for `SpecDOMFull` over `SpecDOMDiffOnly`,
  (d) `data/specdom.db`, `data/bench_runs.jsonl`, `data/bench_report.md`, `DATA.md`, and `README.md` exist and are accurate.

If any test or benchmark threshold fails, diagnose the root cause, fix the code, re-run, and iterate until every stop condition passes. Begin now with Task 1.
```
