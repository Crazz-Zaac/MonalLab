/**
 * The menu's two spaces, Literature and Experiments, through the real
 * index.html: the switcher shows one space's pages, Vision lives in
 * Experiments, and opening a Literature page shows Literature again.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

async function app() {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.ctx.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
  return h;
}
const shut = (h, sel) => h.$(sel).hidden === true || (h.$(sel).hidden === undefined && h.$(sel).hasAttribute("hidden"));

test("the menu opens on Literature; Experiments holds Vision, the log and datasets", async () => {
  const h = await app();
  assert.equal(h.$("#space-lit").getAttribute("aria-selected"), "true");
  assert.equal(shut(h, "#space-literature"), false);
  assert.equal(shut(h, "#space-experiments"), true);
  assert.deepEqual([...h.$$("#space-experiments .navlink")].map((a) => a.getAttribute("href")),
    ["vision/#images", "vision/#compare", "vision/#videos", "#/experiments", "#/datasets"]);
  assert.equal([...h.$$("#space-literature .navlink[data-view]")].map((a) => a.dataset.view).join(" "),
    "home papers highlights map matrix claims");
});

test("the switcher shows one space at a time, by click or arrow key", async () => {
  const h = await app();
  h.$("#space-exp").click();
  assert.equal(h.$("#space-exp").getAttribute("aria-selected"), "true");
  assert.equal(h.$("#space-lit").getAttribute("aria-selected"), "false");
  assert.equal(shut(h, "#space-experiments"), false);
  assert.equal(shut(h, "#space-literature"), true);
  assert.equal(h.$("#space-exp").tabIndex, 0);
  assert.equal(h.$("#space-lit").tabIndex, -1);

  h.$("#spaces").dispatchEvent({ type: "keydown", key: "ArrowLeft", bubbles: true, preventDefault() {} });
  assert.equal(h.$("#space-lit").getAttribute("aria-selected"), "true");
});

test("opening a Literature page shows the Literature menu again", async () => {
  const h = await app();
  h.$("#space-exp").click();
  h.win.location.hash = "#/highlights";
  await h.run("route()");
  await h.settle(5);
  assert.equal(h.$("#space-lit").getAttribute("aria-selected"), "true");
  assert.equal(shut(h, "#space-literature"), false);
});

test("the space strip sits on the menu's edge; Literature's pages are Library and Review", async () => {
  const h = await app();
  assert.ok(h.$(".spacebar #spaces"), "the space tabs live in the strip");
  assert.equal(h.$("#spaces").getAttribute("aria-orientation"), "vertical");
  assert.equal(h.$("#navsec-lit").textContent, "Library");
  assert.equal(h.$("#navsec-review").textContent, "Review");
  const pages = (sec) => [...h.$$(`nav[aria-labelledby="${sec}"] .navlink[data-view]`)]
    .map((a) => a.querySelector("span").textContent);
  assert.deepEqual(pages("navsec-lit"), ["Home", "Papers", "Highlights"]);
  assert.deepEqual(pages("navsec-review"), ["Topic map", "Synthesis table", "Argument map"]);

  h.$("#spaces").dispatchEvent({ type: "keydown", key: "ArrowDown", bubbles: true, preventDefault() {} });
  assert.equal(h.$("#space-exp").getAttribute("aria-selected"), "true");
});

test("opening the experiment log or datasets shows the Experiments menu", async () => {
  const h = await app();
  for (const [hash, view] of [["#/experiments", "experiments"], ["#/datasets/iris", "datasets"]]) {
    h.win.location.hash = hash;
    await h.run("route()");
    await h.settle(5);
    assert.equal(h.$("#space-exp").getAttribute("aria-selected"), "true");
    assert.equal(shut(h, "#view-" + view), false);
    assert.equal(h.$(`.navlink[data-view="${view}"]`).getAttribute("aria-current"), "page");
  }
});
