/**
 * The review's P3 nits, through the real index.html: the highlight colours
 * have one definition (HL_SOLID) that the fills and the CSS swatches come
 * from, the name beside the logo is not a second tab stop, and the reader
 * re-fits when its page column changes width (a ResizeObserver).
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

test("the highlight fills and the CSS swatches come from HL_SOLID", async () => {
  const h = load();
  await h.settle(5);
  // Exactly the fills drawn before, now derived.
  assert.deepEqual({ ...h.lex("HL_COLORS") }, {
    yellow: "rgba(255, 213, 74, 0.38)", green: "rgba(120, 220, 120, 0.38)", blue: "rgba(120, 180, 255, 0.38)",
    pink: "rgba(255, 140, 190, 0.38)", orange: "rgba(255, 170, 90, 0.40)",
  });
  const root = h.document.documentElement.style;
  assert.deepEqual(["yellow", "green", "blue", "pink", "orange"].map((c) => root.getPropertyValue(`--swatch-${c}`)),
    ["#ffd54a", "#78dc78", "#78b4ff", "#ff8cbe", "#ffaa5a"]);
});

test("the project in use is in the strip and heads the menu (#76)", async () => {
  const h = load();
  await h.settle(5);
  assert.equal(h.$(".navmenu .brand"), null, "no second home link");
  assert.equal(h.$("#proj-tile").getAttribute("aria-haspopup"), "dialog");
  assert.equal(h.$("#proj-tile-label").textContent, "Main project");
  assert.equal(h.$("#navsec-lit").textContent, "Main project");
  assert.equal(h.$(".brand-mark").getAttribute("aria-label"), "MonalLab home");
});

test("the reader re-fits when its page column changes width, not on every callback", async () => {
  const h = load();
  await h.settle(5);
  const ro = h.calls.resizeObservers.find((o) => o.elements.some((e) => e.getAttribute("id") === "pages"));
  assert.ok(ro, "#pages is watched by a ResizeObserver");
  h.run("refitReader = () => { globalThis.__refits = (globalThis.__refits || 0) + 1; }");
  const fire = (w) => ro.cb([{ contentRect: { width: w } }]);
  fire(800);
  fire(800); // the same width: nothing to do
  fire(640);
  assert.equal(h.run("globalThis.__refits"), 2);
});
