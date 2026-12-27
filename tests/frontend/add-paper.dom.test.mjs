/**
 * Adding a paper from the app (#143), driven through the real index.html: the
 * Add dialog's OpenAlex search, Add and Open, BibTeX pasted from Google Scholar,
 * and an uploaded PDF from its details to the library (or onto a paper without
 * a PDF). The server is faked by URL; nothing reaches the network.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPERS = [
  { paper_id: "kipf2017semi", title: "Semi-supervised classification with GCNs", authors: ["T. Kipf"],
    year: 2017, venue: "ICLR", has_pdf: true, tier: "open_access", n_highlights: 0, status: "" },
  { paper_id: "weber2019essential", title: "Essential guidelines for computational method benchmarking",
    authors: ["Lena M. Weber"], year: 2019, venue: "Genome Biology", has_pdf: false,
    tier: "open_access", n_highlights: 0, status: "" },
];

const GAT = {
  openalex_id: "W2963403868", paper_id: "velickovic2018graph", title: "Graph Attention Networks",
  authors: ["Petar Veličković", "Guillem Cucurull", "Arantxa Casanova"], year: 2018, venue: "ICLR",
  doi: "10.48550/arXiv.1710.10903", has_free_pdf: true, cited_by_count: 9000, in_library: "",
};
const GCN = { ...GAT, openalex_id: "W1", paper_id: "kipf2017semi", title: "Semi-supervised classification with GCNs",
  authors: ["T. Kipf", "M. Welling"], has_free_pdf: false, cited_by_count: 0, in_library: "kipf2017semi" };
const WEBER = { ...GAT, openalex_id: "W9", paper_id: "weber2019essential",
  title: "Essential guidelines for computational method benchmarking", authors: ["Lena M. Weber", "Mark D. Robinson"],
  year: 2019, venue: "Genome Biology", doi: "10.1186/s13059-019-1738-8", in_library: "weber2019essential" };

/** The app with a faked server: `answer(url, method, body)` may return a reply. */
async function app(answer = () => undefined) {
  const h = load();
  const asked = [];
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    let body = opts.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { /* raw */ } }
    asked.push({ url, method, body });
    let reply = answer(url, method, body);
    if (reply === undefined) reply = url.startsWith("/api/papers") ? PAPERS : [];
    const status = reply && reply.__status ? reply.__status : 200;
    const json = reply && reply.__status ? { detail: reply.detail } : reply;
    return Promise.resolve({ ok: status < 400, status, statusText: "x", json: () => Promise.resolve(json) });
  };
  await h.run("refreshLibrary()");
  await h.settle(5);
  asked.length = 0;
  return { h, asked };
}

const search = async (h, text) => {
  h.$("#addp-q").value = text;
  h.$("#addp-form").dispatchEvent({ type: "submit", preventDefault() {} });
  await h.settle(5);
};
const rows = (h) => [...h.$$("#addp-results .addp-row")];
const shut = (h, sel) => h.$(sel).hidden === true || (h.$(sel).hidden === undefined && h.$(sel).hasAttribute("hidden"));

test("＋ Add paper opens the dialog; a search lists what OpenAlex has, marking what you already have", async () => {
  const { h, asked } = await app((url) =>
    (url.startsWith("/api/add/find") ? { kind: "text", via: "", results: [GAT, GCN] } : undefined));
  assert.equal(shut(h, "#addp"), true);
  h.$("#papers-add").click();
  assert.equal(shut(h, "#addp"), false);

  await search(h, "graph attention networks");

  assert.equal(asked[0].url, "/api/add/find?q=graph%20attention%20networks");
  assert.deepEqual(rows(h).map((r) => r.querySelector(".addp-title").textContent),
    ["Graph Attention Networks", "Semi-supervised classification with GCNs"]);
  assert.equal(rows(h)[0].querySelector(".addp-meta").textContent, "Petar Veličković et al. (2018). ICLR");
  assert.deepEqual([...rows(h)[0].querySelectorAll(".addp-badge")].map((b) => b.textContent), ["Free PDF", "cited 9000"]);
  assert.deepEqual(rows(h).map((r) => r.querySelector("button").textContent), ["Add", "Open"]);
});

