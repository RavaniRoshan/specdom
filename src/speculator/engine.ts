import type { CDPClient } from "../cdp/client.js";
import { ShadowPool, type ShadowTab } from "../cdp/shadow-pool.js";
import { executeAction } from "../rebind/rebinder.js";
import type {
  AffordanceGraph,
  AgentAction,
  SpeculationEntry,
  SpeculationStats,
} from "../types.js";
import { canonicalActionSig, type ActionDrafter } from "./drafter.js";
import { MutationFirewall } from "./firewall.js";

export interface SpeculationEngineOptions {
  drafter: ActionDrafter;
  maxPredictions?: number;
  poolMaxSize?: number;
  maxEntries?: number;
}

interface Wave {
  controller: AbortController;
  done: boolean;
}

export class SpeculationEngine {
  private readonly client: CDPClient;
  private readonly drafter: ActionDrafter;
  private readonly maxPredictions: number;
  private readonly maxEntries: number;
  private readonly pool: ShadowPool;
  private readonly firewall = new MutationFirewall();
  private readonly cache = new Map<string, SpeculationEntry>();
  private readonly denylist = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private currentWave: Wave | null = null;

  private hits = 0;
  private misses = 0;
  private speculativeRuns = 0;
  private aborts = 0;
  private blockedMutations = 0;

  constructor(client: CDPClient, opts: SpeculationEngineOptions) {
    this.client = client;
    this.drafter = opts.drafter;
    this.maxPredictions = Math.max(1, opts.maxPredictions ?? 3);
    this.maxEntries = Math.max(1, opts.maxEntries ?? 16);
    this.pool = new ShadowPool(client, { maxSize: opts.poolMaxSize ?? 2 });
  }

  prefetch(primarySessionId: string, graph: AffordanceGraph, history: AgentAction[]): void {
    if (this.currentWave && !this.currentWave.done) {
      this.currentWave.controller.abort();
      this.aborts++;
    }
    const controller = new AbortController();
    const wave: Wave = { controller, done: false };
    this.currentWave = wave;

    const run = this.runWave(primarySessionId, graph, history, controller.signal)
      .catch(() => {
        // Speculation is best-effort and must never disturb the primary session.
      })
      .finally(() => {
        wave.done = true;
        this.inFlight.delete(run);
      });
    this.inFlight.add(run);
  }

  async waitForIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight));
    }
  }

  async tryConsume(stateHash: string, action: AgentAction): Promise<SpeculationEntry | null> {
    const key = this.cacheKey(stateHash, action);
    const entry = this.cache.get(key);
    if (entry) {
      // LRU-touch then consume: cached branches are single-use.
      this.cache.delete(key);
      this.hits++;
      return entry;
    }
    this.misses++;
    this.abortCurrentWave();
    this.cache.clear();
    // Do not block the primary action on aborted speculative cleanup: the
    // signal prevents aborted branches from committing cache entries, and
    // cleanup releases their shadow tabs/listeners in the background.
    return null;
  }

  markNonSpeculatable(routePattern: string, sid: string): void {
    this.denylist.add(`${routePattern}|${sid}`);
  }

  isDenylisted(routePattern: string, sid: string): boolean {
    return this.denylist.has(`${routePattern}|${sid}`);
  }

  getStats(): SpeculationStats {
    return {
      hits: this.hits,
      misses: this.misses,
      speculativeRuns: this.speculativeRuns,
      aborts: this.aborts,
      blockedMutations: this.blockedMutations,
      cacheEntries: this.cache.size,
      activeShadowTabs: this.pool.activeCount,
      listenerCount: this.firewall.listenerCount(),
      denylistSize: this.denylist.size,
    };
  }

  async abortAll(): Promise<void> {
    this.abortCurrentWave();
    await this.waitForIdle();
    this.cache.clear();
    await this.pool.disposeAll();
    await this.waitForIdle();
  }

  private abortCurrentWave(): void {
    if (this.currentWave && !this.currentWave.done) {
      this.currentWave.controller.abort();
      this.aborts++;
    }
  }

  private cacheKey(stateHash: string, action: AgentAction): string {
    return `${stateHash}:${canonicalActionSig(action)}`;
  }

  private remember(key: string, entry: SpeculationEntry): void {
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private async runWave(
    primarySessionId: string,
    graph: AffordanceGraph,
    history: AgentAction[],
    signal: AbortSignal,
  ): Promise<void> {
    let predictions: AgentAction[];
    try {
      predictions = await this.drafter.predict(graph, history, this.maxPredictions);
    } catch {
      return;
    }
    if (signal.aborted) return;
    if (predictions.length === 0) return;
    this.speculativeRuns++;

    for (const action of predictions.slice(0, this.maxPredictions)) {
      if (signal.aborted) return;
      const sid = "sid" in action ? action.sid : null;
      if (sid !== null) {
        const node = graph.nodes.find((n) => n.sid === sid);
        if (!node) continue;
        if (node.risk === "mutating") continue;
        if (this.denylist.has(`${graph.route}|${sid}`)) continue;
      }

      const key = this.cacheKey(graph.stateHash, action);
      if (this.cache.has(key)) continue;

      let tab: ShadowTab;
      try {
        tab = await this.pool.acquire(primarySessionId);
      } catch {
        continue;
      }
      if (signal.aborted) {
        await this.pool.release(tab).catch(() => {});
        return;
      }

      let blocked = false;
      let attached = false;
      try {
        await this.firewall.attach(this.client, tab.sessionId, (method, url) => {
          blocked = true;
          this.blockedMutations++;
          if (sid !== null) {
            this.markNonSpeculatable(graph.route, sid);
          }
          void method;
          void url;
        });
        attached = true;

        let onAbort: (() => void) | null = null;
        const abortPromise = new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          if (signal.aborted) resolve(null);
          else signal.addEventListener("abort", onAbort, { once: true });
        });
        let result: Awaited<ReturnType<typeof executeAction>> | null;
        try {
          result = await Promise.race([
            executeAction(this.client, tab.sessionId, action, graph, {
              quietMs: 25,
              maxWaitMs: 300,
            }),
            abortPromise,
          ]);
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
        if (signal.aborted || result === null) continue;

        // Give async Fetch.failRequest callbacks a beat to report blocked mutations.
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (signal.aborted || blocked) continue;

        const entry: SpeculationEntry = {
          stateHash: graph.stateHash,
          actionSig: canonicalActionSig(action),
          action,
          diff: result.diff,
          graph: result.graph,
          createdAt: Date.now(),
          latencyMs: result.latencyMs,
        };
        this.remember(key, entry);
      } catch {
        // A failed speculative branch is simply discarded.
      } finally {
        if (attached) {
          await this.firewall.detach(this.client, tab.sessionId).catch(() => {});
        }
        await this.pool.release(tab).catch(() => {});
      }
    }
  }
}
