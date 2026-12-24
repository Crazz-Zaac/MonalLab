/**
 * Equations as LaTeX (#64), driven through the real index.html.
 *
 * Detection runs on text items recorded with PDF.js 3.11.174 from ten real
 * arXiv pages (tests/frontend/fixtures/math-pages.json), each kept because a
 * rule below was wrong on it: "Attention Is All You Need" pp. 4-6, VAE p. 3,
 * DDPM p. 3 and GCN p. 7 (Times body, Computer Modern maths); Perelman's
 * math/0211159 p. 5 and U-Net p. 4 (all Computer Modern); BatchNorm p. 1 and
 * MAML p. 3 (two columns).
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

test("the equation button toggles: a second press (or \"e\") turns the mode off", async () => {
  const { h } = await reader();
  const pressed = () => h.$("#eq-mode").getAttribute("aria-pressed");

  h.$("#eq-mode").click();
  await h.settle(10);
  assert.equal(pressed(), "true");
  assert.ok(h.$$(".area-capture").length > 0);

  h.$("#eq-mode").click();
  await h.settle(10);
  assert.equal(pressed(), "false", "a second press turns it off");
  assert.equal(h.$$(".area-capture").length, 0, "and removes every overlay");
  assert.equal(h.calls.fetches.length, 0, "nothing was asked for");

  h.$("#eq-mode").click();
  await h.settle(10);
  assert.equal(pressed(), "true", "and it can be turned on again");
});

test("equation mode survives a page re-render (zoom, scroll) and ends with the paper", async () => {
  const { h } = await reader();
  h.$("#eq-mode").click();
  await h.settle(10);

  // A zoom or a scroll frees the page DOM and draws it again.
  const p1 = h.lex("state").pages[0];
  p1.div.innerHTML = "";
  p1.div.appendChild(p1.hlLayer);
  h.lex("activeCapture").addPage(p1);
  await h.settle(10);
  assert.ok(h.$('.page[data-page="1"] .area-capture'), "the redrawn page is covered again");
  assert.equal(h.$("#eq-mode").getAttribute("aria-pressed"), "true");

  // Opening another paper cancels it instead of leaving it pressed.
  h.lex("resetEquations")();
  await h.settle(10);
  assert.equal(h.$("#eq-mode").getAttribute("aria-pressed"), "false");
  assert.equal(h.$$(".area-capture").length, 0);
  assert.equal(h.lex("activeCapture"), null);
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


// --- regressions found by checking detection against the LaTeX source of 15
// papers (every number the detector reports there now exists in the source,
// on the same page) -------------------------------------------------------------

test("tall align rows: one equation per number, prose above left out", async () => {
  const { MathDetect } = await reader();

  const eqs = MathDetect.detect(items("ddpm-p3"));

  // (8)'s band reached up into ", we can write:" (prose full of inline maths)
  // and was dropped; (9) and (10) shared a band; and "(9)" sat on a line of
  // its own below its row.
  assert.deepEqual(plain(eqs.map((e) => e.number)), ["5", "6", "7", "8", "9", "10"]);
  assert.match(eqs.find((e) => e.number === "9").text, /^L t − 1 − C = E/);
  assert.match(eqs.find((e) => e.number === "8").text, /^L t − 1 = E/);
});

test("a results table is not equations, and '(185s)' is not a number", async () => {
  const { MathDetect } = await reader();

  // GCN's Table 2: numbers in maths mode, and a timing "(185s)" in a cell.
  assert.deepEqual(plain(MathDetect.detect(items("gcn-p7"))), []);
});

test("in two columns, each column is read on its own", async () => {
  const { MathDetect } = await reader();

  const bn = MathDetect.detect(items("bn-p1"));
  // An equation in each column shared a baseline and came back as one.
  assert.ok(bn.length >= 4);
  for (const e of bn) {
    assert.ok(e.rect.x + e.rect.w < 0.5 || e.rect.x > 0.5, `spans both columns: ${e.text}`);
  }

  // A left-column equation number sits left of the page's middle.
  const maml = MathDetect.detect(items("maml-p3"));
  const one = maml.find((e) => e.number === "1"), two = maml.find((e) => e.number === "2");
  assert.ok(one && one.rect.x < 0.5, "(1), in the left column");
  assert.ok(two && two.rect.x > 0.5, "(2), in the right column");
});

test("the limits under a sum stay in the equation's crop", async () => {
  const { MathDetect } = await reader();
  const page = items("maml-p3");
  const two = MathDetect.detect(page).find((e) => e.number === "2");

  // "x(j), y(j) ~ T_i" is set in script size an em below the line; it was cut
  // out of the crop, and OCR then read a different sum.
  const limit = page.find((it) => it.str.includes("∼") && it.h < 0.011 && it.x > 0.5 && it.y > two.rect.y - 0.05);
  assert.ok(limit, "the fixture has the limit");
  assert.ok(limit.y <= two.rect.y + two.rect.h && limit.y >= two.rect.y, "inside the crop");
});

test("a Computer Modern display line is not mistaken for prose", async () => {
  const { MathDetect } = await reader();

  // "E = sum w(x) log(p(x))": brackets, digits and "log" are in the body font
  // in a CM paper; counted as prose, they got the whole line dropped.
  assert.deepEqual(plain(MathDetect.detect(items("unet-p4")).map((e) => e.number)), ["1"]);
});

test("numbers: appendix and subequation forms count, cell values do not", async () => {
  const { MathDetect } = await reader();
  const line = (num) => [
    { str: "a", x: 0.4, y: 0.5, w: 0.01, h: 0.0126, font: "CMMI10" },
    { str: "=", x: 0.42, y: 0.5, w: 0.01, h: 0.0126, font: "CMR10" },
    { str: "b + c", x: 0.44, y: 0.5, w: 0.05, h: 0.0126, font: "CMMI10" },
    { str: num, x: 0.8, y: 0.5, w: 0.03, h: 0.0126, font: "Times-Roman" },
  ];
  const prose = [0.1, 0.12, 0.14, 0.16].map((y) => (
    { str: "x".repeat(70), x: 0.17, y, w: 0.66, h: 0.0126, font: "Times-Roman" }));
  const num = (s) => (MathDetect.detect(prose.concat(line(s)))[0] || {}).number;

  assert.equal(num("(A.1)"), "A.1");
  assert.equal(num("(B2)"), "B2");
  assert.equal(num("(12b)"), "12b");
  assert.equal(num("(3.2.1)"), "3.2.1");
  assert.ok(!num("(185s)"), "a timing in a table cell gives no number");
});

test("a table row of maths cells, set apart by wide gaps, is not an equation", async () => {
  const { MathDetect } = await reader();
  const prose = [0.1, 0.12, 0.14, 0.16].map((y) => (
    { str: "x".repeat(70), x: 0.17, y, w: 0.66, h: 0.0126, font: "Times-Roman" }));
  const cell = (x, str) => ({ str, x, y: 0.5, w: 0.05, h: 0.0126, font: "CMMI10" });
  const row = [cell(0.3, "r = 1"), cell(0.42, "r = 2"), cell(0.54, "r = 4"), cell(0.66, "r = 8")];

  assert.deepEqual(plain(MathDetect.detect(prose.concat(row))), []);
  // The same symbols set close together, as an equation would be, are one.
  const eq = [cell(0.3, "r = 1"), cell(0.36, "+ q"), cell(0.42, "= 2")];
  assert.equal(MathDetect.detect(prose.concat(eq)).length, 1);
});

// --- an adjustable box, the crop it read, a margin, and no equation number -------------

const OCR_OK = (latex) => ({ json: { source: "ocr", latex, warning: "", seconds: 0.3, cached: false } });

/** Draw a box off arXiv and let OCR read it; returns the box on the page. */
async function readBox(h, rect, latex = "x^{2}") {
  h.$("#eq-mode").click();
  await h.settle(10);
  h.reply({ json: { source: "none", reason: "not an arXiv paper" } }, { json: { available: true, detail: "" } },
    OCR_OK(latex));
  await drag(h, 2, rect);
  await h.settle(10);
  return h.$('.page[data-page="2"] .eq-adjust');
}

