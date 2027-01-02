/**
 * The figure gallery's behaviour (#63), driven through the real index.html.
 *
 * These run frontend/app.js in a vm context against tests/frontend/minidom.mjs,
 * so clicks, drags, renders and fetches all actually happen — what is asserted
 * is the resulting DOM, the draw calls and the requests sent. What a canvas
 * *looks* like is still out of reach; the geometry handed to drawImage is the
 * closest honest proxy and is what these check.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load, fakePdf, withRenderedPages } from "./harness.mjs";

const PAPER = {
  paper_id: "ying2018graph", title: "Graph CNNs", year: 2018,
  authors: ["Rex Ying", "Jiaxuan You"], venue: "KDD", highlights: [],
};

const FIGURES = [
  { kind: "figure", label: "Figure 1", caption: "Overview of our model architecture.",
    page: 2, region: { x: 0, y: 0.1, w: 1, h: 0.35 } },
  { kind: "figure", label: "Figure 2", caption: "Random negative examples.",
    page: 2, region: null },
  { kind: "table", label: "Table 1", caption: "Summary statistics of datasets.",
    page: 4, region: { x: 0, y: 0.5, w: 1, h: 0.2 } },
];

/** A loaded app with a paper open, a PDF attached and pages "rendered". */
async function gallery(figures = FIGURES, paper = PAPER) {
  const h = load();
  // app.js routes on load, which fetches; let that finish and start from quiet,
  // so a test's queued replies go to the request it is actually about.
  await h.settle(5);
  h.calls.fetches.length = 0;
  const state = h.lex("state");
  state.paperId = paper.paper_id;
  state.paper = JSON.parse(JSON.stringify(paper)); // its own copy: tests change it
  state.pdfDoc = h.pdf;
  state.figures = { figures };
  const pages = withRenderedPages(h, 6);
  h.ctx.renderFigures();
  return { h, state, pages };
}

const cards = (h) => h.$$("#figures .fig-card");
const actionLabels = (card) =>
  card.querySelectorAll(".fig-act").map((b) => b.textContent);

// --- the gallery itself -------------------------------------------------------

test("every caption gets a card, with its label, caption and count", async () => {
  const { h } = await gallery();

  assert.equal(cards(h).length, 3);
  assert.deepEqual(cards(h).map((c) => c.querySelector(".fig-badge").textContent),
    ["Figure 1", "Figure 2", "Table 1"]);
  assert.equal(cards(h)[0].querySelector(".fig-cap").textContent,
    "Overview of our model architecture.");
  assert.equal(h.$("#figs-count").textContent, "3");
});

test("the kind filter narrows the gallery when clicked", async () => {
  const { h } = await gallery();

  h.$("#fig-kind button[data-kind=table]").click();

  assert.deepEqual(cards(h).map((c) => c.querySelector(".fig-badge").textContent),
    ["Table 1"]);
  assert.equal(h.$("#fig-kind button[data-kind=table]").getAttribute("aria-pressed"), "true");
  assert.equal(h.$("#fig-kind button[data-kind=all]").getAttribute("aria-pressed"), "false");
  // The count stays the paper's total, not the filtered subset.
  assert.equal(h.$("#figs-count").textContent, "3");
});

test("a figure with no detected region says so and offers to mark it", async () => {
  const { h } = await gallery();
  const [withRegion, without] = cards(h);

  assert.deepEqual(actionLabels(withRegion), ["Save", "Digitize", "PNG", "Copy", "To notes", "Caption", "Remove"]);
  assert.equal(withRegion.querySelector(".fig-note"), null);

  assert.deepEqual(actionLabels(without), ["Mark region", "Caption", "Remove"],
    "no region means no PNG export and no one-click save");
  assert.match(without.querySelector(".fig-note").textContent, /Region not detected/);
});

test("a figure already saved shows that, and offers to redraw", async () => {
  const paper = { ...PAPER, highlights: [
    { id: "h7", page: 2, text: "Figure 2: Random negative examples.",
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.3 }] },
  ] };
  const { h } = await gallery(FIGURES, paper);

  assert.deepEqual(actionLabels(cards(h)[1]), ["Saved ✓", "Redraw", "Digitize", "PNG", "Copy", "To notes", "Caption", "Remove"],
    "a drawn region also unlocks PNG export");
  assert.ok(cards(h)[1].querySelector(".fig-saved"));
  assert.equal(cards(h)[1].querySelector(".fig-note"), null);
});

