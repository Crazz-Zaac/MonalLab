/**
 * Stylus input for markup (#122), driven through the real index.html with
 * synthetic pointer events: pen pressure sets the pen's width, a mouse draws
 * the chosen width, touch stops drawing once a stylus has been used (palm
 * rejection) and scrolls or pinch-zooms instead, and the stylus's eraser end
 * or barrel button erases.
 *
 * These are the browser's Pointer Events as the spec describes them; on a
 * real device the numbers differ (see the PR for what was and wasn't tried).
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { plain, reader, layer, marks, posts, deletes, ptr, drawOn } from "./ink-fixture.mjs";

const PEN = { pointerType: "pen", pointerId: 7 };
const finger = (id) => ({ pointerType: "touch", pointerId: id });
const widths = (g) => [...g.querySelectorAll("path")]
  .map((p) => Math.round(Number(p.getAttribute("stroke-width")) * 100) / 100);

// --- pressure ----------------------------------------------------------------------

test("a stylus pen stroke keeps its pressure with each point", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');

  await drawOn(h, 1, [[0.1, 0.2, 0.2], [0.2, 0.2, 0.6], [0.3, 0.25, 0.95]], PEN);

  const [s] = posts(asked)[0].body.strokes;
  assert.deepEqual(plain(s.points), [[0.1, 0.2, 0.2], [0.2, 0.2, 0.6], [0.3, 0.25, 0.95]]);
  assert.equal("pressure" in s, false, "no drawing flag is sent");
});

test("a mouse stroke, and the highlighter with a stylus, have no pressure", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');
  await drawOn(h, 1, [[0.1, 0.2, 0.5], [0.2, 0.2, 0.5]]);
  h.run('setInkTool("highlighter")');
  await drawOn(h, 1, [[0.1, 0.4, 0.3], [0.4, 0.4, 0.9]], PEN);
  h.run('setInkTool("box")');
  await drawOn(h, 1, [[0.1, 0.6, 0.3], [0.4, 0.7, 0.9]], PEN);

  for (const a of posts(asked)) {
    assert.ok(a.body.strokes[0].points.every((pt) => pt.length === 2), a.body.strokes[0].tool);
  }
});

test("a pen that reports no pressure while down counts as 0.5; more than 1 is 1", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');

  await drawOn(h, 1, [[0.1, 0.2, 0], [0.2, 0.2, 1.4]], PEN);

  assert.deepEqual(plain(posts(asked)[0].body.strokes[0].points), [[0.1, 0.2, 0.5], [0.2, 0.2, 1]]);
});

test("pressure sets the pen's width: 0.6x light, 1x at 0.5, 1.6x hard", async () => {
  const pressures = [0, 0, 0.5, 0.5, 1, 1];
  const { h } = await reader([{
    id: "h_p", kind: "ink", text: "", note: "", tags: [], page: 1, color: "pink",
    rects: [{ x: 0, y: 0, w: 1, h: 1 }],
    strokes: [{ tool: "pen", color: "#c0392b", width: 0.01,
      points: pressures.map((pr, i) => [0.1 + i * 0.1, 0.5, pr]) }],
  }]);

  const g = layer(h, 1).querySelector(".ink-mark .pressure");
  assert.ok(g, "a pressure stroke is a group of runs");
  // 612 pt wide, width 0.01 -> 6.12 at 1x. Segments average their ends.
  assert.deepEqual(widths(g), [3.67, 4.9, 6.12, 7.96, 9.79], "one path per width");
  const ds = [...g.querySelectorAll("path")].map((p) => p.getAttribute("d"));
  assert.equal(ds[0], "M61.2 396L122.4 396", "each run starts where the last one ended");
  assert.equal(ds[1], "M122.4 396L183.6 396");
});

test("steady pressure draws one path", async () => {
  const { h } = await reader([{
    id: "h_p", kind: "ink", text: "", note: "", tags: [], page: 1, color: "pink",
    rects: [{ x: 0, y: 0, w: 1, h: 1 }],
    strokes: [{ tool: "pen", color: "#c0392b", width: 0.01,
      points: [[0.1, 0.5, 0.5], [0.2, 0.52, 0.52], [0.3, 0.5, 0.49], [0.4, 0.5, 0.5]] }],
  }]);

  assert.deepEqual(widths(layer(h, 1).querySelector(".ink-mark .pressure")), [6.12]);
});

// --- palm rejection ----------------------------------------------------------------

test("before any stylus, a finger draws", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');

  await drawOn(h, 1, [[0.1, 0.2], [0.3, 0.3]], finger(3));

  assert.equal(posts(asked).length, 1);
  assert.ok(posts(asked)[0].body.strokes[0].points.every((pt) => pt.length === 2), "no pressure from a finger");
});

test("once a stylus has drawn, a palm doesn't: touch scrolls the pages instead", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');
  await drawOn(h, 1, [[0.1, 0.2, 0.5], [0.3, 0.3, 0.5]], PEN);
  const sc = h.run("pagesScroller()");
  sc.scrollTop = 1000;
  sc.scrollLeft = 0;

  await drawOn(h, 1, [[0.5, 0.5], [0.5, 0.45], [0.5, 0.4]], finger(4)); // 80 px up

  assert.equal(posts(asked).length, 1, "only the stylus stroke");
  assert.equal(sc.scrollTop, 1080, "the page moved with the finger");
  assert.equal(layer(h, 1).querySelectorAll(".live").length, 0);
});

test("a palm that lands before the pen is dropped when the pen touches", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');
  ptr(h, 1, "pointerdown", [0.6, 0.8], finger(5));
  ptr(h, 1, "pointermove", [0.62, 0.82], finger(5));
  await h.settle(5);

  await drawOn(h, 1, [[0.1, 0.2, 0.4], [0.2, 0.25, 0.6]], PEN);
  ptr(h, 1, "pointermove", [0.64, 0.84], finger(5));
  ptr(h, 1, "pointerup", [0.64, 0.84], finger(5));
  await h.settle(10);

  assert.equal(posts(asked).length, 1);
  assert.deepEqual(plain(posts(asked)[0].body.strokes[0].points), [[0.1, 0.2, 0.4], [0.2, 0.25, 0.6]]);
  assert.equal(layer(h, 1).querySelectorAll(".live").length, 0, "the palm's line is gone");
});

test("a second pointer can't join a stroke under way", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');
  ptr(h, 1, "pointerdown", [0.1, 0.1], PEN);
  ptr(h, 1, "pointermove", [0.2, 0.1], PEN);
  ptr(h, 1, "pointerdown", [0.8, 0.8], { pointerId: 9 });
  ptr(h, 1, "pointermove", [0.9, 0.9], { pointerId: 9 });
  ptr(h, 1, "pointerup", [0.9, 0.9], { pointerId: 9 });
  await h.settle(5);
  ptr(h, 1, "pointerup", [0.2, 0.1], PEN);
  await h.settle(10);

  assert.equal(posts(asked).length, 1);
  assert.deepEqual(plain(posts(asked)[0].body.strokes[0].points.map((pt) => pt.slice(0, 2))), [[0.1, 0.1], [0.2, 0.1]]);
});

test("two fingers turn a finger stroke into a scroll, and draw nothing", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');
  const sc = h.run("pagesScroller()");
  sc.scrollTop = 500;
  sc.scrollLeft = 0;
  ptr(h, 1, "pointerdown", [0.4, 0.5], finger(1));
  ptr(h, 1, "pointermove", [0.4, 0.49], finger(1));
  ptr(h, 1, "pointerdown", [0.6, 0.5], finger(2));

  ptr(h, 1, "pointermove", [0.4, 0.44], finger(1));
  ptr(h, 1, "pointermove", [0.6, 0.45], finger(2));
  ptr(h, 1, "pointerup", [0.4, 0.44], finger(1));
  ptr(h, 1, "pointerup", [0.6, 0.45], finger(2));
  await h.settle(10);

  assert.equal(posts(asked).length, 0);
  // Centre: y from 0.495 to 0.445 of 800 px = 40 px up.
  assert.equal(Math.round(sc.scrollTop), 540);
  assert.equal(h.run("ink.touches.size"), 0);
});

test("a two-finger pinch zooms when the fingers lift", async () => {
  const { h, asked } = await reader([]);
  h.run('setInkTool("pen")');
  const state = h.lex("state");
  state.scale = 1;
  const applied = [];
  h.ctx.__applied = applied; // what the pinch asks for; the re-render itself is tested elsewhere
  h.run("applyScale = (s) => { __applied.push(s); };");

  ptr(h, 1, "pointerdown", [0.4, 0.5], finger(1));
  ptr(h, 1, "pointerdown", [0.6, 0.5], finger(2)); // 120 px apart
  ptr(h, 1, "pointermove", [0.3, 0.5], finger(1));
  ptr(h, 1, "pointermove", [0.7, 0.5], finger(2)); // 240 px apart
  assert.equal(h.$("#zoom-pct").textContent, "200%", "the label previews the zoom");
  assert.deepEqual(applied, [], "not re-rendered mid-pinch");

  ptr(h, 1, "pointerup", [0.7, 0.5], finger(2));
  ptr(h, 1, "pointerup", [0.3, 0.5], finger(1));
  await h.settle(5);

  assert.deepEqual(applied, [2]);
  assert.equal(posts(asked).length, 0);
});

test("a pinch that barely moves leaves the zoom alone", async () => {
  const { h } = await reader([]);
  h.run('setInkTool("pen")');
  h.lex("state").scale = 1;
  h.ctx.__applied = [];
  h.run("applyScale = (s) => { __applied.push(s); };");
  h.run("updateZoomLabel()");

  ptr(h, 1, "pointerdown", [0.4, 0.5], finger(1));
  ptr(h, 1, "pointerdown", [0.6, 0.5], finger(2));
  ptr(h, 1, "pointermove", [0.605, 0.5], finger(2));
  ptr(h, 1, "pointerup", [0.605, 0.5], finger(2));
  ptr(h, 1, "pointerup", [0.4, 0.5], finger(1));

  assert.deepEqual(plain(h.ctx.__applied), []);
  assert.equal(h.$("#zoom-pct").textContent, "100%", "the preview is put back");
});

// --- the stylus's own eraser ----------------------------------------------------------

const DOT = (id, x) => ({
  id, kind: "ink", text: "", note: "", tags: [], page: 1, color: "pink",
  rects: [{ x, y: 0.5, w: 0.1, h: 0.01 }],
  strokes: [{ tool: "pen", color: "#c0392b", width: 0.0025, points: [[x, 0.5], [x + 0.1, 0.5]] }],
});

test("the stylus's eraser end erases, with the pen tool on", async () => {
  const { h, asked } = await reader([DOT("h_a", 0.1), DOT("h_b", 0.6)]);
  h.run('startInk("highlight"); setInkTool("pen")'); // these sample marks are highlights

  await drawOn(h, 1, [[0.15, 0.5], [0.15, 0.5]], { ...PEN, button: 5, buttons: 32 });

  assert.deepEqual(deletes(asked), ["h_a"]);
  assert.equal(posts(asked).length, 0, "and draws nothing");
  assert.equal(h.run("ink.tool"), "pen", "the tool stays the pen");
  assert.deepEqual(marks(h, 1), ["h_b"]);
});

test("holding the barrel button erases too; a mouse's right button doesn't", async () => {
  const { h, asked } = await reader([DOT("h_a", 0.1), DOT("h_b", 0.6)]);
  h.run('startInk("highlight"); setInkTool("pen")'); // these sample marks are highlights

  await drawOn(h, 1, [[0.65, 0.5], [0.66, 0.5]], { ...PEN, button: 2, buttons: 2 });
  await drawOn(h, 1, [[0.15, 0.5], [0.16, 0.5]], { button: 2, buttons: 2 });

  assert.deepEqual(deletes(asked), ["h_b"]);
  assert.equal(posts(asked).length, 0);
});

test("the barrel button doesn't open the browser's menu; a mouse's right button does", async () => {
  const { h } = await reader([]);
  h.run('setInkTool("pen")');
  const menu = () => {
    const e = { type: "contextmenu", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    layer(h, 1).dispatchEvent(e);
    return e.defaultPrevented;
  };

  await drawOn(h, 1, [[0.65, 0.5], [0.66, 0.5]], { ...PEN, button: 2, buttons: 2 });
  assert.equal(menu(), true);

  await drawOn(h, 1, [[0.15, 0.5], [0.16, 0.5]], { button: 2, buttons: 2 });
  assert.equal(menu(), false);
});

test("turning markup off forgets the fingers on the page", async () => {
  const { h } = await reader([]);
  h.run('setInkTool("pen")');
  ptr(h, 1, "pointerdown", [0.4, 0.5], finger(1));
  ptr(h, 1, "pointerdown", [0.6, 0.5], finger(2));

  h.run("setInkTool(null)");

  assert.equal(h.run("ink.touches.size"), 0);
  assert.equal(h.run("ink.pinch"), null);
});
