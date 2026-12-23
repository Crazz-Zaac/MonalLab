/**
 * A very small DOM, enough to run frontend/app.js against the real index.html.
 *
 * Why not jsdom: this repo has no JavaScript dependencies at all and the CI job
 * installs nothing, which is worth keeping. The gallery needs a tree, selectors
 * and event bubbling — not layout — so a few hundred lines cover it. Anything
 * genuinely visual (what a canvas looks like) is out of reach here either way
 * and is asserted on the draw calls instead.
 *
 * Deliberately strict: an unsupported operation throws rather than quietly
 * doing nothing, so a test failure means something real.
 */

let RECT_COUNTER = 0;

// A failing assert prints the values it compared. Left to the default, Node
// walks an element's parentNode / ownerDocument / childNodes and formats the
// whole page tree, which ran this machine out of memory. Print a tag instead.
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

class TextNode {
  constructor(text) {
    this.nodeType = 3;
    this.data = String(text);
    this.parentNode = null;
  }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
  [INSPECT]() { return `#text(${JSON.stringify(this.data.slice(0, 40))})`; }
}

export class Element {
  [INSPECT]() {
    const id = this.getAttribute("id");
    const cls = this.getAttribute("class");
    return `<${this.tagName.toLowerCase()}${id ? "#" + id : ""}${cls ? "." + cls.split(/\s+/).join(".") : ""}>`;
  }

  constructor(tag, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.style = new Style();
    this.classList = new ClassList(this);
    this.dataset = makeDataset(this);
    // Tests set this when geometry matters (the drag maths); the default is a
    // plausible page-sized box so nothing divides by zero.
    this.rect = { left: 0, top: 0, width: 600, height: 800 };
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.scrollCalls = [];
    this.focused = false;
    if (this.tagName === "CANVAS") initCanvas(this);
  }

  // --- attributes -----------------------------------------------------------
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }

  get className() { return this.getAttribute("class") || ""; }
  set className(v) { this.setAttribute("class", v); }
  get id() { return this.getAttribute("id") || ""; }
  set id(v) { this.setAttribute("id", v); }

  // --- children -------------------------------------------------------------
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }

  appendChild(node) {
    const n = asNode(node, this.ownerDocument);
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  prepend(...nodes) {
    for (const node of [...nodes].reverse()) {
      const n = asNode(node, this.ownerDocument);
      if (n.parentNode) n.parentNode.removeChild(n);
      n.parentNode = this;
      this.childNodes.unshift(n);
    }
  }
  removeChild(node) {
    const i = this.childNodes.indexOf(node);
    if (i >= 0) this.childNodes.splice(i, 1);
    node.parentNode = null;
    return node;
  }
  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node);
    const i = this.childNodes.indexOf(ref);
    if (i < 0) throw new Error("insertBefore: the reference node is not a child");
    const n = asNode(node, this.ownerDocument);
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    this.childNodes.splice(i, 0, n);
    return n;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  replaceWith(node) {
    if (!this.parentNode) throw new Error("replaceWith: node is not in a tree");
    this.parentNode.insertBefore(node, this);
    this.remove();
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === this.ownerDocument.root;
  }

  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(v) {
    this.childNodes = [];
    if (v != null && v !== "") this.appendChild(new TextNode(v));
  }
  get innerHTML() { throw new Error("minidom: reading innerHTML is not supported"); }
  set innerHTML(v) {
    if (v !== "") throw new Error("minidom: innerHTML only supports clearing with \"\"");
    for (const n of this.childNodes) n.parentNode = null;
    this.childNodes = [];
  }

  // --- selectors ------------------------------------------------------------
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const groups = parseSelector(sel);
    const out = [];
    walk(this, (node) => {
      if (node !== this && groups.some((g) => matchesChain(node, g, this))) out.push(node);
    });
    return out;
  }
  matches(sel) { return parseSelector(sel).some((g) => matchesChain(this, g, null)); }
  closest(sel) {
    let n = this;
    while (n && n.nodeType === 1) {
      if (n.matches(sel)) return n;
      n = n.parentNode;
    }
    return null;
  }

  // --- events ---------------------------------------------------------------
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const fns = this.listeners.get(type);
    if (fns) fns.splice(fns.indexOf(fn) >>> 0, fns.indexOf(fn) < 0 ? 0 : 1);
  }
  dispatchEvent(event) {
    event.target = event.target || this;
    let node = this;
    while (node) {
      event.currentTarget = node;
      for (const fn of [...(node.listeners.get(event.type) || [])]) {
        fn.call(node, event);
        if (event.stopped) return;
      }
      if (!event.bubbles) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }
  click(init = {}) { this.dispatchEvent(makeEvent("click", { bubbles: true, ...init })); }
  focus() { this.focused = true; this.ownerDocument.activeElement = this; }
  blur() { this.focused = false; }

  // --- layout stand-ins -----------------------------------------------------
  getBoundingClientRect() {
    const r = this.rect;
    return { ...r, right: r.left + r.width, bottom: r.top + r.height,
             x: r.left, y: r.top, id: ++RECT_COUNTER };
  }
  scrollIntoView(opts) { this.scrollCalls.push(opts || {}); }
}