test("an empty paper and a failed load both explain themselves", async () => {
  const h = load();
  h.lex("state").paperId = "demo";
  h.lex("state").figures = { figures: [] };
  h.ctx.renderFigures();
  assert.match(h.$("#figures").textContent, /No figure or table captions/);

  h.reply({ ok: false, status: 404, json: { detail: "Not Found" } });
  await h.ctx.loadFigures("demo");

  assert.match(h.$("#figures").textContent, /needs a newer server/,
    "a 404 on the route means the running server predates it");
});

// --- thumbnails ----------------------------------------------------------------

test("thumbnails wait until their card is on screen", async () => {
  const { h } = await gallery();

  assert.equal(h.pdf.rendered.length, 0, "opening the tab must not rasterise anything");
  assert.equal(h.calls.observed.length, 3, "every card is watched");

  h.calls.observers.at(-1).trigger();
  await h.settle(5);

  assert.ok(h.pdf.rendered.length > 0);
});

test("figures on the same page share one page render", async () => {
  const { h } = await gallery();           // Figures 1 and 2 are both on page 2

  h.calls.observers.at(-1).trigger();
  await h.settle(5);

  const pagesRendered = h.pdf.rendered.map((r) => r.page);
  assert.deepEqual([...new Set(pagesRendered)].sort(), [2, 4]);
  assert.equal(pagesRendered.length, 2, "page 2 is rasterised once, not twice");
});

test("a thumbnail crops to the figure's region", async () => {
  const { h } = await gallery();

  h.calls.observers.at(-1).trigger();
  await h.settle(5);

  const img = cards(h)[0].querySelector("canvas");
  const draw = img.draws.find((d) => d.op === "drawImage");
  const [sx, sy, sw, sh, dx, dy, dw, dh] = draw.args;
  // Pages are 612x792 at scale 1 and thumbnails are 320 wide, so the source is
  // ~320 x 414 and Figure 1's region is y 0.10 -> 0.45 of it.
  assert.ok(Math.abs(draw.srcWidth - 320) <= 1, `source width ${draw.srcWidth}`);
  assert.deepEqual([sx, sy, sw, sh], [
    0, Math.round(0.1 * draw.srcHeight),
    draw.srcWidth, Math.round(0.35 * draw.srcHeight),
  ]);
  assert.deepEqual([dx, dy, dw, dh], [0, 0, sw, sh], "drawn 1:1, no rescaling");
  assert.equal(img.width, sw);
  assert.equal(img.height, sh);
  assert.ok(!img.classList.contains("fig-img-page"));
});

test("a figure with no region falls back to the whole page, marked as such", async () => {
  const { h } = await gallery();

  h.calls.observers.at(-1).trigger();
  await h.settle(5);

  const img = cards(h)[1].querySelector("canvas");
  const draw = img.draws.find((d) => d.op === "drawImage");
  assert.deepEqual(draw.args.slice(0, 4), [0, 0, draw.srcWidth, draw.srcHeight]);
  assert.ok(img.classList.contains("fig-img-page"),
    "styled differently, so a whole page is not mistaken for a crop");
});

test("the page-canvas cache is capped so a long paper cannot grow without bound", async () => {
  const many = [];
  for (let page = 1; page <= 16; page++) {
    many.push({ kind: "figure", label: `Figure ${page}`, caption: "x", page, region: null });
  }
  const { h } = await gallery(many);

  h.calls.observers.at(-1).trigger();
  await h.settle(20);

  const cache = h.lex("thumbCache");
  assert.equal(cache.size, h.lex("THUMB_CACHE_MAX"));
  assert.ok(!cache.has(1), "the oldest page is evicted first");
  assert.ok(cache.has(16));
});

// --- jumping -------------------------------------------------------------------

