/**
 * Ink marks in the Highlights views (#123), driven through the real index.html:
 * the Highlights page card (kind, note, preview cropped from the page), the
 * Kind filter and its counts, quotes and exports, search hits mapped back by
 * id, note editing, the reader panel card and its flash, Home and the paper
 * drawer.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load, fakePdf, withRenderedPages } from "./harness.mjs";

const plain = (v) => JSON.parse(JSON.stringify(v));

const PAPERS = [
  { paper_id: "kipf2017", title: "GCN", authors: ["T. Kipf"], year: 2017, venue: "ICLR",
    has_pdf: true, tier: "open_access", n_highlights: 3, status: "" },
  { paper_id: "nopdf2019", title: "No PDF", authors: ["A. Author"], year: 2019,
    has_pdf: false, tier: "open_access", n_highlights: 1, status: "" },
];
const CIRCLE = { tool: "ellipse", color: "#2c5fb8", width: 0.0025, points: [[0.4, 0.3], [0.6, 0.4]] };
const PEN = { tool: "pen", color: "#c0392b", width: 0.0025, points: [[0.1, 0.8], [0.2, 0.82], [0.3, 0.8]] };
const HLS = [
  { id: "h_1", paper_id: "kipf2017", title: "GCN", page: 2, color: "yellow", tags: ["method"],
    text: "a layer-wise propagation rule", note: "", created_at: "2026-12-20" },
  { id: "h_2", paper_id: "kipf2017", title: "GCN", page: 4, color: "blue", tags: ["baseline"], kind: "ink",
    text: "", note: "the weak result", strokes: [CIRCLE],
    rects: [{ x: 0.398, y: 0.298, w: 0.204, h: 0.104 }], created_at: "2026-12-21" },
  { id: "h_3", paper_id: "kipf2017", title: "GCN", page: 4, color: "pink", tags: [], kind: "ink",
    text: "", note: "", strokes: [PEN], rects: [{ x: 0.1, y: 0.79, w: 0.2, h: 0.03 }],
    created_at: "2026-12-22" },
  { id: "h_4", paper_id: "nopdf2019", title: "No PDF", page: 1, color: "pink", tags: [], kind: "ink",
    text: "", note: "", strokes: [PEN], rects: [{ x: 0.1, y: 0.79, w: 0.2, h: 0.03 }],
    created_at: "2026-12-19" },
];

function serve(h, { search = [] } = {}) {
  const asked = [];
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    asked.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null });
    let body = [];
    if (url.startsWith("/api/search")) body = search;
    else if (url.startsWith("/api/papers") && method === "GET" && url.split("/").length === 3) body = PAPERS;
    else if (url === "/api/papers/kipf2017" && method === "GET") {
      body = { ...PAPERS[0], highlights: HLS.filter((x) => x.paper_id === "kipf2017") };
    }
    else if (url.startsWith("/api/highlights")) body = HLS;
    else if (method === "PATCH") {
      const b = JSON.parse(opts.body);
      body = { ok: true, note: b.note ?? "", tags: b.tags ?? [] };
    }
    return Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(body) });
  };
  return asked;
}

async function app(hash = "#/highlights", opts = {}) {
  const h = load({ pdf: fakePdf({ width: 600, height: 800 }) });
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.win.location.replace = (url) => { h.win.location.hash = url; };
  h.ctx.history = { replaceState: (_s, _t, url) => { h.win.location.hash = url; } };
  const asked = serve(h, opts);
  const opened = [];
  h.ctx.pdfjsLib.getDocument = (url) => { opened.push(url); return { promise: Promise.resolve(h.pdf) }; };
  const lib = h.lex("lib");
  lib.papers = PAPERS.map((p) => ({ ...p }));
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  lib.highlights = plain(HLS);
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(5);
  return { h, asked, opened };
}

const cardFor = (h, id) => {
  const shown = h.run("hlsView.shown");
  const i = shown.findIndex((x) => x.id === id);
  return i < 0 ? null : [...h.$$("#hls-list .hlc")][i];
};
const kinds = (h) => [...h.$$("#hls-kinds .chip")].map((b) =>
  `${b.dataset.kind}:${b.querySelector(".chip-n").textContent}${b.getAttribute("aria-pressed") === "true" ? "*" : ""}`);

async function showPreviews(h) {
  const io = h.run("inkPreviewObserver");
  if (io) io.trigger();
  await h.settle(20);
}

// --- the Highlights page card --------------------------------------------------------

test("an ink card reads its note and 'p.4 · ink · circled'", async () => {
  const { h } = await app("#/highlights?paper=kipf2017");
  h.run('hlsView.group = "list"');
  await h.run("renderHighlightsView()");

  const c = cardFor(h, "h_2");
  assert.equal(c.classList.contains("ink"), true);
  assert.equal(c.querySelector(".hlc-text").textContent, "✎ the weak result");
  assert.equal(c.querySelector(".hlc-page").textContent, "p. 4");
  assert.match(c.querySelector(".hlc-meta").textContent, /ink · circled/);
  assert.equal(c.querySelectorAll(".hlc-note").length, 0, "the note isn't shown twice");
  const bare = cardFor(h, "h_3");
  assert.equal(bare.querySelector(".hlc-text").textContent, "✎ Pen mark", "no note: what kind of mark");
  assert.match(bare.querySelector(".hlc-meta").textContent, /ink · drawn/);
  assert.equal(cardFor(h, "h_1").classList.contains("ink"), false);
  assert.equal(cardFor(h, "h_1").querySelectorAll(".ink-preview").length, 0);
});

test("the preview is the page around the mark, with its strokes over it", async () => {
  const { h, opened } = await app("#/highlights?paper=kipf2017");
  h.run('hlsView.group = "list"');
  await h.run("renderHighlightsView()");
  const pv = cardFor(h, "h_2").querySelector(".ink-preview");
  assert.equal(pv.classList.contains("loading"), true, "nothing loads until it is on screen");
  assert.deepEqual(opened, []);

  await showPreviews(h);

  assert.deepEqual(opened, ["/api/papers/kipf2017/pdf"], "one PDF for both marks on its page 4");
  assert.deepEqual(plain(h.pdf.rendered.map((r) => [r.page, r.width])), [[4, 640]], "page 4 once, 640 px wide");
  assert.equal(pv.classList.contains("loading"), false);
  const canvas = pv.querySelector("canvas");
  const draw = canvas.draws.find((d) => d.op === "drawImage");
  // Box 0.398..0.602 x 0.298..0.402, widened 1.5x: x 0.347 w 0.306, y 0.272 w 0.156.
  const [sx, sy, sw, sh] = draw.args.slice(0, 4).map((v) => Math.round(v));
  assert.deepEqual([sx, sy, sw, sh], [222, 232, 196, 133], "the crop, in the 640 x 853 render");
  const svg = pv.querySelector(".ink-preview-strokes");
  assert.equal(svg.getAttribute("viewBox").split(" ").map((v) => Math.round(Number(v))).join(" "), "347 363 306 208");
  assert.equal(svg.querySelectorAll("path").length, 1);
  assert.equal(svg.querySelector("path").getAttribute("stroke"), "#2c5fb8");
  // At most 260 x 150 CSS px, in the crop's proportions.
  assert.equal(pv.style.width, "221px");
  assert.equal(pv.style.height, "150px");
});

test("a paper without a PDF previews the strokes on blank paper, and loads nothing", async () => {
  const { h, opened } = await app("#/highlights?paper=nopdf2019");
  await showPreviews(h);

  const pv = cardFor(h, "h_4").querySelector(".ink-preview");
  assert.equal(pv.classList.contains("no-page"), true);
  assert.equal(pv.querySelectorAll("canvas").length, 0);
  assert.equal(pv.querySelectorAll(".ink-preview-strokes path").length, 1);
  assert.deepEqual(opened, []);
});

test("previews of a long list share the page renders, and the cache is capped", async () => {
  const { h } = await app();
  for (let i = 1; i <= 20; i++) h.run(`inkPageCanvas("kipf2017", ${i})`);
  await h.settle(20);

  assert.equal(h.run("inkPageCache.size"), 16);
  assert.equal(h.run('inkPageCache.has("kipf2017|1")'), false, "oldest first");
  h.run('inkPageCanvas("kipf2017", 20)');
  assert.equal(h.pdf.rendered.length, 20, "a cached page isn't rendered again");
});

// --- Kind filter -----------------------------------------------------------------------

test("the Kind filter narrows to ink or text, with counts, and is in the link", async () => {
  const { h } = await app();
  assert.equal(h.$("#hls-kinds").hidden, false);
  assert.deepEqual(kinds(h), ["all:4*", "text:1", "ink:3"]);

  h.$('#hls-kinds [data-kind="ink"]').click();
  await h.settle(10);

  assert.deepEqual(plain(h.run("hlsView.shown").map((x) => x.id)).sort(), ["h_2", "h_3", "h_4"]);
  assert.deepEqual(kinds(h), ["all:4", "text:1", "ink:3*"]);
  assert.match(h.win.location.hash, /kind=ink/);
  assert.equal(h.$("#hls-count").textContent, "3 of 4");
});

test("a link with kind=text opens filtered", async () => {
  const { h } = await app("#/highlights?kind=text");

  assert.deepEqual(plain(h.run("hlsView.shown").map((x) => x.id)), ["h_1"]);
  assert.deepEqual(kinds(h), ["all:4", "text:1*", "ink:3"]);
});

test("colour and kind counts follow each other", async () => {
  const { h } = await app("#/highlights?kind=ink");
  const colour = (c) => {
    const b = [...h.$$("#hls-colors .chip")].find((x) => x.textContent.toLowerCase().startsWith(c));
    return b ? b.querySelector(".chip-n").textContent : null;
  };
  assert.equal(colour("all"), "3");
  assert.equal(colour("yellow"), null, "the only yellow one is text");

  h.run('hlsView.kind = "all"; hlsView.color = "pink"');
  await h.run("renderHighlightsView()");
  assert.deepEqual(kinds(h), ["all:2*", "text:0", "ink:2"]);
});

test("without ink marks there is no Kind filter", async () => {
  const { h } = await app();
  h.lex("lib").highlights = plain(HLS.slice(0, 1));
  await h.run("renderHighlightsView()");

  assert.equal(h.$("#hls-kinds").hidden, true);
});

// --- quotes, exports, selection ---------------------------------------------------------

test("Copy as quote gives the note, '[figure mark, p.4]' and the source", async () => {
  const { h } = await app("#/highlights?paper=kipf2017");
  h.run('hlsView.group = "list"');
  await h.run("renderHighlightsView()");

  const copy = (id) => [...cardFor(h, id).querySelectorAll("button")].find((b) => b.textContent === "Copy as quote");
  copy("h_2").click();
  copy("h_3").click();
  await h.settle(5);

  assert.deepEqual(plain(h.calls.clipboard), [
    "> the weak result [figure mark, p.4]\n> — Kipf (2017), GCN, p. 4\n",
    "> [figure mark, p.4]\n> — Kipf (2017), GCN, p. 4\n",
  ]);
});

test("Copy as citation and cited quotes say the same for ink", async () => {
  const { h } = await app();
  const ink = plain(HLS[1]);

  assert.equal(h.run(`latexCitation(${JSON.stringify(ink)})`),
    "``the weak result [figure mark, p.4]'' \\cite[p.~4]{kipf2017}");
  assert.match(h.run(`citedQuote(${JSON.stringify(ink)})`), /^> the weak result \[figure mark, p\.4\]\n>\n> — .*\[@kipf2017\]\n$/);
});

test("two ink marks without notes on one page are picked separately", async () => {
  const twin = { ...plain(HLS[2]), id: "h_5" };
  const { h } = await app("#/highlights?paper=kipf2017&kind=ink");
  h.lex("lib").highlights = [...plain(HLS), twin];
  h.run('hlsView.group = "list"');
  await h.run("renderHighlightsView()");

  const pick = cardFor(h, "h_5").querySelector(".hlc-pick");
  pick.checked = true;
  pick.dispatchEvent({ type: "change" });

  assert.deepEqual(plain(h.run("selectedShown()").map((x) => x.id)), ["h_5"]);
});

test("the Markdown export lists an ink mark by its note and place", async () => {
  const { h } = await app("#/highlights?kind=ink&paper=kipf2017");
  h.run("exportHighlightsMarkdown()");
  const md = h.calls.downloads[0].blob.parts.join("");

  assert.match(md, /> the weak result \[figure mark, p\.4\]\n\np\. 4 · #baseline/);
  assert.match(md, /> \[figure mark, p\.4\]\n\np\. 4/);
});

// --- search ------------------------------------------------------------------------------

test("a search hit on an ink mark's note shows the mark, preview and all", async () => {
  const hit = { id: "h_2", paper_id: "kipf2017", title: "GCN", text: "", note: "the weak result",
    page: 4, tags: "baseline", tier: "open_access", score: 0.91 };
  const { h, asked } = await app("#/highlights?q=weak", { search: [hit] });
  await h.settle(10);

  assert.ok(asked.some((a) => a.url.startsWith("/api/search?q=weak")));
  assert.deepEqual(plain(h.run("hlsView.shown").map((x) => [x.id, x.kind, x.color])), [["h_2", "ink", "blue"]]);
  assert.equal(h.$$("#hls-list .hlc .ink-preview").length, 1);
});

// --- notes and tags ------------------------------------------------------------------------

test("a note can be written on an ink mark from its card", async () => {
  const { h, asked } = await app("#/highlights?paper=kipf2017");
  h.run('hlsView.group = "list"');
  await h.run("renderHighlightsView()");
  const c = cardFor(h, "h_3");
  [...c.querySelectorAll("button")].find((b) => b.textContent === "+ Note").click();

  const ta = c.querySelector(".hl-edit textarea");
  ta.value = "the outlier";
  ta.dispatchEvent({ type: "blur" });
  await h.settle(10);

  const patch = asked.find((a) => a.method === "PATCH");
  assert.equal(patch.url, "/api/papers/kipf2017/highlights/h_3");
  assert.deepEqual(patch.body, { note: "the outlier" });
});

// --- the reader panel ------------------------------------------------------------------------

async function reader() {
  const h = load({ pdf: fakePdf({ width: 612, height: 792 }) });
  await h.settle(5);
  const state = h.lex("state");
  state.paperId = "kipf2017";
  state.paper = { paper_id: "kipf2017", title: "GCN", highlights: plain(HLS.slice(0, 3)) };
  state.pdfDoc = h.pdf;
  const opened = [];
  h.ctx.pdfjsLib.getDocument = (url) => { opened.push(url); return { promise: Promise.resolve(h.pdf) }; };
  h.run('currentView = "reader"');
  withRenderedPages(h, 6);
  h.run("renderHighlights()");
  return { h, state, opened };
}

test("the reader panel's ink card has its preview, from the open PDF", async () => {
  const { h, opened } = await reader();
  const c = h.$('#highlights .hl[data-hid="h_2"]');

  assert.equal(c.querySelector(".hl-page").textContent, "p. 4");
  assert.match(c.querySelector(".hmeta").textContent, /ink · circled/);
  assert.equal(c.querySelector(".hnote").textContent, "the weak result");
  await showPreviews(h);
  assert.ok(c.querySelector(".ink-preview canvas"), "drawn from the page");
  assert.deepEqual(plain(h.pdf.rendered.map((r) => r.page)), [4]);
  assert.deepEqual(opened, [], "the open PDF is used, not loaded again");
});

test("clicking an ink card in the panel flashes the mark on its page", async () => {
  const { h } = await reader();

  h.$('#highlights .hl[data-hid="h_2"]').click();
  await h.settle(10);

  const flash = h.$('.page[data-page="4"] .hl-flash');
  assert.ok(flash, "the mark's box flashes");
  assert.equal(flash.style.left, "39.800000000000004%");
  assert.equal(h.$$('.page[data-page="4"] .hl-flash').length, 1);
});

test("Open at page links straight to the mark", async () => {
  const { h } = await app("#/highlights?paper=kipf2017");
  h.run('hlsView.group = "list"');
  await h.run("renderHighlightsView()");

  assert.equal(cardFor(h, "h_2").querySelector("a.open").href, "#/paper/kipf2017?page=4&hl=h_2");
});

// --- Home and the paper drawer ----------------------------------------------------------------

test("Home's recent list names an ink mark, without a preview", async () => {
  const { h } = await app();

  const compact = h.run(`highlightCard(${JSON.stringify(plain(HLS[2]))}, { compact: true })`);
  assert.equal(compact.querySelector(".hlc-text").textContent, "✎ Pen mark");
  assert.equal(compact.querySelectorAll(".ink-preview").length, 0, "no preview in the compact card");
  assert.equal(compact.querySelector(".stretched").getAttribute("aria-label"), "Open Pen mark at page 4");
});

test("the paper drawer names an ink mark by its note, or its kind", async () => {
  const { h } = await app("#/papers");

  h.lex("showPaperDetail")("kipf2017");
  await h.settle(10);

  const items = [...h.$$("#paper-detail .pd-hl")].map((a) => a.firstChild.textContent);
  assert.deepEqual(items, ["✎ Pen mark", "✎ the weak result", "a layer-wise propagation rule"]);
});
