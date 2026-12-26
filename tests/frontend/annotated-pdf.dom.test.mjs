/**
 * Export annotated PDF (#124): the Reader's Export PDF button, the paper row
 * menu and the command palette download <paper>.annotated.pdf from the server
 * and say what went into it.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const pdf = (counts) => Promise.resolve({
  ok: true, status: 200, statusText: "OK",
  headers: { get: (k) => (k === "X-Monal-Export" ? JSON.stringify(counts) : null) },
  blob: () => Promise.resolve(new Blob(["%PDF-1.7"], { type: "application/pdf" })),
});
const fail = (status, detail) => Promise.resolve({
  ok: false, status, statusText: "Err", json: () => Promise.resolve({ detail }) });

async function app(reply) {
  const h = load();
  await h.settle(5);
  const asked = [];
  h.ctx.fetch = (url) => {
    if (url.endsWith("/annotated.pdf")) { asked.push(url); return reply(); }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
  };
  return { h, asked };
}

test("the export downloads <paper>.annotated.pdf and says what is in it", async () => {
  const { h, asked } = await app(() => pdf({ highlights: 3, ink: 1, skipped: 0 }));
  await h.lex("exportAnnotatedPdf")("vaswani2017attention");
  await h.settle(5);
  assert.deepEqual(asked, ["/api/papers/vaswani2017attention/annotated.pdf"]);
  assert.deepEqual(h.calls.downloads.map((d) => d.filename), ["vaswani2017attention.annotated.pdf"]);
  assert.equal(h.$("#status").textContent,
    "Exported vaswani2017attention.annotated.pdf with 3 highlights and 1 ink mark.");
});

test("no marks: a clean copy, and highlights without a page are counted", async () => {
  const { h } = await app(() => pdf({ highlights: 0, ink: 0, notes: 0, skipped: 2 }));
  await h.lex("exportAnnotatedPdf")("x");
  await h.settle(5);
  assert.equal(h.$("#status").textContent, "Exported x.annotated.pdf: a clean copy, as this paper "
    + "has no marks on its pages (2 highlights without a page left out).");
});

test("highlights with no place on the page are counted as margin notes", async () => {
  const { h } = await app(() => pdf({ highlights: 8, ink: 5, notes: 2, skipped: 0 }));
  await h.lex("exportAnnotatedPdf")("liu2019hyperbolic");
  await h.settle(5);
  assert.equal(h.$("#status").textContent,
    "Exported liu2019hyperbolic.annotated.pdf with 8 highlights, 5 ink marks and 2 margin notes.");
});

test("a server error is shown, and nothing is downloaded", async () => {
  const { h } = await app(() => fail(404, "no PDF for this paper"));
  await h.lex("exportAnnotatedPdf")("x");
  await h.settle(5);
  assert.equal(h.calls.downloads.length, 0);
  assert.equal(h.$("#status").textContent, "Couldn't export the annotated PDF: no PDF for this paper");
});

test("the Reader's Export PDF button exports the open paper", async () => {
  const { h, asked } = await app(() => pdf({ highlights: 1, ink: 0, skipped: 0 }));
  h.lex("state").paper = { paper_id: "liu2019hyperbolic", highlights: [] };
  h.$("#export-pdf").click();
  await h.settle(5);
  assert.deepEqual(asked, ["/api/papers/liu2019hyperbolic/annotated.pdf"]);
});

test("a paper's row menu offers the export only when there is a PDF", async () => {
  const { h } = await app(() => pdf({ highlights: 0, ink: 0, skipped: 0 }));
  const labels = (p) => {
    const td = h.lex("rowMenuCell")(p);
    h.$("#papers-view") ? h.$("#papers-view").append(td) : h.document.body.append(td);
    td.querySelector("button").click();
    const items = [...h.document.querySelectorAll(".row-menu button")].map((b) => b.textContent);
    h.lex("closeRowMenu")();
    return items;
  };
  assert.equal(labels({ paper_id: "a", title: "A", has_pdf: true }).includes("Export annotated PDF"), true);
  assert.equal(labels({ paper_id: "b", title: "B", has_pdf: false }).includes("Export annotated PDF"), false);
});