test("adjustRect moves and resizes a box, keeping it on the page and not too small", async () => {
  const { h } = await reader();
  const adjust = (r, m, dx, dy) => ({ ...h.run("adjustRect")(r, m, dx, dy) });
  const r = { x: 0.2, y: 0.3, w: 0.4, h: 0.1 };
  assert.deepEqual(adjust(r, "move", 0.05, -0.02), { x: 0.25, y: 0.28, w: 0.4, h: 0.1 });
  assert.deepEqual(adjust(r, "move", 0.9, 0), { x: 0.6, y: 0.3, w: 0.4, h: 0.1 }, "stops at the page edge");
  assert.deepEqual(adjust(r, "e", 0.1, 0), { x: 0.2, y: 0.3, w: 0.5, h: 0.1 });
  assert.deepEqual(adjust(r, "nw", -0.05, -0.05), { x: 0.15, y: 0.25, w: 0.45, h: 0.15 });
  assert.deepEqual(adjust(r, "s", 0, -0.5), { x: 0.2, y: 0.3, w: 0.4, h: 0.01 }, "never thinner than 1%");
});

test("the crop stops short of an equation number at its right edge", async () => {
  const { h, MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));
  const numbered = items("attn-p4").find((it) => /^\(\d+\)$/.test(it.str.trim()));
  assert.ok(numbered, "the fixture page has a numbered equation");
  const wide = { x: eq.rect.x, y: eq.rect.y, w: numbered.x + numbered.w + 0.01 - eq.rect.x, h: eq.rect.h };
  const info = MathDetect.describe(items("attn-p4"), wide);
  assert.ok(info.numberX > wide.x + wide.w / 2, "the number inside the box is located");
  const crop = h.run("ocrRect")(wide, info);
  assert.ok(crop.x + crop.w < numbered.x, "and left out of what is read");
  assert.equal(h.run("ocrRect")(eq.rect, MathDetect.describe(items("attn-p4"), eq.rect)), eq.rect,
    "a box without the number is read as it is");
});