test("clicking a thumbnail goes to the page and outlines the region", async () => {
  const { h, pages } = await gallery();

  cards(h)[2].querySelector(".fig-thumb").click();     // Table 1, page 4
  await h.settle(5);

  assert.equal(pages[3].div.scrollCalls.length, 1, "scrolled to page 4");
  const flash = pages[3].hlLayer.querySelector(".hl-flash");
  assert.ok(flash, "the region is outlined on arrival");
  assert.deepEqual(
    [flash.style.left, flash.style.top, flash.style.width, flash.style.height],
    ["0%", "50%", "100%", "20%"]);
});

test("a figure with no region still goes to its page, without a false outline", async () => {
  const { h, pages } = await gallery();

  cards(h)[1].querySelector(".fig-thumb").click();     // Figure 2, page 2
  await h.settle(5);

  assert.equal(pages[1].div.scrollCalls.length, 1);
  assert.equal(pages[1].hlLayer.querySelector(".hl-flash"), null);
});

// --- saving --------------------------------------------------------------------

test("Save stores the region as an area highlight carrying the caption", async () => {
  const { h } = await gallery();
  h.reply(
    { json: { id: "h_0001", n_highlights: 1 } },   // POST
    { json: PAPER },                              // refreshCurrentPaperMeta
    { json: [] },                                 // refreshLibrary
  );

  cards(h)[0].querySelectorAll(".fig-act")[0].click();   // "Save"
  await h.settle(10);

  const post = h.calls.fetches.find((f) => f.method === "POST");
  assert.equal(post.url, "/api/papers/ying2018graph/highlights");
  assert.deepEqual(post.body, {
    text: "Figure 1: Overview of our model architecture.",
    page: 2,
    rects: [{ x: 0, y: 0.1, w: 1, h: 0.35 }],
    color: "yellow",
    tags: ["figure"],
  });
});

test("a near-miss label is not mistaken for a saved figure", async () => {
  // "Figure 3:" must not match "Figure 30:" — the colon is part of the test.
  const figures = [
    { kind: "figure", label: "Figure 3", caption: "The real one.", page: 2, region: null },
  ];
  const paper = { ...PAPER, highlights: [
    { id: "h30", page: 2, text: "Figure 30: a different figure entirely",
      rects: [{ x: 0, y: 0.1, w: 1, h: 0.2 }] },
  ] };
  const { h } = await gallery(figures, paper);

  assert.deepEqual(actionLabels(cards(h)[0]), ["Mark region", "Caption", "Remove"],
    "Figure 3 has no saved box, so it must not claim Figure 30's");
});

test("the saved text leads with the label, so the caption is searchable", async () => {
  const { h } = await gallery();
  assert.equal(h.lex("figText")(FIGURES[2]), "Table 1: Summary statistics of datasets.");
});

// --- marking a region by hand ---------------------------------------------------

/** Drag from one fractional point to another on `page`, as a user would. */
async function drag(h, page, from, to) {
  const overlay = h.$(`.page[data-page="${page}"] .area-capture`);
  assert.ok(overlay, "the capture overlay should be on the page");
  const at = (f) => ({
    clientX: f.x * 600,
    clientY: (page - 1) * 800 + f.y * 800,
    button: 0,
    preventDefault() {},
  });
  overlay.dispatchEvent({ type: "pointerdown", ...at(from) });
  for (const fn of h.windowListeners.get("pointermove") || []) fn(at(to));
  for (const fn of h.windowListeners.get("pointerup") || []) fn(at(to));
  await h.settle(5);
}

test("Mark region saves the box you drew", async () => {
  const { h } = await gallery();
  h.reply({ json: { id: "h_0002" } }, { json: PAPER }, { json: [] });

  cards(h)[1].querySelectorAll(".fig-act")[0].click();   // "Mark region"
  await h.settle(5);
  await drag(h, 2, { x: 0.1, y: 0.2 }, { x: 0.9, y: 0.6 });

  const post = h.calls.fetches.find((f) => f.method === "POST");
  assert.deepEqual(post.body.rects, [{ x: 0.1, y: 0.2, w: 0.8, h: 0.4 }]);
  assert.equal(post.body.text, "Figure 2: Random negative examples.");
  assert.equal(post.body.page, 2);
});

