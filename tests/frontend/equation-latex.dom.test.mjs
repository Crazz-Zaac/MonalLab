/**
 * Equations as LaTeX (#64), driven through the real index.html.
 *
 * Detection runs on text items recorded with PDF.js 3.11.174 from five real
 * arXiv pages (tests/frontend/fixtures/math-pages.json): "Attention Is All You
 * Need" pp. 4-6 and "Auto-Encoding Variational Bayes" p. 3, both with a
 * Times body and Computer Modern maths, and Perelman's "The entropy formula
 * for the Ricci flow" (math/0211159) p. 5, set entirely in Computer Modern.
 * Prose letters in the fixture are masked to "x"; positions, sizes, fonts,
 * maths and equation numbers are as PDF.js reported them.
 *
 * KaTeX is a recording stand-in: what is checked is what it is asked to
 * render, and with which options.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { load, fakePdf, withRenderedPages } from "./harness.mjs";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/math-pages.json", import.meta.url)));
// Values from the app's vm realm: copy them into this one before deepEqual.
const plain = (v) => JSON.parse(JSON.stringify(v));
const items = (key) => FIXTURE[key].map(([str, x, y, w, h, font]) => ({ str, x, y, w, h, font }));

const PAPER = { paper_id: "vaswani2017", title: "Attention", highlights: [] };
const ATTN = String.raw`\mathrm{Attention}(Q, K, V) = \mathrm{softmax}(\frac{QK^T}{\sqrt{d_k}})V`;

/** A reader with page 2 = Attention p.4 and page 3 = VAE p.3. */
async function reader(paper = PAPER) {
  const pdf = fakePdf({ text: { 2: items("attn-p4"), 3: items("vae-p3") } });
  const h = load({ pdf });
  await h.settle(5);
  h.calls.fetches.length = 0;
  const rendered = [];
  h.ctx.katex = {
    render(latex, target, opts) {
      rendered.push({ latex, opts });
      target.textContent = `[katex:${latex}]`;
    },
  };
  const state = h.lex("state");
  state.paperId = paper.paper_id;
  state.paper = paper;
  state.pdfDoc = h.pdf;
  withRenderedPages(h, 4);
  return { h, rendered, MathDetect: h.lex("MathDetect") };
}

const posts = (h, path) => h.calls.fetches.filter((f) => f.url.endsWith(path));
const dialog = (h) => h.$("#eq-dialog");
const badge = (h) => h.$("#eq-dialog .eq-src");

function pointer(h, page, f) {
  return { clientX: f.x * 600, clientY: (page - 1) * 800 + f.y * 800, button: 0, preventDefault() {} };
}

async function drag(h, page, rect) {
  const overlay = h.$(`.page[data-page="${page}"] .area-capture`);
  assert.ok(overlay, "the capture overlay should be on the page");
  overlay.dispatchEvent({ type: "pointerdown", ...pointer(h, page, rect) });
  const end = { x: rect.x + rect.w, y: rect.y + rect.h };
  for (const fn of h.windowListeners.get("pointermove") || []) fn(pointer(h, page, end));
  for (const fn of h.windowListeners.get("pointerup") || []) fn(pointer(h, page, end));
  await h.settle(10);
}

function type(h, value) {
  const input = h.$("#eq-latex");
  input.value = value;
  input.dispatchEvent({ type: "input" });
}

// --- detection on real pages -------------------------------------------------

