/**
 * Papers page polish: dates as "29 Dec", status as its reading circle (the
 * select carries the status for the CSS), Ctrl K as a keycap in the filter.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

test("older dates read as a day and a month, with the year only when it isn't this one", async () => {
  const h = load();
  await h.settle(5);
  const relTime = h.lex("relTime");
  const y = new Date().getFullYear();
  assert.doesNotMatch(relTime(`${y}-01-01T10:00:00Z`) || "x", /\//);
  assert.match(relTime(`${y - 1}-12-29T10:00:00Z`), new RegExp(String(y - 1)));
  assert.doesNotMatch(relTime(`${y}-01-01T10:00:00Z`), new RegExp(String(y)));
});

test("a status select says its status for the reading circle; Ctrl K in the filter opens the search", async () => {
  const h = load();
  await h.settle(5);
  const sel = h.lex("statusSelect")({ paper_id: "x", title: "X", status: "skimmed" });
  assert.equal(sel.dataset.status, "skimmed");
  assert.equal(h.$("#papers-q").getAttribute("placeholder"), "Filter by title, author, venue or year");
  assert.equal(h.$("#papers-cmdk kbd").textContent, "Ctrl K");
  h.$("#papers-cmdk").click();
  await h.settle(2);
  assert.equal(h.$("#cmdk").hidden, false);
});
