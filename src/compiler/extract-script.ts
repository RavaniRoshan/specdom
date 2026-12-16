import type { NodeState } from "../types.js";

export interface ExtractedElement {
  role: string;
  name: string;
  landmark: string;
  bbox: [number, number, number, number];
  state: NodeState;
  tagName: string;
  inputType?: string;
  framePath: string;
}

export interface ExtractResult {
  url: string;
  title: string;
  elements: ExtractedElement[];
}

function collectPage(): ExtractResult {
  const LANDMARK_TAG: Record<string, string> = {
    NAV: "nav",
    MAIN: "main",
    DIALOG: "dialog",
    FORM: "form",
    HEADER: "header",
    FOOTER: "footer",
    ASIDE: "aside",
  };
  const LANDMARK_ROLE: Record<string, string> = {
    navigation: "nav",
    main: "main",
    dialog: "dialog",
    form: "form",
    banner: "header",
    contentinfo: "footer",
    complementary: "aside",
  };
  const EXPLICIT_ROLES: Record<string, string> = {
    button: "button",
    link: "link",
    textbox: "textbox",
    searchbox: "textbox",
    combobox: "combobox",
    checkbox: "checkbox",
    radio: "radio",
    switch: "switch",
    tab: "tab",
    menuitem: "menuitem",
    option: "option",
    slider: "slider",
    spinbutton: "spinbutton",
  };

  function norm(value: any): string {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  }

  function landmarkOf(el: any, fallback: string): string {
    let cur = el;
    let guard = 0;
    while (cur && guard++ < 200) {
      if (cur.nodeType === 1) {
        const tag = String(cur.tagName);
        if (LANDMARK_TAG[tag]) return LANDMARK_TAG[tag];
        const role = String((cur.getAttribute && cur.getAttribute("role")) || "")
          .toLowerCase()
          .trim()
          .split(/\s+/)[0];
        if (role && LANDMARK_ROLE[role]) return LANDMARK_ROLE[role];
      }
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else {
        const root = cur.getRootNode ? cur.getRootNode() : null;
        if (root && root.host) cur = root.host;
        else break;
      }
    }
    return fallback;
  }

  function isVisible(el: any, rect: any): boolean {
    if (!rect || rect.width < 2 || rect.height < 2) return false;
    const view = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
    const style = view.getComputedStyle(el);
    if (!style) return false;
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (parseFloat(style.opacity) === 0) return false;
    let cur = el;
    let guard = 0;
    while (cur && guard++ < 100) {
      if (cur.hidden === true) return false;
      if (cur.getAttribute && cur.getAttribute("aria-hidden") === "true") return false;
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else {
        const root = cur.getRootNode ? cur.getRootNode() : null;
        if (root && root.host) cur = root.host;
        else break;
      }
    }
    return true;
  }

  function roleOf(el: any): string | null {
    const explicitRaw = String((el.getAttribute && el.getAttribute("role")) || "");
    const explicit = explicitRaw.toLowerCase().trim().split(/\s+/)[0];
    if (explicit && EXPLICIT_ROLES[explicit]) return EXPLICIT_ROLES[explicit];
    const tag = String(el.tagName);
    if (tag === "A") return el.hasAttribute("href") ? "link" : null;
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const t = String(el.getAttribute("type") || "text").toLowerCase();
      if (t === "hidden") return null;
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (t === "submit" || t === "button" || t === "reset" || t === "image") return "button";
      return "textbox";
    }
    if (el.isContentEditable) return "textbox";
    return null;
  }

  function accessibleName(el: any, _role: string): string {
    const aria = el.getAttribute("aria-label");
    if (aria && norm(aria)) return norm(aria);
    const root = el.getRootNode ? el.getRootNode() : document;
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const parts = String(labelledby)
        .split(/\s+/)
        .map((id: string) => {
          const ref = root && root.getElementById ? root.getElementById(id) : document.getElementById(id);
          return ref ? norm(ref.textContent) : "";
        })
        .filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (el.labels && el.labels.length) {
      const parts = Array.prototype.slice
        .call(el.labels)
        .map((label: any) => norm(label.textContent))
        .filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    const tag = String(el.tagName);
    if (tag === "INPUT") {
      const t = String(el.getAttribute("type") || "text").toLowerCase();
      if (t === "submit" || t === "button" || t === "reset") {
        return norm(el.value || el.getAttribute("value") || t);
      }
      if (t === "image") return norm(el.getAttribute("alt") || el.value || "image");
    }
    const title = el.getAttribute("title");
    if (title && norm(title)) return norm(title);
    const text = norm(el.innerText || el.textContent || "");
    if (text) return text;
    const ph = el.getAttribute("placeholder");
    if (ph && norm(ph)) return norm(ph);
    const alt = el.getAttribute("alt");
    if (alt && norm(alt)) return norm(alt);
    return "";
  }

  function stateOf(el: any, role: string): NodeState {
    const state: NodeState = {};
    if (el.disabled === true || (el.getAttribute && el.getAttribute("aria-disabled") === "true")) {
      state.disabled = true;
    }
    if (role === "checkbox" || role === "radio" || role === "switch") {
      state.checked = !!el.checked || (el.getAttribute && el.getAttribute("aria-checked") === "true");
    }
    if (el.getAttribute && el.hasAttribute("aria-expanded")) {
      state.expanded = el.getAttribute("aria-expanded") === "true";
    }
    if (el.getAttribute && el.hasAttribute("aria-selected")) {
      state.selected = el.getAttribute("aria-selected") === "true";
    } else if (el.getAttribute && el.hasAttribute("aria-current") && el.getAttribute("aria-current") !== "false") {
      state.selected = true;
    }
    const tag = String(el.tagName);
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      const t = String(el.getAttribute("type") || "").toLowerCase();
      const skip =
        tag === "INPUT" &&
        (t === "checkbox" || t === "radio" || t === "submit" || t === "button" || t === "reset" || t === "image");
      if (!skip) {
        const val = String(el.value == null ? "" : el.value).slice(0, 80);
        if (val !== "") state.value = val;
      }
    }
    return state;
  }

  function composedContains(ancestor: any, node: any): boolean {
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 200) {
      if (cur === ancestor) return true;
      if (cur.parentNode) cur = cur.parentNode;
      else if (cur.host) cur = cur.host;
      else break;
    }
    return false;
  }

  function hitInDoc(doc: any, x: number, y: number): any {
    let hit: any = doc.elementFromPoint(x, y);
    let guard = 0;
    while (hit && hit.shadowRoot && guard++ < 20) {
      let inner: any = null;
      try {
        inner = hit.shadowRoot.elementFromPoint(x, y);
      } catch (e) {
        inner = null;
      }
      if (!inner || inner === hit) break;
      hit = inner;
    }
    if (hit && hit.tagName === "IFRAME") {
      let innerDoc: any = null;
      try {
        innerDoc = hit.contentDocument;
      } catch (e) {
        innerDoc = null;
      }
      if (innerDoc) {
        const r = hit.getBoundingClientRect();
        const lx = x - (r.left + hit.clientLeft);
        const ly = y - (r.top + hit.clientTop);
        const innerHit = hitInDoc(innerDoc, lx, ly);
        return innerHit || hit;
      }
    }
    return hit;
  }

  function isOccluded(el: any, cx: number, cy: number): boolean {
    const hit = hitInDoc(document, cx, cy);
    if (!hit) return true;
    if (composedContains(el, hit)) return false;
    if (el.tagName === "IFRAME") {
      try {
        const innerDoc = el.contentDocument;
        if (innerDoc && hit.ownerDocument === innerDoc) return false;
      } catch (e) {
        // cross-origin iframe content is opaque; hit stays on the iframe element
      }
    }
    return true;
  }

  function descriptor(el: any): string {
    const tag = String(el.tagName).toLowerCase();
    const title = el.getAttribute ? el.getAttribute("title") : null;
    if (title) return tag + "[title=" + title + "]";
    const id = el.getAttribute ? el.getAttribute("id") : null;
    if (id) return tag + "#" + id;
    return tag;
  }

  const elements: ExtractedElement[] = [];

  function topRect(el: any, ctx: any): any {
    const r = el.getBoundingClientRect();
    return {
      left: r.left + ctx.offsetX,
      top: r.top + ctx.offsetY,
      width: r.width,
      height: r.height,
    };
  }

  function walk(root: any, ctx: any): void {
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      const tag = String(el.tagName);

      if (tag === "IFRAME") {
        const r = topRect(el, ctx);
        if (!isVisible(el, r)) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const inViewport = cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight;
        if (inViewport && isOccluded(el, cx, cy)) continue;
        const frameLabel = descriptor(el);
        const framePath = ctx.framePath + ">iframe" + frameLabel.replace(/^iframe/, "");
        const landmark = landmarkOf(el, ctx.landmark);
        let innerDoc: any = null;
        try {
          innerDoc = el.contentDocument;
        } catch (e) {
          innerDoc = null;
        }
        if (innerDoc) {
          walk(innerDoc, {
            offsetX: r.left + el.clientLeft,
            offsetY: r.top + el.clientTop,
            landmark,
            framePath,
          });
        } else {
          const frameName = norm(el.getAttribute("title") || el.getAttribute("aria-label") || "iframe") || "iframe";
          elements.push({
            role: "iframe_opaque",
            name: frameName.slice(0, 80),
            landmark,
            bbox: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
            state: {},
            tagName: "iframe",
            framePath,
          });
        }
        continue;
      }

      const role = roleOf(el);
      if (role) {
        const r = topRect(el, ctx);
        if (isVisible(el, r)) {
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const inViewport = cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight;
          if (!inViewport || !isOccluded(el, cx, cy)) {
            const name = accessibleName(el, role).slice(0, 80);
            const inputTypeAttr = el.getAttribute ? el.getAttribute("type") : null;
            const item: any = {
              role,
              name,
              landmark: landmarkOf(el, ctx.landmark),
              bbox: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
              state: stateOf(el, role),
              tagName: tag.toLowerCase(),
              framePath: ctx.framePath,
            };
            if (inputTypeAttr) item.inputType = String(inputTypeAttr).toLowerCase();
            elements.push(item);
          }
        }
      }

      if (el.shadowRoot) {
        walk(el.shadowRoot, {
          offsetX: ctx.offsetX,
          offsetY: ctx.offsetY,
          landmark: landmarkOf(el, ctx.landmark),
          framePath: ctx.framePath + ">#shadow[" + descriptor(el) + "]",
        });
      }
    }
  }

  walk(document, { offsetX: 0, offsetY: 0, landmark: "main", framePath: "main" });
  return { url: location.href, title: document.title, elements };
}

export const EXTRACT_SCRIPT = `(() => { const __name = (fn) => fn; return (${collectPage.toString()})(); })()`;
