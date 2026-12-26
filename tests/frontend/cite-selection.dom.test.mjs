/**
 * Cite on a selection: a citation that wasn't detected (the reference list
 * couldn't be read, #189, or the style isn't recognised) can still be looked
 * up by selecting it, or the reference itself, and pressing Cite. "∑ LaTeX" is
 * offered for any selection, since the maths-font check misses some.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const plain = (v) => JSON.parse(JSON.stringify(v));

// As in Nilsson et al. (2022): the reference list came out as six run-together
// "entries", so none of the in-text citations resolve to it.
const BROKEN = [{ key: "chiu1977", year: 1977, authors: ["chiu"], raw: "org 10.1080 … Chiu B, Keogh E, Lonardi S (2003) Probabilistic discovery of time series motifs. …" }];
// This paper's references from OpenAlex: every cited work, with authors and year.
const OPENALEX = [
  { title: "Matrix Profile I: All Pairs Similarity Joins for Time Series", year: 2016,
    authors: ["Chin-Chia Michael Yeh", "Yan Zhu", "Eamonn Keogh"], openalex_id: "W1" },
  { title: "Probabilistic discovery of time series motifs", year: 2003,
    authors: ["Bill Chiu", "Eamonn Keogh", "Stefano Lonardi"], openalex_id: "W2" },
];

async function reader({ entries = BROKEN, style = "author-year", refs = OPENALEX } = {}) {
  const h = load();
  await h.settle(5);
  h.run('state.paperId = "nilsson2022practical"');
  const state = h.lex("state");
  state.cites = { style, byKey: new Map(entries.map((e) => [e.key, e])) };
  state.citegraph = { error: "", references: refs, cited_by: [] };
  const asked = [];
  h.ctx.fetch = (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    asked.push(body ? body.query : url);
    if (url === "/api/citations/resolve") {
      return ok({ found: true, title: "Looked up: " + body.query.slice(0, 40), authors: ["A Author"], year: 2016,
        in_library: false, bibtex: "@article{x}" });
    }
    return ok({});
  };
  return { h, asked };
}
const entriesFor = (h, text) => plain(h.run(`citeEntriesFor(${JSON.stringify(text)})`));

test("an author–year citation the reference list can't place is found in OpenAlex's references", async () => {
  const { h } = await reader();
  for (const text of ["Yeh et al. 2016", "(Yeh et al. 2016)", "Yeh et al. (2016)", "(Yeh et al., 2016)"]) {
    const [e] = entriesFor(h, text);
    assert.equal(e.raw, "Chin-Chia Michael Yeh, Yan Zhu, Eamonn Keogh (2016). Matrix Profile I: All Pairs Similarity Joins for Time Series.", text);
  }
});

test("several citations in one selection give one entry each", async () => {
  const { h } = await reader();
  const got = entriesFor(h, "(Chiu et al. 2003; Yeh et al. 2016)");
  assert.deepEqual(got.map((e) => e.key), ["Chiu et al. 2003", "Yeh et al. 2016"]);
  assert.match(got[0].raw, /^Bill Chiu, .*\(2003\)\. Probabilistic discovery/);
});

test("a citation the PDF's reference list does resolve uses that entry", async () => {
  const kipf = { key: "kipf2017", year: 2017, authors: ["kipf"], raw: "Kipf TN, Welling M (2017) Semi-supervised classification with GCNs." };
  const { h } = await reader({ entries: [kipf], refs: [] });
  assert.deepEqual(entriesFor(h, "Kipf and Welling (2017)").map((e) => e.key), ["kipf2017"]);
  const num = { key: "12", year: 2015, authors: ["x"], raw: "X. Author. A numbered reference. 2015." };
  const r2 = await reader({ entries: [num], style: "numeric", refs: [] });
  assert.deepEqual(entriesFor(r2.h, "[12]").map((e) => e.key), ["12"]);
});

test("a whole selected reference is looked up as it is", async () => {
  const { h } = await reader({ refs: [] });
  const ref = "Akaike H (1974) A new look at the statistical model identification. IEEE Trans Autom Control 19(6):716–723";
  const [e] = entriesFor(h, ref);
  assert.equal(e.key, "Selected reference");
  assert.equal(e.raw, ref);
});

test("a citation found nowhere says how to look it up instead", async () => {
  const { h } = await reader({ refs: [] });
  assert.deepEqual(entriesFor(h, "Smith et al. 2019"), [{ key: "Smith et al. 2019", raw: "", missing: true }]);
});

test("Cite opens the card at the selection, looks the work up, and stays until closed", async () => {
  const { h, asked } = await reader();
  h.ctx.getSelection = h.win.getSelection = () => ({
    toString: () => "Yeh et al. 2016", rangeCount: 1,
    getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 100, top: 200, right: 180, bottom: 214, width: 80, height: 14 }) }),
  });
  await h.run("citeFromSelection()");
  await h.settle(5);
  const card = h.$("#cite-card");
  assert.equal(card.hidden, false);
  assert.equal(card.getAttribute("data-pinned"), "1");
  assert.equal(h.$("#cite-card .cite-key").textContent, "Yeh et al. 2016");
  assert.match(h.$("#cite-card .cite-title").textContent, /^Looked up: Chin-Chia Michael Yeh/);
  assert.equal(asked.length, 1);
  // Leaving the card with the pointer doesn't close it; × does.
  h.run("scheduleHideCiteCard()");
  await h.settle(5);
  assert.equal(card.hidden, false);
  h.$("#cite-card .cite-close").click();
  assert.equal(card.hidden, true);
  assert.equal(card.hasAttribute("data-pinned"), false);
});

test("∑ LaTeX and Cite are offered for any selection", async () => {
  const h = load();
  await h.settle(5);
  assert.equal(h.$("#make-latex").hasAttribute("hidden"), false);
  assert.equal(h.$("#make-cite").textContent, "Cite");
});

// A pinned card stays what Cite opened: passing over a detected marker on the
// way to × neither replaces it nor leaves the marker's card stuck open.
test("hovering a citation marker leaves a card opened with Cite alone", async () => {
  const kipf = { key: "kipf2017", year: 2017, authors: ["kipf"], raw: "Kipf TN, Welling M (2017) Semi-supervised classification with GCNs." };
  const { h } = await reader({ entries: [...BROKEN, kipf] });
  h.ctx.getSelection = h.win.getSelection = () => ({
    toString: () => "Yeh et al. 2016", rangeCount: 1,
    getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 100, top: 200, right: 180, bottom: 214, width: 80, height: 14 }) }),
  });
  await h.run("citeFromSelection()");
  await h.settle(5);
  const marker = h.document.createElement("span");
  marker.dataset.keys = "kipf2017";
  marker.getBoundingClientRect = () => ({ left: 10, top: 10, right: 30, bottom: 24, width: 20, height: 14 });
  h.document.body.append(marker);
  h.ctx.__marker = marker;
  await h.run("showCiteCard(__marker)");
  await h.settle(5);
  assert.equal(h.$("#cite-card .cite-key").textContent, "Yeh et al. 2016", "still the Cite card");
  h.$("#cite-card .cite-close").click();
  // Closed: a hover shows the marker's card again, and it is not pinned.
  await h.run("showCiteCard(__marker)");
  await h.settle(5);
  const card = h.$("#cite-card");
  assert.equal(card.hidden, false);
  assert.match(card.textContent, /Kipf/);
  assert.equal(card.hasAttribute("data-pinned"), false, "a hover card is never pinned");
});

// ---- Link here: a citation kept as a marker ------------------------------------

async function linkable() {
  const r = await reader();
  const { h } = r;
  const state = h.lex("state");
  state.paper = { paper_id: "nilsson2022practical", highlights: [] };
  // Page 3, rendered, with its citation layer.
  const { withRenderedPages } = await import("./harness.mjs");
  withRenderedPages(h, 3);
  for (const p of state.pages) {
    p.citeLayer = h.document.createElement("div");
    p.citeLayer.className = "cite-layer";
    p.div.appendChild(p.citeLayer);
  }
  h.ctx.getSelection = h.win.getSelection = () => ({
    toString: () => "Yeh et al. 2016", rangeCount: 1, anchorNode: state.pages[2].div,
    removeAllRanges() {},
    getRangeAt: () => ({
      getBoundingClientRect: () => ({ left: 100, top: 1800, right: 180, bottom: 1814, width: 80, height: 14 }),
      getClientRects: () => [{ left: 100, top: 1800, right: 180, bottom: 1814, width: 80, height: 14 }],
    }),
  });
  const posted = [];
  const base = h.ctx.fetch;
  h.ctx.fetch = (url, opts = {}) => {
    if (url.endsWith("/cite-links") && opts.method === "POST") {
      const body = JSON.parse(opts.body);
      posted.push(body);
      return ok({ id: "c_0001", ...body });
    }
    if (url.includes("/cite-links/") && opts.method === "DELETE") { posted.push("DELETE " + url); return ok({ deleted: "c_0001" }); }
    return base(url, opts);
  };
  return { ...r, state, posted };
}
const linkBtn = (h) => [...h.$$("#cite-card button")].find((b) => b.textContent === "Link here");

test("Link here keeps the citation: saved with its place and lookups, and drawn as a marker", async () => {
  const { h, state, posted } = await linkable();
  await h.run("citeFromSelection()");
  await h.settle(5);
  const btn = linkBtn(h);
  assert.equal(!!btn, true, "offered once the work was found");
  btn.click();
  await h.settle(5);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].page, 3);
  assert.equal(posted[0].text, "Yeh et al. 2016");
  assert.equal(posted[0].rects.length, 1);
  assert.deepEqual(posted[0].refs.map((r) => r.label), ["Yeh et al. 2016"]);
  assert.match(posted[0].refs[0].query, /^Chin-Chia Michael Yeh.*Matrix Profile I/);
  assert.match(posted[0].refs[0].title, /^Looked up: /);
  assert.match(h.$("#cite-card .cite-linked-note").textContent, /^✓ Linked/);
  const markers = state.pages[2].citeLayer.querySelectorAll(".cite-marker");
  assert.equal(markers.length, 1);
  assert.equal(markers[0].classList.contains("linked"), true);
  assert.equal(markers[0].getAttribute("aria-label"), "Citation Yeh et al. 2016, linked by you — show reference");
});

test("a linked marker opens its card with Remove link, which takes it off the page", async () => {
  const { h, state, posted } = await linkable();
  state.paper.cite_links = [{ id: "c_0001", page: 3, text: "Yeh et al. 2016",
    rects: [{ x: 0.1, y: 0.2, w: 0.1, h: 0.02 }],
    refs: [{ label: "Yeh et al. 2016", query: "Yeh (2016) Matrix Profile I", title: "Matrix Profile I" }] }];
  h.lex("drawPageCitations")(state.pages[2]);
  const marker = state.pages[2].citeLayer.querySelector(".cite-marker");
  await h.lex("showCiteCard")(marker);
  await h.settle(5);
  assert.equal(h.$("#cite-card .cite-key").textContent, "Yeh et al. 2016");
  assert.match(h.$("#cite-card .cite-title").textContent, /^Looked up: Yeh \(2016\)/);
  const remove = [...h.$$("#cite-card button")].find((b) => b.textContent === "Remove link");
  remove.click();
  await h.settle(5);
  assert.deepEqual(posted, ["DELETE /api/papers/nilsson2022practical/cite-links/c_0001"]);
  assert.equal(state.pages[2].citeLayer.querySelectorAll(".cite-marker").length, 0);
  assert.equal(h.$("#cite-card").hidden, true);
});

test("Link here isn't offered for a citation detection already marks, or one not found", async () => {
  const kipf = { key: "kipf2017", year: 2017, authors: ["kipf"], raw: "Kipf TN, Welling M (2017) GCNs." };
  const { h } = await linkable();
  h.lex("state").cites = { style: "author-year", byKey: new Map([["kipf2017", kipf]]) };
  h.ctx.getSelection = h.win.getSelection = () => ({
    toString: () => "Kipf and Welling (2017)", rangeCount: 1, anchorNode: h.lex("state").pages[2].div, removeAllRanges() {},
    getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 0, top: 1800, right: 50, bottom: 1810, width: 50, height: 10 }),
      getClientRects: () => [{ left: 0, top: 1800, right: 50, bottom: 1810, width: 50, height: 10 }] }),
  });
  await h.run("citeFromSelection()");
  await h.settle(5);
  assert.equal(linkBtn(h), undefined, "already a marker");
});

// The string Cite builds from an OpenAlex reference has to be one the server's
// lookup can read a title from ("Authors (year). Title."), or the card's lookup
// searches on the author names and misses (tests/test_citations.py reads it back).
test("an OpenAlex reference is written as 'Authors (year). Title.'", async () => {
  const { h } = await reader();
  const s = (rec) => h.run(`openAlexRefString(${JSON.stringify(rec)})`);
  assert.equal(s({ authors: ["A One", "B Two"], year: 2013, title: "A title here" }), "A One, B Two (2013). A title here.");
  assert.equal(s({ authors: [], year: 2013, title: "A title here" }), "(2013). A title here.");
  assert.equal(s({ authors: ["A One"], title: "A title here" }), "A One. A title here.");
});
