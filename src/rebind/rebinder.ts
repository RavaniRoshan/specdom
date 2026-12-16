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

function ensureTargetPoint(
  name: string,
  role: string,
  x: number,
  y: number,
): { x: number; y: number; scrolled: boolean } {
  if (x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight) {
    return { x, y, scrolled: false };
  }
  const norm = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase();
  const wanted = norm(name);
  const wantedRole = role.toLowerCase();

  const nameOf = (el: Element): string => {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria;
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      const id = el.getAttribute("id");
      if (id) {
        try {
          const label = el.ownerDocument.querySelector(`label[for="${id}"]`);
          if (label && label.textContent) return label.textContent;
        } catch {
          // Ignore invalid selector from unusual IDs.
        }
      }
      const placeholder = el.getAttribute("placeholder");
      if (placeholder) return placeholder;
    }
    const title = el.getAttribute("title");
    if (title) return title;
    if (el.childElementCount === 0) return el.textContent ?? "";
    return el.textContent ?? "";
  };

  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a") return "link";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "search" || type === "text" || type === "email") return "textbox";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button") return "button";
    }
    return tag;
  };

  interface Found {
    el: Element;
    ox: number;
    oy: number;
  }
  const matches: Found[] = [];

  const walk = (root: Document | ShadowRoot, ox: number, oy: number): void => {
    let elements: Element[] = [];
    try {
      elements = Array.from(root.querySelectorAll("*"));
    } catch {
      elements = [];
    }
    for (const el of elements) {
      if (norm(nameOf(el)) === wanted) {
        matches.push({ el, ox, oy });
      }
      if (el.shadowRoot) walk(el.shadowRoot, ox, oy);
      if (el.tagName === "IFRAME") {
        try {
          const frame = el as HTMLIFrameElement;
          if (frame.contentDocument) {
            const rect = el.getBoundingClientRect();
            walk(frame.contentDocument, ox + rect.left + frame.clientLeft, oy + rect.top + frame.clientTop);
          }
        } catch {
          // Cross-origin iframe cannot be inspected from here.
        }
      }
    }
  };
  walk(document, 0, 0);

  matches.sort((a, b) => {
    const ar = roleOf(a.el) === wantedRole ? 0 : 1;
    const br = roleOf(b.el) === wantedRole ? 0 : 1;
    return ar - br;
  });
  const found = matches[0];
  if (found) {
    try {
      found.el.scrollIntoView({ block: "center", inline: "center" });
    } catch {
      // Ignore scrollIntoView failures.
    }
    const rect = found.el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return {
        x: found.ox + rect.left + rect.width / 2,
        y: found.oy + rect.top + rect.height / 2,
        scrolled: true,
      };
    }
  }

  const deltaX = x - window.innerWidth / 2;
  const deltaY = y - window.innerHeight / 2;
  window.scrollBy(deltaX, deltaY);
  return {
    x: Math.min(Math.max(x - deltaX, 4), Math.max(4, window.innerWidth - 4)),
    y: Math.min(Math.max(y - deltaY, 4), Math.max(4, window.innerHeight - 4)),
    scrolled: true,
  };
}

async function clickAt(
  client: CDPClient,
  sessionId: string,
  node: Pick<AffordanceNode, "bbox" | "name" | "role">,
): Promise<void> {
  let [x, y] = center(node.bbox);
  try {
    const expression = `(() => { const __name = (fn) => fn; return (${ensureTargetPoint.toString()})(${JSON.stringify(node.name)}, ${JSON.stringify(node.role)}, ${x}, ${y}); })()`;
    const response = await client.send<{
      result?: { value?: { x?: number; y?: number; scrolled?: boolean } };
    }>("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
    const point = response.result?.value;
    if (point && typeof point.x === "number" && typeof point.y === "number") {
      x = point.x;
      y = point.y;
      if (point.scrolled) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    }
  } catch {
    // Fall back to the compiled bbox coordinates.
  }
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

export interface ExecuteActionOptions {
  quietMs?: number;
  maxWaitMs?: number;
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
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(
    `Navigation did not reach ready state${expectedUrl ? ` for ${expectedUrl}` : ""}`,
  );
}

async function finishAction(
  client: CDPClient,
  sessionId: string,
  action: AgentAction,
  lastGraph: AffordanceGraph | null,
  tier: RebindTier,
  started: number,
  opts?: ExecuteActionOptions,
): Promise<ActionResult> {
  const quietMs = opts?.quietMs ?? 80;
  const maxWaitMs = opts?.maxWaitMs ?? 600;
  let settledMs = 0;
  try {
    const settle = await waitForDomSettle(client, sessionId, { quietMs, maxWaitMs });
    settledMs = settle.settledMs;
  } catch {
    await waitForDocumentReady(client, sessionId, null);
    const settle = await waitForDomSettle(client, sessionId, { quietMs, maxWaitMs });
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
  lastGraph: AffordanceGraph | null,
  opts?: ExecuteActionOptions,
): Promise<ActionResult> {
  const started = Date.now();

  if (action.type === "navigate") {
    await client.send("Page.navigate", { url: action.url }, sessionId);
    await waitForDocumentReady(client, sessionId, action.url);
    return finishAction(client, sessionId, action, lastGraph, 0, started, opts);
  }

  if (action.type === "scroll") {
    const amount = action.amount ?? 400;
    const deltaY = action.direction === "down" ? amount : -amount;
    await client.send(
      "Input.dispatchMouseEvent",
      { type: "mouseWheel", x: 640, y: 450, deltaX: 0, deltaY },
      sessionId,
    );
    return finishAction(client, sessionId, action, lastGraph, 0, started, opts);
  }

  if (lastGraph === null) {
    throw new Error(`Action ${action.type} requires a prior graph`);
  }

  const fresh = await compileAffordanceGraph(client, sessionId);
  const { node, tier } = resolveTarget(action, fresh, lastGraph);

  if (action.type === "click") {
    await clickAt(client, sessionId, node);
  } else if (action.type === "type") {
    await clickAt(client, sessionId, node);
    await clearFocusedField(client, sessionId);
    await client.send("Input.insertText", { text: action.text }, sessionId);
  } else {
    await clickAt(client, sessionId, node);
    const [x, y] = center(node.bbox);
    const expression = `(() => { const __name = (fn) => fn; return (${setSelectAtPoint.toString()})(${x}, ${y}, ${JSON.stringify(action.value)}); })()`;
    const response = await client.send<{ result?: { value?: boolean } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
    );
    if (response.result?.value !== true) {
      throw new Error(`Could not find select element for sid ${node.sid} at (${x}, ${y})`);
    }
  }

  return finishAction(client, sessionId, action, lastGraph, tier, started, opts);
}
