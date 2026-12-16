import type {
  AffordanceDiff,
  AffordanceGraph,
  AffordanceNode,
  DiffOp,
  NodeState,
} from "../types.js";

function sameState(a: NodeState, b: NodeState): boolean {
  return (
    a.disabled === b.disabled &&
    a.checked === b.checked &&
    a.expanded === b.expanded &&
    a.selected === b.selected &&
    a.value === b.value
  );
}

function formatState(state: NodeState): string {
  const parts: string[] = [];
  if (state.disabled !== undefined) parts.push(`disabled=${state.disabled}`);
  if (state.checked !== undefined) parts.push(`checked=${state.checked}`);
  if (state.expanded !== undefined) parts.push(`expanded=${state.expanded}`);
  if (state.selected !== undefined) parts.push(`selected=${state.selected}`);
  if (state.value !== undefined) parts.push(`value=${JSON.stringify(state.value)}`);
  return parts.join(",");
}

function bboxChanged(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < 4; i++) {
    if (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) >= 4) return true;
  }
  return false;
}

function describeNode(node: AffordanceNode): string {
  const parts = [
    "=",
    node.sid,
    node.role,
    JSON.stringify(node.name),
    `@${node.landmark}`,
    `[${node.bbox.join(",")}]`,
    node.risk,
  ];
  const state = formatState(node.state);
  if (state !== "") parts.push(state);
  return parts.join(" ");
}

export function computeAffordanceDiff(
  prev: AffordanceGraph | null,
  next: AffordanceGraph,
): AffordanceDiff {
  const isSnapshot = prev === null || prev.route !== next.route;

  if (isSnapshot) {
    const ops: DiffOp[] = next.nodes.map((node) => ({ op: "SNAPSHOT", sid: node.sid, node }));
    return {
      turnIndex: 0,
      url: next.url,
      route: next.route,
      stateHash: next.stateHash,
      prevStateHash: prev ? prev.stateHash : null,
      isSnapshot: true,
      ops,
      added: next.nodes.length,
      modified: 0,
      removed: 0,
    };
  }

  const prevMap = new Map(prev.nodes.map((node) => [node.sid, node]));
  const nextMap = new Map(next.nodes.map((node) => [node.sid, node]));
  const ops: DiffOp[] = [];
  let added = 0;
  let modified = 0;
  let removed = 0;

  for (const node of next.nodes) {
    const old = prevMap.get(node.sid);
    if (!old) {
      ops.push({ op: "ADD", sid: node.sid, node });
      added++;
      continue;
    }
    const fields: string[] = [];
    if (old.name !== node.name) fields.push("name");
    if (!sameState(old.state, node.state)) fields.push("state");
    if (old.risk !== node.risk) fields.push("risk");
    if (bboxChanged(old.bbox, node.bbox)) fields.push("bbox");
    if (fields.length > 0) {
      ops.push({ op: "MOD", sid: node.sid, node, fields });
      modified++;
    }
  }

  for (const node of prev.nodes) {
    if (!nextMap.has(node.sid)) {
      ops.push({ op: "DEL", sid: node.sid });
      removed++;
    }
  }

  return {
    turnIndex: 0,
    url: next.url,
    route: next.route,
    stateHash: next.stateHash,
    prevStateHash: prev.stateHash,
    isSnapshot: false,
    ops,
    added,
    modified,
    removed,
  };
}

export function serializeDiffForPrompt(diff: AffordanceDiff, turnIndex: number): string {
  const lines: string[] = [`[TURN ${turnIndex} | ${diff.url} | ${diff.stateHash}]`];

  if (diff.isSnapshot) {
    lines.push(`SNAPSHOT ${diff.ops.length} nodes`);
    for (const op of diff.ops) {
      if (op.op === "SNAPSHOT" && op.node) lines.push(describeNode(op.node));
    }
    return lines.join("\n");
  }

  if (diff.ops.length === 0) {
    lines.push("= NO_CHANGES");
    return lines.join("\n");
  }

  for (const op of diff.ops) {
    if (op.op === "ADD" && op.node) {
      lines.push(`+ADD ${describeNode(op.node).slice(2)}`);
    } else if (op.op === "MOD" && op.node) {
      const fields = op.fields ?? [];
      const parts: string[] = [`~MOD ${op.sid}`];
      if (fields.includes("name")) parts.push(`name=${JSON.stringify(op.node.name)}`);
      if (fields.includes("state")) parts.push(`state=${formatState(op.node.state) || "{}"}`);
      if (fields.includes("risk")) parts.push(`risk=${op.node.risk}`);
      if (fields.includes("bbox")) parts.push(`bbox=[${op.node.bbox.join(",")}]`);
      lines.push(parts.join(" "));
    } else if (op.op === "DEL") {
      lines.push(`-DEL ${op.sid}`);
    }
  }
  return lines.join("\n");
}
