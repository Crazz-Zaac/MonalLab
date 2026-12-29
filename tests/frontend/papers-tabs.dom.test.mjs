/**
 * Suggested reading as a tab of Papers, driven through the real index.html:
 * the Library / Suggested tabs and their counts, each tab's own toolbar, the
 * routes (including the old #/suggested), the sidebar, the highlight-count
 * links into Highlights, and the highlight card's checkbox.
 *
 * Assertions compare strings, numbers and booleans only, never elements: a
 * failing assert.equal on an element formats the whole page tree.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPERS = [
  { paper_id: "kipf2017", title: "GCN", authors: ["T. Kipf"], year: 2017, venue: "ICLR",
    has_pdf: true, tier: "open_access", n_highlights: 2, status: "" },
  { paper_id: "velickovic2018", title: "GAT", authors: ["P. Veličković"], year: 2018, venue: "ICLR",
    has_pdf: false, tier: "open_access", n_highlights: 0, status: "read" },
];
const HLS = [
  { id: "h_1", paper_id: "kipf2017", title: "GCN", page: 2, color: "yellow", tags: [],
    text: "a layer-wise propagation rule that is a first-order approximation of spectral graph convolutions",
    created_at: "2026-12-20" },
  { id: "h_2", paper_id: "velickovic2018", title: "GAT", page: 3, color: "yellow", tags: [],
    text: "masked self-attention over a node's neighbourhood", created_at: "2026-12-19" },
];
const SUGGESTED = [
  { openalex_id: "W1", title: "GraphSAGE", year: 2017, cited_by_library: 2, via: ["kipf2017", "velickovic2018"] },
  { openalex_id: "W2", title: "ChebNet", year: 2016, cited_by_library: 2, via: ["kipf2017", "velickovic2018"] },
];

// Answers by URL, so the order in which the views ask doesn't matter.
function serve(h) {
  const asked = [];
  h.ctx.fetch = (url) => {
    asked.push(url);
    const body = url.startsWith("/api/suggested") ? SUGGESTED : url.startsWith("/api/papers") ? PAPERS
      : url.startsWith("/api/highlights") ? HLS : [];
    return Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(body) });
  };
  return asked;
}

async function app(hash = "#/papers") {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location; // app.js uses the bare global
  h.win.location.replace = (url) => { h.win.location.hash = url; };
  h.ctx.history = { replaceState: (_s, _t, url) => { h.win.location.hash = url; } };
  const asked = serve(h);
  const lib = h.lex("lib");
  lib.papers = PAPERS.map((p) => ({ ...p }));
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  lib.highlights = HLS.map((x) => ({ ...x }));
  await go(h, hash);
  return { h, asked };
}

async function go(h, hash) {
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(5);
}

const text = (h, sel) => (h.$(sel) ? h.$(sel).textContent.replace(/\s+/g, " ").trim() : null);
const selected = (h) => [...h.$$("#papers-tabs [role=tab]")]
  .filter((b) => b.getAttribute("aria-selected") === "true").map((b) => b.dataset.tab);
const toolbar = (h) => [...h.$$("#view-papers .ptab-acts")].filter((b) => !b.hidden).map((b) => b.dataset.tab);

test("the sidebar has Papers and Highlights, and no Suggested of its own", async () => {
  const { h } = await app();
  const views = [...h.$$(".navlink[data-view]")].map((a) => a.dataset.view);
  assert.ok(views.includes("papers") && views.includes("highlights"));
  assert.equal(views.includes("suggested"), false);
  assert.equal(h.$('a[href="#/suggested"]'), null);
  assert.equal(h.$("#view-suggested"), null);
});

test("Papers opens on Library, with both tabs' counts and only Library's toolbar", async () => {
  const { h, asked } = await app("#/papers");
  assert.deepEqual(selected(h), ["library"]);
  assert.equal(h.$("#ppanel-library").hidden, false);
  assert.equal(h.$("#ppanel-suggested").hidden, true);
  assert.deepEqual(toolbar(h), ["library"]);
  assert.equal(text(h, "#ptab-library"), "In this project 2");
  // The Suggested count is fetched (cache-only) without opening the tab.
  assert.equal(text(h, "#ptab-suggested"), "Suggested 2");
  assert.equal(asked.filter((u) => u.startsWith("/api/suggested")).length, 1);
  assert.equal(h.$("#sg-refresh").closest(".ptab-acts").hidden, true);
  assert.equal(h.$("#papers-count").hasAttribute("hidden"), false, "the count stays in the tab row");
  assert.equal(h.document.title, "Papers · MonalLab");
});

test("clicking Suggested shows its list and toolbar, and puts it in the address", async () => {
  const { h, asked } = await app("#/papers");
  h.$("#ptab-suggested").click();
  await h.settle(5);
  assert.deepEqual(selected(h), ["suggested"]);
  assert.equal(h.$("#ppanel-suggested").hidden, false);
  assert.equal(h.$("#ppanel-library").hidden, true);
  assert.deepEqual(toolbar(h), ["suggested"]);
  assert.equal(h.win.location.hash, "#/papers/suggested");
  assert.deepEqual([...h.$$("#sg-list .nbr-title")].map((t) => t.textContent), ["GraphSAGE", "ChebNet"]);
  assert.equal(text(h, "#sg-count"), "2 suggestions");
  // The count's fetch is reused: opening the tab doesn't ask again.
  assert.equal(asked.filter((u) => u.startsWith("/api/suggested")).length, 1);
  assert.equal(h.$("#ptab-suggested").tabIndex, 0);
  assert.equal(h.$("#ptab-library").tabIndex, -1);

  h.$("#ptab-library").click();
  await h.settle(5);
  assert.deepEqual(selected(h), ["library"]);
  assert.equal(h.win.location.hash, "#/papers");
  assert.equal(h.$$("#papers-rows tr[data-pid]").length, 2);
});

test("Refresh from OpenAlex asks the server to fetch", async () => {
  const { h, asked } = await app("#/papers/suggested");
  h.$("#sg-refresh").click();
  await h.settle(5);
  assert.ok(asked.includes("/api/suggested?refresh=true"));
});

test("arrow keys move between the tabs", async () => {
  const { h } = await app("#/papers");
  const arrow = (k) => h.$("#papers-tabs").dispatchEvent(h.makeEvent("keydown", { key: k }));
  arrow("ArrowRight");
  await h.settle(5);
  assert.deepEqual(selected(h), ["suggested"]);
  assert.equal(h.document.activeElement.id, "ptab-suggested");
  arrow("ArrowRight"); // wraps round
  await h.settle(5);
  assert.deepEqual(selected(h), ["library"]);
  arrow("End");
  await h.settle(5);
  assert.deepEqual(selected(h), ["suggested"]);
});

test("#/papers/suggested opens the tab directly; the old #/suggested redirects there", async () => {
  const { h, asked } = await app("#/papers/suggested");
  assert.deepEqual(selected(h), ["suggested"]);
  assert.equal(h.$$("#sg-list .nbr-title").length, 2);
  // The tab's count and its list share one request.
  assert.equal(asked.filter((u) => u.startsWith("/api/suggested")).length, 1);

  await go(h, "#/suggested");
  assert.equal(h.win.location.hash, "#/papers/suggested");
  await go(h, h.win.location.hash);
  assert.equal(h.lex("currentView"), "papers");
  assert.deepEqual(selected(h), ["suggested"]);
});

test("opening Suggested closes an open paper's details", async () => {
  const { h } = await app("#/papers");
  h.lex("showPaperDetail")("kipf2017");
  assert.equal(h.$("#paper-detail").hidden, false);
  h.$("#ptab-suggested").click();
  await h.settle(5);
  assert.equal(h.$("#paper-detail").hidden, true);
});

test("a highlight count opens Highlights for that paper, with a filter you can clear", async () => {
  const { h } = await app("#/papers");
  const link = [...h.$$("#papers-rows a")].find((a) => a.textContent === "2");
  assert.equal(link.href, "#/highlights?paper=kipf2017");
  assert.equal(link.getAttribute("aria-label"), "2 highlights in GCN");
  // A paper with none shows a plain 0, not a link to an empty page.
  const gat = [...h.$$("#papers-rows tr[data-pid]")].find((tr) => tr.dataset.pid === "velickovic2018");
  assert.equal([...gat.querySelectorAll("a")].some((a) => String(a.href).startsWith("#/highlights")), false);

  await go(h, link.href);
  assert.equal(h.lex("currentView"), "highlights");
  assert.equal(h.$$("#hls-list .hlc").length, 1);
  const chip = h.$("#hls-active .chip.removable");
  assert.equal(chip.getAttribute("aria-label"), "Remove filter: Paper: GCN");
  chip.click();
  await h.settle(5);
  assert.equal(h.$("#hls-active .chip"), null);
  assert.equal(h.$$("#hls-list .hlc").length, 2);
  assert.equal(h.win.location.hash, "#/highlights");
});

test("a selectable highlight card keeps its text clear of the checkbox", async () => {
  const { h } = await app("#/highlights");
  const cards = [...h.$$("#hls-list .hlc")];
  assert.ok(cards.length > 0);
  for (const card of cards) {
    assert.ok(card.querySelector(".hlc-pick"), "each card on Highlights can be picked");
    assert.equal(card.classList.contains("selectable"), true);
  }
  const css = (await import("node:fs")).readFileSync(new URL("../../frontend/style.css", import.meta.url), "utf8");
  assert.match(css, /\.hlc\.selectable > \.hlc-text, \.hlc\.selectable > \.hlc-note \{ padding-right: 26px; \}/);
});

test("the palette's Suggested action goes to the tab", async () => {
  const js = (await import("node:fs")).readFileSync(new URL("../../frontend/app.js", import.meta.url), "utf8");
  assert.ok(js.includes('{ label: "Go to Suggested reading", run: go("#/papers/suggested") }'));
  assert.equal(js.includes('go("#/suggested")'), false);
});
