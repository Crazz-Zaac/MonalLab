/**
 * The synthesis table (the Matrix, #60) explains its tag-bound columns,
 * driven through the real index.html: a column says how many papers its tag
 * fills, an unused tag says so instead of leaving blank cells, the binding is
 * a menu of the tags in use, and "tag:method" typed into a cell is offered
 * as a binding rather than kept as a value. The server is faked by URL.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPERS = [
  { paper_id: "ying2018graph", title: "Graph convolutional networks for web-scale recommender systems",
    authors: ["Rex Ying"], year: 2018, has_pdf: true, tier: "open_access", n_highlights: 1, status: "" },
  { paper_id: "weber2019essential", title: "Essential guide", authors: ["Weber"], year: 2019,
    has_pdf: true, tier: "open_access", n_highlights: 1, status: "" },
];

async function app({ columns, cells }) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  let doc = { schema_version: 1, columns, rows: PAPERS.map((p) => ({ ...p, cells: cells[p.paper_id] || {} })) };
  const asked = [];
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    asked.push({ url, method, body });
    let reply = [];
    if (url === "/api/matrix/columns" && method === "PUT") {
      doc = { ...doc, columns: body.columns };
      reply = doc;
    } else if (url.startsWith("/api/matrix/cell") || (url.startsWith("/api/matrix") && method === "PUT")) {
      reply = doc;
    } else if (url.startsWith("/api/matrix")) reply = doc;
    else if (url.startsWith("/api/papers")) reply = PAPERS;
    return Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(reply) });
  };
  h.run('tagVocab = { vocabulary: ["method", "result"], used: [{ tag: "figure", count: 3 }, { tag: "result", count: 1 }] }');
  const lib = h.lex("lib");
  lib.papers = PAPERS.map((p) => ({ ...p }));
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  h.win.location.hash = "#/matrix";
  await h.run("route()");
  await h.settle(10);
  return { h, asked };
}

const clean = (t) => t.replace(/\s+/g, " ").trim();

test("a column bound to an unused tag says so, and cells invite typing", async () => {
  const { h } = await app({ columns: [{ id: "error_metrics", name: "Error metrics", tag: "method" }], cells: {} });
  assert.equal(clean(h.$(".mx-col-empty").textContent),
    "No highlight is tagged “method” yet. Tag one in the reader, or pick another tag.");
  assert.equal(h.$(".mx-input").getAttribute("placeholder") || h.$(".mx-input").placeholder,
    "Nothing tagged here. Type to fill in");
  assert.equal(h.$("#mx-h").textContent, "Synthesis table");
});

test("a column filled by its tag counts the papers it reaches", async () => {
  const { h } = await app({
    columns: [{ id: "results", name: "Results", tag: "result" }],
    cells: { ying2018graph: { results: { value: "AUC 0.9", source: "tag", derived: "AUC 0.9",
      highlights: [{ id: "h1", page: 3, text: "AUC 0.9" }] } } },
  });
  assert.equal(clean(h.$(".mx-col-tag").textContent), "Found in 1 of 2 papers");
  assert.equal(h.$(".mx-col-empty"), null);
});

test("the binding is a menu of tags with their counts; picking one rebinds the column", async () => {
  const { h, asked } = await app({ columns: [{ id: "error_metrics", name: "Error metrics", tag: "method" }], cells: {} });
  const sel = h.$(".mx-bind-select");
  const labels = [...sel.querySelectorAll("option")].map((o) => o.textContent);
  assert.deepEqual(labels, ["Typed by hand", "From tag “method”", "From tag “result” (1)", "From tag “figure” (3)"]);
  assert.equal(sel.value, "method");
  sel.value = "figure";
  sel.dispatchEvent({ type: "change", bubbles: true });
  await h.settle(5);
  const put = asked.find((a) => a.url === "/api/matrix/columns" && a.method === "PUT");
  assert.equal(put.body.columns[0].tag, "figure");
  assert.equal(put.body.columns[0].name, "Error metrics");
});

test("“tag:introduction” typed in a cell is offered as a binding", async () => {
  const { h, asked } = await app({
    columns: [{ id: "error_metrics", name: "Error metrics", tag: "method" }],
    cells: { weber2019essential: { error_metrics: { value: "tag:introduction", source: "manual", derived: "", highlights: [] } },
      ying2018graph: { error_metrics: { value: "tag:method", source: "manual", derived: "", highlights: [] } } },
  });
  // The cell that names the column's own tag gets no offer; the other does.
  const offers = [...h.$$(".mx-offer")];
  assert.equal(offers.length, 1);
  assert.match(clean(offers[0].textContent), /“tag:introduction” looks like a tag, not a value\./);
  offers[0].querySelector("button").click();
  await h.settle(8);
  const put = asked.find((a) => a.url === "/api/matrix/columns" && a.method === "PUT");
  assert.equal(put.body.columns[0].tag, "introduction");
  assert.ok(asked.some((a) => a.method === "PUT" && a.url.includes("cell")), JSON.stringify(asked.map((a) => a.url)));
});
