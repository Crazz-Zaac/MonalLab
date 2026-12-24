/**
 * Collapsible navigation and reader panel (#82), driven through the real
 * index.html: the toggles, their keyboard shortcuts, persistence (including
 * the inline script that applies it before the first paint), the re-fit of the
 * page into the reclaimed width, and the accessibility of the toggles.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { load, withRenderedPages } from "./harness.mjs";

const root = (h) => h.document.documentElement;
const key = (h, k) => h.document.dispatchEvent({ type: "keydown", key: k, preventDefault() {} });

async function app() {
  const h = load();
  await h.settle(5);
  h.calls.fetches.length = 0;
  return h;
}

/** A reader with a PDF open in fit-to-width mode, #pages `width` px wide. */
async function reader(width = 600) {
  const h = await app();
  const state = h.lex("state");
  state.paperId = "p";
  state.paper = { paper_id: "p", title: "P", highlights: [
    { id: "h1", page: 1, text: "x", color: "yellow", rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.05 }] },
  ] };
  state.pdfDoc = h.pdf;
  withRenderedPages(h, 3);
  h.run('currentView = "reader"');
  h.$("#pages").clientWidth = width;
  h.$("#pages").clientHeight = 800;
  h.lex("fitToWidth")();
  await h.settle(20);
  return h;
}

// --- the toggles -------------------------------------------------------------

test("the menu collapses to an icon rail and back, by button", async () => {
  const h = await app();
  const btn = h.$("#nav-toggle");
  assert.equal(btn.getAttribute("aria-expanded"), "true");

  btn.click();
  assert.equal(root(h).getAttribute("data-nav"), "rail");
  assert.equal(btn.getAttribute("aria-expanded"), "false");
  assert.equal(btn.querySelector(".nt-label").textContent, "Expand menu");
  assert.equal(h.ctx.localStorage.getItem("monal-nav"), "rail");

  btn.click();
  assert.equal(root(h).getAttribute("data-nav"), null);
  assert.equal(btn.getAttribute("aria-expanded"), "true");
  assert.equal(btn.querySelector(".nt-label").textContent, "Collapse");
  assert.equal(h.ctx.localStorage.getItem("monal-nav"), "open");
});

test("the reader panel hides behind a rail and comes back, by button", async () => {
  const h = await app();
  h.run('currentView = "reader"');

  h.$("#panel-hide").click();
  assert.equal(root(h).getAttribute("data-panel"), "closed");
  assert.equal(h.$("#panel-hide").getAttribute("aria-expanded"), "false");
  assert.equal(h.$("#panel-rail").getAttribute("aria-expanded"), "false");
  assert.equal(h.ctx.localStorage.getItem("monal-panel"), "closed");

  h.$("#panel-rail").click();
  assert.equal(root(h).getAttribute("data-panel"), null);
  assert.equal(h.$("#panel-rail").getAttribute("aria-expanded"), "true");
  assert.equal(h.ctx.localStorage.getItem("monal-panel"), "open");
});

test("L toggles the menu anywhere; P toggles the panel in the reader only", async () => {
  const h = await app();
  h.run('currentView = "home"');

  key(h, "l");
  assert.equal(root(h).getAttribute("data-nav"), "rail");
  key(h, "p");
  assert.equal(root(h).getAttribute("data-panel"), null, "no reader panel on the home view");

  h.run('currentView = "reader"');
  key(h, "P");
  assert.equal(root(h).getAttribute("data-panel"), "closed");
  key(h, "L");
  assert.equal(root(h).getAttribute("data-nav"), null);
});

test("typing an l or a p in a field toggles nothing", async () => {
  const h = await app();
  h.run('currentView = "reader"');
  const input = h.$("#hls-q");

  for (const k of ["l", "p"]) {
    h.document.dispatchEvent({ type: "keydown", key: k, target: input, preventDefault() {} });
  }

  assert.equal(root(h).getAttribute("data-nav"), null);
  assert.equal(root(h).getAttribute("data-panel"), null);
});

// --- persistence -------------------------------------------------------------