test("the box is the same whichever corner you start from", async () => {
  const { h } = await gallery();
  h.reply({ json: { id: "h_0002" } }, { json: PAPER }, { json: [] });

  cards(h)[1].querySelectorAll(".fig-act")[0].click();
  await h.settle(5);
  await drag(h, 2, { x: 0.9, y: 0.6 }, { x: 0.1, y: 0.2 });

  assert.deepEqual(h.calls.fetches.find((f) => f.method === "POST").body.rects,
    [{ x: 0.1, y: 0.2, w: 0.8, h: 0.4 }]);
});

test("a click rather than a drag cancels, and leaves no highlight", async () => {
  const { h } = await gallery();

  cards(h)[1].querySelectorAll(".fig-act")[0].click();
  await h.settle(5);
  await drag(h, 2, { x: 0.5, y: 0.5 }, { x: 0.505, y: 0.5 });

  assert.equal(h.calls.fetches.filter((f) => f.method === "POST").length, 0);
  // assert.ok on a boolean: a failing assert.equal on an element formats the
  // whole page tree (see minidom.mjs) and can exhaust memory.
  assert.ok(!h.$('.page[data-page="2"] .area-capture'), "the overlay is removed");
});

test("Escape cancels the capture", async () => {
  const { h } = await gallery();

  cards(h)[1].querySelectorAll(".fig-act")[0].click();
  await h.settle(5);
  assert.ok(h.$('.page[data-page="2"] .area-capture'));

  for (const fn of h.windowListeners.get("keydown") || []) {
    fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  }
  await h.settle(5);

  assert.ok(!h.$('.page[data-page="2"] .area-capture'), "the overlay is removed");
  assert.equal(h.calls.fetches.filter((f) => f.method === "POST").length, 0);
});

test("redrawing replaces the old box instead of leaving two", async () => {
  const paper = { ...PAPER, highlights: [
    { id: "h7", page: 2, text: "Figure 2: Random negative examples.",
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.3 }] },
  ] };
  const { h } = await gallery(FIGURES, paper);
  h.reply({ json: {} }, { json: { id: "h8" } }, { json: paper }, { json: [] });

  cards(h)[1].querySelectorAll(".fig-act")[1].click();   // "Redraw"
  await h.settle(5);
  await drag(h, 2, { x: 0.2, y: 0.3 }, { x: 0.8, y: 0.7 });

  const [first, second] = h.calls.fetches;
  assert.equal(first.method, "DELETE");
  assert.equal(first.url, "/api/papers/ying2018graph/highlights/h7");
  assert.equal(second.method, "POST");
  assert.deepEqual(second.body.rects, [{ x: 0.2, y: 0.3, w: 0.6, h: 0.4 }]);
});

// --- export ---------------------------------------------------------------------

test("PNG export writes the image and its caption, named for the citation key", async () => {
  const { h } = await gallery();

  await h.ctx.exportFigurePng(FIGURES[2]);             // Table 1, page 4
  await h.settle(5);

  assert.deepEqual(h.calls.downloads.map((d) => d.filename),
    ["ying2018graph-table-1-p4.png", "ying2018graph-table-1-p4.txt"]);
  assert.equal(h.calls.downloads[1].blob.parts[0],
    "Table 1: Summary statistics of datasets.\n"
    + "— Graph CNNs, Ying et al. (2018), KDD, p. 4. \\cite{ying2018graph}\n\n"
    + "Table 1 (p. 4) from Ying et al. (2018), Graph CNNs, KDD. Licence: Unknown licence. Check before reuse.\n");
});

test("the export is rendered fresh at full width, not taken from the viewer", async () => {
  const { h, state } = await gallery();
  state.scale = 0.5;                                    // reading zoomed out

  await h.ctx.exportFigurePng(FIGURES[2]);
  await h.settle(5);

  const render = h.pdf.rendered.at(-1);
  assert.equal(render.page, 4);
  assert.ok(Math.abs(render.width - h.lex("PNG_WIDTH")) <= 1,
    `exported at ${render.width}px wide, regardless of the reader's zoom`);
});

