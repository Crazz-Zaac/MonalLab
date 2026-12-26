/**
 * Two fixes from using the annotated PDF export (#124):
 *  - a note being written stays open when the panel re-renders after its
 *    autosave (it used to close a moment after you stopped typing);
 *  - a highlight saved without a position is found by its text on the page,
 *    tolerant of spaces, line-end hyphens and ligatures.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });

async function reader() {
  const h = load();
  await h.settle(5);
  const state = h.lex("state");
  state.paperId = "p1";
  const r = [{ x: 0.1, y: 0.2, w: 0.5, h: 0.02 }];
  state.paper = { paper_id: "p1", title: "P", highlights: [
    { id: "a", page: 1, rects: r, text: "first highlight", note: "", color: "yellow", tags: [] },
    { id: "b", page: 2, rects: r, text: "second highlight", note: "", color: "green", tags: [] },
  ] };
  const patched = [];
  h.ctx.fetch = (url, opts = {}) => {
    if (opts.method === "PATCH") {
      const body = JSON.parse(opts.body);
      patched.push(body);
      return ok({ id: url.split("/").pop(), note: body.note ?? "", tags: body.tags ?? [], latex: "", latex_source: "" });
    }
    // The refresh after a save: the paper as the server now has it.
    if (url === "/api/papers/p1") {
      return ok({ ...state.paper, highlights: state.paper.highlights.map((x) => ({ ...x,
        note: x.id === "a" ? (patched.filter((p) => p.note !== undefined).pop() || {}).note ?? "" : x.note })) });
    }
    return ok([]);
  };
  h.lex("renderHighlights")();
  return { h, state, patched };
}

test("a note being written stays open, focused and as typed, when the panel re-renders", async () => {
  const { h, patched } = await reader();
  h.lex("openNoteEditorFor")("a");
  const ta = () => h.$('#highlights .hl[data-hid="a"] .hl-edit textarea');
  assert.equal(Boolean(ta()), true);
  ta().value = "Why hyperbolic";
  ta().dispatchEvent({ type: "input" });
  await new Promise((r) => setTimeout(r, 700)); // the autosave's debounce
  await h.settle(10);
  assert.deepEqual(patched, [{ note: "Why hyperbolic" }]);
  // The save refreshed the panel: the editor is back, with the note, focused.
  assert.equal(Boolean(ta()), true);
  assert.equal(ta().value, "Why hyperbolic");
  assert.equal(h.document.activeElement === ta(), true);
  // Typed while the save was out: kept, and saved too.
  ta().value = "Why hyperbolic? Because trees.";
  h.lex("renderHighlights")();
  assert.equal(ta().value, "Why hyperbolic? Because trees.");
  await new Promise((r) => setTimeout(r, 700));
  await h.settle(10);
  assert.equal(patched.at(-1).note, "Why hyperbolic? Because trees.");
  // Other cards stay closed.
  assert.equal(Boolean(h.$('#highlights .hl[data-hid="b"] .hl-edit')), false);
});

test("a highlight's text is found on the page despite spacing, hyphens and ligatures", async () => {
  const { h } = await reader();
  const find = h.lex("findHighlightText");
  const index = { text: "Intro. Motivated by these re- sults, we examine if graph neural net works can be ﬁtted. End." };
  const at = find(index, "Motivated by these results, we examine if graph neural networks can be fitted");
  assert.equal(index.text.slice(at.start, at.end), "Motivated by these re- sults, we examine if graph neural net works can be ﬁtted");
  assert.equal(find(index, "not on this page at all, anywhere"), null);
  assert.equal(find(index, "graph"), null); // too short to be sure
  // A long one whose middle differs (maths) is found by its first and last words.
  const long = { text: "A. " + "alpha beta gamma delta epsilon zeta eta theta " + "x²+y²=z² " + "iota kappa lambda mu nu xi omicron pi rho sigma. B." };
  const at2 = find(long, "alpha beta gamma delta epsilon zeta eta theta x2 + y2 = z2 iota kappa lambda mu nu xi omicron pi rho sigma");
  assert.equal(long.text.slice(at2.start, at2.end).startsWith("alpha beta"), true);
  assert.equal(long.text.slice(at2.start, at2.end).endsWith("rho sigma"), true);
});
