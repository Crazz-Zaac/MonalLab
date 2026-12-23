/**
 * Freehand markup in the reader (#121), driven through the real index.html:
 * the Markup button and its menu, the keys (M, and P / H / E only while a
 * markup tool is on), drawing and saving a mark, the shapes, the eraser,
 * Ctrl+Z, and how ink sits with text highlights and Equation mode.
 *
 * A fake server keeps the paper: POST adds a highlight, DELETE removes it, GET
 * returns it, the way the real one answers.
 *
 * Assertions compare strings, numbers and booleans only, never elements: a
 * failing assert.equal on an element formats the whole page tree.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load, withRenderedPages } from "./harness.mjs";

const plain = (v) => JSON.parse(JSON.stringify(v));

const TEXT_HL = {
  id: "h_text", kind: undefined, text: "a sentence", note: "", tags: [], page: 1, color: "yellow",
  rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.02 }],
};
const CIRCLE = {
  id: "h_ink1", kind: "ink", text: "", note: "", tags: [], page: 2, color: "pink",
  rects: [{ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }],
  strokes: [{ tool: "pen", color: "#c0392b", width: 0.0025,
    points: [[0.5, 0.4], [0.6, 0.5], [0.5, 0.6], [0.4, 0.5], [0.5, 0.4]] }],
};

function serve(h, paper) {
  const asked = [];
  let n = 0;
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    asked.push({ url, method, body });
    let out = [];
    if (method === "POST" && url.endsWith("/highlights")) {
      const id = `h_new${++n}`;
      const strokes = body.strokes.map((s) => ({ ...s, points: s.points.map(([x, y]) => [x, y]) }));
      paper.highlights.push({ ...body, id, text: "", rects: [{ x: 0, y: 0, w: 0.1, h: 0.1 }], strokes });
      out = { id, n_highlights: paper.highlights.length, rects: [{ x: 0, y: 0, w: 0.1, h: 0.1 }], strokes };
    } else if (method === "DELETE") {
      const id = decodeURIComponent(url.split("/").pop());
      paper.highlights = paper.highlights.filter((x) => x.id !== id);
      out = { ok: true };
    } else if (url === `/api/papers/${paper.paper_id}`) {
      out = JSON.parse(JSON.stringify(paper));
    }
    return Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(out) });
  };
  return asked;
}

async function reader(highlights = [TEXT_HL, CIRCLE]) {
  const h = load();
  await h.settle(5);
  h.ctx.cancelAnimationFrame = (id) => clearTimeout(id);
  const confirms = [];
  h.ctx.confirm = (msg) => { confirms.push(msg); return h.confirmAnswer !== false; };
  const server = { paper_id: "kipf2017", title: "GCN", highlights: plain(highlights) };
  const asked = serve(h, server);
  const state = h.lex("state");
  state.paperId = server.paper_id;
  state.paper = plain(server);
  state.pdfDoc = { numPages: 3 };
  h.run('currentView = "reader"');
  const pages = withRenderedPages(h, 3);
  // The ink layer as renderPage makes it, over each page.
  for (const p of pages) {
    const layer = h.run(`makeInkLayer(state.pages[${p.num - 1}])`);
    layer.rect = { ...p.div.rect };
    p.div.appendChild(layer);
  }
  h.run("redrawAllHighlights()");
  h.run("renderHighlights()");
  return { h, asked, server, confirms, state };
}

const key = (h, k, extra = {}) =>
  h.document.dispatchEvent({ type: "keydown", key: k, target: h.document.body, preventDefault() {}, ...extra });
const tool = (h) => h.run("ink.tool");
const pressed = (h, sel) => (h.$(sel) ? h.$(sel).getAttribute("aria-pressed") : null);
const layer = (h, page) => h.$(`.page[data-page="${page}"] .ink-layer`);
const marks = (h, page) => [...layer(h, page).querySelectorAll(".ink-mark")].map((g) => g.dataset.hid);
const posts = (asked) => asked.filter((a) => a.method === "POST");
const deletes = (asked) => asked.filter((a) => a.method === "DELETE").map((a) => a.url.split("/").pop());

function ptr(h, page, type, [fx, fy], extra = {}) {
  const r = layer(h, page).rect;
  layer(h, page).dispatchEvent({
    type, clientX: r.left + fx * r.width, clientY: r.top + fy * r.height,
    button: 0, pointerId: 1, preventDefault() {}, ...extra,
  });
}

async function drawOn(h, page, points) {
  ptr(h, page, "pointerdown", points[0]);
  for (const pt of points.slice(1)) ptr(h, page, "pointermove", pt);
  await h.settle(5);
  ptr(h, page, "pointerup", points[points.length - 1]);
  await h.settle(10);
}

// --- the button and its menu ------------------------------------------------

test("the Markup button opens a menu of tools, colours and widths; Text is on", async () => {
  const { h } = await reader();
  assert.equal(h.$("#ink-btn").getAttribute("aria-expanded"), "false");

  h.$("#ink-btn").click();

  assert.equal(h.$("#ink-btn").getAttribute("aria-expanded"), "true");
  assert.equal(h.$("#ink-menu").hidden, false);
  const tools = [...h.$$("#ink-tools .ink-tool")].map((b) => b.dataset.tool);
  assert.deepEqual(tools, ["text", "pen", "highlighter", "underline", "box", "ellipse", "arrow", "eraser"]);
  assert.equal(pressed(h, '#ink-tools [data-tool="text"]'), "true");
  assert.equal(h.$$("#ink-colors .ink-color").length, 5);
  assert.equal(h.$$("#ink-widths .ink-width").length, 3);
  assert.equal(h.$('#ink-tools [data-tool="pen"]').title, "Pen (P)");
});

test("picking a tool turns markup on: the button says so and the pages take the pointer", async () => {
  const { h } = await reader();
  h.$("#ink-btn").click();

  h.$('#ink-tools [data-tool="box"]').click();

  assert.equal(tool(h), "box");
  assert.equal(pressed(h, "#ink-btn"), "true");
  assert.equal(h.$("#ink-btn-label").textContent, "Box");
  assert.equal(h.$("#pages").classList.contains("ink-active"), true);
  assert.equal(h.$("#pages").dataset.inkTool, "box");
  assert.equal(pressed(h, '#ink-tools [data-tool="box"]'), "true");
  assert.equal(pressed(h, '#ink-tools [data-tool="text"]'), "false");

  h.$('#ink-tools [data-tool="text"]').click();

  assert.equal(tool(h), null);
  assert.equal(pressed(h, "#ink-btn"), "false");
  assert.equal(h.$("#ink-btn-label").textContent, "Markup");
  assert.equal(h.$("#pages").classList.contains("ink-active"), false);
});

test("a click outside closes the menu; the tool stays on", async () => {
  const { h } = await reader();
  h.$("#ink-btn").click();
  h.$('#ink-tools [data-tool="pen"]').click();

  // A click on the page bubbles to the document, where the menu listens
  // (minidom lacks the selectors other click handlers use, so a bare target).
  const click = (inside) => h.document.dispatchEvent({
    type: "click", preventDefault() {},
    target: { closest: (sel) => (inside && sel === ".ink-wrap" ? {} : null) },
  });
  click(true);
  assert.equal(h.$("#ink-btn").getAttribute("aria-expanded"), "true", "a click in the menu keeps it");

  // A colour's button is re-rendered before the click reaches the document:
  // only the event's path still knows it was in the menu.
  const wrap = h.$(".ink-wrap");
  h.document.dispatchEvent({
    type: "click", preventDefault() {}, target: { closest: () => null },
    composedPath: () => [{ classList: { contains: () => false } }, wrap, h.document.body],
  });
  assert.equal(h.$("#ink-btn").getAttribute("aria-expanded"), "true", "a click on a re-rendered button keeps it");

  click(false);

  assert.equal(h.$("#ink-btn").getAttribute("aria-expanded"), "false");
  assert.equal(tool(h), "pen");
});

test("a colour applies to its family: pens and shapes share one, the highlighter has its own", async () => {
  const { h } = await reader();
  h.$("#ink-btn").click();
  h.$('#ink-tools [data-tool="pen"]').click();
  h.$('#ink-colors [data-color="blue"]').click();
  h.$('#ink-tools [data-tool="highlighter"]').click();

  assert.equal(pressed(h, '#ink-colors [data-color="yellow"]'), "true", "the highlighter keeps yellow");
  h.$('#ink-colors [data-color="green"]').click();
  h.$('#ink-tools [data-tool="arrow"]').click();

  assert.equal(pressed(h, '#ink-colors [data-color="blue"]'), "true", "the arrow is in the pen's family");
  h.$('#ink-widths [data-width="2"]').click();
  assert.equal(pressed(h, '#ink-widths [data-width="2"]'), "true");
  assert.equal(pressed(h, '#ink-widths [data-width="1"]'), "false");
});

// --- keys -----------------------------------------------------------------------

test("M turns markup on with the last tool, and off again", async () => {
  const { h } = await reader();

  key(h, "m");
  assert.equal(tool(h), "pen", "the pen the first time");
  key(h, "M");
  assert.equal(tool(h), null);

  h.run('setInkTool("ellipse")');
  key(h, "m");
  key(h, "m");
  assert.equal(tool(h), "ellipse", "the last tool used, not the pen");
});

test("P, H and E pick pen, highlighter and eraser only while marking up", async () => {
  const { h } = await reader();
  key(h, "m");

  key(h, "h");
  assert.equal(tool(h), "highlighter");
  key(h, "e");
  assert.equal(tool(h), "eraser");
  key(h, "p");
  assert.equal(tool(h), "pen");
  assert.equal(h.run("panelCollapsed()"), false, "P didn't hide the panel");
});

test("with markup off, P and E keep their jobs and don't turn markup on", async () => {
  const { h } = await reader();
  assert.equal(h.run("panelCollapsed()"), false);

  key(h, "p");

  assert.equal(tool(h), null);
  assert.equal(h.run("panelCollapsed()"), true, "P toggled the panel");
  key(h, "h");
  key(h, "e");
  assert.equal(tool(h), null);
});

test("the keys are the reader's: M does nothing on another page or while typing", async () => {
  const { h } = await reader();
  const input = h.document.createElement("input");

  key(h, "m", { target: input });
  assert.equal(tool(h), null, "typing an m in a field");

  h.run('currentView = "papers"');
  key(h, "m");
  assert.equal(tool(h), null, "outside the reader");
});

test("Esc closes the menu first, then goes back to text selection", async () => {
  const { h } = await reader();
  h.$("#ink-btn").click();
  h.$('#ink-tools [data-tool="pen"]').click();

  key(h, "Escape");
  assert.equal(h.$("#ink-btn").getAttribute("aria-expanded"), "false");
  assert.equal(tool(h), "pen");
  assert.equal(h.document.activeElement && h.document.activeElement.id, "ink-btn", "focus back on the button");

  key(h, "Escape");
  assert.equal(tool(h), null);
});

// --- drawing ---------------------------------------------------------------------

test("ink marks are drawn on the ink layer, not as text-highlight rectangles", async () => {
  const { h } = await reader();

  assert.deepEqual(marks(h, 2), ["h_ink1"]);
  assert.equal(h.$$('.page[data-page="2"] .hl-layer .hl-rect').length, 0, "no box for the ink mark");
  assert.equal(h.$$('.page[data-page="1"] .hl-layer .hl-rect').length, 1, "the text highlight still has its");
  assert.equal(layer(h, 2).getAttribute("viewBox"), "0 0 612 792", "page units at scale 1");
  const path = layer(h, 2).querySelector("path");
  assert.equal(path.getAttribute("stroke"), "#c0392b");
  assert.match(path.getAttribute("d"), /^M306 316\.8L367\.2 396/);
  assert.equal(layer(h, 2).querySelector("title").textContent, "Pen mark");
});

test("with markup off, the ink layer ignores the pointer", async () => {
  const { h, asked } = await reader();

  await drawOn(h, 1, [[0.1, 0.1], [0.2, 0.2], [0.3, 0.2]]);

  assert.equal(posts(asked).length, 0);
});

test("a pen stroke is saved as an ink mark on its page, in page fractions", async () => {
  const { h, asked, state } = await reader();
  h.run('setInkTool("pen")');

  await drawOn(h, 3, [[0.1, 0.2], [0.15, 0.25], [0.2, 0.3], [0.2, 0.3]]);

  const sent = posts(asked);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "/api/papers/kipf2017/highlights");
  assert.deepEqual(sent[0].body, {
    kind: "ink", page: 3, note: "", color: "pink", tags: [],
    strokes: [{ tool: "pen", color: "#c0392b", width: 0.0025,
      points: [[0.1, 0.2], [0.15, 0.25], [0.2, 0.3]] }],
  }, "a repeated point is dropped");
  assert.equal(marks(h, 3).length, 1);
  assert.equal(state.paper.highlights.filter((x) => x.kind === "ink").length, 2);
  assert.match(h.$("#status").textContent, /Pen mark saved/);
  assert.ok(h.$(`#highlights .hl.ink[data-hid="${marks(h, 3)[0]}"]`), "its card in the panel");
});

test("the highlighter files under its colour and width", async () => {
  const { h, asked } = await reader();
  h.run('setInkTool("highlighter")');
  h.run("ink.width = 2");

  await drawOn(h, 1, [[0.1, 0.5], [0.4, 0.5]]);

  const s = posts(asked)[0].body;
  assert.equal(s.color, "yellow");
  assert.deepEqual(plain(s.strokes[0]), { tool: "highlighter", color: "#f4c430", width: 0.018,
    points: [[0.1, 0.5], [0.4, 0.5]] });
});

test("shapes keep their two defining points; an underline stays level", async () => {
  const { h, asked } = await reader();
  h.run('setInkTool("box")');
  await drawOn(h, 1, [[0.1, 0.1], [0.2, 0.15], [0.3, 0.3]]);
  h.run('setInkTool("underline")');
  await drawOn(h, 1, [[0.1, 0.6], [0.3, 0.62], [0.5, 0.65]]);

  const [box, line] = posts(asked).map((a) => a.body.strokes[0]);
  assert.deepEqual(plain(box.points), [[0.1, 0.1], [0.3, 0.3]]);
  assert.deepEqual(plain(line.points), [[0.1, 0.6], [0.5, 0.6]]);
  const d = [...layer(h, 1).querySelectorAll("path")].map((p) => p.getAttribute("d"));
  assert.ok(d.includes("M61.2 79.2H183.6V237.6H61.2Z"), "the box is drawn as its four sides");
});

test("a click with a shape tool draws nothing", async () => {
  const { h, asked } = await reader();
  h.run('setInkTool("ellipse")');

  await drawOn(h, 1, [[0.3, 0.3], [0.301, 0.301]]);

  assert.equal(posts(asked).length, 0);
  assert.equal(layer(h, 1).querySelectorAll("path").length, 0, "the live outline is gone");
});

test("a cancelled stroke (the browser took the pointer) is not saved", async () => {
  const { h, asked } = await reader();
  h.run('setInkTool("pen")');
  ptr(h, 1, "pointerdown", [0.1, 0.1]);
  ptr(h, 1, "pointermove", [0.3, 0.3]);
  await h.settle(5);

  ptr(h, 1, "pointercancel", [0.3, 0.3]);
  await h.settle(5);

  assert.equal(posts(asked).length, 0);
  assert.equal(layer(h, 1).querySelectorAll("path").length, 0);
});

test("only the main button draws", async () => {
  const { h, asked } = await reader();
  h.run('setInkTool("pen")');

  ptr(h, 1, "pointerdown", [0.1, 0.1], { button: 2 });
  ptr(h, 1, "pointermove", [0.3, 0.3]);
  ptr(h, 1, "pointerup", [0.3, 0.3]);
  await h.settle(10);

  assert.equal(posts(asked).length, 0);
});

// --- eraser and undo ----------------------------------------------------------------

test("the eraser deletes the mark it touches, and nothing else", async () => {
  const { h, asked, confirms } = await reader();
  h.run('setInkTool("eraser")');

  await drawOn(h, 2, [[0.1, 0.9], [0.2, 0.9]]); // nowhere near the circle
  assert.deepEqual(deletes(asked), []);

  await drawOn(h, 2, [[0.55, 0.45], [0.6, 0.5], [0.55, 0.55]]); // three points on the stroke

  assert.deepEqual(deletes(asked), ["h_ink1"], "once, though the drag crossed it three times");
  assert.deepEqual(marks(h, 2), []);
  assert.equal(confirms.length, 0, "a mark without a note goes without asking");
  assert.ok(!h.$('#highlights .hl[data-hid="h_ink1"]'));
});

test("the eraser leaves text highlights alone", async () => {
  const { h, asked } = await reader();
  h.run('setInkTool("eraser")');

  await drawOn(h, 1, [[0.1, 0.11], [0.3, 0.11]]);

  assert.deepEqual(deletes(asked), []);
});

test("erasing a mark with a note asks first; No keeps it", async () => {
  const { h, asked, confirms } = await reader([{ ...CIRCLE, note: "the loop in fig. 2" }]);
  h.run('setInkTool("eraser")');
  h.confirmAnswer = false;

  await drawOn(h, 2, [[0.6, 0.5], [0.6, 0.5]]);

  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /the loop in fig\. 2/);
  assert.deepEqual(deletes(asked), []);
  assert.deepEqual(marks(h, 2), ["h_ink1"]);
  assert.equal(layer(h, 2).querySelector("title").textContent, "the loop in fig. 2", "the note is the hover hint");
});

test("Ctrl+Z removes this session's marks, newest first, and not older ones", async () => {
  const { h, asked } = await reader();
  h.run('setInkTool("pen")');
  await drawOn(h, 1, [[0.1, 0.1], [0.2, 0.2]]);
  await drawOn(h, 1, [[0.5, 0.5], [0.6, 0.6]]);
  const [first, second] = marks(h, 1);

  key(h, "z", { ctrlKey: true });
  await h.settle(10);
  assert.deepEqual(deletes(asked), [second]);
  key(h, "z", { metaKey: true });
  await h.settle(10);
  assert.deepEqual(deletes(asked), [second, first]);

  key(h, "z", { ctrlKey: true });
  await h.settle(10);
  assert.deepEqual(deletes(asked), [second, first], "the circle from before stays");
  assert.deepEqual(marks(h, 2), ["h_ink1"]);
});

test("Ctrl+Z skips a mark that was already erased", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');
  await drawOn(h, 1, [[0.1, 0.1], [0.2, 0.2]]);
  await drawOn(h, 1, [[0.5, 0.5], [0.6, 0.6]]);
  const [first, second] = marks(h, 1);
  h.run('setInkTool("eraser")');
  await drawOn(h, 1, [[0.55, 0.55], [0.55, 0.55]]);
  assert.deepEqual(deletes(asked), [second]);

  key(h, "z", { ctrlKey: true });
  await h.settle(10);

  assert.deepEqual(deletes(asked), [second, first]);
});

// --- with the rest of the reader -------------------------------------------------------

test("Equation mode turns markup off, and markup cancels Equation mode", async () => {
  const { h } = await reader();
  h.run('setInkTool("pen")');

  h.$("#eq-mode").click();

  assert.equal(tool(h), null);
  assert.equal(h.$("#pages").classList.contains("ink-active"), false);
  assert.ok(h.run("activeCapture"), "Equation mode is on");

  h.run('setInkTool("pen")');
  assert.equal(h.run("activeCapture"), null);
  assert.equal(tool(h), "pen");
});

test("the ink panel card is labelled by its tool and offers no LaTeX", async () => {
  const { h } = await reader();

  const card = h.$('#highlights .hl[data-hid="h_ink1"]');
  assert.ok(card);
  assert.equal(card.classList.contains("ink"), true);
  assert.match(card.textContent, /✎ Pen mark/);
  assert.equal(card.querySelectorAll(".hl-latex").length, 0);
});

test("a page re-render gets a fresh ink layer with its marks", async () => {
  const { h, state } = await reader();
  const p = state.pages[1];
  p.div.innerHTML = "";
  p.inkLayer = null;

  p.div.appendChild(h.run("makeInkLayer(state.pages[1])"));
  h.run("drawPageInk(state.pages[1])");

  assert.deepEqual(marks(h, 2), ["h_ink1"]);
});
