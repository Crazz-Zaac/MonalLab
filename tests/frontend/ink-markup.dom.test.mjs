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
import {
  plain, CIRCLE, reader, key, tool, pressed, layer, marks, posts, deletes, ptr, drawOn,
} from "./ink-fixture.mjs";
import { TEXT_HL } from "./ink-fixture.mjs";

// --- the floating button, the pill and its colour menu --------------------------

// The test DOM keeps a `hidden` attribute from the page apart from the property.
const shut = (h, sel) => h.$(sel).hidden === true || (h.$(sel).hidden === undefined && h.$(sel).hasAttribute("hidden"));

test("over a paper there is a round ✎ button; it opens the pill with the last tool on", async () => {
  const { h } = await reader();
  assert.equal(shut(h, "#ink-dock"), false, "shown once a PDF is open");
  assert.equal(shut(h, "#ink-fab"), false);
  assert.equal(shut(h, "#ink-bar"), true);
  assert.equal(h.$("#ink-fab").getAttribute("aria-label"), "Annotate PDF (M)");
  assert.equal(h.$("#ink-fab-hl").getAttribute("aria-label"), "Highlight (H)");

  h.$("#ink-fab").click();

  assert.equal(tool(h), "pen");
  assert.equal(shut(h, "#ink-fab"), true);
  assert.equal(shut(h, "#ink-bar"), false);
  assert.equal(h.$("#ink-bar").getAttribute("role"), "toolbar");
  // Seven tools as icons, named for screen readers; "Text" is the Done button.
  const tools = [...h.$$("#ink-tools .ink-tool")].map((b) => b.dataset.tool);
  assert.deepEqual(tools, ["pen", "highlighter", "underline", "box", "ellipse", "arrow", "eraser"]);
  assert.equal(h.$('#ink-tools [data-tool="pen"]').getAttribute("aria-label"), "Pen");
  assert.equal(h.$('#ink-tools [data-tool="pen"]').title, "Pen (P)");
  assert.equal(pressed(h, '#ink-tools [data-tool="pen"]'), "true");
  assert.equal(h.$(".pages").classList.contains("ink-active"), true);
});

test("the colour dot opens colours and widths, and names the current ones", async () => {
  const { h } = await reader();
  h.$("#ink-fab").click();
  assert.equal(h.$("#ink-btn").getAttribute("aria-label"), "Colour and width: Red, width 3 of 10");
  assert.equal(h.$("#ink-btn").getAttribute("aria-expanded"), "false");

  h.$("#ink-btn").click();

  assert.equal(h.$("#ink-btn").getAttribute("aria-expanded"), "true");
  assert.equal(shut(h, "#ink-menu"), false);
  // Five swatches and the colour wheel; a slider for the width; no hint text.
  assert.deepEqual([...h.$$("#ink-colors .ink-swatch")].map((b) => b.dataset.color),
    ["red", "orange", "green", "blue", "yellow"]);
  assert.equal(h.$("#ink-colors .ink-custom").getAttribute("aria-label"), "Change the selected colour");
  assert.equal(h.$("#ink-menu .ink-hint"), null);
  assert.equal(shut(h, "#ink-reset"), true, "nothing to reset yet");
  assert.equal(h.$("#ink-size").value, "3");
  h.$('#ink-colors [data-color="blue"]').click();
  assert.equal(h.$("#ink-btn").getAttribute("aria-label"), "Colour and width: Blue, width 3 of 10");
  assert.equal(h.$("#ink-dot").style.background, "#2c5fb8");
});