test("the numbered equation on a real page is found, with its number", async () => {
  const { MathDetect } = await reader();

  const eqs = MathDetect.detect(items("attn-p4"));

  assert.deepEqual(plain(eqs.map((e) => e.number)), ["1"]);
  assert.match(eqs[0].text, /^Attention\( Q, K, V \) = softmax\(/, "left to right, fraction inline");
  assert.ok(Math.abs(eqs[0].size * 792 - 10) < 0.5, "measured at the maths font size, 10 pt");
});

test("unnumbered displays are found, and paragraph-end maths is not", async () => {
  const { MathDetect } = await reader();

  const eqs = MathDetect.detect(items("attn-p6"));

  // The two positional-encoding lines; not "PE_pos ." ending a paragraph, nor
  // Table 1, whose "O(1)" must not be taken for an equation number.
  assert.equal(eqs.length, 2);
  assert.ok(eqs.every((e) => e.number === "" && /P E/.test(e.text)));
});

test("a line of mostly subscripts is measured by its full-size glyphs", async () => {
  const { MathDetect } = await reader();
  // "where head_i = Attention(QW_i^Q, KW_i^K, VW_i^V)": most maths items on
  // this line are 7 pt scripts; the crop must still be scaled for the 10 pt
  // glyphs (measured by the median it rendered half again too large).
  const eqs = MathDetect.detect(items("attn-p5"));
  const where = eqs.find((e) => /head i = Attention/.test(e.text));
  assert.ok(where, "the line is detected");
  for (const eq of eqs) assert.ok(Math.abs(eq.size * 792 - 10) < 0.6, `${eq.text}: ${eq.size * 792}`);
});

test("a dense page of numbered equations is read in full", async () => {
  const { MathDetect } = await reader();

  const eqs = MathDetect.detect(items("vae-p3"));

  assert.deepEqual(plain(eqs.map((e) => e.number)), ["1", "2", "3", "4", "5", "", "6"]);
  // "which can also be written as:" sits just above (3) and is not swept in.
  const third = eqs[2];
  assert.ok(!/x{5}/.test(third.text), `prose crept into (3): ${third.text}`);
});

test("in a paper set in Computer Modern, CM roman is prose, not maths", async () => {
  const { MathDetect } = await reader();
  const page = items("perelman-p5");

  // Its displays are found, numbered the way the paper numbers them...
  const numbers = plain(MathDetect.detect(page).map((e) => e.number));
  assert.deepEqual(numbers.filter(Boolean), ["1.1", "1.2", "1.3"]);

  // ...and a line of body text, in CMR12 (the family that is maths in a Times
  // paper), is not maths.
  const prose = page.find((it) => /^x{8,}/.test(it.str) && /CMR12$/.test(it.font));
  assert.ok(prose, "the fixture has CM prose");
  const box = { x: prose.x, y: prose.y - prose.h * 0.7, w: prose.w, h: prose.h * 0.8 };

  assert.equal(MathDetect.describe(page, box).maths, false);
});

test("a line of only script-size symbols (footnote marks) is not an equation", async () => {
  const { MathDetect } = await reader();
  const body = (y) => ({ str: "x".repeat(60), x: 0.17, y, w: 0.66, h: 0.0126, font: "Times-Roman" });
  const page = [0.1, 0.115, 0.13, 0.145, 0.16, 0.175].map(body);
  // Author footnote marks under the title: CMSY7, 7 pt, centred.
  for (const x of [0.35, 0.45, 0.55, 0.65]) {
    page.push({ str: "∗", x, y: 0.3, w: 0.008, h: 0.0088, font: "CMSY7" });
  }

  assert.deepEqual(plain(MathDetect.detect(page)), []);
});

test("describe() tells maths from prose and finds the number beside a box", async () => {
  const { MathDetect } = await reader();
  const page = items("attn-p4");
  const [eq] = MathDetect.detect(page);

  // A tight box that leaves the "(1)" at the margin outside.
  const inside = MathDetect.describe(page, eq.rect);
  assert.equal(inside.maths, true);
  assert.equal(inside.number, "1", "found level with the box, to its right");

  const prose = page.find((it) => /^x{6,}/.test(it.str) && it.font.endsWith("NimbusRomNo9L-Regu")
    && !page.some((o) => o !== it && MathDetect.isMathFont(o.font) && Math.abs(o.y - it.y) < 0.02));
  const box = { x: prose.x, y: prose.y - prose.h, w: prose.w, h: prose.h * 1.2 };
  assert.equal(MathDetect.describe(page, box).maths, false);
});

test("maths fonts are recognised by name", async () => {
  const { MathDetect } = await reader();
  for (const f of ["ABCDEF+CMMI10", "CMSY7", "CMEX10", "MSBM10", "LMMathItalic10-Regular",
    "STIXTwoMath-Regular", "CambriaMath", "LatinModernMath-Regular", "XITSMath"]) {
    assert.ok(MathDetect.isMathFont(f), f);
  }
  for (const f of ["NimbusRomNo9L-Regu", "CMR10", "Times-Roman", "LinLibertineT", "Helvetica"]) {
    assert.ok(!MathDetect.isMathFont(f), f);
  }
});

// --- equation mode -----------------------------------------------------------

test("equation mode outlines detected equations; picking one uses the arXiv source", async () => {
  const { h, rendered } = await reader();

  h.$("#eq-mode").click();
  await h.settle(10);
  assert.equal(h.$("#eq-mode").getAttribute("aria-pressed"), "true");
  const picks = h.$$('.page[data-page="2"] .eq-suggest');
  assert.equal(picks.length, 1, "the one display equation on that page");
  assert.equal(h.$$('.page[data-page="3"] .eq-suggest').length, 7);

  h.reply({ json: { source: "arxiv", latex: ATTN, katex: ATTN, number: "1", label: "eq:attn",
    by: "number", score: 1, macros: { "\\R": "\\mathbb{R}" } } });
  picks[0].dispatchEvent({ type: "pointerdown", bubbles: true, button: 0, preventDefault() {} });
  await h.settle(10);

  const [match] = posts(h, "/equations/match");
  assert.equal(match.method, "POST");
  assert.equal(match.body.page, 2);
  assert.equal(match.body.number, "1");
  assert.match(match.body.text, /Attention/);
  assert.equal(posts(h, "/equations/ocr").length, 0, "no OCR when the source has it");

  assert.equal(dialog(h).hidden, false);
  assert.equal(h.$("#eq-dialog .eq-title").textContent, "Equation (1)");
  assert.equal(badge(h).textContent, "from source");
  assert.equal(h.$("#eq-latex").value, ATTN);
  const last = rendered.at(-1);
  assert.equal(last.latex, ATTN);
  assert.equal(last.opts.displayMode, true);
  assert.equal(last.opts.trust, false, "nothing from a paper may run as HTML");
  assert.equal(last.opts.macros["\\R"], "\\mathbb{R}", "author macros are applied");
  assert.equal(h.$$(".area-capture").length, 0, "overlays are gone");
  assert.equal(h.$("#eq-mode").getAttribute("aria-pressed"), "false");
});

test("saving a source equation stores it as an equation highlight", async () => {
  const { h } = await reader();
  h.$("#eq-mode").click();
  await h.settle(10);
  h.reply({ json: { source: "arxiv", latex: ATTN, katex: ATTN, number: "1", macros: {} } });
  h.$('.page[data-page="2"] .eq-suggest')
    .dispatchEvent({ type: "pointerdown", bubbles: true, button: 0, preventDefault() {} });
  await h.settle(10);

  h.reply({ json: { id: "h_0001" } }, { json: PAPER }, { json: [] });
  h.$("#eq-dialog .eq-save").click();
  await h.settle(10);

  const [save] = posts(h, "/highlights");
  assert.equal(save.method, "POST");
  assert.equal(save.body.latex, ATTN);
  assert.equal(save.body.latex_source, "arxiv");
  assert.deepEqual(plain(save.body.tags), ["equation"]);
  assert.equal(save.body.page, 2);
  assert.equal(save.body.rects.length, 1);
  assert.match(save.body.text, /Attention/, "the page text, for search");
  assert.equal(dialog(h).hidden, true);
});

test("off arXiv, a drawn box is recognised from a crop at ~24 px per em", async () => {
  const { h, MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));

  h.$("#eq-mode").click();
  await h.settle(10);
  h.reply(
    { json: { source: "none", reason: "not an arXiv paper" } },
    { json: { available: true, detail: "" } },
    { json: { source: "ocr", latex: "x^{2}", warning: "", seconds: 0.4, cached: false } },
  );
  await drag(h, 2, eq.rect);
  await h.settle(10);

  const [ocr] = posts(h, "/equations/ocr");
  assert.ok(ocr, "fell through to OCR");
  assert.match(ocr.body.image, /^data:image\/png;base64,/);
  assert.equal(ocr.body.page, 2);
  for (const k of ["x", "y", "w", "h"]) assert.ok(Math.abs(ocr.body.bbox[k] - eq.rect[k]) < 0.01, k);
  // 10 pt maths at 24 px per em: the page is rendered at scale 2.4.
  const render = h.pdf.rendered.at(-1);
  assert.ok(Math.abs(render.scale - 2.4) < 0.15, `rendered at scale ${render.scale}`);

  assert.equal(badge(h).textContent, "recognised");
  assert.equal(h.$("#eq-latex").value, "x^{2}");

  // Correcting it makes it the user's own.
  type(h, "x^{3}");
  assert.equal(badge(h).textContent, "typed");
  h.reply({ json: { id: "h_0001" } }, { json: PAPER }, { json: [] });
  h.$("#eq-dialog .eq-save").click();
  await h.settle(10);
  assert.equal(posts(h, "/highlights")[0].body.latex_source, "manual");
  assert.equal(posts(h, "/highlights")[0].body.latex, "x^{3}");
});