test("Add adds the very work by its OpenAlex id, with its PDF, and then offers to open it", async () => {
  const { h, asked } = await app((url, method) => {
    if (url.startsWith("/api/add/find")) return { kind: "text", via: "", results: [GAT] };
    if (url === "/api/citations/add") return { paper_id: "velickovic2018graph", title: "Graph Attention Networks", has_pdf: true };
    return undefined;
  });
  h.$("#papers-add").click();
  await search(h, "GAT");
  rows(h)[0].querySelector("button").click();
  await h.settle(5);

  const add = asked.find((a) => a.url === "/api/citations/add");
  assert.deepEqual({ ...add.body }, { openalex_id: "W2963403868" });
  assert.equal(rows(h)[0].querySelector("button").textContent, "Open");
  assert.match(h.$("#status").textContent, /added “Graph Attention Networks” — with its PDF/);
  assert.ok(asked.some((a) => a.url === "/api/papers"), "the list is refreshed");
});

test("BibTeX pasted from Google Scholar is imported, not searched", async () => {
  const { h, asked } = await app((url) => (url === "/api/import/bib" ? { created: 1, updated: 0, pdfs: 0 } : undefined));
  h.$("#papers-add").click();
  const bib = "@article{weber2019essential,\n  title={Essential guidelines},\n  author={Weber, Lena M},\n  year={2019}\n}";
  await search(h, bib);

  assert.equal(asked.some((a) => a.url.startsWith("/api/add/find")), false);
  const imp = asked.find((a) => a.url === "/api/import/bib");
  assert.equal(imp.body.text, bib);
  assert.match(h.$("#addp-results").textContent, /Imported: 1 added/);
  assert.equal(h.$("#addp-q").value, "");
});

test("what can't be searched says why (a Scholar link without the title), in the dialog", async () => {
  const { h } = await app((url) => (url.startsWith("/api/add/find")
    ? { __status: 400, detail: "that Google Scholar link doesn't include the title. On Scholar, use Cite → BibTeX and paste that, or paste the title" }
    : undefined));
  h.$("#papers-add").click();
  await search(h, "https://scholar.google.com/scholar?cluster=42");
  assert.match(h.$("#addp-results .addp-msg.error").textContent, /use Cite → BibTeX/);
});