test("the exported crop is flattened onto white before the figure is drawn", async () => {
  const { h } = await gallery();

  await h.ctx.exportFigurePng(FIGURES[2]);
  await h.settle(5);

  const out = h.calls.downloads[0].canvas;
  assert.deepEqual(out.draws.map((d) => d.op), ["fillStyle", "fillRect", "drawImage"],
    "white fill first, or a transparent figure is invisible on dark slides");
  assert.equal(out.draws[0].value, "#ffffff");
  const draw = out.draws[2];
  assert.deepEqual(draw.args.slice(0, 4), [
    0, Math.round(0.5 * draw.srcHeight), draw.srcWidth, Math.round(0.2 * draw.srcHeight),
  ]);
});

test("a figure with no region cannot be exported", async () => {
  const { h } = await gallery();

  await h.ctx.exportFigurePng(FIGURES[1]);
  await h.settle(5);

  assert.equal(h.calls.downloads.length, 0);
});

test("Caption copies the caption with its citation key", async () => {
  const { h } = await gallery();

  [...cards(h)[0].querySelectorAll(".fig-act")].find((b) => b.textContent === "Caption").click();
  await h.settle(5);

  assert.deepEqual(h.calls.clipboard, [
    "Figure 1: Overview of our model architecture.\n"
    + "— Graph CNNs, Ying et al. (2018), KDD, p. 2. \\cite{ying2018graph}",
  ]);
});

// --- the panel tabs -------------------------------------------------------------

test("every panel tab can be opened by clicking it", () => {
  const h = load();
  const ids = h.lex("PANEL_TABS").map(([tab]) => tab.slice(1));
  h.$("#" + ids.at(-1)).click(); // from another tab: a click on the open one folds it

  for (const id of ids) {
    h.$("#" + id).click();
    assert.equal(h.$("#" + id).getAttribute("aria-selected"), "true", id);
    assert.equal(h.$("#tabpanel-" + id.replace(/^tab-/, "")).hidden, false, id);
    for (const other of ids.filter((o) => o !== id)) {
      assert.equal(h.$("#" + other).getAttribute("aria-selected"), "false");
    }
  }
});

test("Notes is open to begin with; a click on the open tab folds the panel to its icons; any tab opens it again", () => {
  const h = load();
  const root = h.document.documentElement;
  assert.equal(h.$("#tab-notes").getAttribute("aria-expanded"), "true");
  assert.equal(h.$("#tab-notes").title, "Notes (click to fold)");

  h.$("#tab-notes").click();

  assert.equal(root.getAttribute("data-panel"), "folded", "the strip stays, its content is put away");
  assert.equal(h.ctx.localStorage.getItem("monal-panel"), "folded", "remembered");
  assert.equal(h.$("#tab-notes").getAttribute("aria-expanded"), "false");
  assert.equal(h.$("#tab-notes").title, "Notes");

  h.$("#tab-notes").click(); // the same tab brings it back
  assert.equal(root.getAttribute("data-panel"), null);
  assert.equal(h.$("#tab-notes").getAttribute("aria-expanded"), "true");

  h.$("#tab-notes").click();
  h.$("#tab-figs").click(); // or another one, opened to that tab
  assert.equal(root.getAttribute("data-panel"), null);
  assert.equal(h.$("#tab-figs").getAttribute("aria-selected"), "true");
  assert.equal(h.$("#tabpanel-figs").hidden, false);
  assert.equal(h.$("#tab-notes").getAttribute("aria-expanded"), "false");
});

test("a folded panel opens by itself when something needs it shown", () => {
  const h = load();
  h.$("#tab-notes").click();
  assert.equal(h.document.documentElement.getAttribute("data-panel"), "folded");
  h.run('selectTab("#tab-figs")'); // e.g. adding a figure by hand
  assert.equal(h.document.documentElement.getAttribute("data-panel"), null);
});

test("switching paper drops the previous document's thumbnails", async () => {
  const { h } = await gallery();
  h.calls.observers.at(-1).trigger();
  await h.settle(5);
  assert.ok(h.lex("thumbCache").size > 0);

  h.ctx.teardownPdf();

  assert.equal(h.lex("thumbCache").size, 0);
  assert.ok(h.pdf.destroyed);
});

// --- adding a figure or table the captions missed ---------------------------------