test("picking a tool in the pill switches to it; Done goes back to text selection", async () => {
  const { h } = await reader();
  h.$("#ink-fab").click();

  h.$('#ink-tools [data-tool="box"]').click();

  assert.equal(tool(h), "box");
  assert.equal(h.$("#ink-btn-label").textContent, "Box");
  assert.equal(h.$("#pages").dataset.inkTool, "box");
  assert.equal(pressed(h, '#ink-tools [data-tool="box"]'), "true");
  assert.equal(pressed(h, '#ink-tools [data-tool="pen"]'), "false");

  h.$("#ink-btn").click(); // an open colour menu closes with the pill
  h.$("#ink-done").click();

  assert.equal(tool(h), null);
  assert.equal(h.$("#ink-btn-label").textContent, "Markup");
  assert.equal(h.$("#pages").classList.contains("ink-active"), false);
  assert.equal(shut(h, "#ink-bar"), true);
  assert.equal(shut(h, "#ink-menu"), true);
  assert.equal(shut(h, "#ink-fab"), false);
  assert.equal(h.document.activeElement && h.document.activeElement.id, "ink-fab", "focus back on ✎");
});

test("the pill's undo takes back the last mark", async () => {
  const { h, asked } = await reader();
  h.$("#ink-fab").click();
  await drawOn(h, 1, [[0.2, 0.2], [0.3, 0.3], [0.4, 0.25]]);
  assert.equal(posts(asked).length, 1);
  const before = marks(h, 1).length;
  h.$("#ink-undo").click();
  await h.settle(10);
  assert.equal(deletes(asked).length, 1);
  assert.equal(marks(h, 1).length, before - 1);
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
  // The width is kept per family too.
  h.$("#ink-size").value = "8";
  h.$("#ink-size").dispatchEvent({ type: "input" });
  assert.equal(h.run("inkWidth('arrow')"), 0.00644);
  h.$('#ink-tools [data-tool="highlighter"]').click();
  assert.equal(h.$("#ink-size").value, "4", "the highlighter keeps its own width");
});

test("the colour wheel replaces the selected swatch; the mark files under the nearest preset", async () => {
  const { h, asked } = await reader();
  h.$("#ink-fab").click();
  h.$('#ink-colors [data-color="green"]').click();
  h.$("#ink-colors .ink-custom").click();
  const input = h.$("#ink-color-input");
  assert.equal(input.type, "color");
  input.value = "#7a3db8";
  input.dispatchEvent({ type: "input" }); // dragging in the picker
  assert.deepEqual([...h.$$("#ink-colors .ink-swatch")].map((b) => b.dataset.color),
    ["red", "orange", "#7a3db8", "blue", "yellow"], "green, the selected one, is replaced");
  assert.equal(pressed(h, '#ink-colors [data-color="#7a3db8"]'), "true");
  assert.equal(h.$("#ink-btn").getAttribute("aria-label"), "Colour and width: colour #7a3db8, width 3 of 10");
  assert.equal(h.$("#ink-dot").style.background, "#7a3db8");
  input.dispatchEvent({ type: "change" });
  assert.equal(shut(h, "#ink-reset"), false);

  await drawOn(h, 1, [[0.1, 0.5], [0.3, 0.6]]);

  const body = posts(asked)[0].body;
  assert.equal(body.strokes[0].color, "#7a3db8");
  assert.equal(body.color, "blue", "nearest preset for the card's colour bar");

  // Reset colours puts the presets back, and the colour with them.
  h.$("#ink-reset").click();
  assert.deepEqual([...h.$$("#ink-colors .ink-swatch")].map((b) => b.dataset.color),
    ["red", "orange", "green", "blue", "yellow"]);
  assert.equal(pressed(h, '#ink-colors [data-color="green"]'), "true");
  assert.equal(shut(h, "#ink-reset"), true);
});

// --- a mark's menu: page only, or in Highlights ------------------------------------

const clickAt = (h, page, [fx, fy]) => {
  const r = layer(h, page).rect;
  layer(h, page).dispatchEvent({ type: "click", clientX: r.left + fx * r.width, clientY: r.top + fy * r.height,
    button: 0, bubbles: true, preventDefault() {}, stopPropagation() { this.stopped = true; } });
};