test("the crop has a white margin of half an em, added as paper", async () => {
  const { h, MathDetect } = await reader();
  h.run(`window.__canvases = []; const _ce = document.createElement.bind(document);
    document.createElement = (t) => { const e = _ce(t); if (t === "canvas") window.__canvases.push(e); return e; };`);
  const [eq] = MathDetect.detect(items("attn-p4"));
  await readBox(h, eq.rect);
  const crop = h.run("window.__canvases").find((c) => c.draws.some((d) => d.op === "drawImage"));
  const draw = crop.draws.find((d) => d.op === "drawImage");
  const [, , sw, sh, dx, dy, dw, dh] = draw.args;
  assert.equal(dx, 12, "24 px per em: a 12 px margin");
  assert.equal(dy, 12);
  assert.deepEqual([dw, dh], [sw, sh], "the page is not stretched");
  const fill = crop.draws.find((d) => d.op === "fillRect").args;
  assert.deepEqual(fill.slice(0, 2), [0, 0], "the whole canvas, margin included, starts white");
});

test("the dialog shows what was read, and the box stays on the page to adjust", async () => {
  const { h, MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));
  const box = await readBox(h, eq.rect);

  assert.ok(box, "the box is on the page");
  assert.equal(h.$$('.page[data-page="2"] .eq-adjust .eq-handle').length, 8);
  assert.equal(h.$("#eq-dialog .eq-seen").hidden, false);
  assert.match(h.$("#eq-dialog .eq-crop").src, /^data:image\/png;base64,/);
  assert.equal(h.$("#eq-dialog .eq-seen-cap").textContent, "What was read");
  assert.equal(h.$("#eq-dialog .eq-reread").hidden, false);

  // Closing the dialog takes the box away.
  h.$("#eq-dialog .eq-close").click();
  assert.equal(h.$('.page[data-page="2"] .eq-adjust'), null);
});

