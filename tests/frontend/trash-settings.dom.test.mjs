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

test("Settings shows the retention and saves a new one", async () => {
  const { h, asked } = await open("#/settings");
  assert.equal(h.$("#st-days").value, "30");
  assert.equal(h.$("#st-never").checked, false);
  h.$("#st-days").value = "14";
  const save = [...h.$$("#st-trash button")].find((b) => b.textContent === "Save");
  await click(h, save);
  assert.deepEqual(writes(asked), [
    'PUT /api/trash/settings {"days":14,"dry_run":true}',
    'PUT /api/trash/settings {"days":14,"dry_run":false}',
  ]);
  assert.equal(h.$$(".confirm-strip").length, 0, "nothing to delete, so nothing to ask");
});

test("a shorter time that deletes items now asks first; Cancel saves nothing", async () => {
  const { h, asked } = await open("#/settings", { dry: 2 });
  h.$("#st-days").value = "3";
  const save = [...h.$$("#st-trash button")].find((b) => b.textContent === "Save");
  await click(h, save);
  assert.equal(clean(h.$(".confirm-strip span").textContent),
    "2 items in the trash are older than 3 days and will be deleted for good now.");
  assert.equal(h.document.activeElement.textContent, "Cancel");
  await click(h, h.document.activeElement);
  assert.equal(h.$$(".confirm-strip").length, 0);
  assert.deepEqual(writes(asked), ['PUT /api/trash/settings {"days":3,"dry_run":true}']);
  await click(h, save);
  await click(h, h.$(".confirm-strip .danger-solid"));
  assert.equal(writes(asked).at(-1), 'PUT /api/trash/settings {"days":3,"dry_run":false}');
});

test("'Until I empty it' saves 0 and a number out of range is refused", async () => {
  const { h, asked } = await open("#/settings");
  h.$("#st-days").value = "0";
  const save = [...h.$$("#st-trash button")].find((b) => b.textContent === "Save");
  await click(h, save);
  assert.equal(writes(asked).length, 0, "0 days is not a choice: that is the checkbox");
  h.$("#st-never").checked = true;
  h.$("#st-never").dispatchEvent({ type: "change" });
  assert.equal(h.$("#st-days").disabled, true);
  await click(h, save);
  assert.equal(writes(asked).at(-1), 'PUT /api/trash/settings {"days":0,"dry_run":false}');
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

test("Cancel and Esc give focus back to the button that asked, and send nothing", async () => {
  const { h, asked } = await open("#/settings", { dry: 2 });
  h.$("#st-days").value = "3";
  const save = [...h.$$("#st-trash button")].find((b) => b.textContent === "Save");
  save.focus();
  await click(h, save);
  await click(h, h.document.activeElement); // Cancel
  assert.equal(focusName(h), "button Save");
  save.focus();
  await click(h, save);
  const strip = h.$(".confirm-strip");
  strip.dispatchEvent(h.makeEvent("keydown", { key: "Escape", target: h.document.activeElement, bubbles: true }));
  await h.settle(5);
  assert.equal(h.$$(".confirm-strip").length, 0, "Esc closes it");
  assert.equal(focusName(h), "button Save");
  assert.deepEqual(writes(asked).filter((w) => w.includes('"dry_run":false')), [], "nothing saved");
});

test("after deleting for good, focus lands on the section's heading when the button went too", async () => {
  const set = await open("#/settings", { dry: 1 });
  set.h.$("#st-days").value = "3";
  const save = [...set.h.$$("#st-trash button")].find((b) => b.textContent === "Save");
  save.focus();
  await click(set.h, save);
  await click(set.h, set.h.$(".confirm-strip .danger-solid"));
  assert.equal(focusName(set.h), "h2 Trash", "the row was redrawn");
  assert.equal(set.h.$("#st-trash-h").getAttribute("tabindex"), "-1");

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
