/**
 * Claims (#102), driven through the real index.html: the Claims page (cards
 * with supporting / challenging / extending evidence, the research question,
 * promoting highlights tagged "claim", reordering, the evidence picker), the
 * Reader's "+ claim" on a highlight card and the chips showing its claims, and
 * the Matrix byline (the year once). The server is faked by URL.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPERS = [
  { paper_id: "kipf2017semi", title: "Semi-supervised classification with GCNs", authors: ["Thomas Kipf", "Max Welling"],
    year: 2017, venue: "ICLR", has_pdf: true, tier: "open_access", n_highlights: 1, status: "" },
  { paper_id: "dwivedi2020benchmarking", title: "Benchmarking Graph Neural Networks",
    authors: ["Vijay Dwivedi", "Chaitanya Joshi", "Thomas Laurent"], year: 2020, venue: "JMLR",
    has_pdf: true, tier: "open_access", n_highlights: 1, status: "" },
];
const HLS = [
  { id: "h_0001", paper_id: "kipf2017semi", title: PAPERS[0].title, authors: PAPERS[0].authors, year: 2017,
    page: 6, color: "yellow", tags: ["claim"], text: "GCNs outperform label propagation", created_at: "2026-12-20" },
  { id: "h_0002", paper_id: "dwivedi2020benchmarking", title: PAPERS[1].title, authors: PAPERS[1].authors, year: 2020,
    page: 9, color: "yellow", tags: [], text: "simple GCNs fall behind on larger datasets", created_at: "2026-12-19" },
];
const CLAIMS = () => ({
  schema_version: 1,
  question: "When do GNNs beat simple baselines?",
  claims: [
    { id: "c-1", text: "GCNs beat classical baselines", differ: "", gap: "", from: null, links: [
      { paper_id: "kipf2017semi", highlight_id: "h_0001", relation: "supports", note: "", missing: false,
        cite: "Kipf & Welling 2017", title: PAPERS[0].title, text: "GCNs outperform label propagation", page: 6 },
      { paper_id: "dwivedi2020benchmarking", highlight_id: "", relation: "challenges", note: "", missing: false,
        cite: "Dwivedi et al. 2020", title: PAPERS[1].title, text: "", page: null },
    ] },
    { id: "c-2", text: "Depth hurts GCNs", differ: "", gap: "", from: null, links: [] },
  ],
  candidates: [{ paper_id: "kipf2017semi", highlight_id: "h_0009", page: 3, text: "renormalisation trick helps",
    cite: "Kipf & Welling 2017" }],
});

async function app(hash = "#/claims", { claims = CLAIMS(), paper = null } = {}) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.win.location.replace = (url) => { h.win.location.hash = url; };
  h.ctx.history = { replaceState: (_s, _t, url) => { h.win.location.hash = url; } };
  const asked = [];
  let doc = claims;
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    asked.push({ url, method, body });
    let reply = [];
    if (url === "/api/claims" && method === "PUT") { doc = { ...body, candidates: [] }; reply = doc; }
    else if (url === "/api/claims") reply = doc;
    else if (url.startsWith("/api/papers/") && paper) reply = paper;
    else if (url.startsWith("/api/papers")) reply = PAPERS;
    else if (url.startsWith("/api/highlights")) reply = HLS;
    else if (url.startsWith("/api/matrix")) {
      reply = { schema_version: 1, columns: [{ id: "dataset", name: "Dataset", tag: "dataset" }],
        rows: PAPERS.map((p) => ({ ...p, cells: {} })) };
    }
    return Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(reply) });
  };
  const lib = h.lex("lib");
  lib.papers = PAPERS.map((p) => ({ ...p }));
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  lib.highlights = HLS.map((x) => ({ ...x }));
  await go(h, hash);
  return { h, asked, puts: () => asked.filter((a) => a.url === "/api/claims" && a.method === "PUT") };
}

async function go(h, hash) {
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(5);
}

const cards = (h) => [...h.$$("#cl-list .cl-card")];
const group = (card, rel) => card.querySelector(`.cl-group[data-rel="${rel}"]`);
const clean = (t) => t.replace(/\s+/g, " ").trim();

test("the Claims page lists each claim with its evidence by relation", async () => {
  const { h } = await app();
  assert.equal(h.$('.navlink[data-view="claims"]').getAttribute("aria-current"), "page");
  assert.equal(h.$("#cl-question").value, "When do GNNs beat simple baselines?");
  assert.equal(h.$("#cl-count").textContent, "2 claims");
  assert.deepEqual(cards(h).map((c) => c.querySelector(".cl-text").value),
    ["GCNs beat classical baselines", "Depth hurts GCNs"]);

  const first = cards(h)[0];
  assert.equal(clean(group(first, "supports").querySelector(".cl-rel").textContent), "Supports (1)");
  const ev = group(first, "supports").querySelector(".cl-ev-link");
  assert.equal(ev.getAttribute("href"), "#/paper/kipf2017semi?hl=h_0001", "click jumps to the highlight");
  assert.equal(clean(ev.textContent), "Kipf & Welling 2017“GCNs outperform label propagation” p. 6");
  assert.equal(clean(group(first, "challenges").querySelector(".cl-ev-text").textContent),
    "Benchmarking Graph Neural Networks", "a whole paper shows its title");
  assert.equal(clean(group(first, "extends").querySelector(".cl-rel").textContent), "Extends (0)");
});

test("a highlight tagged claim becomes a claim, with itself as supporting evidence", async () => {
  const { h, puts } = await app();
  assert.match(h.$("#cl-candidates").textContent, /Highlights tagged “claim” \(1\)/);
  h.$("#cl-candidates .cl-cand button").click();
  await h.settle(5);
  const doc = puts()[0].body;
  const made = doc.claims.at(-1);
  assert.equal(made.text, "renormalisation trick helps");
  assert.deepEqual({ ...made.from }, { paper_id: "kipf2017semi", highlight_id: "h_0009" });
  assert.deepEqual({ ...made.links[0] }, { paper_id: "kipf2017semi", highlight_id: "h_0009", relation: "supports", note: "" });
  assert.equal(cards(h).length, 3);
  assert.equal(doc.claims[0].links[0].cite, undefined, "only what you entered is sent back");
});

test("new claims, the question and the claim's text are saved; typing doesn't re-render", async () => {
  const { h, puts } = await app();
  h.$("#cl-newtext").value = "Attention helps on heterophilous graphs";
  h.$("#cl-new").dispatchEvent({ type: "submit", preventDefault() {} });
  await h.settle(5);
  assert.equal(puts()[0].body.claims.at(-1).text, "Attention helps on heterophilous graphs");

  const input = cards(h)[0].querySelector(".cl-text");
  input.value = "GCNs beat classical baselines on citation graphs";
  input.dispatchEvent({ type: "input" });
  const q = h.$("#cl-question");
  q.value = "When, and why?";
  q.dispatchEvent({ type: "input" });
  await h.settle(700); // one save after the pause
  assert.equal(puts().length, 2);
  assert.equal(puts()[1].body.claims[0].text, "GCNs beat classical baselines on citation graphs");
  assert.equal(puts()[1].body.question, "When, and why?");
  assert.equal(cards(h)[0].querySelector(".cl-text") === input, true, "the same field: focus isn't lost");

  const gap = cards(h)[0].querySelector('[data-field="gap"]');
  gap.value = "Graphs over a million nodes";
  gap.dispatchEvent({ type: "input" });
  await h.settle(700);
  assert.equal(puts()[2].body.claims[0].gap, "Graphs over a million nodes");
});

test("evidence can change relation or be removed; claims can be reordered and deleted", async () => {
  const { h, puts } = await app();
  const sel = group(cards(h)[0], "challenges").querySelector(".cl-ev-rel");
  sel.value = "extends";
  sel.dispatchEvent({ type: "change" });
  await h.settle(5);
  assert.equal(puts()[0].body.claims[0].links[1].relation, "extends");
  assert.equal(clean(group(cards(h)[0], "extends").querySelector(".cl-rel").textContent), "Extends (1)");

  group(cards(h)[0], "supports").querySelector(".cl-ev-rm").click();
  await h.settle(5);
  assert.equal(puts()[1].body.claims[0].links.length, 1);

  cards(h)[0].querySelectorAll(".cl-move")[1].click(); // move down
  await h.settle(5);
  assert.deepEqual(puts()[2].body.claims.map((c) => c.id), ["c-2", "c-1"]);

  const del = cards(h)[0].querySelector(".del");
  del.click();
  assert.equal(puts().length, 3, "the first click only arms it");
  del.click();
  await h.settle(5);
  assert.deepEqual(puts()[3].body.claims.map((c) => c.id), ["c-1"]);
});

test("the evidence picker searches highlights and papers and adds one with its relation", async () => {
  const { h, puts } = await app();
  const card = cards(h)[1];
  card.querySelector(".cl-add").click();
  await h.settle(5);
  const input = card.querySelector(".cl-picker input");
  input.value = "larger datasets";
  input.dispatchEvent({ type: "input" });
  const rows = [...card.querySelectorAll(".cl-result")];
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /simple GCNs fall behind on larger datasets/);
  rows[0].querySelector('[data-rel="challenges"]').click();
  await h.settle(5);
  assert.deepEqual({ ...puts()[0].body.claims[1].links[0] },
    { paper_id: "dwivedi2020benchmarking", highlight_id: "h_0002", relation: "challenges", note: "" });
});

test("in the Reader, a highlight shows its claims and links to a claim from its card", async () => {
  const paper = { paper_id: "kipf2017semi", title: PAPERS[0].title, authors: PAPERS[0].authors, year: 2017,
    tier: "open_access", has_pdf: false, highlights: [
      { id: "h_0001", text: "GCNs outperform label propagation", page: 6, color: "yellow", tags: ["claim"] },
      { id: "h_0002", text: "a first-order approximation", page: 2, color: "yellow", tags: [] },
    ],
    claims: [{ id: "c-1", text: "GCNs beat classical baselines", relation: "supports", highlight_id: "h_0001" }] };
  const { h, puts } = await app("#/paper/kipf2017semi", { paper });
  await h.settle(10);
  const card = (hid) => h.$(`#highlights .hl[data-hid="${hid}"]`);
  const chip = card("h_0001").querySelector(".hl-claim");
  assert.equal(chip.textContent, "Supports: GCNs beat classical baselines");
  assert.equal(chip.getAttribute("href"), "#/claims?c=c-1");
  assert.equal(card("h_0002").querySelector(".hl-claim"), null);

  card("h_0002").querySelector(".hl-claim-btn").click();
  await h.settle(5); // the claims to choose from are loaded first
  const form = card("h_0002").querySelector(".hl-claim-form");
  const [which, rel] = form.querySelectorAll("select");
  assert.deepEqual([...which.querySelectorAll("option")].map((o) => o.textContent),
    ["＋ New claim from this highlight", "GCNs beat classical baselines", "Depth hurts GCNs"]);
  which.value = "c-2";
  rel.value = "extends";
  form.querySelector("button").click();
  await h.settle(10);
  const sent = puts()[0].body.claims.find((c) => c.id === "c-2");
  assert.deepEqual({ ...sent.links[0] }, { paper_id: "kipf2017semi", highlight_id: "h_0002", relation: "extends", note: "" });
  assert.match(h.$("#status").textContent, /linked to “Depth hurts GCNs” as extends/);
});

test("the Matrix shows each paper's year once", async () => {
  const { h } = await app("#/matrix");
  await h.settle(10);
  const text = h.$("#mx-wrap").textContent;
  assert.ok(text.includes("Kipf et al. (2017)"), text.slice(0, 200));
  assert.equal(text.includes("2017, 2017"), false);
});

test("an unreadable claims.json says so instead of looking empty; saving says where it was kept", async () => {
  const broken = { schema_version: 1, question: "", claims: [], candidates: [],
    problem: "claims.json could not be read (Expecting property name: line 1 column 40)" };
  const { h } = await app("#/claims", { claims: broken });

  const notice = h.$("#cl-list .notice");
  assert.ok(notice, "a notice above the (empty) list");
  assert.match(notice.textContent, /claims\.json could not be read .*Your claims there aren't shown/);
  assert.match(notice.textContent, /saving keeps it as claims\.json\.unreadable-/);

  // The fake server answers the save as the real one does when it set the file aside.
  h.ctx.fetch = (url, opts = {}) => Promise.resolve({ ok: true, status: 200, statusText: "OK",
    json: () => Promise.resolve(opts.method === "PUT"
      ? { schema_version: 1, question: "", claims: [], candidates: [], kept: "claims.json.unreadable-20261224-101500" }
      : []) });
  await h.run("saveClaims()");
  await h.settle(5);

  assert.match(h.$("#status").textContent, /kept as claims\.json\.unreadable-20261224-101500/);
  assert.equal(h.$$("#cl-list .notice").length, 0, "the file is readable again");
});
