import type { CDPClient } from "../cdp/client.js";
import { compileAffordanceGraph } from "../compiler/affordance.js";
import { computeAffordanceDiff } from "../diff/differ.js";
import { waitForDomSettle } from "../diff/settle.js";
import type {
  ActionResult,
  AffordanceGraph,
  AffordanceNode,
  AgentAction,
} from "../types.js";

export class StaleRefError extends Error {
  readonly sid: string;
  readonly candidates: AffordanceNode[];

  constructor(sid: string, candidates: AffordanceNode[]) {
    super(`Stale ref ${sid}: no rebind candidate found (${candidates.length} nearest candidates)`);
    this.name = "StaleRefError";
    this.sid = sid;
    this.candidates = candidates;
  }
}

type RebindTier = 0 | 1 | 2 | 3;

interface TargetResolution {
  node: AffordanceNode;
  tier: RebindTier;
}

function center(bbox: readonly number[]): [number, number] {
  return [(bbox[0] ?? 0) + (bbox[2] ?? 0) / 2, (bbox[1] ?? 0) + (bbox[3] ?? 0) / 2];
}

function distance(a: [number, number], b: [number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function tokenize(name: string): Set<string> {
  return new Set(
    name
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token !== ""),
  );
}

function jaccard(a: string, b: string): number {
  const left = tokenize(a);
  const right = tokenize(b);
  if (left.size === 0 && right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection++;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function nearestCandidates(fresh: AffordanceGraph, old: AffordanceNode | undefined): AffordanceNode[] {
  if (!old) return fresh.nodes.slice(0, 3);
  const oldCenter = center(old.bbox);
  return fresh.nodes
    .map((node) => ({
      node,
      sameRole: node.role === old.role ? 0 : 1,
      dist: distance(center(node.bbox), oldCenter),
    }))
    .sort((a, b) => {
      if (a.sameRole !== b.sameRole) return a.sameRole - b.sameRole;
      if (a.dist !== b.dist) return a.dist - b.dist;
      return a.node.sid < b.node.sid ? -1 : a.node.sid > b.node.sid ? 1 : 0;
    })
    .slice(0, 3)
    .map((entry) => entry.node);
}

function resolveTarget(
  action: Extract<AgentAction, { sid: string }>,
  fresh: AffordanceGraph,
  lastGraph: AffordanceGraph,
): TargetResolution {
  const old = lastGraph.nodes.find((node) => node.sid === action.sid);
  if (!old) {
    throw new StaleRefError(action.sid, fresh.nodes.slice(0, 3));
  }

  // Tier 1: exact semantic ID in the fresh snapshot.
  const exact = fresh.nodes.find((node) => node.sid === action.sid);
  if (exact) {
    const moved = distance(center(old.bbox), center(exact.bbox));
    return { node: exact, tier: moved >= 4 ? 1 : 0 };
  }

  // Tier 2: role + landmark + normalized-name token Jaccard >= 0.8.
  const oldCenter = center(old.bbox);
  const tier2 = fresh.nodes
    .filter((node) => node.role === old.role && node.landmark === old.landmark)
    .map((node) => ({
      node,
      similarity: jaccard(node.name, old.name),
      dist: distance(center(node.bbox), oldCenter),
    }))
    .filter((entry) => entry.similarity >= 0.8)
    .sort((a, b) => {
      if (b.similarity !== a.similarity) return b.similarity - a.similarity;
      if (a.dist !== b.dist) return a.dist - b.dist;
      return a.node.sid < b.node.sid ? -1 : a.node.sid > b.node.sid ? 1 : 0;
    });
  if (tier2.length > 0) {
    return { node: tier2[0]!.node, tier: 2 };
  }

  // Tier 3: same role within 24px Euclidean distance of previous bbox center.
  const tier3 = fresh.nodes
    .filter((node) => node.role === old.role)
    .map((node) => ({ node, dist: distance(center(node.bbox), oldCenter) }))
    .filter((entry) => entry.dist <= 24)
    .sort((a, b) => {
      if (a.dist !== b.dist) return a.dist - b.dist;
      return a.node.sid < b.node.sid ? -1 : a.node.sid > b.node.sid ? 1 : 0;
    });
  if (tier3.length > 0) {
    return { node: tier3[0]!.node, tier: 3 };
  }

  throw new StaleRefError(action.sid, nearestCandidates(fresh, old));
}

async function clickAt(
  client: CDPClient,
  sessionId: string,
  bbox: readonly number[],
): Promise<void> {
  const [x, y] = center(bbox);
  await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
  await client.send(
    "Input.dispatchMouseEvent",
    { type: "mousePressed", x, y, button: "left", clickCount: 1 },
    sessionId,
  );
  await client.send(
    "Input.dispatchMouseEvent",
    { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
    sessionId,
  );
}

async function clearFocusedField(client: CDPClient, sessionId: string): Promise<void> {
  await client.send(
    "Input.dispatchKeyEvent",
    {
      type: "keyDown",
      modifiers: 2,
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
    },
    sessionId,
  );
  await client.send(
    "Input.dispatchKeyEvent",
    {
      type: "keyUp",
      modifiers: 2,
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
    },
    sessionId,
  );
  await client.send(
    "Input.dispatchKeyEvent",
    {
      type: "keyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    },
    sessionId,
  );
  await client.send(
    "Input.dispatchKeyEvent",
    {
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    },
    sessionId,
  );
}

function setSelectAtPoint(x: number, y: number, value: string): boolean {
  function hit(doc: Document, px: number, py: number): Element | null {
    let el: Element | null = doc.elementFromPoint(px, py);
    let guard = 0;
    while (el && el.shadowRoot && guard++ < 20) {
      const inner = el.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (el && el.tagName === "IFRAME") {
      const frame = el as HTMLIFrameElement;
      let innerDoc: Document | null = null;
      try {
        innerDoc = frame.contentDocument;
      } catch {
        innerDoc = null;
      }
      if (innerDoc) {
        const rect = frame.getBoundingClientRect();
        const innerEl = hit(
          innerDoc,
          px - (rect.left + frame.clientLeft),
          py - (rect.top + frame.clientTop),
        );
        return innerEl ?? el;
      }
    }
    return el;
  }
  const target = hit(document, x, y);
  if (!target) return false;
  (target as HTMLSelectElement).value = value;
  target.dispatchEvent(new Event("input", { bubbles: true }));
  target.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

async function waitForDocumentReady(
  client: CDPClient,
  sessionId: string,
  expectedUrl: string | null,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const expression =
        expectedUrl === null
          ? `document.readyState === "complete"`
          : `document.readyState === "complete" && location.href === ${JSON.stringify(expectedUrl)}`;
      const response = await client.send<{ result?: { value?: boolean } }>(
        "Runtime.evaluate",
        { expression, returnByValue: true },
        sessionId,
      );
      if (response.result?.value === true) return;
    } catch {
      // Execution context is destroyed while navigating; poll again.
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(
    `Navigation did not reach ready state${expectedUrl ? ` for ${expectedUrl}` : ""}`,
  );
}

async function finishAction(
  client: CDPClient,
  sessionId: string,
  action: AgentAction,
  lastGraph: AffordanceGraph,
  tier: RebindTier,
  started: number,
): Promise<ActionResult> {
  let settledMs = 0;
  try {
    const settle = await waitForDomSettle(client, sessionId, { quietMs: 80, maxWaitMs: 600 });
    settledMs = settle.settledMs;
  } catch {
    await waitForDocumentReady(client, sessionId, null);
    const settle = await waitForDomSettle(client, sessionId, { quietMs: 80, maxWaitMs: 600 });
    settledMs = settle.settledMs;
  }

  const graph = await compileAffordanceGraph(client, sessionId);
  return {
    ok: true,
    action,
    graph,
    diff: computeAffordanceDiff(lastGraph, graph),
    reboundTier: tier,
    latencyMs: Date.now() - started,
    settledMs,
  };
}

export async function executeAction(
  client: CDPClient,
  sessionId: string,
  action: AgentAction,
  lastGraph: AffordanceGraph,
): Promise<ActionResult> {
  const started = Date.now();

  if (action.type === "navigate") {
    await client.send("Page.navigate", { url: action.url }, sessionId);
    await waitForDocumentReady(client, sessionId, action.url);
    return finishAction(client, sessionId, action, lastGraph, 0, started);
  }

  if (action.type === "scroll") {
    const amount = action.amount ?? 400;
    const deltaY = action.direction === "down" ? amount : -amount;
    await client.send(
      "Input.dispatchMouseEvent",
      { type: "mouseWheel", x: 640, y: 450, deltaX: 0, deltaY },
      sessionId,
    );
    return finishAction(client, sessionId, action, lastGraph, 0, started);
  }

  const fresh = await compileAffordanceGraph(client, sessionId);
  const { node, tier } = resolveTarget(action, fresh, lastGraph);

  if (action.type === "click") {
    await clickAt(client, sessionId, node.bbox);
  } else if (action.type === "type") {
    await clickAt(client, sessionId, node.bbox);
    await clearFocusedField(client, sessionId);
    await client.send("Input.insertText", { text: action.text }, sessionId);
  } else {
    await clickAt(client, sessionId, node.bbox);
    const [x, y] = center(node.bbox);
    const expression = `(${setSelectAtPoint.toString()})(${x}, ${y}, ${JSON.stringify(action.value)})`;
    const response = await client.send<{ result?: { value?: boolean } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
    );
    if (response.result?.value !== true) {
      throw new Error(`Could not find select element for sid ${node.sid} at (${x}, ${y})`);
    }
  }

  return finishAction(client, sessionId, action, lastGraph, tier, started);
}
