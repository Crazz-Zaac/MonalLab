/**
 * The trash is the person's to manage, through the real index.html: Settings
 * sets how long deleted things are kept (asking first when a shorter time
 * deletes some now) and empties the trash; the Trash page empties it or
 * deletes one item for good. Every deletion for good asks first, focus on
 * Cancel, and Cancel sends nothing.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const clean = (t) => t.replace(/\s+/g, " ").trim();
const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const STATUS = (over = {}) => ({
  version: "0.4.0",
  ollama: { state: "running", url: "http://localhost:11434", model: "nomic-embed-text", models: ["nomic-embed-text"] },
  index: { highlights: 1, keyword: 1, vectors: 1, error: "" },
  library: { root: "/r", literature: "/r/literature", papers: 1, index_file: "/r/.monal/index.db" },
  trash_days: 30, trash_items: 2, ...over,
});
const ENTRIES = [
  { entry: "e1", kind: "highlight", paper_id: "weber2019", title: "Essential guidelines",
    deleted_at: new Date().toISOString(), highlight: { text: "A neutral study.", page: 2 } },
  { entry: "e2", kind: "pdf", paper_id: "kipf2017", title: "Graph convolutions", deleted_at: new Date().toISOString() },
];

async function open(hash, { status = STATUS(), entries = ENTRIES, dry = 0 } = {}) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  const asked = [];
  let left = entries.slice();
  h.ctx.fetch = (url, opts = {}) => {
    const m = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    asked.push(`${m} ${url}${body ? " " + JSON.stringify(body) : ""}`);
    if (url === "/api/status") return ok({ ...status, trash_items: left.length });
    if (url === "/api/trash/settings" && m === "GET") return ok({ days: status.trash_days, default: 30 });
    if (url === "/api/trash/settings") return ok(body.dry_run ? { days: status.trash_days, would_delete: dry }
      : { days: body.days, deleted: dry });
    if (url === "/api/trash" && m === "DELETE") { const n = left.length; left = []; return ok({ entries: n, bytes: 10 }); }
    if (url.startsWith("/api/trash/") && m === "DELETE") {
      left = left.filter((e) => !url.endsWith(e.entry));
      return ok({ entries: 1, bytes: 5 });
    }
    if (url === "/api/trash") return ok(left);
    return ok([]);
  };
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(10);
  return { h, asked };
}
const click = async (h, node) => { node.click(); await h.settle(10); };
const writes = (asked) => asked.filter((a) => !a.startsWith("GET"));

// Settings has one Save for the page (the trash's days among its settings); a
// shorter time that deletes items now asks in the app's dialog first.
const typeDays = (h, v) => { h.$("#st-days").value = v; h.$("#st-days").dispatchEvent(h.makeEvent("input")); };
const dialogOpen = (h) => h.$("#app-dialog").hasAttribute("open");
const answer = async (h, yes) => {
  if (yes) h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit")); else h.$("#app-dialog-cancel").click();
  await h.settle(10);
};

test("Settings shows the retention, and the page's Save saves a new one", async () => {
  const { h, asked } = await open("#/settings");
  assert.equal(h.$("#st-days").value, "30");
  assert.equal(h.$("#st-never").checked, false);
  assert.equal(h.$("#st-save").disabled, true, "nothing to save yet");
  typeDays(h, "14");
  assert.equal(h.$("#st-save").disabled, false);
  assert.equal(h.$("#st-save-state").textContent, "Unsaved changes: trash");
  assert.deepEqual(writes(asked), [], "nothing saved until Save");
  await click(h, h.$("#st-save"));
  assert.deepEqual(writes(asked), [
    'PUT /api/trash/settings {"days":14,"dry_run":true}',
    'PUT /api/trash/settings {"days":14,"dry_run":false}',
  ]);
  assert.equal(dialogOpen(h), false, "nothing to delete, so nothing to ask");
  assert.equal(h.$("#st-save-state").textContent, "All changes saved");
  assert.equal(h.$("#status").textContent, "Settings saved.");
});

test("a shorter time that deletes items now asks first; Cancel saves nothing", async () => {
  const { h, asked } = await open("#/settings", { dry: 2 });
  typeDays(h, "3");
  await click(h, h.$("#st-save"));
  assert.equal(dialogOpen(h), true);
  assert.equal(h.$("#app-dialog-title").textContent, "Delete 2 items from the trash now?");
  assert.equal(h.$("#app-dialog-msg").textContent,
    "They are older than 3 days, so saving deletes them for good. This can't be undone.");
  assert.equal(h.$("#app-dialog-ok").textContent, "Delete them and save");
  await answer(h, false);
  assert.deepEqual(writes(asked), ['PUT /api/trash/settings {"days":3,"dry_run":true}']);
  assert.equal(h.$("#st-save-state").textContent, "Unsaved changes: trash", "still waiting");
  await click(h, h.$("#st-save"));
  await answer(h, true);
  assert.equal(writes(asked).at(-1), 'PUT /api/trash/settings {"days":3,"dry_run":false}');
});

test("'Until I empty it' saves 0 and a number out of range is refused", async () => {
  const { h, asked } = await open("#/settings");
  typeDays(h, "0");
  await click(h, h.$("#st-save"));
  assert.equal(writes(asked).length, 0, "0 days is not a choice: that is the checkbox");
  assert.match(h.$("#status").textContent, /1 to 3650 days/);
  h.$("#st-never").checked = true;
  h.$("#st-never").dispatchEvent({ type: "change" });
  assert.equal(h.$("#st-days").disabled, true);
  await click(h, h.$("#st-save"));
  assert.equal(writes(asked).at(-1), 'PUT /api/trash/settings {"days":0,"dry_run":false}');
});

test("Discard puts the saved settings back, the theme too", async () => {
  const { h, asked } = await open("#/settings");
  const theme = h.document.documentElement.getAttribute("data-theme");
  typeDays(h, "7");
  h.$('[data-theme-pick="night"]').click();
  assert.equal(h.document.documentElement.getAttribute("data-theme"), "night", "shown at once");
  assert.equal(h.$("#st-save-state").textContent, "Unsaved changes: trash and theme");
  await click(h, h.$("#st-discard"));
  assert.equal(h.document.documentElement.getAttribute("data-theme"), theme);
  assert.equal(h.$("#st-days").value, "30");
  assert.equal(h.$("#st-save").disabled, true);
  assert.deepEqual(writes(asked), []);
});

test("leaving Settings with unsaved changes asks; Stay keeps them, Discard goes", async () => {
  const { h, asked } = await open("#/settings");
  typeDays(h, "7");
  h.win.location.hash = "#/papers";
  const going = h.run("route()");
  await h.settle(5);
  assert.equal(dialogOpen(h), true);
  assert.equal(h.$("#app-dialog-title").textContent, "Leave without saving?");
  await answer(h, false); // Stay
  await going;
  assert.equal(h.lex("currentView"), "settings");
  assert.equal(h.$("#st-days").value, "7");
  h.win.location.hash = "#/papers";
  const again = h.run("route()");
  await h.settle(5);
  await answer(h, true); // Discard changes
  await again;
  await h.settle(10);
  assert.equal(h.lex("currentView"), "papers");
  assert.deepEqual(writes(asked), [], "nothing saved");
});

test("Empty trash in Settings asks, then deletes everything", async () => {
  const { h, asked } = await open("#/settings");
  const empty = [...h.$$("#st-trash button")].find((b) => b.textContent === "Empty trash");
  assert.equal(empty.disabled, false);
  await click(h, empty);
  assert.equal(clean(h.$(".confirm-strip span").textContent), "Delete 2 items for good? This can't be undone.");
  await click(h, h.$(".confirm-strip .danger-solid"));
  assert.deepEqual(writes(asked), ["DELETE /api/trash"]);
  const again = [...h.$$("#st-trash button")].find((b) => b.textContent === "Empty trash");
  assert.equal(again.disabled, true, "nothing left to empty");
});

test("the Trash page empties the trash or deletes one item, each after asking", async () => {
  const { h, asked } = await open("#/trash");
  assert.equal(h.$("#tr-empty").hidden, false);
  assert.match(clean(h.$("#tr-intro").textContent), /Change how long in Settings\.$/);
  const rows = h.$$(".tr-row");
  assert.equal(rows.length, 2);
  const del = rows[1].querySelector(".tr-act.danger");
  assert.equal(del.getAttribute("aria-label"), "Delete Graph convolutions for good");
  await click(h, del);
  await click(h, h.$(".confirm-strip .danger-solid"));
  assert.deepEqual(writes(asked), ["DELETE /api/trash/e2"]);
  assert.equal(h.$$(".tr-row").length, 1);
  await click(h, h.$("#tr-empty"));
  await click(h, h.$(".confirm-strip .danger-solid"));
  assert.equal(writes(asked).at(-1), "DELETE /api/trash");
  assert.equal(h.$$(".tr-row").length, 0);
  assert.equal(h.$("#tr-empty").hidden, true);
});

// Where the keyboard goes once a confirmation closes: back to the button that
// asked, or, when that button went with what it deleted, to the section's
// heading; never to the top of the page.
const focusName = (h) => {
  const a = h.document.activeElement;
  return a ? `${a.tagName.toLowerCase()} ${clean(a.textContent)}` : "none";
};

test("after the dialog closes, focus is back on Save, and Cancel sends nothing", async () => {
  const { h, asked } = await open("#/settings", { dry: 2 });
  typeDays(h, "3");
  h.$("#st-save").focus();
  await click(h, h.$("#st-save"));
  await answer(h, false);
  assert.equal(focusName(h), "button Save");
  assert.deepEqual(writes(asked).filter((w) => w.includes('"dry_run":false')), [], "nothing saved");
});

test("after deleting for good, focus lands on the section's heading when the button went too", async () => {
  const tr = await open("#/trash");
  const del = tr.h.$$(".tr-row")[1].querySelector(".tr-act.danger");
  del.focus();
  await click(tr.h, del);
  await click(tr.h, tr.h.$(".confirm-strip .danger-solid"));
  assert.equal(tr.h.$$(".tr-row").length, 1);
  assert.equal(focusName(tr.h), "h1 Trash", "its row is gone");
  // Empty trash on the Trash page: the button hides once the trash is empty.
  tr.h.$("#tr-empty").focus();
  await click(tr.h, tr.h.$("#tr-empty"));
  await click(tr.h, tr.h.$(".confirm-strip .danger-solid"));
  assert.equal(tr.h.$("#tr-empty").hidden, true);
  assert.equal(focusName(tr.h), "h1 Trash");
});
