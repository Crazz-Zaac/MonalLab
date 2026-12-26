/**
 * Import from Zotero (#106): the dialog explains how to turn on Zotero's local
 * API when it doesn't answer, lists collections as a tree when it does, and
 * imports the chosen ones (or the whole library).
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });

const COLS = [
  { key: "COLA", name: "GNNs", parent: "", depth: 0, items: 2 },
  { key: "COLB", name: "Theory", parent: "COLA", depth: 1, items: 1 },
];

async function app(status) {
  const h = load();
  await h.settle(5);
  const posted = [];
  h.ctx.fetch = (url, opts = {}) => {
    if (url === "/api/zotero/status") return ok(status());
    if (url === "/api/zotero/collections") return ok({ collections: COLS });
    if (url === "/api/zotero/import") {
      posted.push(JSON.parse(opts.body));
      return ok({ items: 2, created: 1, updated: 1, pdfs: 1, highlights_added: 5, highlights_updated: 0, papers: [] });
    }
    return ok([]);
  };
  return { h, posted };
}

const text = (h, sel) => [...h.document.querySelectorAll(sel)].map((n) => n.textContent);

test("Zotero's local API off: the dialog says how to turn it on, and can check again", async () => {
  let on = false;
  const { h } = await app(() => (on ? { ok: true }
    : { ok: false, reason: "api_off", message: "Zotero is running, but its local API is off." }));
  h.$("#papers-zotero").click();
  await h.settle(10);
  assert.equal(h.$("#zot").hidden, false);
  assert.equal(h.$("#zot-body .addp-msg").textContent, "Zotero is running, but its local API is off.");
  assert.equal(text(h, "#zot-body .zot-steps li").length, 3);
  assert.equal(text(h, "#zot-body .zot-steps li")[2].includes("Allow other applications"), true);
  assert.equal(h.$("#zot-foot").hidden, true);
  on = true;
  h.$("#zot-body .zot-retry").click();
  await h.settle(10);
  const labels = [...h.document.querySelectorAll("#zot-body .zot-col")].map((l) => l.querySelector("span").textContent);
  assert.deepEqual(labels, ["Everything in My Library", "GNNs", "Theory"]);
});

test("the chosen collections are imported, and the result is reported", async () => {
  const { h, posted } = await app(() => ({ ok: true }));
  h.$("#papers-zotero").click();
  await h.settle(10);
  const boxes = [...h.document.querySelectorAll("#zot-body .zot-col input")];
  boxes[2].checked = true; // Theory
  h.$("#zot-private").checked = true;
  h.$("#zot-go").click();
  await h.settle(10);
  assert.deepEqual(posted, [{ collections: ["COLB"], tier: "private" }]);
  assert.equal(h.$("#zot-body .addp-msg").textContent,
    "Imported 2 items: 1 new, 1 already in your library; 1 PDF copied; 5 highlights added.");
});

test("Everything in My Library imports the whole library", async () => {
  const { h, posted } = await app(() => ({ ok: true }));
  h.$("#papers-zotero").click();
  await h.settle(10);
  const all = h.$("#zot-body .zot-col.all input");
  all.checked = true;
  all.dispatchEvent({ type: "change" });
  const boxes = [...h.document.querySelectorAll("#zot-body .zot-col input")];
  assert.equal(boxes[1].disabled, true);
  h.$("#zot-go").click();
  await h.settle(10);
  assert.deepEqual(posted, [{ collections: [], tier: "open_access" }]);
});

test("nothing chosen: nothing is imported, and the status says what to do", async () => {
  const { h, posted } = await app(() => ({ ok: true }));
  h.$("#papers-zotero").click();
  await h.settle(10);
  h.$("#zot-go").click();
  await h.settle(5);
  assert.deepEqual(posted, []);
  assert.equal(h.$("#status").textContent, "Pick a collection to import, or Everything in My Library.");
});
