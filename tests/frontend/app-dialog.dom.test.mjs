/**
 * The app's own confirm and prompt (askDialog) in place of the browser's,
 * through the real index.html: what they show, what each way of closing
 * answers. Deleting an experiment needs no dialog: it is two clicks and can be undone.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

async function app() {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  // The browser's own must never be used.
  h.ctx.confirm = h.ctx.prompt = h.ctx.alert = () => { throw new Error("a browser dialog"); };
  return h;
}
const isOpen = (h) => h.$("#app-dialog").hasAttribute("open");

test("a confirmation shows its title, consequence and a button naming the action; OK answers yes", async () => {
  const h = await app();
  const answer = h.run('appConfirm({ title: "Delete “Run 3”?", message: "Its record is deleted.", ok: "Delete experiment", danger: true })');
  assert.equal(isOpen(h), true);
  assert.equal(h.$("#app-dialog-title").textContent, "Delete “Run 3”?");
  assert.equal(h.$("#app-dialog-msg").textContent, "Its record is deleted.");
  assert.equal(h.$("#app-dialog-field").hidden, true);
  assert.equal(h.$("#app-dialog-ok").textContent, "Delete experiment");
  assert.equal(h.$("#app-dialog-ok").className, "danger-solid");
  h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit"));
  assert.equal(await answer, true);
  assert.equal(isOpen(h), false);
});

test("Cancel, Esc and a click outside all answer no", async () => {
  const h = await app();
  let answer = h.run('appConfirm({ title: "Sure?" })');
  h.$("#app-dialog-cancel").click();
  assert.equal(await answer, false);
  answer = h.run('appConfirm({ title: "Sure?" })');
  h.$("#app-dialog").dispatchEvent(h.makeEvent("cancel"));
  assert.equal(await answer, false);
  answer = h.run('appConfirm({ title: "Sure?" })');
  const click = h.makeEvent("click");
  click.target = h.$("#app-dialog");
  h.$("#app-dialog").dispatchEvent(click);
  assert.equal(await answer, false);
  assert.equal(isOpen(h), false);
});

test("a prompt shows the current value and gives back what was typed, trimmed; empty is no answer", async () => {
  const h = await app();
  let answer = h.run('appPrompt({ title: "Rename the series", label: "Name", value: "Series 1", ok: "Rename" })');
  assert.equal(h.$("#app-dialog-field").hidden, false);
  assert.equal(h.$("#app-dialog-label").textContent, "Name");
  assert.equal(h.$("#app-dialog-input").value, "Series 1");
  assert.equal(h.$("#app-dialog-ok").className, "primary");
  h.$("#app-dialog-input").value = "  Validation loss  ";
  h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit"));
  assert.equal(await answer, "Validation loss");
  answer = h.run('appPrompt({ title: "Rename", value: "x" })');
  h.$("#app-dialog-input").value = "   ";
  h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit"));
  assert.equal(await answer, null);
});

test("an experiment's page deletes from ⋯: one confirmation that says its folder stays, then the trash", async () => {
  const h = await app();
  const item = { schema_version: 1, id: "run-3", title: "Run 3", date: "", status: "done", question: "", settings: [], results: [],
    table: null, notes: "", outputs: "", folder: "", datasets: [], links: [], created_at: "x", updated_at: "x" };
  const deletes = [];
  const ok = (j) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
  h.ctx.fetch = (url, opts = {}) => {
    if (opts.method === "DELETE") { deletes.push(url); return ok({ deleted: "run-3", title: "Run 3", entry: "e1" }); }
    if (url === "/api/experiments") return ok({ experiments: [item] });
    if (url === "/api/datasets") return ok({ datasets: [] });
    if (url.startsWith("/api/experiments/run-3")) return ok({ ...item, resolved: [], cite_keys: [] });
    return ok([]);
  };
  h.win.location.hash = "#/experiments/run-3";
  await h.run("route()");
  await h.settle(10);
  h.$("#ex-body .exr-more").click();
  const del = [...h.$$(".nb-menu .nb-menu-item")].find((b) => b.querySelector(".nb-menu-label").textContent === "Delete experiment…");
  del.click();
  await h.settle(3);
  assert.equal(isOpen(h), true);
  assert.equal(h.$("#app-dialog-title").textContent, "Delete “Run 3”?");
  assert.match(h.$("#app-dialog-msg").textContent, /Its folder on disk stays/);
  assert.deepEqual(deletes, []);
  h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit"));
  await h.settle(8);
  assert.deepEqual(deletes, ["/api/experiments/run-3"]);
  assert.equal(h.win.location.hash, "#/experiments");
});
