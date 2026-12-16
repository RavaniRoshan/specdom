import { compileAffordanceGraph } from "./compiler/affordance.js";
import { launchOrAttachBrowser, type BrowserHandle, type LaunchOptions } from "./cdp/launcher.js";
import { computeAffordanceDiff, serializeDiffForPrompt } from "./diff/differ.js";
import { executeAction } from "./rebind/rebinder.js";
import {
  canonicalActionSig,
  DeterministicDrafter,
  type ActionDrafter,
} from "./speculator/drafter.js";
import { SpeculationEngine } from "./speculator/engine.js";
import type {
  AffordanceDiff,
  AffordanceGraph,
  AgentAction,
  SpeculationStats,
  SpeculationStatus,
} from "./types.js";

type DrafterLike = ActionDrafter & {
  recordTransition?: (route: string, fromSig: string, toSig: string) => void;
  close?: () => void;
};

export interface SpecDOMRuntimeOptions {
  headless?: boolean;
  attachPort?: number;
  dbPath?: string;
  maxPredictions?: number;
  poolMaxSize?: number;
  maxEntries?: number;
  drafter?: DrafterLike;
}

export interface RuntimeStepResult {
  ok: boolean;
  action: AgentAction;
  graph: AffordanceGraph;
  diff: AffordanceDiff;
  prompt: string;
  turnIndex: number;
  promptTokensEst: number;
  kvPrefixPreserved: boolean;
  reboundTier: 0 | 1 | 2 | 3;
  latencyMs: number;
  settledMs: number;
  speculationStatus: SpeculationStatus;
}

export interface RuntimeObserveResult {
  graph: AffordanceGraph;
  diff: AffordanceDiff;
  prompt: string;
  turnIndex: number;
  promptTokensEst: number;
  kvPrefixPreserved: boolean;
}

export interface RuntimeStats extends SpeculationStats {
  turnIndex: number;
  lastStateHash: string | null;
  pendingSync: boolean;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export class SpecDOMRuntime {
  private readonly opts: SpecDOMRuntimeOptions;
  private browser: BrowserHandle | null = null;
  private client: BrowserHandle["client"] | null = null;
  private primarySessionId: string | null = null;
  private drafter: DrafterLike | null = null;
  private engine: SpeculationEngine | null = null;
  private started = false;
  private closed = false;

  private lastGraph: AffordanceGraph | null = null;
  private history: AgentAction[] = [];
  private turnIndex = 0;
  private promptLog = "";
  private pendingSync: Promise<void> | null = null;

  constructor(opts: SpecDOMRuntimeOptions = {}) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.closed) throw new Error("SpecDOMRuntime is closed");
    const launchOpts: LaunchOptions = { headless: this.opts.headless ?? true };
    if (this.opts.attachPort !== undefined) launchOpts.attachPort = this.opts.attachPort;
    const browser = await launchOrAttachBrowser(launchOpts);
    this.browser = browser;
    this.client = browser.client;
    this.primarySessionId = browser.primarySessionId;

    const drafter =
      this.opts.drafter ??
      new DeterministicDrafter({ dbPath: this.opts.dbPath ?? ":memory:" });
    this.drafter = drafter;