test("with no captions found, the panel says how to add one, and ＋ Figure draws a box and asks for its label", async () => {
  const { h } = await gallery([]);
  assert.match(h.$("#figures").textContent, /Use ＋ Figure or ＋ Table to draw a box/);

  h.$("#fig-add-figure").click();
  await h.settle(5);
  await drag(h, 3, { x: 0.1, y: 0.15 }, { x: 0.9, y: 0.75 });

  assert.equal(h.$("#fig-draft").hidden, false);
  assert.match(h.$("#fig-draft .fig-draft-head").textContent, /New figure on page 3/);
  const label = h.$("#fig-draft input");
  assert.equal(label.value, "Figure 1", "the next free number when nothing names it");
  label.value = "Figure 2";
  label.dispatchEvent({ type: "input" });
  const caption = h.$("#fig-draft textarea");
  caption.value = "Summary and examples of performance metrics.";
  caption.dispatchEvent({ type: "input" });

  h.reply({ json: { id: "h_0009" } }, { json: PAPER }, { json: [] });
  h.$("#fig-draft .fig-act").click(); // Save
  await h.settle(5);

  const post = h.calls.fetches.find((f) => f.method === "POST");
  assert.equal(post.body.text, "Figure 2: Summary and examples of performance metrics.");
  assert.equal(post.body.page, 3);
  assert.deepEqual(post.body.rects, [{ x: 0.1, y: 0.15, w: 0.8, h: 0.6 }]);
  assert.deepEqual(post.body.tags, ["figure"]);
  assert.equal(h.$("#fig-draft").hidden, true);
});

// Lines as linesInRegion gives them: { y (page fraction), text }.
const lines = (h, ls) => h.run(`linesInRegion = () => ${JSON.stringify(ls)}`);

test("the label and caption are read from the text in and under the box", async () => {
  const { h } = await gallery([]);
  lines(h, [
    { y: 0.30, text: "Method_1 Method_2" },
    { y: 0.62, text: "Fig. 2 Summary and examples of" },
    { y: 0.634, text: "performance metrics. a Schematic" },
  ]);
  assert.deepEqual({ ...h.run('guessFigureLabel(6, { x: 0, y: 0.1, w: 1, h: 0.7 }, "figure")') },
    { label: "Figure 2", caption: "Summary and examples of performance metrics. a Schematic" });
  // A table's box with a figure's caption under it: not taken for the table's.
  assert.equal(h.run('guessFigureLabel(6, { x: 0, y: 0.1, w: 1, h: 0.7 }, "table")').label, "Table 1");
});

test("the caption stops at the paragraph after the figure", async () => {
  // As on p.6 of "Hyperbolic Graph Neural Networks": a bare "Figure 1" label,
  // then body text a paragraph's gap below it.
  const { h } = await gallery([]);
  lines(h, [
    { y: 0.235, text: "(a) Barabási-Albert (b) Watts-Strogatz (c) Erdős-Rényi" },
    { y: 0.266, text: "Figure 1" },
    { y: 0.317, text: "synthetic experiment, such that we have full control over the amount" },
    { y: 0.331, text: "required for the classification decision. (see Figure 1)." },
  ]);
  assert.deepEqual({ ...h.run('guessFigureLabel(6, { x: 0.18, y: 0.08, w: 0.6, h: 0.18 }, "figure")') },
    { label: "Figure 1", caption: "" });
});

test("a figure mentioned in the body isn't taken for the label", async () => {
  const { h } = await gallery([]);
  lines(h, [
    { y: 0.40, text: "We compare the two methods (see Figure 3) on the results of Fig. 5. Then" },
    { y: 0.414, text: "Table 2 shows the results of the ablation." },
  ]);
  const g = h.run('guessFigureLabel(6, { x: 0, y: 0.3, w: 1, h: 0.2 }, "figure")');
  assert.equal(g.label, "Figure 1", "no label: the next free number");
  assert.equal(g.caption, "");
  // "Table 2 shows…" starts a line, but it's a sentence, not a caption.
  const t = h.run('guessFigureLabel(6, { x: 0, y: 0.3, w: 1, h: 0.2 }, "table")');
  assert.deepEqual({ ...t }, { label: "Table 1", caption: "" });
});