test("clicking a page-only mark offers to add it to Highlights; then it has a card", async () => {
  const { h, asked } = await reader();
  h.$("#ink-fab").click();
  await drawOn(h, 1, [[0.2, 0.3], [0.5, 0.3]]);
  const id = marks(h, 1)[0];
  h.$("#ink-done").click();

  // The fake server boxes every mark at (0, 0, 0.1, 0.1): click inside it, on the line.
  h.run(`state.paper.highlights.find((x) => x.id === "${id}").strokes[0].points = [[0.02, 0.05], [0.08, 0.05]]`);
  clickAt(h, 1, [0.05, 0.05]);

  assert.ok(h.$('.page[data-page="1"] .ink-pop'), "the mark's menu opens on its page");
  assert.ok(h.$('.page[data-page="1"] .ink-sel'), "and outlines the mark");
  assert.equal(h.$(".ink-pop-main").textContent, "＋ Add to Highlights");
  h.$(".ink-pop-main").click();
  await h.settle(10);

  const patch = asked.find((a) => a.method === "PATCH");
  assert.deepEqual(plain(patch.body), { listed: true });
  assert.equal(h.$(".ink-pop"), null, "the menu closes");
  assert.ok(h.$(`#highlights .hl.ink[data-hid="${id}"]`), "its card is in the panel now");
  assert.match(h.$("#status").textContent, /added to Highlights/);

  // From its card, back to the page only.
  h.$(`#highlights .hl.ink[data-hid="${id}"] .hl-pageonly-btn`).click();
  await h.settle(10);
  assert.equal(h.$(`#highlights .hl.ink[data-hid="${id}"]`), null);
  assert.equal(marks(h, 1).length, 1, "still on the page");
});

test("a listed mark's menu offers to take it off, and to delete it; Esc and a click elsewhere close it", async () => {
  const { h, asked } = await reader();
  clickAt(h, 2, [0.6, 0.5]); // on the circle's stroke
  assert.equal(h.$(".ink-pop-main").textContent, "Remove from Highlights");
  key(h, "Escape");
  assert.equal(h.$(".ink-pop"), null);

  clickAt(h, 2, [0.6, 0.5]);
  clickAt(h, 2, [0.1, 0.9]); // nowhere near a mark
  assert.equal(h.$(".ink-pop"), null);

  clickAt(h, 2, [0.6, 0.5]);
  h.$(".ink-pop-del").click();
  await h.settle(10);
  assert.deepEqual(deletes(asked), ["h_ink1"]);
  assert.equal(marks(h, 2).length, 0);
});

test("while marking up, a click on a mark draws instead of opening its menu", async () => {
  const { h } = await reader();
  h.$("#ink-fab").click();
  clickAt(h, 2, [0.6, 0.5]);
  assert.equal(h.$(".ink-pop"), null);
});

// --- Highlight vs Annotate PDF -------------------------------------------------------

test("the Highlight tool saves to Highlights, in the highlight colours, with fewer tools", async () => {
  const { h, asked } = await reader();
  h.$("#ink-fab-hl").click();

  assert.equal(tool(h), "highlighter", "it opens on highlighting text");
  assert.equal(h.$('#ink-tools [data-tool="highlighter"]').getAttribute("aria-label"), "Highlight text");
  h.$('#ink-tools [data-tool="pen"]').click();
  assert.equal(h.run("ink.mode"), "highlight");
  assert.equal(h.$("#ink-bar").dataset.mode, "highlight");
  assert.equal(pressed(h, '#ink-modes [data-mode="highlight"]'), "true");
  assert.deepEqual([...h.$$("#ink-tools .ink-tool")].map((b) => b.dataset.tool),
    ["pen", "highlighter", "underline", "eraser"]);
  assert.deepEqual([...h.$$("#ink-colors .ink-swatch")].map((b) => b.dataset.color),
    ["yellow", "green", "blue", "pink", "orange"]);
  assert.equal(pressed(h, '#ink-colors [data-color="yellow"]'), "true", "the highlight colour");

  await drawOn(h, 1, [[0.2, 0.3], [0.5, 0.3]]);

  const body = posts(asked)[0].body;
  assert.equal(body.listed, true);
  assert.equal(body.color, "yellow");
  assert.equal(body.strokes[0].color, "#ffd54a");
  assert.match(h.$("#status").textContent, /saved to Highlights/);
  assert.ok(h.$(`#highlights .hl.ink[data-hid="${marks(h, 1)[0]}"]`), "its card is in the panel");
});