test("Escape and × close the dialog", async () => {
  const { h } = await app();
  h.$("#papers-add").click();
  h.$("#addp").dispatchEvent({ type: "keydown", key: "Escape", bubbles: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(shut(h, "#addp"), true);
  h.$("#papers-add").click();
  h.$("#addp-close").click();
  assert.equal(shut(h, "#addp"), true);
});

// --- an uploaded PDF ----------------------------------------------------------------

const PDF_FILE = { name: "weber.pdf", type: "application/pdf" };

test("an uploaded PDF: its DOI is looked up, the details filled in, and it is added", async () => {
  const GAT_DOI = { ...GAT, in_library: "" };
  const { h, asked } = await app((url) => {
    if (url === "/api/add/pdf") return { token: "0123456789abcdef", found: { doi: "10.48550/arXiv.1710.10903", arxiv: "1710.10903", title: "Graph attention networks" } };
    if (url.startsWith("/api/add/find")) return { kind: "doi", via: "", results: [GAT_DOI] };
    if (url === "/api/add/pdf/0123456789abcdef") return { paper_id: "velickovic2018graph", title: "Graph Attention Networks", tier: "open_access" };
    return undefined;
  });
  h.$("#papers-add").click();
  await h.run("uploadAddPdf")(PDF_FILE);
  await h.settle(10);

  const up = asked.find((a) => a.url === "/api/add/pdf");
  assert.equal(up.method, "POST");
  assert.equal(up.body.name, "weber.pdf", "the file itself is the body");
  assert.equal(asked.find((a) => a.url.startsWith("/api/add/find")).url,
    "/api/add/find?q=10.48550%2FarXiv.1710.10903", "looked up by its DOI");
  assert.match(h.$("#addp-pdf .addp-found").textContent, /DOI 10\.48550\/arXiv\.1710\.10903/);
  const val = (k) => h.$(`#addp-pdf [data-field="${k}"]`).value;
  assert.equal(val("title"), "Graph Attention Networks");
  assert.equal(val("authors"), "Petar Veličković; Guillem Cucurull; Arantxa Casanova");
  assert.equal(val("year"), "2018");
  // How it cites: detect, unless the reader knows its journal's style.
  assert.equal(val("cite_format"), "");
  const fmt = h.$('#addp-pdf [data-field="cite_format"]');
  assert.deepEqual([...fmt.querySelectorAll("option")].map((o) => o.value), ["", "numeric", "author-year"]);
  fmt.value = "numeric";
  fmt.dispatchEvent(h.makeEvent("change"));

  h.$("#addp-pdf-go").click();
  await h.settle(10);
  const done = asked.find((a) => a.url === "/api/add/pdf/0123456789abcdef");
  assert.deepEqual({ ...done.body, authors: [...done.body.authors] }, {
    tier: "open_access", title: "Graph Attention Networks",
    authors: ["Petar Veličković", "Guillem Cucurull", "Arantxa Casanova"], year: 2018,
    venue: "ICLR", doi: "10.48550/arXiv.1710.10903", cite_format: "numeric",
  });
  assert.match(h.$("#status").textContent, /added “Graph Attention Networks”/);
  assert.equal(shut(h, "#addp"), true);
});

test("a private PDF isn't looked up unless you ask, and goes to the private tier", async () => {
  const { h, asked } = await app((url) => {
    if (url === "/api/add/pdf") return { token: "0123456789abcdef", found: { doi: "", arxiv: "", title: "My unpublished draft on graphs" } };
    if (url === "/api/add/pdf/0123456789abcdef") return { paper_id: "x2026my", title: "My unpublished draft on graphs", tier: "private" };
    return undefined;
  });
  h.$("#papers-add").click();
  h.$("#addp-private").checked = true;
  await h.run("uploadAddPdf")(PDF_FILE);
  await h.settle(10);

  assert.equal(asked.some((a) => a.url.startsWith("/api/add/find")), false, "nothing sent");
  assert.equal(h.$("#addp-pdf button").textContent, "Look it up on OpenAlex");
  h.$("#addp-pdf-go").click();
  await h.settle(10);
  const done = asked.find((a) => a.url === "/api/add/pdf/0123456789abcdef");
  assert.equal(done.body.tier, "private");
  assert.equal(done.body.title, "My unpublished draft on graphs");
});

test("a PDF of a paper you have without one is attached to it", async () => {
  const { h, asked } = await app((url, method, body) => {
    if (url === "/api/add/pdf") return { token: "0123456789abcdef", found: { doi: "10.1186/s13059-019-1738-8", arxiv: "", title: "" } };
    if (url.startsWith("/api/add/find")) return { kind: "doi", via: "", results: [WEBER] };
    if (url === "/api/add/pdf/0123456789abcdef") return { paper_id: "weber2019essential", title: WEBER.title, attached: true };
    return undefined;
  });
  h.$("#papers-add").click();
  await h.run("uploadAddPdf")(PDF_FILE);
  await h.settle(10);

  assert.equal(h.$('#addp-pdf [data-field="attach"]').value, "weber2019essential", "matched by DOI");
  assert.equal(h.$("#addp-pdf-go").textContent, "Attach PDF");
  h.$("#addp-pdf-go").click();
  await h.settle(10);
  assert.deepEqual({ ...asked.find((a) => a.url === "/api/add/pdf/0123456789abcdef").body },
    { attach_to: "weber2019essential" });
  assert.match(h.$("#status").textContent, /PDF attached to “Essential guidelines/);
});

test("a paper already in the library is reported, with a way to attach the PDF to it", async () => {
  let confirms = 0;
  const { h, asked } = await app((url, method, body) => {
    if (url === "/api/add/pdf") return { token: "0123456789abcdef", found: { doi: "", arxiv: "", title: "" } };
    if (url === "/api/add/pdf/0123456789abcdef") {
      confirms += 1;
      return body.attach_to ? { paper_id: body.attach_to, title: WEBER.title, attached: true }
        : { exists: "weber2019essential", has_pdf: false };
    }
    return undefined;
  });
  h.$("#papers-add").click();
  await h.run("uploadAddPdf")(PDF_FILE);
  await h.settle(10);
  const title = h.$('#addp-pdf [data-field="title"]');
  title.value = "Essential guidelines for computational method benchmarking";
  title.dispatchEvent({ type: "input" });
  h.$("#addp-pdf-go").click();
  await h.settle(10);

  assert.match(h.$("#addp-pdf").textContent, /is already in your library, without a PDF/);
  const attach = [...h.$$("#addp-pdf .addp-acts button")].find((b) => b.textContent === "Attach this PDF to it");
  attach.click();
  await h.settle(10);
  assert.equal(confirms, 2);
  assert.equal(asked.filter((a) => a.url === "/api/add/pdf/0123456789abcdef")[1].body.attach_to, "weber2019essential");
});

test("a file that isn't a PDF is refused before upload", async () => {
  const { h, asked } = await app();
  h.$("#papers-add").click();
  await h.run("uploadAddPdf")({ name: "notes.docx", type: "application/msword" });
  await h.settle(5);
  assert.equal(asked.some((a) => a.url === "/api/add/pdf"), false);
  assert.match(h.$("#addp-pdf").textContent, /That isn't a PDF/);
});