/** Runs index.html's inline script and returns what it set on <html>. */
function firstPaint(saved, hash = "", width = 1440) {
  const html = readFileSync(new URL("../../frontend/index.html", import.meta.url), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const attrs = {};
  vm.runInNewContext(script, {
    localStorage: { getItem: (k) => (k in saved ? saved[k] : null) },
    location: { hash },
    document: { documentElement: { setAttribute: (k, v) => { attrs[k] = v; } } },
    matchMedia: (q) => ({ matches: width <= Number(q.match(/max-width: (\d+)px/)[1]) }),
  });
  return attrs;
}

test("on a narrow screen the first paint has the menu as icons, whatever is saved", () => {
  assert.deepEqual(firstPaint({ "monal-nav": "open" }, "#/home", 390), { "data-nav": "rail" });
  assert.deepEqual(firstPaint({ "monal-nav": "open" }, "#/home", 1000), {}, "1000 px is not narrow");
});

test("the saved layout is applied before the first paint, by index.html's inline script", () => {
  assert.deepEqual(firstPaint({ "monal-nav": "rail", "monal-panel": "closed" }),
    { "data-nav": "rail", "data-panel": "closed" });
  // "open" (or nothing saved) leaves the default layout alone.
  assert.deepEqual(firstPaint({ "monal-nav": "open" }), {});
});

test("the first paint of an open paper has the menu as icons, unless expanded there", () => {
  for (const hash of ["#/paper/kipf2017?page=2", "#/reader"]) {
    assert.deepEqual(firstPaint({ "monal-nav": "open" }, hash), { "data-nav": "rail" });
    assert.deepEqual(firstPaint({ "monal-nav-reader-v2": "open" }, hash), {});
  }
  assert.deepEqual(firstPaint({}, "#/papers"), {});
});

test("the menu collapses for reading and comes back, remembering each choice", async () => {
  const h = await app();
  const show = h.lex("showView");

  show("papers");
  assert.equal(root(h).getAttribute("data-nav"), null);
  show("reader");
  assert.equal(root(h).getAttribute("data-nav"), "rail");
  assert.equal(h.$("#nav-toggle").getAttribute("aria-expanded"), "false");

  key(h, "l"); // expanded while reading: kept for the reader only
  show("papers");
  key(h, "l");
  assert.equal(root(h).getAttribute("data-nav"), "rail");
  show("reader");
  assert.equal(root(h).getAttribute("data-nav"), null);
});

test("on load, the toggles reflect a layout restored from storage", async () => {
  // As if the inline script had already applied a saved layout.
  const h = load();
  root(h).setAttribute("data-nav", "rail");
  root(h).setAttribute("data-panel", "closed");
  h.lex("syncLayoutControls")();

  assert.equal(h.$("#nav-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(h.$("#nav-toggle").querySelector(".nt-glyph").textContent, "»");
  assert.equal(h.$("#panel-rail").getAttribute("aria-expanded"), "false");
});

// --- the page grows into the reclaimed width ------------------------------------

test("hiding the panel re-fits the page to the wider column, keeping the fit mode", async () => {
  const h = await reader(600);
  const state = h.lex("state");
  const before = state.scale;
  assert.equal(state.fitMode, "width");

  h.$("#panel-hide").click();
  h.$("#pages").clientWidth = 900; // the column the browser lays out after the snap
  await h.settle(200);

  assert.equal(state.fitMode, "width", "still fit-to-width, not a fixed zoom");
  assert.ok(state.scale > before, `scale ${before} -> ${state.scale}`);
  // Re-rendered at the new scale, not a stretched bitmap.
  assert.ok(h.pdf.rendered.some((r) => r.scale === state.scale), "pages drawn at the new scale");
});

test("fit-page mode is re-applied too", async () => {
  const h = await reader(600);
  const state = h.lex("state");
  h.lex("fitToPage")();
  await h.settle(20);
  const before = state.scale;

  h.$("#nav-toggle").click();
  h.$("#pages").clientWidth = 1200;
  h.$("#pages").clientHeight = 1400;
  await h.settle(200);

  assert.equal(state.fitMode, "page");
  assert.ok(state.scale > before);
});

test("a manual zoom is left alone: only a fit mode follows the width", async () => {
  const h = await reader(600);
  const state = h.lex("state");
  h.lex("applyScale")(1.5); // a manual zoom drops the fit mode
  await h.settle(20);

  h.$("#panel-hide").click();
  h.$("#pages").clientWidth = 900;
  await h.settle(200);

  assert.equal(state.fitMode, null);
  assert.equal(state.scale, 1.5);
});

test("collapsing the menu from another view re-fits when the reader is shown", async () => {
  const h = await reader(600);
  h.run('currentView = "papers"');

  h.$("#nav-toggle").click();
  await h.settle(200);

  assert.equal(h.lex("readerNeedsRefit"), true, "deferred: the hidden reader is 0 px wide");
});

test("highlight overlays stay page-relative after the re-fit", async () => {
  const h = await reader(600);

  h.$("#panel-hide").click();
  h.$("#pages").clientWidth = 900;
  await h.settle(200);

  const page = h.lex("state").pages[0];
  assert.ok(page.hlLayer, "page 1 was re-rendered");
  const mark = page.hlLayer.querySelector(".hl-rect") || page.hlLayer.childNodes[0];
  assert.ok(mark, "its highlight is drawn again");
  assert.equal(mark.style.left, "10%");
  assert.equal(mark.style.top, "20%");
  assert.equal(mark.style.width, "30%");
});

// --- accessibility -----------------------------------------------------------------

test("focus moves to the rail when the panel hides under it, and back", async () => {
  const h = await app();
  h.run('currentView = "reader"');
  h.$("#panel-hide").focus();

  h.$("#panel-hide").click();
  assert.equal(h.document.activeElement && h.document.activeElement.id, "panel-rail");

  h.$("#panel-rail").click();
  assert.equal(h.document.activeElement && h.document.activeElement.id, "panel-hide");
});

test("each toggle is named by its visible text and says what it controls", async () => {
  const h = await app();
  for (const id of ["#nav-toggle", "#panel-hide", "#panel-rail"]) {
    const b = h.$(id);
    // No aria-label overriding the visible text (WCAG 2.5.3, as for #theme).
    assert.equal(b.getAttribute("aria-label"), null, `${id} has an aria-label`);
    assert.ok(b.getAttribute("aria-expanded"), `${id} has aria-expanded`);
    assert.ok(h.$("#" + b.getAttribute("aria-controls")), `${id} controls a real element`);
  }
  // The glyphs are decoration; the words carry the name.
  assert.match(h.$("#panel-hide").textContent, /Hide/);
  assert.equal(h.$("#panel-rail").querySelector("span").textContent, "Paper panel");
});

test("a re-fit keeps each drawn page's picture, stretched, until the sharp one is drawn (no flash)", async () => {
  const h = await reader(600);
  const state = h.lex("state");
  const p1 = state.pages[0];
  // A page as renderPage leaves it: its canvas and highlight layer.
  const old = h.document.createElement("canvas");
  const hl = h.document.createElement("div");
  hl.className = "hl-layer";
  p1.div.append(old, hl);
  p1.div.style.width = "600px";
  p1.div.style.height = "776px";
  p1.rendered = true;
  // Hold the next render until the test lets it finish.
  let finish;
  const gate = new Promise((r) => { finish = r; });
  const getPage = h.pdf.getPage;
  h.pdf.getPage = (n) => getPage(n).then((pg) => ({ ...pg, render: (a) => { pg.render(a); return { promise: gate }; } }));

  const from = state.scale;
  h.lex("applyScale")(from * 1.5, true);
  await h.settle(5);
  const stale = p1.div.querySelector(".page-stale");
  assert.equal(!!stale, true, "the old picture stays on the page");
  assert.equal([...stale.querySelectorAll("canvas")].includes(old), true);
  assert.equal([...stale.querySelectorAll(".hl-layer")].includes(hl), true);
  assert.equal(p1.div.querySelectorAll("canvas").length - stale.querySelectorAll("canvas").length, 1,
    "beside it, only the new canvas being drawn");
  assert.equal(stale.style.transform, "scale(1.5)");
  assert.equal(stale.style.width, "600px");

  // Rescaled again before the render ends: one stale layer, scaled from the
  // zoom it was drawn at.
  h.lex("applyScale")(from * 2, true);
  assert.equal(p1.div.querySelectorAll(".page-stale").length, 1);
  assert.equal(p1.div.querySelector(".page-stale").style.transform, "scale(2)");

  finish();
  await h.settle(20);
  assert.equal(p1.div.querySelectorAll(".page-stale").length, 0, "gone once the sharp picture is drawn");
  assert.equal(old.width, 0, "and its memory released");
});

// A drawn page as renderPage leaves it, for the tests below.
function drawn(h, p) {
  const c = h.document.createElement("canvas");
  c.width = 1200; c.height = 1552;
  p.div.append(c);
  p.div.style.width = "600px";
  p.div.style.height = "776px";
  p.rendered = true;
  return c;
}

test("a stretched picture on a page that is now far away is let go, not kept for good", async () => {
  const h = await reader(600);
  const state = h.lex("state");
  const p1 = state.pages[0];
  // Hold every render, so nothing redraws page 1 behind the test's back.
  h.pdf.getPage = () => new Promise(() => {});
  const old = drawn(h, p1);
  h.lex("applyScale")(state.scale * 2, true);
  p1.rendering = false; // not being drawn: the zoom pushed it out of view
  assert.equal(!!p1.div.querySelector(".page-stale"), true);
  h.lex("onIntersect")([{ target: p1.div, isIntersecting: false }]);
  assert.equal(p1.div.querySelectorAll(".page-stale").length, 0, "far away: its old picture goes");
  assert.equal(old.width, 0, "and its memory with it");
});

test("a render a newer re-fit overtook leaves that re-fit's stretched picture alone", async () => {
  const h = await reader(600);
  const state = h.lex("state");
  const p1 = state.pages[0];
  drawn(h, p1);
  // Each render waits for its own gate, so the test decides which ends first.
  const gates = [];
  const getPage = h.pdf.getPage;
  h.pdf.getPage = (n) => getPage(n).then((pg) => ({ ...pg, render: (a) => {
    pg.render(a);
    let open; const promise = new Promise((r) => { open = r; });
    if (n === 1) gates.push(open);
    return { promise };
  } }));
  const from = state.scale;
  h.lex("applyScale")(from * 1.5, true);
  await h.settle(5);
  h.lex("applyScale")(from * 2, true);
  await h.settle(5);
  assert.equal(gates.length, 2, "page 1 is being drawn twice: once per zoom");
  gates[0](); // the first zoom's render ends first
  await h.settle(10);
  assert.equal(p1.div.querySelectorAll(".page-stale").length, 1,
    "still the stretched picture: the second zoom's canvas isn't drawn yet");
  gates[1]();
  await h.settle(10);
  assert.equal(p1.div.querySelectorAll(".page-stale").length, 0, "gone once the current render is drawn");
});