test("labels in the usual styles are read, with their captions", async () => {
  const { h } = await gallery([]);
  const guess = (text, kind = "figure") => {
    lines(h, [{ y: 0.5, text }]);
    return { ...h.run(`guessFigureLabel(6, { x: 0, y: 0.3, w: 1, h: 0.2 }, "${kind}")`) };
  };
  assert.deepEqual(guess("Figure 3: The model."), { label: "Figure 3", caption: "The model." });
  assert.deepEqual(guess("FIG. 4. Overview"), { label: "Figure 4", caption: "Overview" });
  assert.deepEqual(guess("Fig. 2Summary of x"), { label: "Figure 2", caption: "Summary of x" });
  assert.deepEqual(guess("Figure S1 Extra plots"), { label: "Figure S1", caption: "Extra plots" });
  assert.deepEqual(guess("Table 1 Results on Cora", "table"), { label: "Table 1", caption: "Results on Cora" });
  assert.deepEqual(guess("Fig. 3A shows the loss"), { label: "Figure 1", caption: "" });
});

test("Cancel drops the new figure without saving", async () => {
  const { h } = await gallery([]);
  h.$("#fig-add-table").click();
  await h.settle(5);
  await drag(h, 4, { x: 0.1, y: 0.3 }, { x: 0.9, y: 0.6 });
  assert.equal(h.$("#fig-draft input").value, "Table 1");
  h.$$("#fig-draft .fig-act")[1].click(); // Cancel
  assert.equal(h.$("#fig-draft").hidden, true);
  assert.equal(h.calls.fetches.filter((f) => f.method === "POST").length, 0);
});

test("a figure added by hand is listed with the detected ones, and can be removed", async () => {
  const mine = { id: "h_0009", text: "Figure 5: Drawn by hand.", page: 3, tags: ["figure"], color: "yellow",
    rects: [{ x: 0.1, y: 0.15, w: 0.8, h: 0.6 }] };
  const { h } = await gallery(FIGURES, { ...PAPER, highlights: [mine] });

  assert.deepEqual(cards(h).map((c) => c.querySelector(".fig-badge").textContent),
    ["Figure 1", "Figure 2", "Figure 5", "Table 1"], "in page order");
  assert.equal(h.$("#figs-count").textContent, "4");
  const card = cards(h)[2];
  assert.deepEqual(actionLabels(card), ["Saved ✓", "Remove", "Redraw", "Digitize", "PNG", "Copy", "To notes", "Caption"]);
  assert.equal(card.querySelector(".fig-note"), null, "its region is the box you drew");

  h.reply({ json: {} }, { json: PAPER }, { json: [] });
  card.querySelectorAll(".fig-act")[1].click(); // Remove
  await h.settle(5);
  const del = h.calls.fetches.find((f) => f.method === "DELETE");
  assert.match(del.url, /highlights\/h_0009$/);
});

// --- how a saved figure looks on the page ----------------------------------------

test("a saved figure or table is framed on the page, not filled; a text highlight is filled", async () => {
  const fig = { id: "h_fig", text: "Figure 2: Metrics.", page: 3, tags: ["figure"], color: "green",
    rects: [{ x: 0.1, y: 0.15, w: 0.8, h: 0.6 }] };
  const text = { id: "h_txt", text: "a passage", page: 3, tags: [], color: "green",
    rects: [{ x: 0.1, y: 0.8, w: 0.5, h: 0.02 }] };
  const { h, state } = await gallery(FIGURES, { ...PAPER, highlights: [fig, text] });
  const p = state.pages[2];
  h.ctx.drawPageHighlights(p);
  const [box, line] = p.hlLayer.querySelectorAll(".hl-rect");
  assert.equal(box.classList.contains("hl-area"), true);
  assert.equal(box.style.background || "", "", "no fill over the artwork");
  assert.equal(box.style.borderColor, "#78dc78");
  assert.equal(line.classList.contains("hl-area"), false);
  assert.equal(line.style.background, "rgba(120, 220, 120, 0.38)");
});

