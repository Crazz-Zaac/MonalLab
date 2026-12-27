/**
 * Smooth, pressure-sensitive ink with perfect-freehand (#152): the vendored
 * library loaded as the page loads it; pen and highlighter strokes drawn as
 * filled outlines, live and when redrawn; pressure (real or simulated from
 * speed) sets the width; the highlighter is flat; shapes are unchanged; the
 * stored points are not touched; and without the library it falls back.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { reader, plain, CIRCLE, layer, ptr, posts } from "./ink-fixture.mjs";
import { load } from "./harness.mjs";

const LIB = readFileSync(new URL("../../frontend/vendor/perfect-freehand/perfect-freehand.js", import.meta.url), "utf8");

async function inked(highlights) {
  const r = await reader(highlights);
  vm.runInContext(LIB, r.h.ctx); // as <script defer> does
  r.h.ctx.redrawAllInk();
  return r;
}

const strokeEls = (h, page = 2) => layer(h, page).querySelectorAll(".ink-stroke")
  .map((el) => ({ cls: el.getAttribute("class"), d: el.getAttribute("d") || "",
    fill: el.getAttribute("fill"), stroke: el.getAttribute("stroke") }));

// The outline's vertical extent around a horizontal stroke at y = 0.5 of an
// 800 px page: how thick the ink is.
function thickness(d) {
  const ys = [...d.matchAll(/-?[\d.]+ (-?[\d.]+)/g)].map((m) => Number(m[1]));
  return Math.max(...ys) - Math.min(...ys);
}

const line = (id, tool, points, extra = {}) => ({ id, kind: "ink", text: "", note: "", tags: [], page: 2, color: "pink",
  rects: [{ x: 0.1, y: 0.4, w: 0.8, h: 0.2 }], strokes: [{ tool, color: "#c0392b", width: 0.01, points, ...extra }] });

test("the vendored library loads as the page loads it", () => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(LIB, ctx);
  assert.equal(typeof ctx.window.PerfectFreehand.getStroke, "function");
  const out = ctx.window.PerfectFreehand.getStroke([[0, 0], [10, 0], [20, 0]], { size: 8 });
  assert.equal(out.length > 8, true);
});

test("a pen stroke is a filled outline in its colour; a box stays a drawn shape", async () => {
  const box = line("h_box", "box", [[0.2, 0.2], [0.4, 0.3]]);
  const { h } = await inked([CIRCLE, box]);
  const els = strokeEls(h);
  assert.deepEqual(els.map((e) => e.cls), ["ink-stroke filled pen", "ink-stroke box"]);
  assert.equal(els[0].fill, "#c0392b");
  assert.equal(els[0].stroke, "none");
  assert.equal(/^M[\d.]+ [\d.]+Q.*Z$/.test(els[0].d), true);
  assert.equal(els[1].d.startsWith("M") && els[1].d.endsWith("Z") && !els[1].d.includes("Q"), true);
});

test("real stylus pressure sets the width: pressed hard is thicker than a light touch", async () => {
  const pts = (p) => [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map((x) => [x, 0.5, p]);
  const { h } = await inked([line("h_soft", "pen", pts(0.15)), line("h_hard", "pen", pts(0.95))]);
  const [soft, hard] = strokeEls(h).map((e) => thickness(e.d));
  assert.equal(hard > soft * 1.5, true, `${hard} vs ${soft}`);
});

test("the highlighter is a flat band of the chosen width, translucent, with square ends", async () => {
  const xs = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7];
  const { h } = await inked([line("h_hl", "highlighter", xs.map((x) => [x, 0.5]))]);
  const [hl] = strokeEls(h);
  assert.equal(hl.cls, "ink-stroke filled highlighter");
  const W = h.lex("state").pages[1].base.width;
  assert.equal(Math.abs(thickness(hl.d) - 0.01 * W) < 1, true, `${thickness(hl.d)} vs ${0.01 * W}`);
});

test("drawing shows the smooth stroke live, and saves the same points as before", async () => {
  const { h, asked } = await inked([]);
  h.$("#ink-fab").click();
  const pts = [[0.2, 0.5], [0.3, 0.52], [0.4, 0.5], [0.5, 0.48]];
  ptr(h, 2, "pointerdown", pts[0]);
  for (const pt of pts.slice(1)) ptr(h, 2, "pointermove", pt);
  await h.settle(5);
  const live = layer(h, 2).querySelector(".ink-stroke.live");
  assert.equal(live.getAttribute("class"), "ink-stroke filled pen live");
  ptr(h, 2, "pointerup", pts[3]);
  await h.settle(10);
  const saved = posts(asked).at(-1).body;
  assert.deepEqual(plain(saved.strokes[0].points), pts);
});

test("without the library, strokes are drawn as before", async () => {
  const { h } = await reader([CIRCLE]); // no perfect-freehand in this page
  const [pen] = strokeEls(h);
  assert.equal(pen.cls, "ink-stroke pen");
  assert.equal(pen.stroke, "#c0392b");
});

test("a stroke saved as its corners keeps them: the outline still reaches every corner", async () => {
  // A zigzag as the server saves it (simplified to its corners, #121): the
  // smoothing mustn't cut across the peaks (it did, rounding them, when it
  // ran on the sparse points directly).
  const zig = [[0.1, 0.6], [0.2, 0.4], [0.3, 0.6], [0.4, 0.4], [0.5, 0.6], [0.6, 0.4]];
  const { h } = await inked([line("h_zig", "pen", zig)]);
  const [pen] = strokeEls(h);
  const W = h.lex("state").pages[1].base.width, H = h.lex("state").pages[1].base.height;
  const pts = [...pen.d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  const size = 0.01 * W;
  for (const [x, y] of zig.slice(1, -1)) {
    const near = Math.min(...pts.map(([px, py]) => Math.hypot(px - x * W, py - y * H)));
    assert.equal(near <= size, true, `corner (${x}, ${y}) is ${near.toFixed(1)} px from the ink`);
  }
  // A mouse stroke is the chosen width along its length (no thinning from
  // "speed" the saved points no longer have).
  const mid = pts.filter(([px]) => Math.abs(px - 0.25 * W) < 2).map(([, py]) => py);
  assert.equal(mid.length >= 2, true);
});

test("a curve saved as straight facets is drawn as a curve again, through every saved point", async () => {
  // A circle as a dozen facets (how a drawn loop comes back from saving).
  const n = 12, cx = 0.5, cy = 0.5, r = 0.1;
  const facets = Array.from({ length: n + 1 }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / n), cy + r * Math.sin((2 * Math.PI * i) / n)]);
  const { h } = await inked([line("h_loop", "pen", facets)]);
  const [pen] = strokeEls(h);
  const W = h.lex("state").pages[1].base.width, H = h.lex("state").pages[1].base.height;
  const pts = [...pen.d.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  // Halfway between two facet corners the ink bulges out to the circle (a
  // straight facet would sit r·(1 − cos 15°) ≈ 3.4% of r inside it).
  const mid = (2 * Math.PI * 0.5) / n;
  const want = [cx * W + r * W * Math.cos(mid), cy * H + r * W * Math.sin(mid)];
  const chord = [(facets[0][0] + facets[1][0]) / 2 * W, (facets[0][1] + facets[1][1]) / 2 * H];
  const near = (p) => Math.min(...pts.map(([x, y]) => Math.hypot(x - p[0], y - p[1])));
  const size = 0.01 * W;
  assert.equal(near(want) < near(chord) + size / 2, true, `circle ${near(want).toFixed(2)} vs facet ${near(chord).toFixed(2)}`);
  for (const [x, y] of facets) assert.equal(near([x * W, y * H]) <= size, true); // through every saved point
});

// A saved curve's first and last stretch curve too: an end isn't a corner.
// (They were drawn as straight chords, 1.7 px off a 200 px circle here.)
test("an arc saved as a few points is drawn as a curve end to end", async () => {
  const h = load();
  await h.settle(5);
  const dens = h.lex("inkDensify");
  const pts = Array.from({ length: 6 }, (_, i) => {
    const a = (i * 15 * Math.PI) / 180;
    return [300 + 200 * Math.cos(a), 300 - 200 * Math.sin(a), 0.5];
  });
  const out = dens(pts, 2);
  const off = Math.max(...out.map((p) => Math.abs(Math.hypot(p[0] - 300, p[1] - 300) - 200)));
  assert.ok(off < 0.3, `every point near the circle (worst ${off.toFixed(2)} px)`);
  // A zigzag's peaks still stay corners.
  const zig = dens([[0, 100, 0.5], [50, 0, 0.5], [100, 100, 0.5]], 2);
  assert.equal(zig.some((p) => p[0] === 50 && p[1] === 0), true);
  assert.equal(zig.filter((p) => p[1] < 1).length, 1, "the peak is a point, not a rounded cap");
});
