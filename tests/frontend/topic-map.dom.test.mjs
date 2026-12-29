/**
 * The topic map view (#104), driven through the real index.html: what it shows
 * for each server answer, the colour schemes, clicking, the lasso and its
 * status action, and the list that holds the same papers as links.
 *
 * Assertions compare strings, numbers and booleans only, never elements: a
 * failing assert.equal on an element formats the whole page tree.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const MAP = {
  mode: "embeddings", message: "", cached: false,
  papers: [
    { paper_id: "gcn", title: "GCN", year: 2017, status: "", tier: "open_access", highlights: 3,
      tags: ["method"], x: -0.6, y: 0.5, cluster: 0 },
    { paper_id: "gat", title: "GAT", year: 2018, status: "read", tier: "open_access", highlights: 0,
      tags: [], x: -0.5, y: 0.6, cluster: 0 },
    { paper_id: "wav", title: "WaveNet", year: 2016, status: "to-read", tier: "open_access",
      highlights: 1, tags: ["dataset"], x: 0.6, y: -0.5, cluster: 1 },
  ],
  clusters: [
    { id: 0, label: "graph · node · message", terms: [], size: 2, x: -0.55, y: 0.55 },
    { id: 1, label: "speech · audio · phoneme", terms: [], size: 1, x: 0.6, y: -0.5 },
  ],
  suggested: [
    { openalex_id: "W1", title: "GraphSAGE", year: 2017, doi: "", cited_by_library: 2,
      via: ["gcn", "gat"], x: -0.55, y: 0.45 },
  ],
};

const W = 400;
const H = 400;

async function openMap(reply = MAP) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location; // app.js uses the bare global
  h.$("#map-wrap").rect = { left: 0, top: 0, width: W, height: H };
  h.$("#map-canvas").rect = { left: 0, top: 0, width: W, height: H };
  h.calls.fetches.length = 0;
  h.reply({ json: reply });
  h.win.location.hash = "#/map";
  await h.run("route()");
  await h.settle(5);
  return h;
}

const sent = (h) => h.calls.fetches.map((f) => `${f.method} ${f.url}`);
const text = (h, sel) => (h.$(sel) ? h.$(sel).textContent : null);
// Where a paper (or a suggestion's ring) is drawn, from the view's own scene:
// the layout fits the points to the canvas and fans out stacked rings, so the
// scene, not the raw coordinates, says where to point.
const at = (h, p) => h.run(`(() => {
  const sc = mapScene();
  const it = [...sc.papers, ...sc.suggested].find((i) => (i.p.paper_id || i.p.openalex_id) === ${JSON.stringify(p.paper_id || p.openalex_id)});
  return [it.sx, it.sy];
})()`);
const pointer = (h, type, [x, y]) =>
  h.$("#map-canvas").dispatchEvent(h.makeEvent(type, { clientX: x, clientY: y, button: 0, pointerId: 1 }));

function fillsOf(h) {
  // A dot is arc, fillStyle, fill (rings only stroke): a dot's colour is the
  // fill style current at its fill. The faint cluster discs behind the dots are
  // fills too, at a low alpha; they are not dots, so they are skipped.
  const out = [];
  let style = null;
  let alpha = 1;
  for (const d of h.$("#map-canvas").draws) {
    if (d.op === "fillText") break; // the labels' colour keys aren't dots
    if (d.op === "fillStyle") style = d.value;
    if (d.op === "globalAlpha") alpha = d.value;
    if (d.op === "fill" && alpha >= 0.3) out.push(style);
  }
  return out;
}

test("the map fetches /api/map, counts what it shows, and lists clusters as links", async () => {
  const h = await openMap();
  assert.deepEqual(sent(h), ["GET /api/map"]);
  assert.equal(text(h, "#map-count"), "3 papers in 2 clusters, 1 suggested");
  assert.equal(h.$("#map-note").hidden, true);
  assert.equal(h.document.title, "Topic map · MonalLab");

  const clusters = [...h.$$(".map-cluster summary")].map((s) => s.textContent);
  // Maps saved before labels became comma lists read the new way too.
  assert.deepEqual(clusters, ["graph, node, message 2", "speech, audio, phoneme 1"]);
  const links = [...h.$$(".map-paper")].map((a) => a.href);
  assert.deepEqual(links, ["#/paper/gcn", "#/paper/gat", "#/paper/wav"]);
  // The suggestion sits under the cluster whose papers cite it.
  assert.deepEqual([...h.$$(".map-gap")].map((b) => b.textContent), ["+ GraphSAGE"]);

  // A disc per cluster, a ring for the suggestion and a dot per paper; then
  // the two cluster labels (each keyed by a dot of its colour) and each paper's name.
  const draws = h.$("#map-canvas").draws;
  assert.equal(draws.filter((d) => d.op === "arc").length, 2 + 1 + 3 + 2);
  assert.deepEqual(draws.filter((d) => d.op === "fillText").map((d) => d.text),
    ["graph, node, message", "speech, audio, phoneme", "GCN", "WaveNet", "GAT"]);
});

test("without Ollama the server's explanation is shown; an empty library says how to start", async () => {
  const h = await openMap({ ...MAP, mode: "tfidf", message: "Ollama isn't reachable, so ..." });
  assert.equal(h.$("#map-note").hidden, false);
  assert.equal(text(h, "#map-note"), "Ollama isn't reachable, so ...");

  const e = await openMap({ ...MAP, papers: [], clusters: [], suggested: [] });
  assert.equal(e.$("#map-note").hidden, false);
  assert.match(text(e, "#map-note"), /No papers yet/);
  assert.equal(text(e, "#map-count"), "");
});

test("an old server (404) gets the restart hint instead of a broken map", async () => {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.reply({ ok: false, status: 404, json: { detail: "Not Found" } });
  h.win.location.hash = "#/map";
  await h.run("route()");
  await h.settle(5);
  assert.match(text(h, "#map-note"), /topic map needs a newer server/);
});

test("colour schemes: cluster, reading status, year and a highlight tag", async () => {
  const h = await openMap();
  const pick = async (value) => {
    const sel = h.$("#map-color");
    sel.value = value;
    sel.dispatchEvent(h.makeEvent("change"));
    h.$("#map-canvas").draws.length = 0;
    h.run("drawMap()");
  };
  const C = h.lex("CLUSTER_COLORS");
  const S = Object.fromEntries(["", "read", "to-read"].map((st) => [st, h.run(`mapStatusColor(${JSON.stringify(st)})`)]));
  h.$("#map-canvas").draws.length = 0;
  h.run("drawMap()");
  assert.deepEqual(fillsOf(h), [C[0], C[0], C[1]]);

  await pick("status");
  assert.deepEqual(fillsOf(h), [S[""], S.read, S["to-read"]]);
  assert.deepEqual([...h.$$(".map-key")].map((k) => k.textContent).slice(0, 5),
    ["No status", "To read", "Skimmed", "Read", "Cited"]);

  await pick("year");
  const [a, b, c] = fillsOf(h);
  assert.notEqual(a, b);
  assert.notEqual(b, c);

  await pick("tag");
  assert.equal(h.$("#map-tag").hidden, false);
  assert.deepEqual([...h.$$("#map-tag option")].map((o) => o.value), ["dataset", "method"]);
  const tag = h.$("#map-tag");
  tag.value = "method";
  tag.dispatchEvent(h.makeEvent("change"));
  h.$("#map-canvas").draws.length = 0;
  h.run("drawMap()");
  const fills = fillsOf(h);
  assert.equal(fills[0], "#ffd54a"); // gcn has a "method" highlight
  assert.equal(fills[1], fills[2]);  // the others are muted alike
});

test("clicking a dot opens its paper; a press that moves to another dot does not", async () => {
  const h = await openMap();
  const gcn = at(h, MAP.papers[0]);
  pointer(h, "pointerdown", gcn);
  pointer(h, "pointerup", gcn);
  assert.equal(h.win.location.hash, "#/paper/gcn");

  h.win.location.hash = "#/map";
  pointer(h, "pointerdown", gcn);
  pointer(h, "pointerup", at(h, MAP.papers[2]));
  assert.equal(h.win.location.hash, "#/map");
});

test("clicking a suggestion's ring shows its card, with who cites it", async () => {
  const h = await openMap();
  const ring = at(h, MAP.suggested[0]);
  pointer(h, "pointerdown", ring);
  pointer(h, "pointerup", ring);
  assert.equal(text(h, "#map-detail .nbr-title"), "GraphSAGE");
  assert.match(text(h, "#map-detail .nbr-extra"), /^Cited by 2 of your papers/);
  assert.equal(h.$("#map-detail .nbr-actions button").textContent, "+ Add");
});

test("hover names the dot under the pointer", async () => {
  const h = await openMap();
  pointer(h, "pointermove", at(h, MAP.papers[2]));
  assert.equal(h.$("#map-tip").hidden, false);
  assert.match(text(h, "#map-tip"), /^WaveNet2016\. Topic: speech, audio, phoneme$/);
  pointer(h, "pointermove", [5, 5]);
  assert.equal(h.$("#map-tip").hidden, true);
});

test("a lasso drag selects the papers inside it, and sets their status in one go", async () => {
  const h = await openMap();
  // A box around the graph cluster, starting on empty space.
  const [x, y] = at(h, MAP.papers[0]);
  const box = [[x - 40, y - 60], [x + 60, y - 60], [x + 60, y + 30], [x - 40, y + 30]];
  pointer(h, "pointerdown", box[0]);
  for (const pt of box.slice(1)) pointer(h, "pointermove", pt);
  pointer(h, "pointerup", box[3]);
  await h.settle(5);

  assert.equal(text(h, ".map-sel-head strong"), "2 selected");
  assert.deepEqual([...h.$$(".map-sel-list a")].map((a) => a.href),
    ["#/paper/gcn", "#/paper/gat"]);

  h.calls.fetches.length = 0;
  h.reply({ json: { paper_id: "gcn", status: "skimmed" } }, { json: { paper_id: "gat", status: "skimmed" } });
  h.$("#map-sel-status").value = "skimmed";
  h.$("#map-sel-apply").click();
  await h.settle(10);
  assert.deepEqual(h.calls.fetches.map((f) => `${f.method} ${f.url} ${f.body.status}`),
    ["PATCH /api/papers/gcn skimmed", "PATCH /api/papers/gat skimmed"]);
  assert.equal(text(h, "#status"), "2 papers set to Skimmed");
  assert.deepEqual(h.lex("mapView").data.papers.map((p) => p.status), ["skimmed", "skimmed", "to-read"]);

  // Escape clears the selection.
  h.document.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  assert.equal(h.lex("mapView").selected.size, 0);
  assert.equal(h.$(".map-sel"), null);
});

test("a click on empty space (no drag) clears the selection instead of selecting", async () => {
  const h = await openMap();
  h.run(`mapView.selected = new Set(["wav"]); renderMapSide()`);
  assert.equal(text(h, ".map-sel-head strong"), "1 selected");
  pointer(h, "pointerdown", [5, 5]);
  pointer(h, "pointerup", [5, 5]);
  assert.equal(h.lex("mapView").selected.size, 0);
});

test("Recompute asks the server to rebuild", async () => {
  const h = await openMap();
  h.calls.fetches.length = 0;
  h.reply({ json: MAP });
  h.$("#map-refresh").click();
  await h.settle(5);
  assert.deepEqual(sent(h), ["GET /api/map?refresh=true"]);
});

test("geometry helpers: polygon test and hit radius", async () => {
  const h = await openMap();
  const square = "[[0,0],[10,0],[10,10],[0,10]]";
  assert.equal(h.run(`mapPointInPolygon(5, 5, ${square})`), true);
  assert.equal(h.run(`mapPointInPolygon(15, 5, ${square})`), false);
  const [x, y] = at(h, MAP.papers[2]);
  assert.equal(h.run(`mapHitKey(mapHit(mapScene(), ${x + 3}, ${y + 3}))`), "paper:wav");
  assert.equal(h.run(`mapHit(mapScene(), ${x + 30}, ${y + 30})`), null);
});