test("a passage you tag 'figure' yourself keeps its fill", async () => {
  const tagged = { id: "h_t", text: "the loss curve flattens after epoch 40", page: 3, tags: ["figure"],
    color: "green", rects: [{ x: 0.1, y: 0.8, w: 0.5, h: 0.02 }] };
  const caption = { id: "h_c", text: "Table S2: Ablations.", page: 3, tags: ["table"], color: "green",
    rects: [{ x: 0.1, y: 0.2, w: 0.8, h: 0.3 }] };
  const { h, state } = await gallery(FIGURES, { ...PAPER, highlights: [tagged, caption] });
  const p = state.pages[2];
  h.ctx.drawPageHighlights(p);
  const [line, box] = p.hlLayer.querySelectorAll(".hl-rect");
  assert.equal(line.classList.contains("hl-area"), false);
  assert.equal(line.style.background, "rgba(120, 220, 120, 0.38)");
  assert.equal(box.classList.contains("hl-area"), true, "a supplementary table is framed too");
});

// --- removing a wrongly detected figure (#182) ------------------------------------

const labels = (h) => cards(h).map((c) => c.querySelector(".fig-badge").textContent);
const act = (card, name) => [...card.querySelectorAll(".fig-act")].find((b) => b.textContent === name);
const patches = (h) => h.calls.fetches.filter((f) => f.method === "PATCH").map((f) => (typeof f.body === "string" ? JSON.parse(f.body) : f.body));

test("Remove takes a detected figure off the list, saved with the paper, and Undo puts it back", async () => {
  const { h, state } = await gallery();
  const before = labels(h);
  h.reply({ json: {} });
  act(cards(h)[0], "Remove").click();
  await h.settle(5);
  assert.deepEqual(patches(h), [{ hidden_figures: ["2|Figure 1"] }]);
  assert.deepEqual(labels(h), before.slice(1));
  assert.equal(h.$("#figs-count").textContent, String(before.length - 1));
  assert.match(h.$("#status").textContent, /^Figure 1 removed from the list/);
  assert.equal(h.document.activeElement.className, "fig-thumb", "focus moves to the next card");
  assert.equal(h.$("#figures .fig-removed-toggle").textContent, "Show 1 removed");

  h.reply({ json: {} });
  h.$("#status .status-undo").click();
  await h.settle(5);
  assert.deepEqual(patches(h).at(-1), { hidden_figures: [] });
  assert.deepEqual(labels(h), before);
  assert.equal(state.paper.hidden_figures.length, 0);
  assert.equal(h.$("#figures .fig-removed-toggle"), null, "nothing removed, no toggle");
});

test("Show N removed lists them, and Restore brings one back", async () => {
  const { h } = await gallery(FIGURES, { ...PAPER, hidden_figures: ["2|Figure 1", "4|Table 1"] });
  assert.deepEqual(labels(h), ["Figure 2"]);
  const toggle = h.$("#figures .fig-removed-toggle");
  assert.equal(toggle.textContent, "Show 2 removed");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  toggle.click();
  assert.deepEqual(h.$$("#figures .fig-removed-list li span").map((s) => s.textContent),
    ["Figure 1, page 2", "Table 1, page 4"]);
  assert.equal(h.$("#figures .fig-removed-toggle").getAttribute("aria-expanded"), "true");

  h.reply({ json: {} });
  h.$$("#figures .fig-removed-list li")[1].querySelector(".fig-act").click(); // Restore Table 1
  await h.settle(5);
  assert.deepEqual(patches(h), [{ hidden_figures: ["2|Figure 1"] }]);
  assert.deepEqual(labels(h), ["Figure 2", "Table 1"]);
  assert.equal(h.$("#status").textContent, "Table 1 is back in the list");
});

test("with every detected figure removed, the panel says so and can still bring them back", async () => {
  const { h } = await gallery(FIGURES, { ...PAPER, hidden_figures: ["2|Figure 1", "2|Figure 2", "4|Table 1"] });
  assert.equal(cards(h).length, 0);
  assert.equal(h.$("#figures p.muted").textContent, "You removed every figure and table found in this PDF.");
  assert.equal(h.$("#figures .fig-removed-toggle").textContent, "Show 3 removed");
  assert.equal(h.$("#figs-count").textContent, "");
});

test("a failed save leaves the list as it was and says why", async () => {
  const { h } = await gallery();
  const before = labels(h);
  h.reply({ ok: false, status: 500, json: { detail: "disk full" } });
  act(cards(h)[0], "Remove").click();
  await h.settle(5);
  assert.deepEqual(labels(h), before);
  assert.match(h.$("#status").textContent, /^could not remove Figure 1/);
});
