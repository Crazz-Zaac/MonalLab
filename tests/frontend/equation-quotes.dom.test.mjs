/**
 * Equations in quotes and lists. A PDF's text layer loses an equation's
 * structure ("F1 = 2 TP + FP + FN ," for a fraction) and maps some brackets to
 * control characters that draw as boxes. An equation highlight with LaTeX is
 * therefore shown and quoted as its LaTeX, and control characters are dropped
 * from every highlight's text.
 *
 * Assertions compare strings and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPER = { paper_id: "anon2026structured", title: "Structured Extraction", authors: ["R. BK"], year: 2026,
  has_pdf: true, tier: "private", n_highlights: 2, status: "" };
// As in the real thesis: the fraction is gone from the text layer.
const EQ = { id: "h_0001", paper_id: PAPER.paper_id, page: 29, color: "yellow", tags: [], note: "",
  text: "F1 = 2 TP + FP + FN ,", latex: "\\mathrm{F1}={\\frac{2\\mathrm{TP}}{2\\mathrm{TP}+\\mathrm{FP}+\\mathrm{FN}}},",
  latex_source: "ocr", created_at: "2026-12-20" };
// The brackets came through as U+0002 and U+0003.
const BOXES = { id: "h_0002", paper_id: PAPER.paper_id, page: 30, color: "yellow", tags: [], note: "",
  text: "y = 1 \u0002 AC(r, g) ≥ τ \u0003 ,", created_at: "2026-12-21" };

async function app() {
  const h = load();
  await h.settle(5);
  const lib = h.lex("lib");
  lib.papers = [{ ...PAPER }];
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  return h;
}
const call = (h, fn, x) => h.run(`${fn}(${JSON.stringify(x)})`);

test("an equation is quoted as its LaTeX, not its text layer", async () => {
  const h = await app();
  const tex = EQ.latex;
  assert.equal(call(h, "hlQuoteText", EQ), `$${tex}$`);
  assert.equal(call(h, "latexCitation", EQ), `\\(${tex}\\) \\cite[p.~29]{anon2026structured}`,
    "in LaTeX, as maths and unescaped");
  assert.match(call(h, "quoteFor", EQ), new RegExp(`^> \\$${tex.replace(/[\\{}^$+]/g, "\\$&")}\\$\\n> — `));
  assert.match(call(h, "citedQuote", EQ), /\[@anon2026structured\]\n$/);
  assert.equal(call(h, "citedQuote", EQ).includes("2 TP + FP + FN"), false);
});

test("control characters from the PDF are dropped from quotes and lists", async () => {
  const h = await app();
  assert.equal(call(h, "hlQuoteText", BOXES), "y = 1 AC(r, g) ≥ τ ,");
  assert.equal(call(h, "hlShownText", BOXES), "y = 1 AC(r, g) ≥ τ ,");
  assert.equal(/[\u0000-\u001F]/.test(call(h, "latexCitation", BOXES)), false);
});

test("a card shows the equation rendered, with its LaTeX in the tooltip", async () => {
  const h = await app();
  const card = h.run(`highlightCard(${JSON.stringify(EQ)}, { compact: true })`);
  const shown = card.querySelector(".hlc-text");
  assert.equal(shown.classList.contains("hlc-eq"), true);
  assert.equal(shown.getAttribute("title"), EQ.latex);
  // Without KaTeX (as here) it falls back to the LaTeX source, never the text layer.
  assert.equal(shown.textContent, EQ.latex);
  assert.equal(card.textContent.includes("2 TP + FP + FN"), false);
  const plain = h.run(`highlightCard(${JSON.stringify(BOXES)}, { compact: true })`);
  assert.equal(plain.querySelector(".hlc-text").textContent, "y = 1 AC(r, g) ≥ τ ,");
});
