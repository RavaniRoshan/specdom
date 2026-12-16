import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AffordanceGraph, AffordanceNode, AgentAction } from "../types.js";

export interface ActionDrafter {
  predict(graph: AffordanceGraph, history: AgentAction[], maxK: number): Promise<AgentAction[]>;
}

export interface DeterministicDrafterOptions {
  dbPath?: string;
}

export function canonicalActionSig(action: AgentAction): string {
  switch (action.type) {
    case "click":
      return `click:${action.sid}`;
    case "type":
      return `type:${action.sid}:${JSON.stringify(action.text)}`;
    case "select":
      return `select:${action.sid}:${JSON.stringify(action.value)}`;
    case "navigate":
      return `navigate:${JSON.stringify(action.url)}`;
    case "scroll":
      return `scroll:${action.direction}:${action.amount ?? 400}`;
  }
}

function actionFromSig(sig: string, nodesById: Map<string, AffordanceNode>): AgentAction | null {
  const first = sig.indexOf(":");
  if (first < 0) return null;
  const kind = sig.slice(0, first);
  const rest = sig.slice(first + 1);
  if (kind === "click") {
    if (!nodesById.has(rest)) return null;
    return { type: "click", sid: rest };
  }
  if (kind === "type" || kind === "select") {
    const sep = rest.indexOf(":");
    if (sep < 0) return null;
    const sid = rest.slice(0, sep);
    if (!nodesById.has(sid)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rest.slice(sep + 1));
    } catch {
      return null;
    }
    if (typeof parsed !== "string") return null;
    return kind === "type" ? { type: "type", sid, text: parsed } : { type: "select", sid, value: parsed };
  }
  if (kind === "navigate") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rest);
    } catch {
      return null;
    }
    return typeof parsed === "string" ? { type: "navigate", url: parsed } : null;
  }
  if (kind === "scroll") {
    const sep = rest.lastIndexOf(":");
    if (sep < 0) return null;
    const direction = rest.slice(0, sep);
    const amount = Number(rest.slice(sep + 1));
    if (direction !== "up" && direction !== "down") return null;
    if (!Number.isFinite(amount)) return null;
    return { type: "scroll", direction, amount };
  }
  return null;
}

export class DeterministicDrafter implements ActionDrafter {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(opts: DeterministicDrafterOptions = {}) {
    const dbPath = opts.dbPath ?? ":memory:";
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.ownsDb = true;
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS transitions (" +
        "route TEXT NOT NULL, " +
        "from_sig TEXT NOT NULL, " +
        "to_sig TEXT NOT NULL, " +
        "count INTEGER NOT NULL DEFAULT 0, " +
        "PRIMARY KEY (route, from_sig, to_sig))",
    );
  }

  recordTransition(route: string, fromSig: string, toSig: string): void {
    const stmt = this.db.prepare(
      "INSERT INTO transitions (route, from_sig, to_sig, count) VALUES (?, ?, ?, 1) " +
        "ON CONFLICT(route, from_sig, to_sig) DO UPDATE SET count = count + 1",
    );
    stmt.run(route, fromSig, toSig);
  }

  private readTransitions(route: string, fromSig: string): string[] {
    const stmt = this.db.prepare(
      "SELECT to_sig FROM transitions WHERE route = ? AND from_sig = ? ORDER BY count DESC, to_sig ASC",
    );
    const rows = stmt.all(route, fromSig) as Array<{ to_sig?: unknown }>;
    const out: string[] = [];
    for (const row of rows) {
      if (typeof row.to_sig === "string") out.push(row.to_sig);
    }
    return out;
  }

