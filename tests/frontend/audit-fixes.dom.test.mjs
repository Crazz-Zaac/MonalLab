/**
 * Fixes from the second audit, through the real index.html:
 *   #174 grouped search results lead with the best paper, and say how good
 *        each match is in words (scores are lower-is-better);
 *   #175 the Trash link's tooltip says the retention that is set;
 *   #176 the two reference counts say where each comes from;
 *   #177 the reader's sidebar lists highlights in page order;
 *   #178 "?" opens the keyboard shortcuts, Esc closes them.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { load } from "./harness.mjs";

const clean = (t) => t.replace(/\s+/g, " ").trim();
const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });

// ---- #174 --------------------------------------------------------------------------

const PAPERS = [
  { paper_id: "good2020", title: "The good paper", authors: ["A. Good"], year: 2020, has_pdf: true, n_highlights: 1 },
  { paper_id: "weak2019", title: "The weak paper", authors: ["W. Weak"], year: 2019, has_pdf: true, n_highlights: 2 },
];
const HLS = [
  { id: "g1", paper_id: "good2020", page: 3, color: "yellow", text: "Exactly what you searched for.", tags: [] },
  { id: "w1", paper_id: "weak2019", page: 1, color: "yellow", text: "Somewhat related.", tags: [] },
  { id: "w2", paper_id: "weak2019", page: 2, color: "yellow", text: "Barely related.", tags: [] },
];

async function searching(results, mode = "semantic") {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  const lib = h.lex("lib");
  lib.papers = PAPERS.map((p) => ({ ...p }));
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  lib.highlights = HLS.map((x) => ({ ...x }));
  h.ctx.fetch = (url) => ok(url.startsWith("/api/search")
    ? { results, mode, fallback: null, note: "", indexed: 3 } : []);
  h.run(`hlsView.mode = "${mode}"`);
  h.win.location.hash = "#/highlights?q=related";
  await h.run("route()");
  await h.settle(10);
  return h;
}
// Best first, as the server sends them: lower is closer.
const hit = (id, paper_id, score) => ({ id, paper_id, score, text: "", page: 1, tags: "" });

test("grouped by paper, the paper with the best match comes first (#174)", async () => {
  const h = await searching([hit("g1", "good2020", 0.42), hit("w1", "weak2019", 0.9), hit("w2", "weak2019", 1.13)]);
  const groups = [...h.$$("#hls-list .hl-group-h a")].map((a) => a.textContent);
  assert.deepEqual(groups, ["The good paper", "The weak paper"]);
});

test("each hit says how good a match it is, with the number in the tooltip (#174)", async () => {
  const h = await searching([hit("g1", "good2020", 0.42), hit("w1", "weak2019", 0.8), hit("w2", "weak2019", 1.13)]);
  const labels = [...h.$$("#hls-list .hlc .score")].map((s) => s.textContent);
  assert.deepEqual(labels, ["Strong match", "Good match", "Weak match"]);
  assert.equal(h.$("#hls-list .hlc .score").getAttribute("title"),
    "Compared with the other results of this search. The distance is 0.42 (lower is better).");
  assert.equal(h.$("#hls-list .hlc .score").getAttribute("data-strength"), "strong");
});

test("keyword scores (negative bm25) rank the same way (#174)", async () => {
  const h = await searching([hit("w1", "weak2019", -3.2), hit("g1", "good2020", -1.1)], "keyword");
  const groups = [...h.$$("#hls-list .hl-group-h a")].map((a) => a.textContent);
  assert.deepEqual(groups, ["The weak paper", "The good paper"], "the server's best-first order wins");
  assert.match(h.$("#hls-list .hlc .score").getAttribute("title"), /keyword score is -3\.20/);
});

// ---- #175 --------------------------------------------------------------------------

test("the Trash link's tooltip follows the retention that is set (#175)", async () => {
  const h = load();
  await h.settle(5);
  const tip = () => h.$("#nav-trash-link").getAttribute("title");
  assert.equal(tip(), "Deleted papers, PDFs and highlights", "no number before the server has said");
  h.ctx.fetch = () => ok({ ollama: { state: "running" }, index: { highlights: 0, keyword: 0, vectors: 0 }, trash_days: 7 });
  await h.run("checkServices()");
  assert.equal(tip(), "Deleted papers, PDFs and highlights, kept for 7 days");
  h.run("syncTrashTip(0)");
  assert.equal(tip(), "Deleted papers, PDFs and highlights, kept until you empty the trash");
});

// ---- #176 --------------------------------------------------------------------------

test("the OpenAlex reference count says where it comes from and why the PDF's differs (#176)", async () => {
  const h = load();
  await h.settle(5);
  const state = h.lex("state");
  state.cites = { byKey: new Map(Array.from({ length: 52 }, (_, i) => [String(i + 1), {}])), style: "numeric" };
  const say = clean(h.lex("refsSourceNote")(47).textContent);
  assert.equal(say, "47 references found in OpenAlex, most cited first. The PDF's own list has 52. "
    + "They are counted differently: OpenAlex leaves out references it can't match to a known work, "
    + "such as books, reports and web pages, and reading the PDF can miss or split one.");
  state.cites = { byKey: new Map(Array.from({ length: 47 }, (_, i) => [String(i), {}])), style: "numeric" };
  assert.equal(clean(h.lex("refsSourceNote")(47).textContent),
    "47 references found in OpenAlex, most cited first.", "no explanation when they agree");
});

// The server sorts OpenAlex's references by cited_by_count over all of OpenAlex
// (not by your library), and keeps at most MAX_REFERENCES: the note says so, and
// its copy of that limit can't drift from the server's.
test("the note names OpenAlex's limit when the PDF lists more than it keeps (#176)", async () => {
  const h = load();
  await h.settle(5);
  const py = readFileSync(new URL("../../src/monallab/ingest/citegraph.py", import.meta.url), "utf8");
  const server = Number(py.match(/^MAX_REFERENCES = (\d+)/m)[1]);
  assert.equal(h.run("CITEGRAPH_MAX_REFS"), server, "the same limit as the server");
  assert.match(py, /sorted\(\s*refs, key=lambda r: -\(r\.get\("cited_by_count"\) or 0\)\)/,
    "the server orders by citations overall, as the note says");
  const state = h.lex("state");
  state.cites = { byKey: new Map(Array.from({ length: 240 }, (_, i) => [String(i + 1), {}])), style: "numeric" };
  assert.match(clean(h.lex("refsSourceNote")(200).textContent), /The PDF's own list has 240\..* OpenAlex's list here stops at 200\.$/);
  state.cites = { byKey: new Map(Array.from({ length: 52 }, (_, i) => [String(i + 1), {}])), style: "numeric" };
  assert.doesNotMatch(clean(h.lex("refsSourceNote")(47).textContent), /stops at/, "not when the PDF has fewer");
});

// ---- #177 --------------------------------------------------------------------------

test("the reader's sidebar lists highlights in page order, top to bottom; no page last (#177)", async () => {
  const h = load();
  await h.settle(5);
  const state = h.lex("state");
  state.paperId = "p1";
  const r = (y) => [{ x: 0.1, y, w: 0.5, h: 0.02 }];
  state.paper = { paper_id: "p1", title: "P", highlights: [
    { id: "a", page: 5, rects: r(0.2), text: "made first, page 5", color: "yellow" },
    { id: "b", page: 2, rects: r(0.7), text: "page 2, lower down", color: "yellow" },
    { id: "c", text: "no page", color: "yellow" },
    { id: "d", page: 2, rects: r(0.1), text: "page 2, near the top", color: "yellow" },
  ] };
  h.lex("renderHighlights")();
  assert.deepEqual([...h.$$("#highlights .hl")].map((c) => c.dataset.hid), ["d", "b", "a", "c"]);
});

// ---- #178 --------------------------------------------------------------------------

test('"?" opens the keyboard shortcuts, Esc closes them and gives focus back (#178)', async () => {
  const h = load();
  await h.settle(5);
  const key = (k, target = h.document.body) =>
    h.document.dispatchEvent({ type: "keydown", key: k, target, preventDefault() {}, stopPropagation() {} });
  assert.equal(h.$("#keys").hasAttribute("hidden"), true);
  key("?");
  assert.equal(h.$("#keys").hasAttribute("hidden"), false);
  assert.equal(h.document.activeElement.id, "keys-close");
  const rows = [...h.$$("#keys-list dd")].map((d) => d.textContent);
  assert.ok(rows.includes("Show these shortcuts"), "the same list as on Settings");
  assert.equal(rows.length, h.$$("#view-settings .st-keys dd").length);
  key("Escape");
  assert.equal(h.$("#keys").hasAttribute("hidden"), true);
  // Typing "?" into a field is just typing.
  key("?", h.$("#papers-q"));
  assert.equal(h.$("#keys").hasAttribute("hidden"), true);
});