test("without the OCR extra, the dialog says how to get it and takes typed LaTeX", async () => {
  const { h, MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));

  h.$("#eq-mode").click();
  await h.settle(10);
  h.reply(
    { json: { source: "none", reason: "not an arXiv paper" } },
    { json: { available: false, detail: 'Install it with `pip install "monallab[math]"`.' } },
  );
  await drag(h, 2, eq.rect);
  await h.settle(10);

  assert.equal(posts(h, "/equations/ocr").length, 0);
  assert.match(h.$("#eq-dialog .eq-detail").textContent, /monallab\[math\]/);
  assert.equal(h.$("#eq-latex").disabled, false);
  assert.equal(h.$("#eq-dialog .eq-save").disabled, true, "nothing to save yet");
  type(h, "E = mc^2");
  assert.equal(h.$("#eq-dialog .eq-save").disabled, false);
  assert.equal(badge(h).textContent, "typed");
});

test("Escape closes the dialog; a click without a drag cancels equation mode", async () => {
  const { h } = await reader();

  h.$("#eq-mode").click();
  await h.settle(10);
  const overlay = h.$('.page[data-page="1"] .area-capture');
  overlay.dispatchEvent({ type: "pointerdown", ...pointer(h, 1, { x: 0.5, y: 0.5 }) });
  for (const fn of h.windowListeners.get("pointerup") || []) fn(pointer(h, 1, { x: 0.5, y: 0.5 }));
  await h.settle(10);
  assert.equal(h.$$(".area-capture").length, 0);
  assert.equal(h.calls.fetches.length, 0, "nothing was asked for");

  h.lex("openEquationDialog")({ page: 2, rect: { x: 0, y: 0, w: 1, h: 1 }, paperId: "p" });
  assert.equal(dialog(h).hidden, false);
  h.document.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(dialog(h).hidden, true);
});

