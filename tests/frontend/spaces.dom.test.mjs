/**
 * The menu's two spaces, Literature and Experiments, through the real
 * index.html: the switcher shows one space's pages, Visualization lives in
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

test("the menu opens on Literature; Experiments holds Runs (log, datasets), then Visualization", async () => {
  const h = await app();
  assert.equal(h.$("#space-lit").getAttribute("aria-selected"), "true");
  assert.equal(shut(h, "#space-literature"), false);
  assert.equal(shut(h, "#space-experiments"), true);
  assert.deepEqual([...h.$$("#space-experiments .navlink")].map((a) => a.getAttribute("href")),
    ["#/experiments", "#/datasets", "#/visualization/browse", "#/visualization/compare", "#/visualization/videos"]);
  assert.equal([...h.$$("#space-literature .navlink[data-view]")].map((a) => a.dataset.view).join(" "),
    "home papers highlights map matrix claims notes");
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
  assert.equal(h.$("#navsec-lit").textContent, "Main project", "the project in use names the first section");
  assert.equal(h.$("#navsec-review").textContent, "Review");
  const pages = (sec) => [...h.$$(`nav[aria-labelledby="${sec}"] .navlink[data-view]`)]
    .map((a) => a.querySelector("span").textContent);
  assert.deepEqual(pages("navsec-lit"), ["Home", "Papers", "Highlights"]);
  assert.deepEqual(pages("navsec-review"), ["Topic map", "Synthesis table", "Argument map", "Notes"]);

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

test("Visualization opens beside the menu, in the Experiments space, at the workspace in the route", async () => {
  const h = await app();
  h.win.location.hash = "#/visualization/compare";
  await h.run("route()");
  await h.settle(5);
  assert.equal(shut(h, "#view-visualization"), false);
  assert.equal(shut(h, "#view-home"), true);
  assert.equal(h.$("#space-exp").getAttribute("aria-selected"), "true");
  assert.equal(shut(h, "#space-experiments"), false);
  assert.equal(h.$("#vision-frame").getAttribute("src"), "vision/#compare");
  const current = [...h.$$("#space-experiments .navlink")].filter((a) => a.getAttribute("aria-current") === "page");
  assert.deepEqual(current.map((a) => a.getAttribute("href")), ["#/visualization/compare"]);
  assert.equal(h.document.title, "Visualization: compare · MonalLab");
});

test("a workspace switched inside Visualization moves the menu with it; other pages leave it loaded", async () => {
  const h = await app();
  h.win.location.hash = "#/visualization/browse";
  await h.run("route()");
  await h.settle(5);
  const frameWin = {};
  h.$("#vision-frame").contentWindow = frameWin;
  const send = (data, source = frameWin, origin = h.win.location.origin) =>
    h.windowListeners.get("message").forEach((fn) => fn({ type: "message", data, source, origin }));
  send({ monalVision: "videos" }, {}); // not from the frame: ignored
  send({ monalVision: "nonsense" });
  let current = () => [...h.$$("#space-experiments .navlink")].filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.dataset.vmode);
  assert.deepEqual(current(), ["browse"]);
  send({ monalVision: "videos" });
  assert.deepEqual(current(), ["videos"]);

  h.win.location.hash = "#/highlights";
  await h.run("route()");
  await h.settle(5);
  assert.equal(shut(h, "#view-visualization"), true);
  assert.equal(h.$("#vision-frame").getAttribute("src"), "vision/#browse", "the frame is kept, not reloaded");
  assert.equal(h.$("#space-lit").getAttribute("aria-selected"), "true");
});

test("the menu reads Runs and Visualization; the old #/vision/ addresses still lead there", async () => {
  const h = await app();
  assert.equal(h.$("#navsec-runs").textContent, "Runs");
  assert.equal(h.$("#navsec-vis").textContent, "Visualization");
  assert.equal(h.$('a[data-vmode="browse"] span').textContent, "Browse");
  const went = [];
  h.win.location.replace = (u) => went.push(u);
  for (const old of ["#/vision/images", "#/vision/videos", "#/vision"]) {
    h.win.location.hash = old;
    await h.run("route()");
  }
  assert.deepEqual(went, ["#/visualization/browse", "#/visualization/videos", "#/visualization/browse"]);
});

test("experiments' outputs wait for Visualization to say it's ready, then open once", async () => {
  const h = await app();
  const posted = [];
  const frameWin = { postMessage: (m) => posted.push(JSON.stringify(m)) };
  h.$("#vision-frame").contentWindow = frameWin;
  h.win.location.hash = "#/visualization/compare?experiments=a,b&compare=1";
  await h.run("route()");
  await h.settle(5);
  assert.deepEqual(posted, [], "not before it's ready");
  const send = (data) => h.windowListeners.get("message").forEach((fn) => fn({ type: "message", data, source: frameWin, origin: h.win.location.origin }));
  send({ monalVisionReady: true });
  assert.deepEqual(posted, [JSON.stringify({ monalOpen: { experiments: ["a", "b"], compare: true } })]);
  send({ monalVisionReady: true });
  assert.equal(posted.length, 1, "asked once");
  h.win.location.hash = "#/visualization/browse?experiments=c";
  await h.run("route()");
  await h.settle(5);
  assert.equal(posted[1], JSON.stringify({ monalOpen: { experiments: ["c"], compare: false } }), "once ready, straight away");
});
