/**
 * Highlights are searched on the Highlights page only: there is no global box
 * in the top bar, and "/" from any page opens Highlights with the cursor in
 * its search box.
 *
 * Assertions compare strings and booleans only, never elements: a failing
 * assert.equal on an element formats the whole page tree.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

async function app(hash = "#/papers") {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location; // app.js uses the bare global
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(5);
  return h;
}

const slash = (h, target) =>
  h.document.dispatchEvent({ type: "keydown", key: "/", target, preventDefault() {} });
const focusedId = (h) => (h.document.activeElement ? h.document.activeElement.id : "");

test("the top bar has no search box; the Highlights page keeps its own", async () => {
  const h = await app();
  assert.equal(h.$("#gq"), null);
  assert.equal(h.$("#gsearch"), null);
  assert.equal(h.$(".topbar input"), null);
  assert.equal(h.$("#view-highlights #hls-q").getAttribute("placeholder"), "Search your highlights…");
});

test('"/" on another page opens Highlights with the cursor in its search box', async () => {
  const h = await app("#/papers");
  slash(h);
  assert.equal(h.win.location.hash, "#/highlights");
  await h.run("route()"); // the hashchange
  await h.settle(5);
  assert.equal(h.lex("currentView"), "highlights");
  assert.equal(focusedId(h), "hls-q");
  // Only once: a later visit to Highlights doesn't grab focus.
  h.$("#hls-q").blur();
  h.document.activeElement = null;
  h.win.location.hash = "#/papers";
  await h.run("route()");
  h.win.location.hash = "#/highlights";
  await h.run("route()");
  await h.settle(5);
  assert.equal(focusedId(h), "");
});

test('"/" on the Highlights page focuses its box without navigating', async () => {
  const h = await app("#/highlights?q=attention");
  slash(h);
  assert.equal(h.win.location.hash, "#/highlights?q=attention");
  assert.equal(focusedId(h), "hls-q");
  assert.equal(h.$("#hls-q").value, "attention");
});

test('"/" typed into a field is just a character', async () => {
  const h = await app("#/papers");
  slash(h, h.$("#papers-q"));
  assert.equal(h.win.location.hash, "#/papers");
});
