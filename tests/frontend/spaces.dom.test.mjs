/**
 * The menu through the real index.html: one column with every page in
 * sections (Literature, Review, Experiments, Visualization), Papers as the
 * home page, and Visualization opening beside it at the workspace asked for.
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

test("one menu: Literature, Review, Experiments and Visualization, all in sight", async () => {
  const h = await app();
  assert.equal(h.$("#spaces"), null, "no space tabs to switch between");
  assert.equal(shut(h, "#space-literature"), false);
  assert.equal(shut(h, "#space-experiments"), false);
  assert.equal(h.$("#navsec-lit").textContent, "Literature");
  assert.equal(h.$("#navsec-review").textContent, "Review");
  assert.equal(h.$("#navsec-runs").textContent, "Experiments");
  const pages = (sec) => [...h.$$(`nav[aria-labelledby="${sec}"] .navlink[data-view]`)]
    .map((a) => a.querySelector("span").textContent);
  assert.deepEqual(pages("navsec-lit"), ["Papers", "Highlights"], "Papers is the home page");
  assert.deepEqual(pages("navsec-review"), ["Topic map", "Synthesis table", "Argument map", "Notes", "Writing"]);
  assert.deepEqual([...h.$$("#space-experiments .navlink")].map((a) => a.getAttribute("href")),
    ["#/experiments", "#/datasets", "#/visualization/browse", "#/visualization/compare", "#/visualization/videos"]);
  assert.ok(h.$(".nav-top #proj-tile"), "the project switcher heads the menu");
  assert.equal(h.$(".brand-mark").getAttribute("href"), "#/papers");
});

test("Home and Papers are one page: #/home and anything unknown open Papers", async () => {
  const h = await app();
  for (const hash of ["#/home", "#/nowhere", "#/"]) {
    h.win.location.hash = hash;
    await h.run("route()");
    await h.settle(5);
    assert.equal(shut(h, "#view-papers"), false, hash);
  }
  assert.equal(h.$("#view-home"), null);
});

test("opening the experiment log or datasets marks its link", async () => {
  const h = await app();
  for (const [hash, view] of [["#/experiments", "experiments"], ["#/datasets/iris", "datasets"]]) {
    h.win.location.hash = hash;
    await h.run("route()");
    await h.settle(5);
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
  assert.equal(shut(h, "#view-papers"), true);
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
});

test("the menu reads Experiments and Visualization; the old #/vision/ addresses still lead there", async () => {
  const h = await app();
  assert.equal(h.$("#navsec-runs").textContent, "Experiments");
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

test("#74: a plot's link from a note opens its run with that plot", async () => {
  const h = await app();
  const posted = [];
  const frameWin = { postMessage: (m) => posted.push(JSON.stringify(m)) };
  h.$("#vision-frame").contentWindow = frameWin;
  h.windowListeners.get("message").forEach((fn) => fn({ type: "message", data: { monalVisionReady: true }, source: frameWin, origin: h.win.location.origin }));
  h.win.location.hash = "#/visualization/browse?experiments=lr-0-01&file=plots%2Floss.png";
  await h.run("route()");
  await h.settle(5);
  assert.equal(posted.at(-1), JSON.stringify({ monalOpen: { experiments: ["lr-0-01"], compare: false, file: "plots/loss.png" } }));
  // The block put in a note carries that link beside the file's name.
  const block = h.lex("snapshotBlock")({ path: "assets/loss.png", name: "loss.png", file: "LR 0.01/plots/loss.png",
    rel: "plots/loss.png", annotations: 1, experiment: { id: "lr-0-01", title: "LR 0.01" } });
  assert.equal(block, "![loss.png](assets/loss.png)\n— From the outputs of [LR 0.01](#/experiments/lr-0-01): "
    + "[LR 0.01/plots/loss.png](#/visualization/browse?experiments=lr-0-01&file=plots%2Floss.png), 1 annotation");
  // A folder opened from the computer can't be reopened by a link.
  assert.equal(h.lex("snapshotBlock")({ path: "a.png", name: "a.png", file: "mine/a.png" }),
    "![a.png](a.png)\n— From Visualization: mine/a.png");
});