  async predict(graph: AffordanceGraph, history: AgentAction[], maxK: number): Promise<AgentAction[]> {
    const limit = Math.max(0, Math.floor(maxK));
    if (limit === 0) return [];

    const nodesById = new Map<string, AffordanceNode>();
    const readableNodes: AffordanceNode[] = [];
    for (const node of graph.nodes) {
      nodesById.set(node.sid, node);
      if (node.risk !== "mutating") readableNodes.push(node);
    }

    const results: AgentAction[] = [];
    const seen = new Set<string>();
    const pushAction = (action: AgentAction): boolean => {
      if (results.length >= limit) return false;
      const sig = canonicalActionSig(action);
      if (seen.has(sig)) return false;
      seen.add(sig);
      results.push(action);
      return true;
    };

    // Tier 1: persisted Markov transitions for this route.
    const lastAction = history.length > 0 ? history[history.length - 1] : undefined;
    const fromSig = lastAction ? canonicalActionSig(lastAction) : "*";
    for (const sig of this.readTransitions(graph.route, fromSig)) {
      const action = actionFromSig(sig, nodesById);
      if (!action) continue;
      if (action.type !== "navigate" && action.type !== "scroll") {
        const target = nodesById.get(action.sid);
        if (!target || target.risk === "mutating") continue;
      }
      pushAction(action);
      if (results.length >= limit) return results;
    }

    // Tier 2: deterministic UI flow heuristics.
    const readOnlyByName = new Map<string, AffordanceNode>();
    for (const node of readableNodes) {
      const key = node.name.toLowerCase();
      if (!readOnlyByName.has(key)) readOnlyByName.set(key, node);
    }

    const clickedSids = new Set<string>();
    for (const action of history) {
      if (action.type === "click") clickedSids.add(action.sid);
    }
    let lastClickedNode: AffordanceNode | undefined;
    for (let i = history.length - 1; i >= 0; i--) {
      const action = history[i]!;
      if (action.type === "click") {
        lastClickedNode = nodesById.get(action.sid);
        break;
      }
    }

    if (lastAction && (lastAction.type === "type" || lastAction.type === "select")) {
      const preferredNames = ["apply search", "apply filter", "search", "apply"];
      for (const name of preferredNames) {
        const node = readOnlyByName.get(name);
        if (node && (node.role === "button" || node.role === "link")) {
          pushAction({ type: "click", sid: node.sid });
          break;
        }
      }
      if (results.length < limit) {
        const fallback = readableNodes.find(
          (node) =>
            (node.role === "button" || node.role === "link") &&
            /apply|search|filter|go/i.test(node.name),
        );
        if (fallback) pushAction({ type: "click", sid: fallback.sid });
      }
    }

    // Tabbed views: prefer unselected tabs in cyclic order after the last tab click.
    const tabNodes = readableNodes.filter((node) => node.role === "tab");
    if (tabNodes.length > 0 && results.length < limit) {
      const lastTabIndex =
        lastClickedNode && lastClickedNode.role === "tab"
          ? tabNodes.findIndex((node) => node.sid === lastClickedNode!.sid)
          : -1;
      const cyclic: AffordanceNode[] = [];
      for (let offset = 1; offset <= tabNodes.length; offset++) {
        const index = (lastTabIndex + offset + tabNodes.length) % tabNodes.length;
        cyclic.push(tabNodes[index]!);
      }
      const orderedTabs = [
        ...cyclic.filter((node) => node.state.selected !== true),
        ...cyclic.filter((node) => node.state.selected === true),
      ];
      for (const tab of orderedTabs) {
        pushAction({ type: "click", sid: tab.sid });
        if (results.length >= limit) return results;
      }
    }

    // Flow-specific follow-ups after opening product details panels.
    if (lastClickedNode && results.length < limit) {
      const clickedName = lastClickedNode.name;
      if (/^(view\b|open product details)/i.test(clickedName)) {
        const closeNames = ["close details", "back to results"];
        for (const closeName of closeNames) {
          const node = readOnlyByName.get(closeName);
          if (node) {
            pushAction({ type: "click", sid: node.sid });
            if (results.length >= limit) return results;
          }
        }
      }
    }

    if (results.length < limit) {
      const priorityOf = (node: AffordanceNode): number => {
        if (node.role === "button" && /^filter:/i.test(node.name)) return 0;
        if (
          node.role === "button" &&
          /^(view\b|open wizard|open product details)/i.test(node.name)
        ) {
          return 1;
        }
        if (node.role === "button" && /^apply\b/i.test(node.name)) return 2;
        if (node.role === "button") return 3;
        if (node.role === "tab") return 4;
        if (node.role === "link") return 5;
        return 6;
      };
      const candidates = readableNodes
        .map((node, index) => ({ node, index }))
        .filter(
          ({ node }) => node.role === "button" || node.role === "link" || node.role === "tab",
        )
        .sort((a, b) => {
          const pa = priorityOf(a.node);
          const pb = priorityOf(b.node);
          if (pa !== pb) return pa - pb;
          return a.index - b.index;
        });
      const unclicked = candidates.filter(({ node }) => !clickedSids.has(node.sid));
      const ordered = [...unclicked, ...candidates.filter(({ node }) => clickedSids.has(node.sid))];
      for (const { node } of ordered) {
        pushAction({ type: "click", sid: node.sid });
        if (results.length >= limit) break;
      }
    }

    return results;
  }

  close(): void {
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        // Ignore double-close.
      }
    }
  }
}
