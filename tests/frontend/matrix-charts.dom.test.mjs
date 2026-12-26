/**
 * Matrix charts (#107): numbers and estimates read from cells, bar/dot,
 * scatter and forest plots, inverse-variance and DerSimonian–Laird pooling
 * (checked against an independent implementation), SVG/PNG/CSV export.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

test("a cell is a number only when it is one number", async () => {
  const h = load();
  await h.settle(5);
  const n = h.lex("parseNumber");
  assert.equal(n("0.82"), 0.82);
  assert.equal(n("82%"), 82);
  assert.equal(n("n = 1,204"), 1204);
  assert.equal(n("\u22120.3"), -0.3);
  assert.equal(n("ResNet-50"), null);
  assert.equal(n("ImageNet; CIFAR"), null);
  assert.equal(n(""), null);
});

test("an estimate with a CI is read the ways papers write it", async () => {
  const h = load();
  await h.settle(5);
  const e = (s) => { const v = h.lex("parseEstimate")(s); return v && [v.est, v.lo, v.hi].map((x) => Math.round(x * 1000) / 1000); };
  assert.deepEqual(e("0.45 [0.30, 0.60]"), [0.45, 0.3, 0.6]);
  assert.deepEqual(e("0.45 (0.30–0.60)"), [0.45, 0.3, 0.6]);
  assert.deepEqual(e("0.45 (95% CI 0.30 to 0.60)"), [0.45, 0.3, 0.6]);
  assert.deepEqual(e("OR 1.8, 95% CI: 1.2-2.7"), [1.8, 1.2, 2.7]);
  assert.deepEqual(e("\u22120.2 [\u22120.5, 0.1]"), [-0.2, -0.5, 0.1]);
  assert.deepEqual(e("0.45 ± 0.05"), [0.45, 0.352, 0.548]);
  assert.equal(e("0.9 [0.3, 0.6]"), null); // the estimate outside its own CI
  assert.equal(e("0.45"), null);
});

test("pooling matches an independent implementation (fixed, DerSimonian–Laird, log scale)", async () => {
  const h = load();
  await h.settle(5);
  const pool = h.lex("poolEstimates");
  const se = (est, s) => ({ est, lo: est - 1.959964 * s, hi: est + 1.959964 * s, se: s });
  const items = [se(0.2, 0.1), se(0.5, 0.15), se(0.1, 0.12), se(0.8, 0.2)];
  const fe = pool(items, { model: "fixed" });
  near(fe.est, 0.2895348837209303); near(fe.lo, 0.1627258716215879); near(fe.hi, 0.41634389582027265);
  near(fe.Q, 11.77939276485788); near(fe.I2, 0.7453179412651841); near(fe.tau2, 0);
  const re = pool(items, { model: "random" });
  near(re.tau2, 0.05290190735694823); near(re.est, 0.3633963960539465);
  near(re.lo, 0.0985907797084189); near(re.hi, 0.6282020123994742);
  near(re.weights.reduce((a, b) => a + b, 0), 1);
  const or = pool([{ est: 1.5, lo: 1.1, hi: 2.0 }, { est: 2.0, lo: 1.2, hi: 3.3 }, { est: 1.2, lo: 0.8, hi: 1.8 }],
    { model: "fixed", log: true });
  near(or.est, 1.483604152179465); near(or.lo, 1.1938717423928928); near(or.hi, 1.8436497005553483);
  assert.equal(pool([items[0]]), null); // one study is nothing to pool
});

const MATRIX = {
  columns: [
    { id: "acc", name: "Accuracy", tag: null },
    { id: "n", name: "Sample size", tag: null },
    { id: "eff", name: "Effect (SMD)", tag: null },
    { id: "ds", name: "Dataset", tag: null },
  ],
  rows: [
    ["vaswani", "Vaswani", 2017, { acc: "91.2%", n: "1,200", eff: "0.20 [0.00, 0.40]", ds: "WMT" }],
    ["he", "He", 2016, { acc: "87.5%", n: "800", eff: "0.50 (0.21–0.79)", ds: "ImageNet" }],
    ["kipf", "Kipf", 2017, { acc: "", n: "n/a", eff: "0.10 ± 0.12", ds: "Cora" }],
    ["liu <b>", "Liu & Nickel", 2019, { acc: "75%", n: "300", eff: "not reported", ds: "" }],
  ].map(([id, who, year, vals]) => ({ paper_id: id, title: `${who} paper`, authors: [`A. ${who}`], year, tier: "open_access",
    cells: Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, { value: v, source: v ? "manual" : "", derived: "", highlights: [] }])) })),
};

async function matrix() {
  const h = load();
  await h.settle(5);
  h.ctx.fetch = (url) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(url === "/api/matrix" ? MATRIX : []) });
  const mx = h.lex("mxView");
  mx.data = JSON.parse(JSON.stringify(MATRIX));
  h.lex("currentView"); // exists
  return { h, mx };
}

const svgOf = (h) => decodeURIComponent(h.$("#mx-chart .mx-chart-img").getAttribute("src").split(",").slice(1).join(","));

test("a bar chart of a numeric column, with the papers left out said", async () => {
  const { h } = await matrix();
  h.lex("openMatrixChart")(MATRIX.columns[0]);
  assert.equal(h.$("#mx-chart").hidden, false);
  const svg = svgOf(h);
  assert.equal(svg.startsWith("<svg"), true);
  assert.equal(svg.includes(">Vaswani 2017<"), true);
  assert.equal(svg.includes(">91.2%<"), true);
  assert.equal((svg.match(/<rect x=/g) || []).length, 3); // three bars
  assert.equal(h.$("#mx-chart .mx-chart-note").textContent, "Left out: 1 empty.");
  // Labels are escaped: "Liu & Nickel" can't break the SVG.
  assert.equal(svg.includes("Nickel 2019"), true);
  assert.equal(svg.includes("& "), false);
});

test("an estimates column opens as a forest plot; pooling adds the diamond and I²", async () => {
  const { h, mx } = await matrix();
  h.lex("openMatrixChart")(MATRIX.columns[2]);
  assert.equal(mx.chart.kind, "forest");
  let svg = svgOf(h);
  assert.equal(svg.includes(">0.2 [0, 0.4]<"), true);
  assert.equal(svg.includes("<polygon"), false);
  assert.equal(h.$("#mx-chart .mx-chart-note").textContent,
    "Left out: 1 not an estimate with a CI (Nickel 2019).");
  mx.chart.pooled = "random";
  h.lex("renderMatrixChart")();
  svg = svgOf(h);
  assert.equal(svg.includes("<polygon"), true);
  assert.equal(svg.includes("Random effects (pooled)"), true);
  assert.equal(svg.includes(">Exploratory: DerSimonian–Laird random effects pooling of the values in this table, not a systematic review.<"), true);
  assert.equal(/>k = 3, I² = \d+%, τ² = [^<]+\.</.test(svg), true);
});

test("a scatter of two columns uses the papers that have both", async () => {
  const { h, mx } = await matrix();
  h.lex("openMatrixChart")(MATRIX.columns[0]);
  mx.chart.kind = "scatter";
  mx.chart.against = "n";
  h.lex("renderMatrixChart")();
  const svg = svgOf(h);
  assert.equal((svg.match(/<circle /g) || []).length, 3);
  assert.equal(svg.includes(">Accuracy against Sample size<"), true);
  assert.equal(h.$("#mx-chart .mx-chart-note").textContent, "Left out: 1 paper without a number in both columns.");
});

test("SVG and CSV download; a column with no numbers can't be charted", async () => {
  const { h } = await matrix();
  h.lex("openMatrixChart")(MATRIX.columns[1]);
  const buttons = [...h.document.querySelectorAll("#mx-chart .mx-chart-actions button")];
  assert.deepEqual(buttons.map((b) => b.textContent), ["SVG", "PNG", "CSV", "Close"]);
  buttons[0].click();
  buttons[2].click();
  assert.deepEqual(h.calls.downloads.map((d) => d.filename), ["monallab-sample-size.svg", "monallab-sample-size.csv"]);
  const csv = h.calls.downloads[1].blob.parts.join("");
  assert.equal(csv, "paper_id,paper,Sample size\nvaswani,Vaswani 2017,1200\nhe,He 2016,800\nliu <b>,Nickel 2019,300\n");
  buttons[3].click();
  assert.equal(h.$("#mx-chart").hidden, true);
  const out = h.lex("matrixChart")({ col: "ds", kind: "bar" }, h.lex("mxView").data.rows, MATRIX.columns);
  assert.equal(out.note, "No cell in “Dataset” is a single number.");
});

// Browsers refuse an SVG that isn't well-formed XML: no attribute twice on an
// element, every tag closed, nothing unescaped.
function assertWellFormed(svg) {
  for (const m of svg.matchAll(/<([a-z]+)((?:\s+[a-zA-Z-]+="[^"]*")*)\s*\/?>/g)) {
    const names = [...m[2].matchAll(/([a-zA-Z-]+)="/g)].map((x) => x[1]);
    assert.equal(new Set(names).size, names.length, `duplicate attribute in <${m[1]}${m[2]}>`);
  }
  const stripped = svg.replace(/<[a-z]+(?:\s+[a-zA-Z-]+="[^"<>]*")*\s*\/>/g, "");
  const stack = [];
  for (const m of stripped.matchAll(/<(\/?)([a-z]+)(?:\s+[a-zA-Z-]+="[^"<>]*")*\s*>/g)) {
    if (m[1]) assert.equal(stack.pop(), m[2]);
    else stack.push(m[2]);
  }
  assert.deepEqual(stack, []);
  assert.equal(/&(?!amp;|lt;|gt;|quot;)/.test(svg), false);
}

test("every chart is well-formed SVG", async () => {
  const { h, mx } = await matrix();
  for (const [col, kind, extra] of [[0, "bar"], [0, "dot"], [0, "scatter", { against: "n" }],
    [2, "forest", { pooled: "none" }], [2, "forest", { pooled: "fixed" }], [2, "forest", { pooled: "random" }]]) {
    h.lex("openMatrixChart")(MATRIX.columns[col]);
    Object.assign(mx.chart, { kind, ...(extra || {}) });
    h.lex("renderMatrixChart")();
    assertWellFormed(svgOf(h));
  }
});

// A number is never split to make an estimate: "2019-2020" read as 201 with a
// CI of 9 to 2020, so a column of study periods plotted (and pooled) nonsense.
test("a year range or a run of numbers is not an estimate with a CI", () => {
  const h = load();
  const e = (s) => h.lex("parseEstimate")(s);
  for (const s of ["2019-2020", "2019–2020", "1998 to 2004", "2019 2020 2021", "12-15"]) {
    assert.equal(e(s), null, s);
  }
  // With the estimate set apart, the same forms still read.
  assert.deepEqual([e("0.45(0.30-0.60)").est, e("0.45(0.30-0.60)").lo], [0.45, 0.3]);
  assert.equal(e("12 (8-15)").est, 12);
  assert.equal(e("1,204 (1,100–1,300)").hi, 1300);
});

test("a paper with no authors is labelled by its title, cut at a word with an ellipsis", async () => {
  const h = load();
  await h.settle(5);
  const label = h.lex("chartLabel");
  assert.equal(label({ title: "Notes on Reading Scientific Papers Carefully", authors: [], year: null }),
    "Notes on Reading Scientific…");
  // Cut mid-word, it goes back to the last whole word.
  assert.equal(label({ title: "Notes on Reading Scientifically Sound Papers", authors: [] }),
    "Notes on Reading…");
  assert.equal(label({ title: "Short title", authors: [], year: 2024 }), "Short title 2024");
  assert.equal(label({ title: "Supercalifragilisticexpialidociousnessesque", authors: [] }), "Supercalifragilisticexpiali…");
});