class Style {
  constructor() { this.props = new Map(); }
  setProperty(name, value) { this.props.set(name, String(value)); }
  getPropertyValue(name) { return this.props.get(name) || ""; }
}
// Style properties are plain assignments in app.js (el.style.left = "5%"), so
// record them as ordinary fields too; `props` only holds setProperty() calls.
for (const prop of ["left", "top", "width", "height", "background", "display",
                    "maxHeight", "transform", "color", "visibility", "opacity"]) {
  Object.defineProperty(Style.prototype, prop, {
    get() { return this["_" + prop] || ""; },
    set(v) { this["_" + prop] = String(v); },
  });
}

class ClassList {
  constructor(el) { this.el = el; }
  get set() { return new Set(this.el.className.split(/\s+/).filter(Boolean)); }
  write(set) { this.el.className = [...set].join(" "); }
  add(...cs) { const s = this.set; cs.forEach((c) => s.add(c)); this.write(s); }
  remove(...cs) { const s = this.set; cs.forEach((c) => s.delete(c)); this.write(s); }
  contains(c) { return this.set.has(c); }
  toggle(c, force) {
    const s = this.set;
    const on = force === undefined ? !s.has(c) : !!force;
    if (on) s.add(c); else s.delete(c);
    this.write(s);
    return on;
  }
  get value() { return this.el.className; }
}

function makeDataset(el) {
  const toAttr = (k) => "data-" + k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
  return new Proxy({}, {
    get: (_t, k) => (typeof k === "string" ? (el.getAttribute(toAttr(k)) ?? undefined) : undefined),
    set: (_t, k, v) => { el.setAttribute(toAttr(k), v); return true; },
    has: (_t, k) => el.hasAttribute(toAttr(k)),
  });
}

function initCanvas(canvas) {
  canvas.width = 0;
  canvas.height = 0;
  // Every draw is recorded, since there are no pixels to inspect. A source
  // canvas's size is snapshotted at draw time: callers free their canvases
  // afterwards by setting width/height to 0, which would otherwise erase the
  // very numbers a test is checking.
  canvas.draws = [];
  canvas.getContext = () => ({
    canvas,
    set fillStyle(value) { canvas.draws.push({ op: "fillStyle", value }); },
    fillRect: (...args) => canvas.draws.push({ op: "fillRect", args }),
    drawImage: (src, ...args) => canvas.draws.push({
      op: "drawImage", src, srcWidth: src.width, srcHeight: src.height, args,
    }),
    setTransform: () => {},
    // Paths and text (the topic map, #104): recorded the same way.
    set strokeStyle(value) { canvas.draws.push({ op: "strokeStyle", value }); },
    set globalAlpha(value) { canvas.draws.push({ op: "globalAlpha", value }); },
    set lineWidth(value) {},
    set font(value) {},
    set textAlign(value) {},
    set textBaseline(value) {},
    clearRect: () => canvas.draws.push({ op: "clearRect" }),
    beginPath: () => {},
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arc: (...args) => canvas.draws.push({ op: "arc", args }),
    fill: () => canvas.draws.push({ op: "fill" }),
    stroke: () => canvas.draws.push({ op: "stroke" }),
    fillText: (text, ...args) => canvas.draws.push({ op: "fillText", text, args }),
    measureText: (text) => ({ width: String(text).length * 6 }),
  });
  canvas.toBlob = (cb, type) =>
    cb({ type, isBlob: true, canvas, width: canvas.width, height: canvas.height });
  // A stand-in PNG; the size is recorded the same way toBlob records it.
  canvas.toDataURL = (type) => {
    canvas.encoded = { type, width: canvas.width, height: canvas.height };
    return `data:${type || "image/png"};base64,iVBORw0KGgo=`;
  };
}

function asNode(node, doc) {
  if (node && node.nodeType) return node;
  return new TextNode(node == null ? "" : node);
}

function walk(node, visit) {
  visit(node);
  for (const child of node.childNodes || []) if (child.nodeType === 1) walk(child, visit);
}

export function makeEvent(type, init = {}) {
  return {
    type, bubbles: !!init.bubbles, defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
    ...init,
  };
}

// --- selector engine ----------------------------------------------------------
// Supports what app.js actually uses: tag, #id, .class, [attr], [attr=value],
// compounds of those, and descendant combinators.

const selectorCache = new Map();

function parseSelector(sel) {
  if (selectorCache.has(sel)) return selectorCache.get(sel);
  const groups = sel.split(",").map((part) =>
    part.trim().split(/\s+/).filter(Boolean).map(parseCompound));
  selectorCache.set(sel, groups);
  return groups;
}

