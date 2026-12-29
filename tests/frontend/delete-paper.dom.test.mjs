/**
 * Deleting a PDF or a paper from the UI (#81), driven through the real
 * index.html: the buttons, the confirmation's wording (built from the server's
 * plan), what is sent, how the views follow, and Undo.
 *
 * Assertions compare strings and booleans only, never elements: a failing
 * assert.equal on an element formats the whole page tree.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPER = {
  paper_id: "kipf2017", title: "GCN", has_pdf: true, tier: "open_access",
  authors: [], highlights: [{ id: "h_0001" }, { id: "h_0002" }, { id: "h_0003" }],
};

function plan(pdfOnly, extra = {}) {
  const files = [{ path: "literature/open_access/kipf2017.pdf", bytes: 2 * 1048576 }];
  if (!pdfOnly) files.push({ path: "literature/open_access/kipf2017.json", bytes: 2048 });
  return { paper_id: "kipf2017", title: "GCN", tier: "open_access", kind: pdfOnly ? "pdf" : "paper",
    files, bytes: 0, n_highlights: 3, highlights_lost: pdfOnly ? 0 : 3, ...extra };
}

async function app({ answer = true } = {}) {
  const h = load();
  await h.settle(5);
  h.calls.fetches.length = 0;
  h.ctx.location = h.win.location; // app.js uses the bare global
  const asked = [];
  // The app's own dialog (askDialog), answered here: its title and text.
  h.ctx.appConfirm = async (o) => { asked.push(`${o.title}\n${o.message || ""}`); return answer; };
  return { h, asked };
}

const sent = (h) => h.calls.fetches.map((f) => `${f.method} ${f.url}`);
const labels = (node) => [...node.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

test("a paper with a PDF offers both actions; one without, only Delete", async () => {
  const { h } = await app();
  const remove = h.lex("removeButtons");

  assert.deepEqual(labels(remove(PAPER)), ["Delete PDF of GCN", "Delete GCN"]);
  assert.deepEqual(labels(remove({ ...PAPER, has_pdf: false })), ["Delete GCN"]);
  // The visible text leads each name (WCAG 2.5.3).
  const texts = [...remove(PAPER).querySelectorAll("button")].map((b) => b.textContent);
  assert.deepEqual(texts, ["Delete PDF", "Delete"]);
});

test("the paper list and the reader's Info tab both carry the actions", async () => {
  const { h } = await app();
  h.lex("lib").papers = [{ ...PAPER, n_highlights: 3 }];
  h.lex("renderPapers")();
  assert.equal(h.$$("#papers-rows .remove-act").length, 0, "behind the ⋯ button");
  h.$("#papers-rows .row-menu-btn").click();
  assert.equal(h.$$("#papers-rows .remove-act").length, 2);

  const state = h.lex("state");
  state.paper = { ...PAPER };
  h.lex("renderPaperInfo")();
  assert.equal(h.$$("#paper-info .remove-act").length, 2);
});

// In the Info tab the row says "Delete" and its buttons say what goes; the ⋯
// menu, with no row label, keeps the full names.
test("the Info tab's Delete row names what each button takes", async () => {
  const { h } = await app();
  const state = h.lex("state");
  state.paper = { ...PAPER };
  h.lex("renderPaperInfo")();
  const btns = [...h.$$("#paper-info .remove-act")];
  assert.deepEqual(btns.map((b) => b.textContent), ["PDF only", "Paper and highlights"]);
  assert.deepEqual(btns.map((b) => b.getAttribute("aria-label")),
    ["Delete the PDF only, of GCN", "Delete the paper and highlights of GCN"]);
  // Each visible text is in its accessible name (WCAG 2.5.3).
  for (const b of btns) assert.ok(b.getAttribute("aria-label").toLowerCase().includes(b.textContent.toLowerCase()));
  // The row's label (the <dt> before the buttons' <dd>).
  const dts = [...h.$$("#paper-info dt")].map((d) => d.textContent);
  assert.equal(dts.at(-1), "Delete");
  assert.equal(dts.includes("Remove"), false, "no Remove label any more");
  // Without a PDF, only the paper delete.
  state.paper = { ...PAPER, has_pdf: false };
  h.lex("renderPaperInfo")();
  assert.deepEqual([...h.$$("#paper-info .remove-act")].map((b) => b.textContent), ["Paper and highlights"]);
});

test("the confirmation names the files, their sizes and what happens to the highlights", async () => {
  const { h } = await app({ answer: false });
  const msg = h.lex("deleteMessage");

  const pdf = msg(plan(true), true);
  assert.match(pdf, /^Move the PDF of “GCN” to the trash\?/);
  assert.match(pdf, /kipf2017\.pdf {2}\(2\.0 MB\)/);
  assert.match(pdf, /The paper and its 3 highlights stay\./);
  assert.doesNotMatch(pdf, /kipf2017\.json/);

  const whole = msg(plan(false), false);
  assert.match(whole, /^Move “GCN” to the trash\?/);
  assert.match(whole, /kipf2017\.json {2}\(2 KB\)/);
  assert.match(whole, /Its 3 highlights and their notes go with it, and leave search\./);
  assert.match(whole, /monal trash restore/);

  assert.match(msg(plan(false, { tier: "private" }), false), /This is a private paper\./);
  assert.match(msg(plan(false, { highlights_lost: 0, n_highlights: 0 }), false), /It has no highlights\./);
  assert.match(msg(plan(true, { n_highlights: 1 }), true), /its 1 highlight stay/);
});

test("cancelling the confirmation sends no delete", async () => {
  const { h, asked } = await app({ answer: false });
  h.reply({ json: plan(false) });

  await h.lex("deleteFromLibrary")("kipf2017", false);
  await h.settle(10);

  assert.equal(asked.length, 1);
  assert.deepEqual(sent(h), ["GET /api/papers/kipf2017/delete-plan?pdf_only=false"]);
});

test("deleting the PDF of the open paper reopens it, highlights and all, and offers Undo", async () => {
  const { h, asked } = await app();
  const state = h.lex("state");
  state.paperId = "kipf2017";
  state.paper = { ...PAPER };
  h.run('currentView = "reader"');
  h.reply(
    { json: plan(true) },                                   // the plan
    { json: { entry: "E1", kind: "pdf" } },                 // DELETE .../pdf
    { json: [{ ...PAPER, has_pdf: false, n_highlights: 3 }] }, // refreshLibrary
    { json: { ...PAPER, has_pdf: false } },                 // openPaper
  );

  await h.lex("deleteFromLibrary")("kipf2017", true);
  await h.settle(20);

  assert.match(asked[0], /Move the PDF of “GCN”/);
  const calls = sent(h);
  assert.equal(calls[1], "DELETE /api/papers/kipf2017/pdf");
  assert.ok(calls.includes("GET /api/papers/kipf2017"), "the open paper is reopened");
  assert.equal(state.paperId, "kipf2017", "still in the reader");
  assert.match(h.$("#status").textContent, /PDF of “GCN” moved to the trash\./);
  assert.equal(h.$$("#status .status-undo").length, 1);
});

test("deleting the open paper leaves the reader for the paper list", async () => {
  const { h } = await app();
  const state = h.lex("state");
  state.paperId = "kipf2017";
  state.paper = { ...PAPER };
  state.pdfDoc = h.pdf;
  h.run('currentView = "reader"');
  h.reply({ json: plan(false) }, { json: { entry: "E2", kind: "paper" } }, { json: [] });

  await h.lex("deleteFromLibrary")("kipf2017", false);
  await h.settle(20);

  assert.equal(sent(h)[1], "DELETE /api/papers/kipf2017");
  assert.equal(state.paperId, null);
  assert.equal(state.pdfDoc, null, "the deleted paper's PDF is closed");
  assert.equal(h.ctx.location.hash, "#/papers");
  assert.deepEqual(h.lex("lib").papers.map((p) => p.paper_id), [], "gone from the list without a reload");
});

test("Undo restores the entry and says a Reindex brings the highlights back to search", async () => {
  const { h } = await app();
  h.run('currentView = "papers"');
  h.reply({ json: plan(false) }, { json: { entry: "E3", kind: "paper" } }, { json: [] });
  await h.lex("deleteFromLibrary")("kipf2017", false);
  await h.settle(20);
  h.calls.fetches.length = 0;
  h.reply({ json: { entry: "E3", kind: "paper", n_highlights: 3, restored: [] } },
    { json: [{ ...PAPER, n_highlights: 3 }] });

  h.$("#status .status-undo").click();
  await h.settle(20);

  assert.deepEqual(sent(h).slice(0, 2), ["POST /api/trash/E3/restore", "GET /api/papers"]);
  assert.match(h.$("#status").textContent, /Restored\. Reindex/);
  assert.deepEqual(h.lex("lib").papers.map((p) => p.paper_id), ["kipf2017"]);
});

test("a failed delete is reported and changes nothing", async () => {
  const { h } = await app();
  h.reply({ json: plan(true) }, { ok: false, status: 404, json: { detail: "kipf2017 has no PDF on disk" } });

  await h.lex("deleteFromLibrary")("kipf2017", true);
  await h.settle(20);

  assert.match(h.$("#status").textContent, /delete failed/);
  assert.equal(h.$$("#status .status-undo").length, 0, "no Undo for a delete that didn't happen");
});

test("the Info tab says how the paper cites, and changing it reads its references again", async () => {
  const { h } = await app();
  const state = h.lex("state");
  state.paper = { ...PAPER, cite_format: "author-year" };
  state.paperId = PAPER.paper_id;
  h.lex("renderPaperInfo")();
  const dts = [...h.$$("#paper-info dt")].map((d) => d.textContent);
  assert.ok(dts.includes("Cites as"));
  const sel = h.$("#paper-info .cite-format");
  assert.equal(sel.value, "author-year");
  h.reply({ json: { paper_id: PAPER.paper_id } }); // the PATCH
  h.reply({ json: { style: "numeric", entries: [{ key: "1", raw: "x" }], format: "numeric" } }); // read again
  sel.value = "numeric";
  sel.dispatchEvent(h.makeEvent("change"));
  await h.settle(10);
  const sent = h.calls.fetches.map((f) => `${f.method} ${f.url} ${f.body ? JSON.stringify(f.body) : ""}`);
  assert.ok(sent.includes(`PATCH /api/papers/${PAPER.paper_id} {"cite_format":"numeric"}`), sent.join("\n"));
  assert.ok(sent.some((s) => s.startsWith(`GET /api/papers/${PAPER.paper_id}/citations`)));
  assert.equal(state.paper.cite_format, "numeric");
  assert.equal(state.cites.style, "numeric");
});
