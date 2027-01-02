/**
 * UI tidy-up, driven through the real index.html: "search or jump to" (Ctrl K),
 * the paper list's row menu and detail panel, the reader's tab strip and the
 * two-step highlight delete.
 *
 * Assertions compare strings, numbers and booleans only, never elements: a
 * failing assert.equal on an element formats the whole page tree.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPERS = [
  { paper_id: "dwivedi2020", title: "Benchmarking Graph Neural Networks", authors: ["Vijay Prakash Dwivedi", "Xavier Bresson"],
    year: 2020, venue: "arXiv", has_pdf: true, tier: "open_access", n_highlights: 2, status: "read" },
  { paper_id: "fan2019", title: "Graph Neural Networks for Social Recommendation", authors: ["Wenqi Fan"],
    year: 2019, venue: "WWW", has_pdf: false, tier: "open_access", n_highlights: 0, status: "cited" },
];
const HLS = [
  { id: "h_0001", paper_id: "dwivedi2020", title: "Benchmarking Graph Neural Networks", page: 3,
    text: "we present in our benchmark a collection of 12 graph datasets", tags: ["dataset"], created_at: "2026-12-20" },
  { id: "h_0002", paper_id: "dwivedi2020", title: "Benchmarking Graph Neural Networks", page: 1,
    text: "graph neural networks have become the standard toolkit", tags: ["claim"], created_at: "2026-12-19" },
];

async function app() {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location; // app.js uses the bare global
  const lib = h.lex("lib");
  lib.papers = PAPERS.map((p) => ({ ...p }));
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  lib.highlights = HLS.map((x) => ({ ...x }));
  h.calls.fetches.length = 0;
  return h;
}

const key = (h, k, extra = {}) => h.document.dispatchEvent({
  type: "keydown", key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
  target: h.document.body, preventDefault() {}, stopPropagation() {}, ...extra,
});
const type = async (h, text) => {
  const q = h.$("#cmdk-q");
  q.value = text;
  q.dispatchEvent(h.makeEvent("input"));
  await h.settle(1);
};
const inputKey = (h, k) => h.$("#cmdk-q").dispatchEvent(h.makeEvent("keydown", { key: k }));
const options = (h) => [...h.$$("#cmdk-list .cmdk-item .cmdk-title")].map((t) => t.textContent);
const groups = (h) => [...h.$$("#cmdk-list .cmdk-group")].map((g) => g.textContent);

// ---- search or jump to ----------------------------------------------------------

test("Ctrl K opens the palette from anywhere, and Escape closes it", async () => {
  const h = await app();
  assert.notEqual(h.$("#cmdk").hidden, false);
  key(h, "k", { ctrlKey: true });
  await h.settle(1);
  assert.equal(h.$("#cmdk").hidden, false);
  // Empty query: recent papers, then actions; no highlights until you type.
  assert.deepEqual(groups(h), ["Papers", "Actions"]);
  inputKey(h, "Escape");
  assert.equal(h.$("#cmdk").hidden, true);
});

test("typing finds papers and highlights by their words, with the words marked", async () => {
  const h = await app();
  key(h, "k", { ctrlKey: true });
  await type(h, "datasets");
  assert.deepEqual(groups(h), ["Highlights", "Actions"]);
  assert.match(options(h)[0], /collection of 12 graph datasets/);
  assert.equal(h.$("#cmdk-list .cmdk-item mark").textContent, "datasets");
  // The first action searches by meaning on the Highlights page.
  assert.ok(options(h).includes("Search highlights by meaning for “datasets”"));

  await type(h, "social");
  assert.deepEqual(options(h).slice(0, 1), ["Graph Neural Networks for Social Recommendation"]);
});

test("arrows move the selection and Enter opens it", async () => {
  const h = await app();
  key(h, "k", { ctrlKey: true });
  await type(h, "graph neural");
  assert.equal(h.$("#cmdk-q").getAttribute("aria-activedescendant"), "cmdk-opt-0");
  inputKey(h, "ArrowDown");
  assert.equal(h.$("#cmdk-q").getAttribute("aria-activedescendant"), "cmdk-opt-1");
  inputKey(h, "ArrowUp");
  inputKey(h, "Enter");
  assert.equal(h.$("#cmdk").hidden, true);
  assert.match(h.win.location.hash, /^#\/paper\//);
});

test("> lists actions only; Reindex is one of them (and on the Settings page)", async () => {
  const h = await app();
  assert.equal(h.$("#reindex"), null, "no longer a button at the foot of the menu");
  key(h, "k", { ctrlKey: true });
  await type(h, "> rebuild");
  assert.deepEqual(groups(h), ["Actions"]);
  assert.deepEqual(options(h), ["Rebuild the search index"]);
  h.reply({ json: { indexed: 2 } });
  inputKey(h, "Enter");
  await h.settle(5);
  assert.deepEqual(h.calls.fetches.map((f) => `${f.method} ${f.url}`), ["POST /api/reindex"]);
});

test("the scope chips narrow the list to one kind", async () => {
  const h = await app();
  key(h, "k", { ctrlKey: true });
  await type(h, "graph");
  const chip = () => [...h.$$("#cmdk-scopes button")].find((b) => b.textContent === "Papers");
  chip().click();
  assert.deepEqual(groups(h), ["Papers"]);
  assert.equal(chip().getAttribute("aria-pressed"), "true"); // re-rendered: ask again
});

test("nothing matching says so", async () => {
  const h = await app();
  key(h, "k", { ctrlKey: true });
  const chip = () => [...h.$$("#cmdk-scopes button")].find((b) => b.textContent === "Papers");
  chip().click();
  await type(h, "zzzz");
  assert.match(h.$("#cmdk-list .cmdk-empty").textContent, /Nothing matches/);
});

// ---- papers: row menu and detail panel ------------------------------------------

test("each row's actions sit in one ⋯ menu that opens, closes and keeps Delete", async () => {
  const h = await app();
  h.lex("renderPapers")();
  const more = h.$$("#papers-rows .row-menu-btn");
  assert.equal(more.length, 2);
  assert.equal(more[0].getAttribute("aria-label"), "Actions for Benchmarking Graph Neural Networks");
  assert.equal(h.$$(".row-menu").length, 0);
  more[0].click();
  assert.equal(more[0].getAttribute("aria-expanded"), "true");
  const items = () => [...h.$$(".row-menu")].map((m) => [...m.querySelectorAll("button")].map((b) => b.textContent));
  assert.deepEqual(items(), [["Open in Reader", "Show details", "Copy citation", "Show its highlights",
    "Export annotated PDF", "Delete PDF", "Delete"]]);
  assert.equal(h.$(".row-menu").getAttribute("role"), "menu");
  // A paper with no PDF offers to find one instead, and has no "Delete PDF".
  // Opening another closes the first: one menu at a time.
  more[1].click();
  assert.deepEqual(items(), [["Open in Reader", "Show details", "Copy citation", "Find the PDF (Google Scholar)", "Delete"]]);
  assert.equal(more[0].getAttribute("aria-expanded"), "false");
  // Clicking ⋯ again closes it.
  more[1].click();
  assert.equal(h.$$(".row-menu").length, 0);
});

test("Copy citation copies a plain reference", async () => {
  const h = await app();
  h.lex("renderPapers")();
  h.$$("#papers-rows .row-menu-btn")[0].click();
  const copy = [...h.$(".row-menu").querySelectorAll("button")].find((b) => b.textContent === "Copy citation");
  copy.click();
  await h.settle(1);
  assert.deepEqual(h.calls.clipboard, ["Vijay Prakash Dwivedi, Xavier Bresson (2020). Benchmarking Graph Neural Networks. arXiv."]);
  assert.equal(h.$$(".row-menu").length, 0); // an action closes the menu
});

test("Show details opens the panel beside the list, with its highlights and tags", async () => {
  const h = await app();
  h.ctx.localStorage.setItem("monal-pd-closed", "1"); // closed last time: stays closed
  h.lex("renderPapers")();
  assert.equal(h.$("#paper-detail").hidden, true);
  h.reply({ json: { ...PAPERS[0], highlights: HLS } });
  h.lex("showPaperDetail")("dwivedi2020");
  await h.settle(5);
  assert.equal(h.$("#paper-detail").hidden, false);
  assert.equal(h.$("#paper-detail .pd-title").textContent, "Benchmarking Graph Neural Networks");
  assert.equal(h.$("#paper-detail .pd-open").textContent, "Open in Reader");
  assert.deepEqual([...h.$$("#paper-detail .pd-hl")].map((a) => a.href),
    ["#/paper/dwivedi2020?page=3&hl=h_0001", "#/paper/dwivedi2020?page=1&hl=h_0002"]);
  assert.deepEqual([...h.$$("#paper-detail .hl-tag")].map((t) => t.textContent), ["claim", "dataset"]);
  assert.equal([...h.$$("#papers-rows tr")].filter((tr) => tr.classList.contains("selected")).length, 1);

  // A paper without a PDF offers to find it, and its panel needs no fetch.
  h.calls.fetches.length = 0;
  h.lex("showPaperDetail")("fan2019");
  await h.settle(5);
  assert.equal(h.$("#paper-detail .pd-open").textContent, "Find the PDF");
  assert.equal(h.calls.fetches.length, 0);

  h.$("#paper-detail .pd-close").click();
  assert.equal(h.$("#paper-detail").hidden, true);
});

// ---- reader: tab strip and highlight cards ----------------------------------------

test("the reader's tabs keep their names (for screen readers and tooltips) and plain counts", async () => {
  const h = await app();
  // Notes first and open first (your note on the paper), Highlights after
  // Citations, Info last.
  assert.deepEqual([...h.$$('.tabs [role="tab"]')].map((t) => t.id), ["tab-notes", "tab-outline", "tab-figs", "tab-cites", "tab-hl", "tab-info"]);
  assert.equal(h.$("#tab-notes").getAttribute("aria-selected"), "true");
  for (const [id, name] of [["tab-notes", "Notes"], ["tab-hl", "Highlights"], ["tab-outline", "Outline"], ["tab-figs", "Figures"],
    ["tab-cites", "Citations"], ["tab-info", "Info"]]) {
    assert.equal(h.$("#" + id).querySelector(".tab-label").textContent, name);
    assert.equal(h.$("#" + id).getAttribute("title"), name);
  }
  assert.equal(h.$(".tabs").getAttribute("aria-orientation"), "vertical");
  const state = h.lex("state");
  state.paperId = "dwivedi2020";
  state.paper = { ...PAPERS[0], highlights: HLS.map((x) => ({ ...x })) };
  h.lex("renderHighlights")();
  assert.equal(h.$("#hl-count").textContent, "2");
});

test("deleting a highlight takes two clicks", async () => {
  const h = await app();
  const state = h.lex("state");
  state.paperId = "dwivedi2020";
  state.paper = { ...PAPERS[0], highlights: HLS.map((x) => ({ ...x })) };
  h.lex("renderHighlights")();
  const del = h.$('#highlights .hl[data-hid="h_0001"] .del');
  del.click();
  assert.equal(del.textContent, "Delete?");
  assert.equal(h.calls.fetches.length, 0, "the first click only arms it");
  h.reply({ json: {} }, { json: { ...PAPERS[0], highlights: HLS.slice(1) } });
  del.click();
  await h.settle(5);
  assert.equal(h.calls.fetches[0].method, "DELETE");
  assert.equal(h.calls.fetches[0].url, "/api/papers/dwivedi2020/highlights/h_0001");
});

test("a click on a row opens its details; the title, status and ⋯ keep their own jobs", async () => {
  const h = await app();
  h.lex("renderPapers")();
  const row = h.$$("#papers-rows tr[data-pid]")[1];
  row.querySelector("td").dispatchEvent(h.makeEvent("click", { bubbles: true }));
  assert.equal(h.lex("papersView").detail, row.dataset.pid);
  assert.equal(h.$("#paper-detail").hidden, false);
  assert.equal(row.classList.contains("selected"), true);
  // The title is a link to the reader, not a details trigger.
  assert.match(row.querySelector("a.ptitle").href, /^#\/paper\//);
  h.lex("closePaperDetail")();
  row.querySelector(".row-menu-btn").click();
  assert.equal(h.lex("papersView").detail, null);
  assert.equal(h.$$(".row-menu").length, 1);
});

test("Escape closes an open row menu first, then the detail panel", async () => {
  const h = await app();
  h.run(`currentView = "papers"`);
  h.lex("renderPapers")();
  h.lex("showPaperDetail")("fan2019");
  h.$$("#papers-rows .row-menu-btn")[0].click();
  assert.equal(h.$$(".row-menu").length, 1);
  key(h, "Escape");
  assert.equal(h.$$(".row-menu").length, 0);
  assert.equal(h.$("#paper-detail").hidden, false);
  key(h, "Escape");
  assert.equal(h.$("#paper-detail").hidden, true);
});
