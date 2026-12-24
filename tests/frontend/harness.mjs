/**
 * Loads frontend/app.js against the real frontend/index.html in a vm context,
 * with programmable stands-in for the things a terminal has no version of:
 * PDF.js, fetch, the clipboard, IntersectionObserver and file downloads.
 *
 * Because the markup is the real one, these tests also fail when an element the
 * code reaches for is renamed or removed.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createDocument, makeEvent, Element } from "./minidom.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

/**
 * A stand-in PDF document. Pages are `width` x `height` at scale 1.
 * `text` maps a page number to items in frontend/mathdetect.js's shape
 * ({ str, x, y, w, h, font }, page fractions); they are served the way PDF.js
 * serves text content, with fonts resolvable through page.commonObjs.
 */
function fakePdf({ pages = 12, width = 612, height = 792, text = {} } = {}) {
  const rendered = [];
  const doc = {
    numPages: pages,
    destroyed: false,
    rendered,                       // [{ page, scale, canvas }] in render order
    destroy() { doc.destroyed = true; },
    getPage: (num) => Promise.resolve({
      getViewport: ({ scale }) => ({
        width: width * scale, height: height * scale, scale,
        // PDF space (origin bottom-left) to viewport space, as PDF.js does.
        convertToViewportPoint: (x, y) => [x * scale, (height - y) * scale],
      }),
      render: ({ canvasContext, viewport }) => {
        const canvas = canvasContext.canvas;
        // Size is snapshotted: the caller frees the canvas when it is done.
        rendered.push({ page: num, scale: viewport.scale, canvas,
                        width: canvas.width, height: canvas.height });
        return { promise: Promise.resolve() };
      },
      getTextContent: () => Promise.resolve({ items: pdfjsItems(text[num] || [], width, height) }),
      getOperatorList: () => Promise.resolve({}),
      commonObjs: {
        has: (name) => name.startsWith("font:"),
        get: (name) => ({ name: name.slice(5) }),
      },
    }),
  };
  return doc;
}

/** mathdetect-shaped items -> PDF.js text items (transform in PDF space). */
function pdfjsItems(items, width, height) {
  return items.map((it) => ({
    str: it.str,
    width: it.w * width,
    transform: [it.h * height, 0, 0, it.h * height, it.x * width, height - it.y * height],
    fontName: "font:" + it.font,
  }));
}