test("a colour you pick in the Highlight tool is the highlight's own colour", async () => {
  const { h, asked } = await reader();
  h.$("#ink-fab-hl").click();
  h.$('#ink-tools [data-tool="pen"]').click();
  const input = h.$("#ink-color-input");
  input.value = "#00a3a3";
  input.dispatchEvent({ type: "change" });

  await drawOn(h, 1, [[0.2, 0.3], [0.5, 0.3]]);

  assert.equal(posts(asked)[0].body.color, "#00a3a3", "not the nearest preset");
  const card = h.$(`#highlights .hl.ink[data-hid="${marks(h, 1)[0]}"]`);
  assert.equal(card.style.getPropertyValue("--hl-c"), "#00a3a3");
});

test("each tool keeps its own colour and last drawing tool; the pill switches between them", async () => {
  const { h } = await reader();
  h.$("#ink-fab").click();
  h.$('#ink-tools [data-tool="box"]').click();
  h.$('#ink-colors [data-color="blue"]').click();

  h.$('#ink-modes [data-mode="highlight"]').click();
  assert.equal(tool(h), "highlighter");
  assert.equal(pressed(h, '#ink-colors [data-color="yellow"]'), "true");

  h.$('#ink-modes [data-mode="annotate"]').click();
  assert.equal(tool(h), "box");
  assert.equal(pressed(h, '#ink-colors [data-color="blue"]'), "true");
  h.$("#ink-done").click();
  assert.equal(h.$("#ink-fab").hidden, false);
  assert.equal(h.$("#ink-fab-hl").hidden, false);
});

test("Annotate's eraser leaves highlights alone and says which tool erases them", async () => {
  const { h, asked } = await reader();
  h.$("#ink-fab").click();
  h.$('#ink-tools [data-tool="eraser"]').click();

  await drawOn(h, 2, [[0.6, 0.5], [0.6, 0.5]]); // on the circle, a highlight

  assert.deepEqual(deletes(asked), []);
  assert.match(h.$("#status").textContent, /that mark is a highlight — erase it with the Highlight tool/);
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

test("with markup off, P and E keep their jobs; H opens the Highlight tool", async () => {
  const { h } = await reader();
  assert.equal(h.run("panelCollapsed()"), false);

  key(h, "p");

  assert.equal(tool(h), null);
  assert.equal(h.run("panelCollapsed()"), true, "P toggled the panel");
  key(h, "h");
  assert.equal(tool(h), "highlighter");
  assert.equal(h.run("ink.mode"), "highlight");
  key(h, "p"); // inside a tool, P is the pen and H the highlighter
  assert.equal(tool(h), "pen");
  key(h, "h");
  assert.equal(tool(h), "highlighter");
  key(h, "m"); // M closes either tool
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
    strokes: [{ tool: "pen", color: "#c0392b", width: 0.00256,
      points: [[0.1, 0.2], [0.15, 0.25], [0.2, 0.3]] }],
    listed: false,
  }, "a repeated point is dropped; the mark is kept on the page only");
  assert.equal(marks(h, 3).length, 1);
  assert.equal(state.paper.highlights.filter((x) => x.kind === "ink").length, 2);
  assert.match(h.$("#status").textContent, /Pen mark saved on the page \(not in Highlights\)/);
  assert.equal(h.$(`#highlights .hl.ink[data-hid="${marks(h, 3)[0]}"]`), null, "no card in the panel");
  assert.match(h.$("#highlights .hl-pageonly").textContent, /1 ink mark on the page only/);
});