    const engineOpts: ConstructorParameters<typeof SpeculationEngine>[1] = { drafter };
    if (this.opts.maxPredictions !== undefined) engineOpts.maxPredictions = this.opts.maxPredictions;
    if (this.opts.poolMaxSize !== undefined) engineOpts.poolMaxSize = this.opts.poolMaxSize;
    if (this.opts.maxEntries !== undefined) engineOpts.maxEntries = this.opts.maxEntries;
    this.engine = new SpeculationEngine(browser.client, engineOpts);
    this.started = true;
  }

  async observe(): Promise<RuntimeObserveResult> {
    this.ensureStarted();
    await this.awaitPendingSync();
    const client = this.requireClient();
    const sessionId = this.requireSessionId();
    const graph = await compileAffordanceGraph(client, sessionId);
    const rawDiff = computeAffordanceDiff(this.lastGraph, graph);
    const turnIndex = this.turnIndex;
    const diff: AffordanceDiff = { ...rawDiff, turnIndex };
    const prompt = serializeDiffForPrompt(diff, turnIndex);
    const promptLogUpdate = this.appendPrompt(prompt);
    this.lastGraph = graph;
    const result: RuntimeObserveResult = {
      graph,
      diff,
      prompt,
      turnIndex,
      promptTokensEst: estimateTokens(prompt),
      kvPrefixPreserved: promptLogUpdate.kvPrefixPreserved,
    };
    this.triggerPrefetch(graph, this.history.slice());
    return result;
  }

  async act(action: AgentAction): Promise<RuntimeStepResult> {
    this.ensureStarted();
    const startedAt = Date.now();
    await this.awaitPendingSync();
    const client = this.requireClient();
    const sessionId = this.requireSessionId();
    const engine = this.requireEngine();
    const prevGraph = this.lastGraph;
    const previousHistorySig =
      this.history.length > 0 ? canonicalActionSig(this.history[this.history.length - 1]!) : "*";

    let graph: AffordanceGraph;
    let diff: AffordanceDiff;
    let reboundTier: 0 | 1 | 2 | 3 = 0;
    let settledMs = 0;
    let latencyMs = 0;
    let speculationStatus: SpeculationStatus = "disabled";
    let hitFastForward: { prevGraph: AffordanceGraph; graph: AffordanceGraph; stateHash: string } | null =
      null;

    const isTargeted = action.type === "click" || action.type === "type" || action.type === "select";
    const targetNode =
      isTargeted && prevGraph
        ? prevGraph.nodes.find((n) => n.sid === action.sid)
        : undefined;
    const isMutating = targetNode?.risk === "mutating";
    const denylisted =
      isTargeted && prevGraph !== null
        ? engine.isDenylisted(prevGraph.route, action.sid)
        : false;

    if (isMutating || denylisted) {
      speculationStatus = "skipped_mutating";
      await engine.abortAll();
      const result = await executeAction(client, sessionId, action, prevGraph);
      graph = result.graph;
      diff = result.diff;
      reboundTier = result.reboundTier;
      settledMs = result.settledMs;
      latencyMs = Date.now() - startedAt;
    } else if (isTargeted && prevGraph !== null) {
      const cached = await engine.tryConsume(prevGraph.stateHash, action);
      if (cached) {
        speculationStatus = "hit";
        graph = cached.graph;
        diff = cached.diff;
        latencyMs = Date.now() - startedAt;
        settledMs = 0;
        reboundTier = 0;
        hitFastForward = { prevGraph, graph: cached.graph, stateHash: cached.stateHash };
      } else {
        speculationStatus = "miss";
        const result = await executeAction(client, sessionId, action, prevGraph);
        graph = result.graph;
        diff = result.diff;
        reboundTier = result.reboundTier;
        settledMs = result.settledMs;
        latencyMs = Date.now() - startedAt;
      }
    } else {
      if (action.type === "navigate") {
        await engine.abortAll();
      }
      const result = await executeAction(client, sessionId, action, prevGraph);
      graph = result.graph;
      diff = result.diff;
      reboundTier = result.reboundTier;
      settledMs = result.settledMs;
      latencyMs = Date.now() - startedAt;
    }

    const turnIndex = this.turnIndex;
    const diffWithTurn: AffordanceDiff = { ...diff, turnIndex };
    const prompt = serializeDiffForPrompt(diffWithTurn, turnIndex);
    const promptLogUpdate = this.appendPrompt(prompt);
    this.lastGraph = graph;
    if (isTargeted) {
      this.recordTransition(prevGraph, previousHistorySig, action);
    }
    this.history.push(action);

    const stepResult: RuntimeStepResult = {
      ok: true,
      action,
      graph,
      diff: diffWithTurn,
      prompt,
      turnIndex,
      promptTokensEst: estimateTokens(prompt),
      kvPrefixPreserved: promptLogUpdate.kvPrefixPreserved,
      reboundTier,
      latencyMs,
      settledMs,
      speculationStatus,
    };

    if (hitFastForward) {
      // Fast-forward the primary target in the background after returning the cached diff.
      // Prefetch is triggered from the fast-forward completion callback.
      this.scheduleFastForward(action, hitFastForward.prevGraph, hitFastForward.graph, hitFastForward.stateHash);
    } else if (speculationStatus !== "skipped_mutating") {
      this.triggerPrefetch(graph, this.history.slice());
    }

    return stepResult;
  }

  getStats(): RuntimeStats {
    const engineStats = this.engine?.getStats() ?? {
      hits: 0,
      misses: 0,
      speculativeRuns: 0,
      aborts: 0,
      blockedMutations: 0,
      cacheEntries: 0,
      activeShadowTabs: 0,
      listenerCount: 0,
      denylistSize: 0,
    };
    return {
      ...engineStats,
      turnIndex: this.turnIndex,
      lastStateHash: this.lastGraph ? this.lastGraph.stateHash : null,
      pendingSync: this.pendingSync !== null,
    };
  }

  async waitForSpeculation(): Promise<void> {
    // Wait for any primary fast-forward, then drain speculative waves it spawned.
    for (let guard = 0; guard < 20; guard++) {
      const pending = this.pendingSync;
      if (pending) {
        await pending.catch(() => {});
      }
      if (this.engine) {
        await this.engine.waitForIdle();
      }
      if (this.pendingSync === null) break;
    }
  }

  async reset(): Promise<{ ok: true; stats: RuntimeStats }> {
    this.ensureStarted();
    if (this.engine) {
      await this.engine.abortAll();
    }
    await this.awaitPendingSync();
    this.lastGraph = null;
    this.history = [];
    this.turnIndex = 0;
    this.promptLog = "";
    return { ok: true, stats: this.getStats() };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.awaitPendingSync();
    } catch {
      // Ignore pending sync failures during shutdown.
    }
    if (this.engine) {
      await this.engine.abortAll().catch(() => {});
    }
    if (this.drafter && typeof this.drafter.close === "function") {
      try {
        this.drafter.close();
      } catch {
        // Ignore drafter close errors.
      }
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
    }
    this.engine = null;
    this.drafter = null;
    this.browser = null;
    this.client = null;
    this.primarySessionId = null;
    this.started = false;
  }

  private scheduleFastForward(
    action: AgentAction,
    prevGraph: AffordanceGraph,
    graph: AffordanceGraph,
    stateHash: string,
  ): void {
    const client = this.requireClient();
    const sessionId = this.requireSessionId();
    const prefetchHistory = this.history.slice();
    const targetGraph = graph;
    let syncResolve: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      syncResolve = resolve;
    });
    void (async () => {
      try {
        await executeAction(client, sessionId, action, prevGraph);
      } catch {
        // Fast-forward failures will surface as a miss on the next observation.
      } finally {
        void stateHash;
        if (this.pendingSync === promise && this.lastGraph === targetGraph) {
          this.pendingSync = null;
        }
        if (!this.closed && this.lastGraph === targetGraph && this.started) {
          this.triggerPrefetch(targetGraph, prefetchHistory);
        }
        syncResolve();
      }
    })();
    this.pendingSync = promise;
  }

  private triggerPrefetch(graph: AffordanceGraph, history: AgentAction[]): void {
    if (!this.started || this.closed || !this.engine) return;
    if (!this.primarySessionId) return;
    if (graph.nodes.length === 0) return;
    this.engine.prefetch(this.primarySessionId, graph, history);
  }

  private recordTransition(
    prevGraph: AffordanceGraph | null,
    fromSig: string,
    action: AgentAction,
  ): void {
    if (!prevGraph || !this.drafter) return;
    if (typeof this.drafter.recordTransition !== "function") return;
    try {
      this.drafter.recordTransition(prevGraph.route, fromSig, canonicalActionSig(action));
    } catch {
      // Persistence of transition stats is best-effort.
    }
  }

  private appendPrompt(prompt: string): { kvPrefixPreserved: boolean } {
    const previous = this.promptLog;
    this.promptLog = previous === "" ? prompt : `${previous}\n${prompt}`;
    const kvPrefixPreserved = this.promptLog.startsWith(previous);
    this.turnIndex++;
    return { kvPrefixPreserved };
  }

  private async awaitPendingSync(): Promise<void> {
    const pending = this.pendingSync;
    if (pending) {
      await pending.catch(() => {});
    }
  }

  private ensureStarted(): void {
    if (!this.started || this.closed) {
      throw new Error("SpecDOMRuntime is not started");
    }
  }

  private requireClient(): BrowserHandle["client"] {
    if (!this.client) throw new Error("SpecDOMRuntime has no CDP client");
    return this.client;
  }

  private requireSessionId(): string {
    if (!this.primarySessionId) throw new Error("SpecDOMRuntime has no primary session");
    return this.primarySessionId;
  }

  private requireEngine(): SpeculationEngine {
    if (!this.engine) throw new Error("SpecDOMRuntime has no speculation engine");
    return this.engine;
  }
}