export function load({ pdf = fakePdf() } = {}) {
  const document = createDocument(readFileSync(root + "frontend/index.html", "utf8"));

  const calls = {
    fetches: [],        // { url, method, body }
    downloads: [],      // { filename, blob }
    clipboard: [],      // strings
    observed: [],       // elements handed to IntersectionObserver.observe
    observers: [],
    resizeObservers: [], // ResizeObservers, with the elements they watch
  };
  /** Queue of responses for api(); each entry is { ok, status, json }. */
  const responses = [];

  const blobsByUrl = new Map();
  const windowListeners = new Map();
  const win = {
    innerHeight: 900, innerWidth: 1400, devicePixelRatio: 1, scrollY: 0,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const fns = windowListeners.get(type) || [];
      const i = fns.indexOf(fn);
      if (i >= 0) fns.splice(i, 1);
    },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { hash: "" },
    scrollTo() {},
  };

  const ctx = {
    console, clearTimeout, setInterval, clearInterval,
    // The app's own timers still fire while a test runs, but don't keep a
    // finished test file alive (the toast clears itself after seconds).
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      if (t && t.unref) t.unref();
      return t;
    },
    Promise, JSON, Math, Date, Error, Set, Map, Array, Object, String, Number,
    encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isNaN, URLSearchParams,
    document,
    window: win,
    localStorage: {
      store: new Map(),
      getItem(k) { return this.store.has(k) ? this.store.get(k) : null; },
      setItem(k, v) { this.store.set(k, String(v)); },
    },
    navigator: { clipboard: { writeText: (t) => { calls.clipboard.push(t); return Promise.resolve(); } } },
    CSS: { escape: (s) => String(s).replace(/"/g, '\\"') },
    Blob: class { constructor(parts, opts) { this.parts = parts; this.type = (opts || {}).type; } },
    URL: {
      createObjectURL(blob) {
        const url = `blob:fake-${blobsByUrl.size}`;
        blobsByUrl.set(url, blob);
        return url;
      },
      revokeObjectURL() {},
    },
    pdfjsLib: {
      GlobalWorkerOptions: {},
      getDocument: () => ({ promise: Promise.resolve(pdf) }),
      renderTextLayer: () => ({ promise: Promise.resolve() }),
    },
    // Never fires by itself; a test calls ro.cb([{ contentRect: { width } }]).
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.elements = []; calls.resizeObservers.push(this); }
      observe(el) { this.elements.push(el); }
      unobserve(el) { this.elements = this.elements.filter((e) => e !== el); }
      disconnect() { this.elements = []; }
    },
    IntersectionObserver: class {
      constructor(cb, opts) {
        this.cb = cb;
        this.opts = opts;
        this.elements = [];
        calls.observers.push(this);
      }
      observe(el) { this.elements.push(el); calls.observed.push(el); }
      unobserve(el) { this.elements = this.elements.filter((e) => e !== el); }
      disconnect() { this.elements = []; }
      /** Report the given elements (default: all of them) as on screen. */
      trigger(els) {
        const targets = els || [...this.elements];
        this.cb(targets.map((target) => ({ target, isIntersecting: true })), this);
      }
    },
    // Frames run on the next tick; await h.settle() to let them draw.
    requestAnimationFrame: (fn) => setTimeout(() => fn(0), 0),
    // For `v instanceof Node` (renderPaperInfo); minidom's elements are the nodes.
    Node: Element,
    fetch: (url, opts = {}) => {
      calls.fetches.push({
        url,
        method: opts.method || "GET",
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      // An empty list is the least surprising default: most routes return one,
      // and the start-up render walks it.
      const next = responses.shift() || { ok: true, status: 200, json: [] };
      return Promise.resolve({
        ok: next.ok !== false,
        status: next.status || 200,
        statusText: next.statusText || "OK",
        json: () => Promise.resolve(next.json),
      });
    },
  };
  // Downloads are anchors with a download attribute that get clicked; record
  // them (with the blob they point at) rather than letting them vanish.
  const create = document.createElement;
  document.createElement = (tag) => {
    const el = create.call(document, tag);
    if (String(tag).toLowerCase() === "a") {
      const click = el.click.bind(el);
      el.click = (init) => {
        if (el.download) {
          const blob = blobsByUrl.get(el.href);
          calls.downloads.push({ filename: el.download, blob, canvas: blob && blob.canvas });
        }
        click(init);
      };
    }
    return el;
  };

  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // The page loads mathdetect.js before app.js; so does the harness.
  vm.runInContext(readFileSync(root + "frontend/mathdetect.js", "utf8"), ctx);
  vm.runInContext(readFileSync(root + "frontend/app.js", "utf8"), ctx);

  const run = (code) => vm.runInContext(code, ctx);
  return {
    ctx, document, calls, pdf, run, makeEvent,
    win,
    windowListeners,
    /** `const`/`let` at a script's top level are lexical, not global properties. */
    lex: (name) => run(name),
    set: (name, value) => run(`${name} = ${JSON.stringify(value)}`),
    /** Queue the next api() response(s). */
    reply: (...rs) => responses.push(...rs),
    $: (sel) => document.querySelector(sel),
    $$: (sel) => document.querySelectorAll(sel),
    /** Let queued microtasks (and 0ms timers) run. */
    settle: (ms = 0) => new Promise((r) => setTimeout(r, ms)),
  };
}

export { fakePdf };

/**
 * Pretend the viewer has `n` rendered pages, the way loadPdf would leave them.
 * Returns the page records so a test can read their overlay layers.
 */
export function withRenderedPages(h, n = 6) {
  const pages = [];
  for (let i = 1; i <= n; i++) {
    const div = h.document.createElement("div");
    div.className = "page";
    div.dataset.page = String(i);
    div.rect = { left: 0, top: (i - 1) * 800, width: 600, height: 800 };
    const hlLayer = h.document.createElement("div");
    hlLayer.className = "hl-layer";
    div.appendChild(hlLayer);
    h.$("#pages").appendChild(div);
    pages.push({ num: i, div, hlLayer, rendered: true, base: { width: 612, height: 792 } });
  }
  // `state` is lexical, but evaluating it hands back the same object, so the
  // viewer's page list can be populated directly.
  h.lex("state").pages = pages;
  return pages;
}