test("the highlighter files under its colour and width", async () => {
  const { h, asked } = await reader();
  h.run('setInkTool("highlighter")');
  h.run("ink.size.highlighter = 10");

  await drawOn(h, 1, [[0.1, 0.5], [0.4, 0.5]]);

  const s = posts(asked)[0].body;
  assert.equal(s.color, "yellow");
  assert.deepEqual(plain(s.strokes[0]), { tool: "highlighter", color: "#f4c430", width: 0.03,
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
  h.run('startInk("highlight"); setInkTool("eraser")'); // the circle is a highlight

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
  h.run('startInk("highlight"); setInkTool("eraser")');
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

// --- one highlighter: the Highlight tool's highlighter highlights text ---------------

test("with the Highlight tool's highlighter, a selection is highlighted on letting go, without the popover", async () => {
  const { h } = await reader();
  h.run(`selectionPage = () => 1;
    window.getSelection = () => ({ toString: () => "graph data", rangeCount: 1, getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 10, left: 10, width: 50, height: 12 }) }) });
    makeHighlight = async (c) => { window.__made = (window.__made || 0) + 1; return "h_new"; };`);
  h.$("#ink-fab-hl").click();
  assert.equal(h.$("#pages").classList.contains("ink-on-text"), true, "the pointer goes through to the text");

  h.run("onSelectionChange()");
  assert.equal(h.$("#floating").hidden, true, "no popover while highlighting");
  h.$("#pages").dispatchEvent({ type: "pointerup", bubbles: true });
  await h.settle(10);

  assert.equal(h.run("window.__made"), 1);
  assert.deepEqual(plain(h.run("ink.undo.slice()")), ["h_new"], "Ctrl+Z takes it back");
  assert.match(h.$("#status").textContent, /highlight saved · Ctrl\+Z to undo/);

  // With the pen (or out of the tool), letting go highlights nothing.
  h.$('#ink-tools [data-tool="pen"]').click();
  assert.equal(h.$("#pages").classList.contains("ink-on-text"), false);
  h.$("#pages").dispatchEvent({ type: "pointerup", bubbles: true });
  await h.settle(10);
  assert.equal(h.run("window.__made"), 1);
});

test("the Highlight tool and the text popover share one palette and colour; text gets an opacity, not a width", async () => {
  const { h } = await reader();
  h.$('#swatches [data-color="green"]').click(); // the popover (nothing selected: colour only)
  h.$("#ink-fab-hl").click();
  assert.equal(pressed(h, '#ink-colors [data-color="green"]'), "true");

  h.$('#ink-colors [data-color="pink"]').click();
  assert.equal(h.run("state.hlColor"), "pink");
  assert.equal(h.$('#swatches [data-color="pink"]').classList.contains("active"), true);

  h.$("#ink-colors .ink-custom").click();
  const input = h.$("#ink-color-input");
  input.value = "#00a3a3";
  input.dispatchEvent({ type: "change" });
  assert.equal(h.run("state.hlColor"), "#00a3a3");
  assert.deepEqual(plain(h.run("state.hlPalette")), ["yellow", "green", "blue", "#00a3a3", "orange"]);
  assert.deepEqual([...h.$$("#swatches .swatch")].slice(0, 5).map((b) => b.dataset.color),
    ["yellow", "green", "blue", "#00a3a3", "orange"], "the popover's pink became it too");

  assert.equal(h.$("#ink-widths").hidden, true, "highlighting text has no width");
  assert.equal(h.$("#ink-alpha-row").hidden, false, "but an opacity");
  assert.equal(h.$("#ink-alpha").value, "38");
  h.$("#ink-alpha").value = "60";
  h.$("#ink-alpha").dispatchEvent({ type: "input" });
  assert.equal(h.run("state.hlAlpha"), 0.6);
  assert.match(h.$("#ink-alpha-row .ink-alpha-preview").style.background, /rgba\(0, 163, 163, 0\.6\).*#fff/);
  assert.equal(h.$("#ink-btn").getAttribute("aria-label"), "Colour and opacity: colour #00a3a3, 60%");
  h.$('#ink-tools [data-tool="pen"]').click();
  assert.equal(h.$("#ink-alpha-row").hidden, true, "the pen has a width instead");
});

test("a text highlight is saved with the opacity you set, and drawn with it", async () => {
  const { h, asked } = await reader();
  h.run(`selectionPage = () => 1; selectionRects = () => [{ x: 0.1, y: 0.1, w: 0.3, h: 0.02 }];
    window.getSelection = () => ({ toString: () => "graph data", rangeCount: 1, removeAllRanges() {} });`);
  h.run("state.hlAlpha = 0.6");
  h.run('makeHighlight("green")');
  await h.settle(10);
  assert.equal(posts(asked)[0].body.opacity, 0.6);
  assert.equal(h.run('hlFill("green", 0.6)'), "rgba(120, 220, 120, 0.6)");
  assert.equal(h.run('hlFill("green")'), "rgba(120, 220, 120, 0.38)", "none set: the default");
  assert.equal(h.run('hlFill("orange")'), "rgba(255, 170, 90, 0.4)");
});

test("the Highlight tool's eraser takes text highlights too, but not saved figures", async () => {
  const fig = { id: "h_fig", text: "Figure 1", note: "", tags: ["figure"], page: 1, color: "yellow",
    rects: [{ x: 0.1, y: 0.5, w: 0.8, h: 0.3 }] };
  const { h, asked } = await reader([TEXT_HL, fig, CIRCLE]);
  h.$("#ink-fab-hl").click();
  h.$('#ink-tools [data-tool="eraser"]').click();

  await drawOn(h, 1, [[0.5, 0.6], [0.6, 0.65]]); // across the figure
  assert.deepEqual(deletes(asked), []);
  const r = h.run('state.paper.highlights.find((x) => x.id === "h_text").rects[0]');
  await drawOn(h, 1, [[r.x + r.w / 2, r.y + r.h / 2], [r.x + r.w / 2 + 0.01, r.y + r.h / 2]]);

  assert.deepEqual(deletes(asked), ["h_text"]);
  assert.match(h.$("#status").textContent, /Highlight erased, to the trash\./);
});

// --- your own highlight colour, for text highlights too -------------------------------

test("the selection popover's colour wheel replaces the selected swatch and highlights in it", async () => {
  const { h } = await reader();
  assert.equal(h.$("#hl-mine"), null, "no separate swatch of your own any more");
  // The selection itself is the browser's; the real one sets the colour first.
  h.run("makeHighlight = (c) => { setHlColor(c); window.__madeWith = c; }");
  h.$('#swatches [data-color="blue"]').click();
  h.$("#hl-custom").click();
  const input = h.$("#hl-color-input");
  input.value = "#00A3A3";
  input.dispatchEvent({ type: "change" });

  assert.equal(h.run("window.__madeWith"), "#00a3a3");
  assert.deepEqual([...h.$$("#swatches .swatch")].slice(0, 5).map((b) => b.dataset.color),
    ["yellow", "green", "#00a3a3", "pink", "orange"]);
  assert.equal(h.$('#swatches [data-color="#00a3a3"]').style.background, "#00a3a3");
  assert.equal(h.run('hlFill("#00a3a3")'), "rgba(0, 163, 163, 0.38)");
  assert.equal(h.run('hlSolid("#00A3A3")'), "#00a3a3");
  assert.equal(h.run('hlSolid("pink")'), "#ff8cbe");
  assert.equal(h.run('hlColorIs({ color: "#00a3a3" }, "custom")'), true);
  assert.equal(h.run('hlColorIs({ color: "pink" }, "custom")'), false);
});

test("the width slider is continuous, with its value as a number beside it", async () => {
  const { h } = await reader();
  h.$("#ink-fab").click();
  h.$("#ink-btn").click();
  const range = h.$("#ink-size");
  assert.equal(range.getAttribute("step"), "0.1");
  assert.equal(h.$("#ink-size-num").textContent, "3");
  range.value = "4.36";
  range.dispatchEvent({ type: "input" });
  assert.equal(h.$("#ink-size-num").textContent, "4.4");
  assert.equal(range.getAttribute("aria-valuetext"), "4.4 of 10");
  assert.equal(h.$("#ink-btn").getAttribute("aria-label"), "Colour and width: Red, width 4.4 of 10");
});
