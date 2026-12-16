export type Risk = "read_only" | "stateful_local" | "mutating";

export interface NodeState {
  disabled?: boolean;
  checked?: boolean;
  expanded?: boolean;
  selected?: boolean;
  value?: string;
}

export interface AffordanceNode {
  sid: string;
  role: string;
  name: string;
  landmark: string;
  state: NodeState;
  bbox: [number, number, number, number];
  risk: Risk;
  tagName: string;
  inputType?: string;
  framePath: string;
}

export interface AffordanceGraph {
  url: string;
  route: string;
  title: string;
  nodes: AffordanceNode[];
  stateHash: string;
  capturedAt: number;
}

export type DiffOpKind = "SNAPSHOT" | "ADD" | "MOD" | "DEL";

export interface DiffOp {
  op: DiffOpKind;
  sid: string;
  node?: AffordanceNode;
  fields?: string[];
}

export interface AffordanceDiff {
  turnIndex: number;
  url: string;
  route: string;
  stateHash: string;
  prevStateHash: string | null;
  isSnapshot: boolean;
  ops: DiffOp[];
  added: number;
  modified: number;
  removed: number;
}

export type AgentAction =
  | { type: "click"; sid: string }
  | { type: "type"; sid: string; text: string }
  | { type: "select"; sid: string; value: string }
  | { type: "navigate"; url: string }
  | { type: "scroll"; direction: "up" | "down"; amount?: number };

export interface ActionResult {
  ok: boolean;
  action: AgentAction;
  graph: AffordanceGraph;
  diff: AffordanceDiff;
  reboundTier: 0 | 1 | 2 | 3;
  latencyMs: number;
  settledMs: number;
}

export interface SpeculationEntry {
  stateHash: string;
  actionSig: string;
  action: AgentAction;
  diff: AffordanceDiff;
  graph: AffordanceGraph;
  createdAt: number;
  latencyMs: number;
}

export interface SpeculationStats {
  hits: number;
  misses: number;
  speculativeRuns: number;
  aborts: number;
  blockedMutations: number;
  cacheEntries: number;
  activeShadowTabs: number;
  listenerCount: number;
  denylistSize: number;
}

export type BenchMode = "baseline_a11y" | "specdom_diff" | "specdom_full";
export type BenchSpa = "shop" | "ticker" | "shadow" | "grid" | "modal";
export type SpeculationStatus = "hit" | "miss" | "skipped_mutating" | "disabled";

export interface BenchMetric {
  run_id: string;
  mode: BenchMode;
  spa: BenchSpa;
  step_idx: number;
  prompt_tokens_est: number;
  kv_prefix_preserved: boolean;
  speculation_status: SpeculationStatus;
  action_latency_ms: number;
  leaked_mutations: number;
  rebound_tier: 0 | 1 | 2 | 3;
}

export interface BenchModeSummary {
  mode: BenchMode;
  meanPromptTokens: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  leakedMutations: number;
  completionRate: number;
}

export interface BenchSummary {
  runId: string;
  simulatedThinkMs: number;
  modes: BenchModeSummary[];
  promptReductionPct: number;
  p50ImprovementMs: number;
  leakedMutations: number;
  outputs: { jsonl: string; sqlite: string; report: string };
}