function parseCompound(text) {
  const out = { tag: null, id: null, classes: [], attrs: [] };
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:=["']?([^\]"']*)["']?)?\]/g;
  let consumed = 0;
  let m;
  while ((m = re.exec(text))) {
    consumed += m[0].length;
    if (m[1]) out.tag = m[1].toUpperCase();
    else if (m[2]) out.id = m[2];
    else if (m[3]) out.classes.push(m[3]);
    else if (m[4] !== undefined) out.attrs.push([m[4], m[5]]);
  }
  if (consumed !== text.length) throw new Error(`minidom: unsupported selector "${text}"`);
  return out;
}

function matchesCompound(node, c) {
  if (c.tag && node.tagName.toUpperCase() !== c.tag) return false;
  if (c.id && node.id !== c.id) return false;
  for (const cls of c.classes) if (!node.classList.contains(cls)) return false;
  for (const [name, value] of c.attrs) {
    if (!node.hasAttribute(name)) return false;
    if (value !== undefined && node.getAttribute(name) !== value) return false;
  }
  return true;
}

// Right-to-left, the way real engines do it: the last compound must match the
// node, and each earlier one must match some ancestor.
function matchesChain(node, chain, scope) {
  if (!matchesCompound(node, chain[chain.length - 1])) return false;
  let i = chain.length - 2;
  let n = node.parentNode;
  while (i >= 0) {
    if (!n || n === scope?.parentNode || n.nodeType !== 1) return false;
    if (matchesCompound(n, chain[i])) i--;
    n = n.parentNode;
  }
  return true;
}

// --- a minimal HTML parser ------------------------------------------------------
// index.html is hand-written and well formed; this handles tags, attributes,
// void elements, comments and text. Anything it cannot read, it reports.

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input",
                      "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT = new Set(["script", "style"]);

export function parseHtml(html, doc) {
  const root = doc.createElement("html-root");
  const stack = [root];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (lt > i) {
      const text = html.slice(i, lt);
      if (text.trim()) stack[stack.length - 1].appendChild(new TextNode(decode(text)));
    }
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!", lt)) {              // doctype
      i = html.indexOf(">", lt) + 1;
      continue;
    }
    const gt = findTagEnd(html, lt);
    const inner = html.slice(lt + 1, gt).trim();
    if (inner.startsWith("/")) {
      const name = inner.slice(1).trim().toLowerCase();
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].tagName === name.toUpperCase()) { stack.length = s; break; }
      }
      i = gt + 1;
      continue;
    }
    const selfClosing = inner.endsWith("/");
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const name = (body.match(/^[\w-]+/) || [""])[0].toLowerCase();
    if (!name) throw new Error(`minidom: cannot parse tag at offset ${lt}`);
    const node = doc.createElement(name);
    const ATTR = /([\w:.-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    for (const [, key, dq, sq, bare] of body.slice(name.length).matchAll(ATTR)) {
      const value = dq ?? sq ?? bare ?? "";
      node.setAttribute(key, decode(value));
    }
    stack[stack.length - 1].appendChild(node);
    i = gt + 1;
    if (selfClosing || VOID.has(name)) continue;
    if (RAW_TEXT.has(name)) {                      // skip script/style bodies
      const close = html.indexOf(`</${name}`, i);
      i = close < 0 ? html.length : html.indexOf(">", close) + 1;
      continue;
    }
    stack.push(node);
  }
  return root;
}

// Attribute values can contain ">", so find the end outside of quotes.
function findTagEnd(html, from) {
  let quote = null;
  for (let i = from + 1; i < html.length; i++) {
    const ch = html[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  throw new Error(`minidom: unterminated tag at offset ${from}`);
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: "\u00a0",
                   rsquo: "\u2019", times: "\u00d7", hellip: "\u2026" };
function decode(text) {
  return text.replace(/&(#?\w+);/g, (m, name) => ENTITIES[name] ?? m);
}

// --- the document -----------------------------------------------------------

export function createDocument(html) {
  const doc = {
    nodeType: 9,
    listeners: new Map(),
    activeElement: null,
    title: "",
    createElement(tag) { return new Element(tag, doc); },
    // SVG (the reader's ink layer, #121): an element like any other here.
    createElementNS(_ns, tag) {
      const node = new Element(tag, doc);
      node.tagName = String(tag); // SVG keeps its case: "path", "g", "svg"
      return node;
    },
    createTextNode(text) { return new TextNode(text); },
    addEventListener(type, fn) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push(fn);
    },
    removeEventListener() {},
    dispatchEvent(event) {
      for (const fn of [...(doc.listeners.get(event.type) || [])]) fn.call(doc, event);
    },
    querySelector: (sel) => doc.root.querySelector(sel),
    querySelectorAll: (sel) => doc.root.querySelectorAll(sel),
  };
  doc.root = parseHtml(html, doc);
  doc.body = doc.root.querySelector("body") || doc.createElement("body");
  if (!doc.body.parentNode) doc.root.appendChild(doc.body);
  doc.documentElement = doc.root.querySelector("html") || doc.root;
  doc.scrollingElement = doc.documentElement;
  doc.head = doc.root.querySelector("head") || doc.createElement("head");
  return doc;
}
