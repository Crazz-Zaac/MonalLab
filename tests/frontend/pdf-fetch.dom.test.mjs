/**
 * Issue #113, driven through the real index.html: "+ Add" on a suggestion sends
 * the work's OpenAlex id (not a title search), and papers without a PDF can
 * fetch it — one at a time from the paper drawer, the row menu and the reader,
 * or all at once from the Papers toolbar.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

// As `monal seed` leaves them: arXiv DOIs (BERT, Transformer), a CVPR DOI
// (ResNet), and a paper with neither.
const PAPERS = [
  { paper_id: "devlin2019bert", title: "BERT", authors: ["J. Devlin"], year: 2019,
    doi: "10.48550/arXiv.1810.04805", arxiv_id: "", has_pdf: false, n_highlights: 0, status: "" },
  { paper_id: "he2016resnet", title: "ResNet", authors: ["K. He"], year: 2016,
    doi: "10.1109/CVPR.2016.90", arxiv_id: "", has_pdf: false, n_highlights: 0, status: "" },
  { paper_id: "noids2020", title: "No ids", authors: ["A. B"], year: 2020,
    doi: "", arxiv_id: "", has_pdf: false, n_highlights: 0, status: "" },
  { paper_id: "kipf2017", title: "GCN", authors: ["T. Kipf"], year: 2017,
    doi: "10.48550/arXiv.1609.02907", arxiv_id: "1609.02907", has_pdf: true, n_highlights: 0, status: "" },
];
const SUGGESTED = [
  { openalex_id: "W2244807774", title: "Gated Graph Sequence Neural Networks", authors: ["Yujia Li"],
    year: 2015, cited_by_library: 2, via: ["kipf2017", "devlin2019bert"], in_library: false },
];

function serve(h, { fail = [] } = {}) {
  const asked = [];
  const papers = PAPERS.map((p) => ({ ...p }));
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    asked.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null });
    let status = 200;
    let body = [];
    const fetchMatch = /^\/api\/papers\/([^/]+)\/pdf\/fetch$/.exec(url);
    if (fetchMatch && method === "POST") {
      const id = decodeURIComponent(fetchMatch[1]);
      if (fail.includes(id)) { status = 502; body = { detail: "no open-access copy is known for this DOI" }; }
      else {
        papers.find((p) => p.paper_id === id).has_pdf = true;
        body = { paper_id: id, has_pdf: true, source: "arXiv", url: "https://arxiv.org/pdf/x" };
      }
    } else if (url === "/api/citations/add") {
      body = { paper_id: "li2015gated", title: "Gated", pdf: "pdf -> li2015gated.pdf", has_pdf: true };
    } else if (url.startsWith("/api/suggested")) body = SUGGESTED;
    else if (url === "/api/papers") body = papers.map((p) => ({ ...p }));
    else if (url.startsWith("/api/papers/")) {
      const id = decodeURIComponent(url.split("/")[3].split("?")[0]);
      body = { ...papers.find((p) => p.paper_id === id), highlights: [] };
    }
    const ok = status < 400;
    return Promise.resolve({ ok, status, statusText: ok ? "OK" : "Bad Gateway", json: () => Promise.resolve(body) });
  };
  return asked;
}

async function app(hash = "#/papers", opts = {}) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.win.location.replace = (url) => { h.win.location.hash = url; };
  h.ctx.history = { replaceState: (_s, _t, url) => { h.win.location.hash = url; } };
  h.win.open = () => null;
  const asked = serve(h, opts);
  await h.run("refreshLibrary()");
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(10);
  return { h, asked };
}

const fetches = (asked) => asked.filter((a) => a.url.endsWith("/pdf/fetch")).map((a) => a.url.split("/")[3]);
const shut = (h, sel) => h.$(sel).hidden === true || (h.$(sel).hidden === undefined && h.$(sel).hasAttribute("hidden"));

// --- adding a suggestion ------------------------------------------------------------

test("+ Add on a suggestion sends its OpenAlex id", async () => {
  const { h, asked } = await app("#/papers/suggested");
  const add = [...h.$$("#sg-list .nbr-act")].find((b) => b.textContent === "+ Add");
  assert.ok(add, "the suggestion offers + Add");

  add.click();
  await h.settle(10);

  const post = asked.find((a) => a.url === "/api/citations/add");
  assert.equal(post.body.openalex_id, "W2244807774");
  assert.equal(post.body.query, "Gated Graph Sequence Neural Networks Yujia Li 2015", "kept as a fallback");
  assert.match(h.$("#status").textContent, /added li2015gated with its PDF/);
});

// --- the toolbar's "Get missing PDFs" ---------------------------------------------------

test("the toolbar offers the missing PDFs that can be fetched, and fetches them in turn", async () => {
  const { h, asked } = await app("#/papers", { fail: ["devlin2019bert"] });
  const b = h.$("#papers-fetchpdfs");
  assert.equal(shut(h, "#papers-fetchpdfs"), false);
  assert.equal(b.textContent, "Get 2 missing PDFs", "BERT and ResNet; not the paper without ids");

  b.click();
  await h.settle(20);

  assert.deepEqual(fetches(asked), ["devlin2019bert", "he2016resnet"], "one after the other, past a failure");
  assert.match(h.$("#status").textContent, /1 PDF downloaded; not found: BERT/);
  assert.equal(b.textContent, "Get 1 missing PDF", "BERT is still missing");
  assert.equal(b.disabled, false);
});

test("with nothing to fetch the toolbar button is hidden", async () => {
  const { h } = await app();
  for (const p of h.lex("lib").papers) p.has_pdf = true;
  h.run("syncFetchButton()");

  assert.equal(h.$("#papers-fetchpdfs").hidden, true);
});

// --- one paper at a time -----------------------------------------------------------------

test("the paper drawer offers Download PDF beside Find the PDF", async () => {
  const { h, asked } = await app();
  h.run('showPaperDetail("devlin2019bert")');
  await h.settle(10);
  const get = [...h.$$("#paper-detail .pd-acts button")].find((x) => x.textContent === "Download PDF");
  assert.ok(get);
  assert.equal(get.title, "From arXiv");
  assert.ok([...h.$$("#paper-detail .pd-acts a")].some((a) => a.textContent === "Find the PDF"));

  get.click();
  await h.settle(10);

  assert.deepEqual(fetches(asked), ["devlin2019bert"]);
  assert.match(h.$("#status").textContent, /PDF downloaded from arXiv/);
  assert.equal(h.lex("lib").byId.get("devlin2019bert").has_pdf, true, "the library is refreshed");
});

test("a paper without an arXiv id or DOI only offers the search", async () => {
  const { h } = await app();
  h.run('showPaperDetail("noids2020")');
  await h.settle(10);

  assert.equal([...h.$$("#paper-detail .pd-acts button")].some((x) => x.textContent === "Download PDF"), false);
  assert.ok([...h.$$("#paper-detail .pd-acts a")].some((a) => a.textContent === "Find the PDF"));
});

test("the row menu offers Download the PDF", async () => {
  const { h, asked } = await app();
  h.lex("renderPapers")();
  const btn = [...h.$$("#papers-rows .row-menu-btn")].find((b) => b.closest("tr") && b.closest("tr").textContent.includes("ResNet"));
  btn.click();
  const item = [...h.$(".row-menu").querySelectorAll("button")].find((b) => b.textContent === "Download the PDF");
  assert.ok(item);

  item.click();
  await h.settle(10);

  assert.deepEqual(fetches(asked), ["he2016resnet"]);
});

test("the reader's no-PDF screen offers the download", async () => {
  const { h, asked } = await app();
  const state = h.lex("state");
  state.paperId = "devlin2019bert";
  state.paper = { ...PAPERS[0], highlights: [] };
  h.ctx.pdfjsLib.getDocument = () => ({ promise: Promise.reject(Object.assign(new Error("Missing PDF"), { name: "MissingPDFException" })) });
  await h.run('loadPdf("/api/papers/devlin2019bert/pdf")');
  await h.settle(5);

  const get = h.$("#pages .empty-act");
  assert.ok(get, "a button under the message");
  assert.match(h.$("#pages .empty").textContent, /No PDF on disk/);
  get.click();
  await h.settle(10);

  assert.deepEqual(fetches(asked), ["devlin2019bert"]);
});