test("moving the box reads it again, with the new box, without taking focus", async () => {
  const { h, MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));
  const box = await readBox(h, eq.rect);
  assert.equal(h.$("#eq-latex").value, "x^{2}");

  h.reply(OCR_OK("x^{2}+y"));
  box.focus(); // nudging it by keyboard
  box.dispatchEvent({ type: "keydown", key: "ArrowRight", shiftKey: true, preventDefault() {}, stopPropagation() {} });
  box.dispatchEvent({ type: "keydown", key: "ArrowRight", shiftKey: true, preventDefault() {}, stopPropagation() {} });
  await h.settle(500); // one read, after the pause

  const reads = posts(h, "/equations/ocr");
  assert.equal(reads.length, 2, "read once more, not once per key");
  assert.ok(Math.abs(reads[1].body.bbox.w - (eq.rect.w + 0.004)) < 1e-4, "the wider box");
  assert.equal(h.$("#eq-latex").value, "x^{2}+y");
  assert.equal(h.document.activeElement && h.document.activeElement.className, "eq-adjust", "focus stays on the box");
});

test("dragging a handle changes the box, and the saved highlight uses it", async () => {
  const { h, MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));
  const box = await readBox(h, eq.rect);
  const handle = h.$('.page[data-page="2"] .eq-handle[data-h="w"]');

  h.reply(OCR_OK("y"));
  const at = (dx) => ({ clientX: eq.rect.x * 600 + dx, clientY: 800 + eq.rect.y * 800, button: 0, pointerId: 1,
    target: handle, preventDefault() {}, stopPropagation() {} });
  box.dispatchEvent({ type: "pointerdown", ...at(0) });
  box.dispatchEvent({ type: "pointermove", ...at(-30) });
  box.dispatchEvent({ type: "pointerup", ...at(-30) });
  await h.settle(500);

  const moved = { ...h.run("eqView.dialog.ctx.rect") };
  assert.ok(Math.abs(moved.x - (eq.rect.x - 0.05)) < 1e-3, "the left edge moved 30 px (5% of 600)");
  assert.ok(Math.abs(moved.w - (eq.rect.w + 0.05)) < 1e-3);
  assert.equal(posts(h, "/equations/ocr").length, 2);

  h.reply({ json: { id: "h_0001" } }, { json: PAPER }, { json: [] });
  h.$("#eq-dialog .eq-save").click();
  await h.settle(10);
  assert.deepEqual({ ...posts(h, "/highlights")[0].body.rects[0] }, moved);
});

test("after you edit the LaTeX, a moved box asks before replacing it", async () => {
  const { h, MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));
  const box = await readBox(h, eq.rect);
  type(h, "x^{3}");

  box.dispatchEvent({ type: "keydown", key: "ArrowDown", preventDefault() {}, stopPropagation() {} });
  await h.settle(500);
  assert.equal(posts(h, "/equations/ocr").length, 1, "not read again by itself");
  assert.match(h.$("#eq-dialog .eq-detail").textContent, /Read again to replace your edits/);
  assert.equal(h.$("#eq-latex").value, "x^{3}");

  h.reply(OCR_OK("x^{4}"));
  h.$("#eq-dialog .eq-reread").click();
  await h.settle(10);
  assert.equal(posts(h, "/equations/ocr").length, 2);
  assert.equal(h.$("#eq-latex").value, "x^{4}");
});

test("an equation from the arXiv source has no box to adjust", async () => {
  const { h, MathDetect } = await reader();
  const [eq] = MathDetect.detect(items("attn-p4"));
  h.$("#eq-mode").click();
  await h.settle(10);
  h.reply({ json: { source: "arxiv", latex: ATTN, number: "1", macros: {} } });
  await drag(h, 2, eq.rect);
  await h.settle(10);
  assert.equal(h.$('.page[data-page="2"] .eq-adjust'), null);
  assert.equal(h.$("#eq-dialog .eq-seen").hidden, true);
  assert.equal(h.$("#eq-dialog .eq-reread").hidden, true);
});
