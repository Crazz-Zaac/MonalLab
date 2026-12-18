/**
 * Figure-gallery helpers (#63) — the project's first frontend test.
 *
 * frontend/app.js is a plain script, not a module, so it is run here in a vm
 * context against a stub DOM and its functions are then called directly. That
 * is enough for the gallery's pure logic (which region a figure resolves to,
 * what the export is named, what text a saved figure carries) and it also
 * catches the whole file failing to parse or to wire up an element that
 * index.html does not have.
 *
 * It deliberately does NOT cover rendering, canvas work or pointer handling —
 * those need a real browser. Run with: node --test tests/frontend/
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = fileURLToPath(new URL("../../", import.meta.url));

// A DOM stand-in: every property access yields something chainable, so the
// module-level wiring at the end of app.js runs without a document.
const stub = () => new Proxy({}, {
  get(_t, k) {
    if (k === "style" || k === "dataset" || k === "classList") return stub();
    if (k === "textContent" || k === "value" || k === "id") return "";
    if (k === "length") return 0;
    if (k === Symbol.iterator) return function* () {};
    return () => stub();
  },
  set: () => true,
});

function loadApp() {
  const ctx = {
    console, setTimeout, clearTimeout, Promise, JSON, Math, Date, URL,
    pdfjsLib: { GlobalWorkerOptions: {}, renderTextLayer: () => {} },
    document: {
      querySelector: () => stub(),
      querySelectorAll: () => [],
      createElement: () => stub(),
      addEventListener: () => {},
      body: stub(), documentElement: stub(), scrollingElement: stub(),
    },
    window: {
      addEventListener: () => {}, getSelection: () => null,
      location: { hash: "" },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { clipboard: {} },
    fetch: () => Promise.reject(new Error("no network in this test")),
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    CSS: { escape: (s) => s },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(root + "frontend/app.js", "utf8"), ctx);
  // `const`/`let` at the top level of a script are lexical, not properties of
  // the global object, so reach those by evaluating in the same context.
  const run = (code) => vm.runInContext(code, ctx);
  return {
    ctx,
    run,
    set: (name, value) => run(`${name} = ${JSON.stringify(value)}`),
  };
}

// Values built inside the vm have that context's Object.prototype, so a strict
// deepEqual against a value from this one fails on the prototype alone. Compare
// the structure instead.
const sameShape = (got, want, msg) =>
  assert.deepEqual(JSON.parse(JSON.stringify(got)), want, msg);

const figure = (over) => ({
  kind: "figure", label: "Figure 3", caption: "Our architecture.",
  page: 4, region: null, ...over,
});

const PAPER = {
  paper_id: "ying2018graph", title: "Graph CNNs", year: 2018,
  authors: ["Rex Ying", "Jiaxuan You"], venue: "KDD",
  highlights: [
    // A near-miss that must not be mistaken for Figure 3.
    { id: "h1", page: 4, text: "Figure 30: a different figure entirely",
      rects: [{ x: 0, y: 0.1, w: 1, h: 0.2 }] },
    { id: "h2", page: 4, text: "Figure 3: Our architecture.",
      rects: [{ x: 0, y: 0.5, w: 1, h: 0.3 }] },
  ],
};

test("a drag is normalised whichever corner it starts from", () => {
  const { ctx } = loadApp();
  sameShape(
    ctx.rectBetween({ x: 0.8, y: 0.6 }, { x: 0.2, y: 0.1 }),
    { x: 0.2, y: 0.1, w: 0.6, h: 0.5 },
  );
});

test("a region you drew is found again through its highlight", () => {
  const { ctx, set } = loadApp();
  set("state.paper", PAPER);

  sameShape(ctx.figRegion(figure()), { x: 0, y: 0.5, w: 1, h: 0.3 });
  assert.equal(ctx.savedFigureHighlight(figure()).id, "h2",
    '"Figure 3:" must not match "Figure 30:"');
  assert.equal(ctx.figRegion(figure({ label: "Figure 9" })), null);
});

test("a detected region takes precedence over a drawn one", () => {
  const { ctx, set } = loadApp();
  set("state.paper", PAPER);
  const detected = { x: 0, y: 0.2, w: 1, h: 0.1 };

  sameShape(ctx.figRegion(figure({ region: detected })), detected);
});

test("the export carries the citation key", () => {
  const { ctx, run, set } = loadApp();
  set("state.paper", PAPER);

  assert.equal(ctx.figureFileName(figure()), "ying2018graph-figure-3-p4");
  assert.equal(
    ctx.figureCaptionText(figure()),
    "Figure 3: Our architecture.\n"
    + "— Graph CNNs, Ying et al. · 2018 · KDD, p. 4. \\cite{ying2018graph}",
  );
  // What a saved figure is searchable by: the label, then the caption.
  assert.equal(run("figText")(figure()), "Figure 3: Our architecture.");
});

test("the kind filter narrows the gallery", () => {
  const { ctx, run, set } = loadApp();
  set("state.figures", {
    figures: [figure(), figure({ kind: "table", label: "Table 1" })],
  });

  run('figView.kind = "table"');
  sameShape(ctx.visibleFigures().map((f) => f.label), ["Table 1"]);
  run('figView.kind = "all"');
  assert.equal(ctx.visibleFigures().length, 2);
});

test("every element app.js reaches for exists in index.html", () => {
  const js = readFileSync(root + "frontend/app.js", "utf8");
  const html = readFileSync(root + "frontend/index.html", "utf8");
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const used = new Set([
    ...[...js.matchAll(/\$\("#([A-Za-z0-9_-]+)"\)/g)].map((m) => m[1]),
    ...[...js.matchAll(/querySelectorAll?\("#([A-Za-z0-9_-]+)/g)].map((m) => m[1]),
  ]);

  assert.deepEqual([...used].filter((id) => !ids.has(id)), []);
});
