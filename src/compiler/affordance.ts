import { createHash } from "node:crypto";
import type { CDPClient } from "../cdp/client.js";
import type { AffordanceGraph, AffordanceNode, Risk } from "../types.js";
import { EXTRACT_SCRIPT, type ExtractResult } from "./extract-script.js";

interface AXNode {
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
}

interface AXResponse {
  nodes?: AXNode[];
}

interface EvaluateResponse {
  result?: { value?: ExtractResult };
  exceptionDetails?: unknown;
}

function normalizeName(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, 80);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(",")}}`;
}

export function computeSemanticId(role: string, name: string, landmark: string, ordinal: number): string {
  return createHash("sha256").update(`${role}|${name}|${landmark}|${ordinal}`).digest("hex").slice(0, 8);
}

export function classifyActionRisk(
  node: Pick<AffordanceNode, "role" | "name" | "tagName" | "inputType">,
): Risk {
  const role = node.role.toLowerCase();
  const inputType = (node.inputType ?? "").toLowerCase();
  if (inputType === "submit" || inputType === "image") return "mutating";
  if (/delete|pay|buy|confirm|submit|remove|checkout/i.test(node.name)) return "mutating";
  if (
    role === "checkbox" ||
    role === "radio" ||
    role === "switch" ||
    role === "tab" ||
    role === "combobox" ||
    role === "textbox" ||
    role === "slider"
  ) {
    return "stateful_local";
  }
  return "read_only";
}

function compareNodes(a: AffordanceNode, b: AffordanceNode): number {
  if (a.landmark !== b.landmark) return a.landmark < b.landmark ? -1 : 1;
  if (a.bbox[1] !== b.bbox[1]) return a.bbox[1] - b.bbox[1];
  if (a.bbox[0] !== b.bbox[0]) return a.bbox[0] - b.bbox[0];
  return a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0;
}

export async function compileAffordanceGraph(
  client: CDPClient,
  sessionId: string,
): Promise<AffordanceGraph> {
  const [axResponse, evalResponse] = await Promise.all([
    client.send<AXResponse>("Accessibility.getFullAXTree", {}, sessionId),
    client.send<EvaluateResponse>(
      "Runtime.evaluate",
      { expression: EXTRACT_SCRIPT, returnByValue: true },
      sessionId,
    ),
  ]);

  const extracted = evalResponse.result?.value;
  if (!extracted) {
    throw new Error(
      `Affordance extraction returned no value: ${JSON.stringify(evalResponse.exceptionDetails ?? null)}`,
    );
  }

  const axNames = new Map<string, string[]>();
  for (const ax of axResponse.nodes ?? []) {
    if (ax.ignored) continue;
    const rawRole = ax.role?.value;
    if (!rawRole) continue;
    const role = rawRole === "searchbox" ? "textbox" : rawRole;
    const name = normalizeName(ax.name?.value ?? "");
    if (name === "") continue;
    const list = axNames.get(role) ?? [];
    list.push(name);
    axNames.set(role, list);
  }

  const ordinals = new Map<string, number>();
  const nodes: AffordanceNode[] = [];
  for (const item of extracted.elements) {
    let name = normalizeName(item.name);
    if (name === "") {
      const candidates = axNames.get(item.role);
      if (candidates && candidates.length > 0) {
        name = normalizeName(candidates.shift() ?? "");
      }
    }
    const landmark = item.landmark === "" ? "main" : item.landmark;
    const key = `${item.role}|${name}|${landmark}`;
    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);

    const riskInput: Pick<AffordanceNode, "role" | "name" | "tagName" | "inputType"> = {
      role: item.role,
      name,
      tagName: item.tagName,
    };
    if (item.inputType !== undefined) riskInput.inputType = item.inputType;

    const node: AffordanceNode = {
      sid: computeSemanticId(item.role, name, landmark, ordinal),
      role: item.role,
      name,
      landmark,
      state: { ...item.state },
      bbox: [
        Math.round(item.bbox[0]),
        Math.round(item.bbox[1]),
        Math.round(item.bbox[2]),
        Math.round(item.bbox[3]),
      ],
      risk: classifyActionRisk(riskInput),
      tagName: item.tagName,
      framePath: item.framePath,
    };
    if (item.inputType !== undefined) node.inputType = item.inputType;
    nodes.push(node);
  }

  nodes.sort(compareNodes);

  const url = extracted.url;
  let route = url;
  try {
    const parsed = new URL(url);
    route = `${parsed.origin}${parsed.pathname}`;
  } catch {
    // Keep the raw URL as route if it is not parseable.
  }
  const stateHash = createHash("sha256")
    .update(stableStringify({ url, route, title: extracted.title, nodes }))
    .digest("hex");

  return {
    url,
    route,
    title: extracted.title,
    nodes,
    stateHash,
    capturedAt: Date.now(),
  };
}