// --- highlight cards ---------------------------------------------------------

test("a highlight with LaTeX shows it rendered, labelled, and copyable", async () => {
  const paper = { ...PAPER, highlights: [
    { id: "h1", page: 2, text: "Attention(Q,K,V)", latex: ATTN, latex_source: "arxiv",
      rects: [{ x: 0.3, y: 0.58, w: 0.3, h: 0.04 }], tags: ["equation"] },
  ] };
  const { h, rendered } = await reader(paper);
  h.reply({ json: { macros: { "\\dmodel": "d_{\\text{model}}" } } });

  h.lex("renderHighlights")();
  await h.settle(10);

  const card = h.$('#highlights .hl[data-hid="h1"]');
  assert.equal(card.querySelector(".eq-src").textContent, "from source");
  assert.ok(rendered.some((r) => r.latex === ATTN && r.opts.macros["\\dmodel"]),
    "re-rendered with the paper's macros once they arrive");
  card.querySelectorAll(".hl-eq-btn")[0].click();
  await h.settle(5);
  assert.deepEqual(plain(h.calls.clipboard), [ATTN]);

  // "edit" opens it for correction, still with the paper's macros.
  card.querySelectorAll(".hl-eq-btn")[1].click();
  await h.settle(10);
  assert.equal(h.$("#eq-latex").value, ATTN);
  assert.equal(h.$("#eq-dialog .eq-save").textContent, "Save to highlight");
  assert.ok(rendered.at(-1).opts.macros["\\dmodel"], "the dialog preview has the macros too");
});

test("'∑ LaTeX' appears on highlights over maths only, and fills in that highlight", async () => {
  const { MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));
  const paper = { ...PAPER, highlights: [
    { id: "h2", page: 2, text: "Attention ( Q, K, V )", rects: [eq.rect] },
    { id: "h3", page: 2, text: "prose", rects: [{ x: 0.17, y: 0.095, w: 0.2, h: 0.012 }] },
  ] };
  const { h } = await reader(paper);

  h.lex("renderHighlights")();
  await h.settle(20);

  const btn = (hid) => [...h.$(`#highlights .hl[data-hid="${hid}"]`).querySelectorAll(".hl-eq-btn")];
  assert.equal(btn("h2").length, 1);
  assert.equal(btn("h3").length, 0, "no maths under a prose highlight");

  h.reply({ json: { source: "arxiv", latex: ATTN, katex: ATTN, number: "1", macros: {} } });
  btn("h2")[0].click();
  await h.settle(10);
  assert.equal(h.$("#eq-dialog .eq-save").textContent, "Save to highlight");

  h.reply({ json: { id: "h2", latex: ATTN, latex_source: "arxiv" } }, { json: paper }, { json: [] });
  h.$("#eq-dialog .eq-save").click();
  await h.settle(10);
  const patch = h.calls.fetches.find((f) => f.method === "PATCH");
  assert.match(patch.url, /\/highlights\/h2$/);
  assert.deepEqual(plain(patch.body), { latex: ATTN, latex_source: "arxiv" });
});
