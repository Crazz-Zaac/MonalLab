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
    assert.equal(e.raw, "Chin-Chia Michael Yeh, Yan Zhu, Eamonn Keogh (2016) Matrix Profile I: All Pairs Similarity Joins for Time Series", text);
  }
});

test("several citations in one selection give one entry each", async () => {
  const { h } = await reader();
  const got = entriesFor(h, "(Chiu et al. 2003; Yeh et al. 2016)");
  assert.deepEqual(got.map((e) => e.key), ["Chiu et al. 2003", "Yeh et al. 2016"]);
  assert.match(got[0].raw, /^Bill Chiu, .*Probabilistic discovery/);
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
