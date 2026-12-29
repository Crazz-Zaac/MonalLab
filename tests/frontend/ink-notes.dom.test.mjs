/**
 * Handwriting in Notes through the real index.html: a handwritten note's pages
 * (pen, eraser, text boxes, moving things, Undo), highlights and figures put on
 * a page with links back, and a sketch in a Markdown note saved as an SVG that
 * keeps its strokes, so Redraw opens it again.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { load } from "./harness.mjs";

const MARKED = readFileSync(new URL("../../frontend/vendor/marked/marked.umd.js", import.meta.url), "utf8");
const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK",
  json: () => Promise.resolve(json), text: () => Promise.resolve(typeof json === "string" ? json : JSON.stringify(json)) });
const PAPERS = [{ paper_id: "kipf2017semi", title: "Semi-supervised GCN", authors: ["Thomas N. Kipf", "Max Welling"], year: 2017 }];
const HL = { paper_id: "kipf2017semi", id: "h_0003", text: "Scales linearly in the edges.", page: 3, kind: "text" };
const plain = (v) => JSON.parse(JSON.stringify(v));

async function app(db) {
  const h = load();
  await h.settle(5);
  vm.runInContext(MARKED, h.ctx);
  h.ctx.location = h.win.location;
  const sent = [], assets = {};
  h.ctx.fetch = (url, opts = {}) => {
    const m = opts.method || "GET";
    sent.push({ m, url, body: opts.body });
    if (url === "/api/notes" && m === "GET") {
      return ok({ pandoc: true, folder: "/lib/notes", notes: Object.entries(db).map(([name, n]) => ({ name,
        kind: n.pages ? "ink" : "md", title: n.title, pages: n.pages ? n.pages.length : undefined,
        updated_at: new Date().toISOString(), cites: 0 })) });
    }
    const one = url.match(/^\/api\/notes\/([^/?]+)$/);
    if (one) {
      const n = decodeURIComponent(one[1]);
      if (m === "PUT") {
        const b = JSON.parse(opts.body);
        if (b.pages) db[n].pages = b.pages; else db[n].text = b.text;
        return ok({ name: n, title: db[n].title });
      }
      return ok({ name: n, kind: db[n].pages ? "ink" : "md", title: db[n].title, pages: db[n].pages, text: db[n].text });
    }
    const asset = url.match(/^\/api\/note-assets\/([^?]+)/);
    if (asset && m === "PUT") { assets[decodeURIComponent(asset[1])] = opts.body; return ok({ path: "assets/" + asset[1] }); }
    if (asset) return ok(assets[decodeURIComponent(asset[1])] || "");
    if (url === "/api/papers?scope=all" || url === "/api/papers") return ok(PAPERS);
    if (url === "/api/highlights") return ok([HL]);
    if (url === "/api/projects") return ok({ active: "", library: { papers: 1 }, projects: [] });
    return ok([]);
  };
  await h.run("refreshLibrary()");
  return { h, sent, db, assets };
}
async function go(h, hash) {
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(10);
}
// Pointer events on a surface 1000 px wide: points in page-width fractions.
function stroke(h, svg, pts, extra = {}) {
  svg.rect = { left: 0, top: 0, width: 1000, height: 1414 };
  const ev = (type, [x, y]) => svg.dispatchEvent({ type, clientX: x * 1000, clientY: y * 1000, button: 0,
    buttons: type === "pointerup" ? 0 : 1, pointerId: 3, pointerType: "mouse", pressure: 0.5, preventDefault() {}, ...extra });
  ev("pointerdown", pts[0]);
  for (const p of pts.slice(1)) ev("pointermove", p);
  ev("pointerup", pts[pts.length - 1]);
}
const pages = (h) => plain(h.lex("inkNote").pages);

test("a handwritten note opens as pages; the pen draws a stroke that is saved; Undo and Redo", async () => {
  const { h, sent, db } = await app({ board: { title: "Board", pages: [{ items: [] }] } });
  await go(h, "#/notes/board");
  assert.equal(h.$("#nb-ink").hasAttribute("hidden"), false);
  assert.equal(h.$("#nb-panes").hasAttribute("hidden"), true);
  assert.match(h.$("#nav-notes-list a").title, /handwritten, 1 page/);
  assert.equal(h.$("#nav-notes-list a").classList.contains("ink"), true);
  assert.equal(h.$("#nb-bar .nb-kind").textContent, "Handwritten");
  h.$("#nb-bar .nb-insert").click();
  assert.deepEqual([...h.$$("#nb-bar .nb-menu-label")].map((b) => b.textContent), ["Highlight…", "Picture…", "Page"]);
  h.$("#nb-bar .nb-export").click();
  assert.deepEqual([...h.$$("#nb-bar .nb-menu-label")].map((b) => b.textContent), ["PDF", "JSON"]);
  h.run('setInkPadTool("pen")');
  stroke(h, h.$("#nb-ink-pages .inkpad-svg"), [[0.1, 0.1], [0.2, 0.15], [0.3, 0.2]]);
  const [it] = pages(h)[0].items;
  assert.equal(it.t, "stroke");
  assert.equal(it.tool, "pen");
  assert.deepEqual(it.pts, [[0.1, 0.1], [0.2, 0.15], [0.3, 0.2]]);
  assert.equal(h.$$("#nb-ink-pages .inkpad-stroke").length, 1);
  await h.run("inkNoteSaveNow()");
  assert.equal(db.board.pages[0].items.length, 1);
  assert.equal(sent.some((s) => s.m === "PUT" && s.url === "/api/notes/board"), true);
  h.run("inkNote.hist.undo()");
  assert.equal(pages(h)[0].items.length, 0);
  h.run("inkNote.hist.redo()");
  assert.equal(pages(h)[0].items.length, 1);
});

test("the eraser takes away what it touches; Add page adds one; select drags a stroke", async () => {
  const { h } = await app({ board: { title: "Board", pages: [{ items: [
    { t: "stroke", tool: "pen", color: "#222222", width: 0.003, pts: [[0.1, 0.1], [0.3, 0.1]] },
    { t: "stroke", tool: "pen", color: "#222222", width: 0.003, pts: [[0.1, 0.5], [0.3, 0.5]] },
  ] }] } });
  await go(h, "#/notes/board");
  h.run('setInkPadTool("eraser")');
  stroke(h, h.$("#nb-ink-pages .inkpad-svg"), [[0.2, 0.3], [0.2, 0.101]]);
  assert.deepEqual(pages(h)[0].items.map((i) => i.pts[0][1]), [0.5]);
  h.run('setInkPadTool("select")');
  stroke(h, h.$("#nb-ink-pages .inkpad-svg"), [[0.2, 0.5], [0.25, 0.6]]);
  assert.deepEqual(pages(h)[0].items[0].pts.map((p) => p.map((v) => Math.round(v * 100) / 100)), [[0.15, 0.6], [0.35, 0.6]]);
  h.run("addInkPage()");
  assert.equal(pages(h).length, 2);
  assert.equal(h.$$("#nb-ink-pages .inkpad-page").length, 2);
  assert.match(h.$$("#nb-ink-pages .inkpad-num")[1].textContent, /Page 2 of 2/);
});

test("a text box: typed over the page, kept as text on it, and wrapped to its width", async () => {
  const { h } = await app({ board: { title: "Board", pages: [{ items: [] }] } });
  await go(h, "#/notes/board");
  h.run('setInkPadTool("text")');
  const svg = h.$("#nb-ink-pages .inkpad-svg");
  svg.rect = { left: 0, top: 0, width: 1000, height: 1414 };
  svg.dispatchEvent({ type: "pointerdown", clientX: 100, clientY: 200, button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", preventDefault() {} });
  const box = h.$("#nb-ink-pages .inkpad-edit");
  assert.ok(box, "a box to type in");
  box.value = "GCN = spectral convolution, first order";
  h.run("inkNote.pads[0].commitText()");
  const [t] = pages(h)[0].items;
  assert.equal(t.t, "text");
  assert.equal(t.text, "GCN = spectral convolution, first order");
  assert.equal(Math.round(t.x * 100), 10);
  assert.equal(h.$$("#nb-ink-pages .inkpad-edit").length, 0);
  assert.equal(h.run('inkPadLines({ text: "a b c d e f g h", w: 0.05, size: 0.02 }).length > 1'), true);
});

test("a highlight sent to a handwritten note goes on its page, linked back to it", async () => {
  const { h, db } = await app({ board: { title: "Board", pages: [{ items: [] }] } });
  h.run('setNbLast("board")');
  await h.run("nbPapers()");
  await h.run(`highlightToNotes(${JSON.stringify(HL)})`);
  await h.settle(5);
  const [t] = db.board.pages[0].items;
  assert.equal(t.t, "text");
  assert.match(t.text, /^“Scales linearly in the edges\.”\n— Kipf & Welling, 2017, p\. 3$/);
  assert.equal(t.link, "#/paper/kipf2017semi?hl=h_0003");
});

test("a handwritten note's PDF is its pages, A4, pictures in", async () => {
  const { h } = await app({ board: { title: "Board", pages: [
    { items: [{ t: "image", src: "assets/fig.png", x: 0.1, y: 0.1, w: 0.5, h: 0.3, caption: "Figure 1" }] }, { items: [] }] } });
  await go(h, "#/notes/board");
  const printed = [];
  h.ctx.printHtml = (title, body, css) => { printed.push({ title, body, css }); return true; };
  await h.run("exportNotePdf()");
  assert.equal(printed[0].title, "Board");
  assert.equal((printed[0].body.match(/<svg /g) || []).length, 2);
  assert.match(printed[0].body, /<image href="\/api\/note-assets\/fig\.png"/);
  assert.match(printed[0].css, /size: A4/);
});

test("New note asks which: typed or handwritten", async () => {
  const { h } = await app({});
  await go(h, "#/notes");
  h.$("#nb-new").click();
  assert.deepEqual([...h.$$(".nb-new-wrap .nb-menu-label")].map((b) => b.textContent), ["Typed note", "Handwritten note"]);
  assert.equal(h.$("#nb-empty").hasAttribute("hidden"), false, "no notes: the two kinds to start from");
  assert.equal(h.$("#nb-empty-ink").textContent.startsWith("Handwritten note"), true);
});

test("a full page: what comes next starts a new page after it", async () => {
  const { h } = await app({});
  const out = h.run(`(() => { const pages = [{ items: [{ t: "image", src: "assets/a.png", x: 0, y: 0.05, w: 1, h: 1.3 }] }];
    const i = inkPlace(pages, { t: "image", src: "assets/b.png", x: 0.1, w: 0.5, h: 0.3 }, 0);
    return JSON.stringify({ i, n: pages.length, y: pages[1].items[0].y }); })()`);
  assert.deepEqual(JSON.parse(out), { i: 1, n: 2, y: 0.06 });
});

test("a sketch is saved as an SVG that keeps its strokes, put in the note, and redrawn", async () => {
  const { h, db, assets } = await app({ draft: { title: "Draft", text: "# Draft\n\n" } });
  await go(h, "#/notes/draft");
  await h.run("openSketch()");
  assert.equal(h.$("#nb-sketch-title").textContent, "Sketch");
  assert.equal(h.$$("#nb-sketch-tools [data-inkpad-tool]").length, 5);
  h.run('setInkPadTool("pen")');
  stroke(h, h.$("#nb-sketch-pad .inkpad-svg"), [[0.1, 0.1], [0.5, 0.4]]);
  await h.run("saveSketch()");
  await h.settle(5);
  const file = Object.keys(assets).find((f) => f.endsWith(".svg"));
  assert.match(file, /^sketch-[a-z0-9]+\.svg$/);
  const svg = assets[file];
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<metadata id="monal-ink">/);
  assert.deepEqual(plain(h.run(`inkPadFromSvg(${JSON.stringify(svg)})`)).items[0].pts, [[0.1, 0.1], [0.5, 0.4]]);
  assert.match(h.$("#nb-text").value, new RegExp(`!\\[Sketch\\]\\(assets/${file}\\)`));
  h.run("nbRenderPreview()");
  assert.match(h.lex("nb").html, new RegExp(`class="nb-redraw" data-sketch="${file}"`));
  // Redraw opens it with its strokes; another stroke, saved over the same file.
  await h.run(`openSketch(${JSON.stringify(file)})`);
  assert.equal(h.$("#nb-sketch-ok").textContent, "Save sketch");
  assert.equal(h.lex("nbSketch").page.items.length, 1);
  stroke(h, h.$("#nb-sketch-pad .inkpad-svg"), [[0.6, 0.1], [0.7, 0.3]]);
  await h.run("saveSketch()");
  assert.equal(h.run(`inkPadFromSvg(${JSON.stringify(assets[file])}).items.length`), 2);
  assert.equal(Object.keys(assets).filter((f) => f.endsWith(".svg")).length, 1);
  assert.equal((db.draft.text.match(/!\[Sketch\]/g) || []).length <= 1, true);
});

test("a picture not drawn here isn't opened as a sketch", async () => {
  const { h, assets } = await app({ draft: { title: "Draft", text: "# Draft\n" } });
  assets["sketch-x.svg"] = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  await go(h, "#/notes/draft");
  await h.run('openSketch("sketch-x.svg")');
  assert.equal(h.$("#nb-sketch").hasAttribute("open"), false);
  assert.match(h.$("#status").textContent, /wasn't drawn here/);
});
