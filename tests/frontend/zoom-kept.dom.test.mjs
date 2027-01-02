/** The reader's zoom is kept: Width, Page or your own, across papers and reloads. */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

test("a zoom of your own is saved, and a reload opens at it, not at Width", async () => {
  const h = load();
  await h.settle(5);
  assert.equal(h.lex("state").fitMode, "width", "Width to begin with");
  h.lex("applyScale")(1.8);
  assert.deepEqual(JSON.parse(h.ctx.localStorage.getItem("monal-zoom")), { mode: "manual", scale: 1.8 });

  // A reload: the state starts at Width, then the saved zoom is read.
  const st = h.lex("state");
  st.fitMode = "width";
  st.scale = 1;
  h.lex("restoreZoom")();
  assert.equal(st.fitMode, null);
  assert.equal(st.scale, 1.8);
});

test("Page and Width are kept as modes; a bad saved value is ignored", async () => {
  const h = load();
  await h.settle(5);
  h.lex("fitToPage")();
  assert.deepEqual(JSON.parse(h.ctx.localStorage.getItem("monal-zoom")), { mode: "page" });
  const st = h.lex("state");
  st.fitMode = "width";
  h.lex("restoreZoom")();
  assert.equal(st.fitMode, "page");
  h.ctx.localStorage.setItem("monal-zoom", "{nope");
  st.fitMode = "width";
  h.lex("restoreZoom")();
  assert.equal(st.fitMode, "width");
});
