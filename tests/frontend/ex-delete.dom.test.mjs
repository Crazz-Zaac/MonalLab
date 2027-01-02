/**
 * Deleting experiments and datasets: from the list (a row, or the ticked
 * runs) and from the record, two clicks each; they go to the trash, so the
 * message offers Undo, which puts them back. Through the real index.html with a
 * fake server.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const EXP = (id, title) => ({ schema_version: 1, id, title, date: "2026-12-01", status: "done", question: "",
  settings: [], results: [], table: null, notes: "", datasets: [], links: [], created_at: "x", updated_at: "x" });
const DS = (id, name) => ({ id, name, source: "", version: "", licence: "", size: "", notes: "",
  vision_folder: "", links: [], created_at: "x", updated_at: "x" });

async function app() {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  const db = { experiments: [EXP("run-a", "Run A"), EXP("run-b", "Run B"), EXP("run-c", "Run C")],
    datasets: [DS("iris", "Iris")] };
  const trash = new Map();
  const asked = [];
  const ok = (j) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    asked.push(`${method} ${url}`);
    const r = url.match(/^\/api\/trash\/([^/]+)\/restore$/);
    if (r && method === "POST") {
      const m = trash.get(decodeURIComponent(r[1]));
      trash.delete(m.entry);
      db[m.coll].push(m.item);
      return ok({ kind: m.kind, title: m.title, restored: [m.item.id] });
    }
    if (url === "/api/trash") return ok([...trash.values()]);
    const m = url.match(/^\/api\/(experiments|datasets)(?:\/([^/?]+))?/);
    if (m) {
      const [, coll, id] = m;
      if (!id) return ok({ [coll]: db[coll].map((x) => ({ ...x, used_by: [] })) });
      const item = db[coll].find((x) => x.id === decodeURIComponent(id));
      if (method === "DELETE") {
        db[coll] = db[coll].filter((x) => x !== item);
        const entry = `t-${item.id}`;
        const title = item.title || item.name;
        trash.set(entry, { entry, kind: coll === "experiments" ? "experiment" : "dataset", coll, item, title,
          deleted_at: new Date().toISOString(), used_by: [] });
        return ok({ deleted: item.id, entry, title, used_by: [] });
      }
      if (method === "PUT") return ok(item);
      return ok({ ...item, resolved: [], cite_keys: [], used_by: [] });
    }
    return ok([]);
  };
  return { h, db, asked };
}

async function go(h, hash) {
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(10);
}
const rows = (h, sel) => [...h.document.querySelectorAll(sel)].map((tr) => tr.querySelector(".ex-title").textContent);
const deletes = (asked) => asked.filter((a) => a.startsWith("DELETE"));
const click = async (h, b) => { b.click(); await h.settle(10); };

test("a row's Delete takes two clicks, moves it to the trash, and Undo brings it back", async () => {
  const { h, asked } = await app();
  await go(h, "#/experiments");
  const del = h.$$("#ex-body .ex-table tbody tr")[1].querySelector(".ex-del-row");
  assert.equal(del.getAttribute("aria-label"), "Delete Run B");
  await click(h, del);
  assert.equal(del.textContent, "Delete?", "the first click only arms it");
  assert.deepEqual(deletes(asked), []);
  await click(h, del);
  assert.deepEqual(deletes(asked), ["DELETE /api/experiments/run-b"]);
  assert.deepEqual(rows(h, "#ex-body .ex-table tbody tr"), ["Run A", "Run C"]);
  assert.match(h.$("#status").textContent, /Moved “Run B” to the trash\./);
  await click(h, h.$("#status .status-undo"));
  assert.deepEqual(rows(h, "#ex-body .ex-table tbody tr"), ["Run A", "Run C", "Run B"], "back in the log");
  assert.match(h.$("#status").textContent, /Restored “Run B”/);
});

test("the ticked experiments can be deleted together", async () => {
  const { h, asked } = await app();
  await go(h, "#/experiments");
  const sel = h.$("#ex-body .ex-del-sel");
  assert.equal(sel.disabled, true, "nothing ticked yet");
  const ticks = [...h.document.querySelectorAll("#ex-body .ex-table tbody input")];
  for (const t of [ticks[0], ticks[2]]) { t.checked = true; t.dispatchEvent({ type: "change" }); }
  assert.equal(sel.disabled, false);
  await click(h, sel);
  assert.equal(sel.textContent, "Delete 2 experiments?");
  await click(h, sel);
  assert.deepEqual(deletes(asked), ["DELETE /api/experiments/run-a", "DELETE /api/experiments/run-c"]);
  assert.deepEqual(rows(h, "#ex-body .ex-table tbody tr"), ["Run B"]);
  assert.match(h.$("#status").textContent, /Moved 2 experiments to the trash/);
});

test("a dataset is deleted from its row, and an experiment from its page's ⋯", async () => {
  const { h, asked } = await app();
  await go(h, "#/datasets");
  const del = h.$("#ds-body .ex-table tbody tr .ex-del-row");
  await click(h, del);
  await click(h, del);
  assert.deepEqual(deletes(asked), ["DELETE /api/datasets/iris"]);
  assert.equal(h.$$("#ds-body .ex-table tbody tr").length, 0);

  // An experiment's page: Delete is behind ⋯, with one confirmation.
  await go(h, "#/experiments/run-a");
  h.ctx.appConfirm = async () => true;
  h.$("#ex-body .exr-more").click();
  [...h.$$(".nb-menu .nb-menu-item")].find((b) => b.querySelector(".nb-menu-label").textContent === "Delete experiment…").click();
  await h.settle(10);
  assert.equal(deletes(asked).at(-1), "DELETE /api/experiments/run-a");
  assert.equal(h.win.location.hash, "#/experiments", "back to the log");
});
