/**
 * The Cites tab lists the PDF's own references in their order, matched to
 * what OpenAlex knows (#176 follow-up): each [n] with its OpenAlex card, or
 * its text marked "Not found in OpenAlex"; OpenAlex-only entries last.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const clean = (t) => t.replace(/\s+/g, " ").trim();
const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });

const ENTRIES = [
  { key: "1", year: 2017, authors: ["kipf"],
    raw: "T. N. Kipf and M. Welling. Semi-supervised classification with graph convolutional networks. In ICLR, 2017." },
  { key: "2", year: 2017, authors: ["hamilton"],
    raw: "W. L. Hamilton, R. Ying, and J. Leskovec. Inductive representation learning on large graphs. In NeurIPS, 2017. doi:10.5555/3294771.3294869." },
  { key: "3", year: 2008, authors: ["cannon"],
    raw: "J. W. Cannon, W. J. Floyd, R. Kenyon and W. R. Parry. Hyperbolic geometry. Flavors of geometry, 31, 1997, chapter in a book." },
  { key: "4", year: 2017, authors: ["nickel"],
    raw: "M. Nickel and D. Kiela. Poincaré embeddings for learning hierarchical representations. In NIPS, 2017." },
];
const rec = (over) => ({ openalex_id: "W" + over.title.length, authors: [], cited_by_count: 10, in_library: false,
  doi: "", ...over });
const REFS = [
  // Most cited first, as the server sends them.
  rec({ title: "Semi-Supervised Classification with Graph Convolutional Networks", year: 2016, cited_by_count: 9000 }),
  rec({ title: "Something else entirely: a survey", year: 2019, cited_by_count: 500 }),
  rec({ title: "Inductive Representation Learning on Large Graphs", year: 2017, doi: "10.5555/3294771.3294869",
    cited_by_count: 4000 }),
  rec({ title: "Poincaré Embeddings for Learning Hierarchical Representations", year: 2017, cited_by_count: 800 }),
];

async function cites(entries = ENTRIES, refs = REFS, style = "numeric", graph = null) {
  const h = load();
  await h.settle(5);
  h.run('state.paperId = "liu2019"');
  const state = h.lex("state");
  state.cites = { style, byKey: new Map(entries.map((e) => [e.key, e])) };
  state.citegraph = graph || { paper_id: "liu2019", error: "", references: refs, cited_by: [] };
  h.lex("renderCitegraph")();
  return h;
}
// "[n] card text", the number and the card read apart (minidom joins text without spaces).
const rows = (h) => h.$$("#citegraph .nbr-pdf .nbr-ref").map((li) =>
  `${li.querySelector(".nbr-n").textContent} ${[...li.querySelector(".nbr").children].map((c) => clean(c.textContent)).join(" ")}`);

test("the PDF's references, in its order, each matched to OpenAlex or marked not found", async () => {
  const h = await cites();
  const r = rows(h);
  assert.equal(r.length, 4);
  assert.match(r[0], /^\[1\] Semi-Supervised Classification with Graph Convolutional Networks/);
  assert.match(r[1], /^\[2\] Inductive Representation Learning on Large Graphs/, "matched by its DOI");
  assert.match(r[2], /^\[3\] J\. W\. Cannon.*Hyperbolic geometry.*Not found in OpenAlex$/);
  assert.match(r[3], /^\[4\] Poincaré Embeddings/, "accents don't stop a match");
  assert.equal(h.$("#citegraph .nbr-h").textContent, "References (4)");
  assert.equal(h.$("#citegraph .nbr-note").textContent,
    "4 in the PDF's reference list, in its order. 3 found in OpenAlex; 1 not found there (often books, reports and web pages).");
  assert.equal(h.$("#cites-count").textContent, "4", "the tab counts the PDF's list");
  // The unmatched OpenAlex entry is kept, at the end.
  const heads = h.$$("#citegraph .nbr-h").map((x) => x.textContent);
  assert.deepEqual(heads, ["References (4)", "Only in OpenAlex (1)"]);
  assert.match(clean(h.$$("#citegraph .nbr-list")[1].textContent), /^Something else entirely/);
});

test("a filter shows only the references OpenAlex didn't find, and back", async () => {
  const h = await cites();
  const only = h.$("#citegraph .nbr-filter");
  assert.equal(only.textContent, "Show only the 1 not found");
  only.click();
  assert.deepEqual(rows(h).map((r) => r.slice(0, 3)), ["[3]"]);
  assert.equal(h.$("#citegraph .nbr-filter").getAttribute("aria-pressed"), "true");
  assert.equal(h.$$("#citegraph .nbr-h").length, 1, "OpenAlex-only entries hide too");
  h.$("#citegraph .nbr-filter").click();
  assert.equal(rows(h).length, 4);
});

test("a match needs the years to agree, and a short title whole", async () => {
  const h = await cites(
    [{ key: "1", year: 2010, authors: ["x"], raw: "A. Author. Deep residual learning for image recognition. CVPR 2010." },
     { key: "2", year: 2015, authors: ["y"], raw: "B. Author. Attention models. 2015." }],
    [rec({ title: "Deep Residual Learning for Image Recognition", year: 2016 }),
     rec({ title: "Attention Is All You Need", year: 2015 })]);
  assert.deepEqual(rows(h).map((r) => r.endsWith("Not found in OpenAlex")), [true, true]);
});

test("one OpenAlex work matches one reference at most", async () => {
  const twice = { year: 2017, authors: ["kipf"],
    raw: "T. N. Kipf and M. Welling. Semi-supervised classification with graph convolutional networks. ICLR 2017." };
  const h = await cites([{ key: "1", ...twice }, { key: "2", ...twice }], [REFS[0]]);
  assert.deepEqual(rows(h).map((r) => r.endsWith("Not found in OpenAlex")), [false, true]);
});

test("author–year lists are numbered by position", async () => {
  const h = await cites(ENTRIES.map((e, i) => ({ ...e, key: ["kipf2017", "hamilton2017", "cannon1997", "nickel2017"][i] })),
    REFS, "author-year");
  assert.deepEqual(rows(h).map((r) => r.split(" ")[0]), ["1.", "2.", "3.", "4."]);
});

test("when OpenAlex can't be asked, the PDF's list still shows, without 'not found'", async () => {
  const h = await cites(ENTRIES, [], "numeric",
    { paper_id: "liu2019", error: "no DOI on this paper, so OpenAlex can't be asked", references: [], cited_by: [] });
  assert.match(clean(h.$("#citegraph").textContent), /^No DOI on this paper, so OpenAlex can't be asked\./);
  assert.equal(rows(h).length, 4);
  assert.equal(h.$("#citegraph .nbr-note").textContent, "4 in the PDF's reference list, in its order.");
  assert.equal(clean(h.$("#citegraph").textContent).includes("Not found in OpenAlex"), false);
  assert.equal(h.$("#citegraph .nbr-filter"), null);
});

test("without a parsed reference list, the OpenAlex list is shown as before", async () => {
  const h = await cites([], REFS);
  assert.equal(h.$("#citegraph .nbr-pdf"), null);
  assert.equal(h.$("#citegraph .nbr-h").textContent, "References (4)");
  assert.match(h.$("#citegraph .nbr-note").textContent, /^4 references found in OpenAlex, most cited first\./);
});

test("a title still matches when the PDF text lost a dash or split a word at a line end", async () => {
  const h = await cites(
    [{ key: "1", year: 2014, authors: ["cho"], raw: "K. Cho et al. Learning phrase representations using RNN encoderdecoder for statistical machine translation. In EMNLP 2014." },
     { key: "2", year: 2020, authors: ["pentland"], raw: "Pentland, B. T. (2020). The dynam- ics of drift in digitized processes. MIS Quarterly." }],
    [rec({ title: "Learning Phrase Representations using RNN Encoder–Decoder for Statistical Machine Translation", year: 2014 }),
     rec({ title: "The Dynamics of Drift in Digitized Processes", year: 2020 })]);
  assert.deepEqual(rows(h).map((r) => r.endsWith("Not found in OpenAlex")), [false, false]);
});

test("similar titles from different papers don't match", async () => {
  const h = await cites(
    [{ key: "1", year: 2016, authors: ["boulesteix"], raw: "Boulesteix A-L. Ten simple rules for reducing overoptimistic reporting in methodological computational research. PLoS Comput Biol. 2016." }],
    [rec({ title: "Ten Simple Rules for a Community Computational Challenge", year: 2016 })]);
  assert.equal(rows(h)[0].endsWith("Not found in OpenAlex"), true);
});
