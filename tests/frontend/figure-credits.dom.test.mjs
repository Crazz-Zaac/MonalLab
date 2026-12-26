/**
 * Credits for exported figures (#105): the licence shown and flagged in the
 * Figures tab, the credit inside the PNG (iTXt chunks with valid CRCs), Copy
 * with credit, the optional .txt, and the credits list.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { crc32 as zcrc } from "node:zlib";
import { load, withRenderedPages } from "./harness.mjs";

const PAPER = { paper_id: "liu2019", title: "Hyperbolic Graph Neural Networks", year: 2019,
  authors: ["Qi Liu", "Maximilian Nickel"], venue: "NeurIPS", doi: "10.48550/arxiv.1910.12892", highlights: [] };
const FIG = { kind: "figure", label: "Figure 3", caption: "Accuracy.", page: 5, region: { x: 0.1, y: 0.2, w: 0.6, h: 0.3 } };
const CCBY = { id: "cc-by", label: "CC BY", url: "https://creativecommons.org/licenses/by/4.0/", level: "open",
  note: "Reuse with credit.", source: "OpenAlex" };
const NCND = { id: "cc-by-nc-nd", label: "CC BY-NC-ND", url: "https://creativecommons.org/licenses/by-nc-nd/4.0/",
  level: "restricted", note: "Non-commercial use only, and no derivatives.", source: "arXiv" };

async function reader(lic = CCBY, credits = []) {
  const h = load();
  await h.settle(5);
  const state = h.lex("state");
  state.paperId = PAPER.paper_id;
  state.paper = JSON.parse(JSON.stringify(PAPER));
  state.pdfDoc = h.pdf;
  withRenderedPages(h, 6);
  const posted = [];
  const deleted = [];
  h.ctx.fetch = (url, opts = {}) => {
    const ok = (j) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
    if (url === "/api/papers/liu2019/licence") return ok(lic);
    if (url === "/api/papers/liu2019/figures") return ok({ figures: [FIG] });
    if (url === "/api/credits" && opts.method === "POST") { posted.push(JSON.parse(opts.body)); return ok({}); }
    if (url === "/api/credits") return ok({ credits });
    if (url.startsWith("/api/credits?") && opts.method === "DELETE") { deleted.push(url); return ok({}); }
    return ok([]);
  };
  await h.lex("loadFigures")("liu2019");
  await h.settle(10);
  return { h, state, posted, deleted };
}

test("the Figures tab shows the paper's licence, and flags one that limits reuse", async () => {
  let { h } = await reader(CCBY);
  assert.equal(h.$("#fig-licence").hidden, false);
  assert.equal(h.$("#fig-licence").className, "fig-licence ok");
  assert.equal(h.$("#fig-licence").textContent.startsWith("✓Licence: CC BY (from OpenAlex)"), true);
  ({ h } = await reader(NCND));
  assert.equal(h.$("#fig-licence").className, "fig-licence warn");
  assert.equal(h.$("#fig-licence .fig-licence-note").textContent, "Non-commercial use only, and no derivatives.");
});

test("the credit line names the figure, the paper, its link and licence", async () => {
  const { h } = await reader(NCND);
  assert.equal(h.lex("figureCreditText")(FIG, NCND),
    "Figure 3 (p. 5) from Liu et al. (2019), Hyperbolic Graph Neural Networks, NeurIPS. "
    + "https://doi.org/10.48550/arxiv.1910.12892. Licence: CC BY-NC-ND "
    + "(https://creativecommons.org/licenses/by-nc-nd/4.0/). Check before reuse.");
});

// The chunks of a PNG, with whether each CRC is right (checked with zlib's).
function chunks(bytes) {
  const out = [];
  let i = 8;
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  while (i < bytes.length) {
    const len = dv.getUint32(i);
    const type = String.fromCharCode(...bytes.subarray(i + 4, i + 8));
    const data = bytes.subarray(i + 8, i + 8 + len);
    const crc = dv.getUint32(i + 8 + len);
    out.push({ type, data, crcOk: crc === zcrc(Buffer.from(bytes.subarray(i + 4, i + 8 + len))) });
    i += 12 + len;
  }
  return out;
}

test("the credit goes inside the PNG as iTXt chunks, after its header", async () => {
  const { h } = await reader(CCBY);
  // A minimal PNG: signature, IHDR, IEND.
  const ihdr = [0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde];
  const iend = [0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82];
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...ihdr, ...iend]);
  const out = h.lex("pngWithText")(png, h.lex("figureMetadata")(FIG, CCBY));
  const cs = chunks(out);
  assert.deepEqual(cs.map((c) => c.type), ["IHDR", "iTXt", "iTXt", "iTXt", "iTXt", "iTXt", "iTXt", "IEND"]);
  assert.equal(cs.every((c) => c.crcOk), true);
  const text = Object.fromEntries(cs.filter((c) => c.type === "iTXt").map((c) => {
    const b = Buffer.from(c.data);
    const k = b.indexOf(0);
    return [b.subarray(0, k).toString(), b.subarray(k + 5).toString("utf8")];
  }));
  assert.equal(text.Title, "Figure 3 — Hyperbolic Graph Neural Networks");
  assert.equal(text.Author, "Qi Liu, Maximilian Nickel");
  assert.equal(text.Copyright, "CC BY https://creativecommons.org/licenses/by/4.0/");
  assert.equal(text.Source, "https://doi.org/10.48550/arxiv.1910.12892");
  assert.equal(text.Description.startsWith("Figure 3 (p. 5) from Liu et al. (2019)"), true);
  // Not a PNG: unchanged.
  assert.deepEqual([...h.lex("pngWithText")(new Uint8Array([1, 2, 3]), {})], [1, 2, 3]);
});

test("PNG export records the credit; the .txt can be turned off in Settings", async () => {
  const { h, posted } = await reader(NCND);
  await h.lex("exportFigurePng")(FIG);
  await h.settle(10);
  assert.deepEqual(h.calls.downloads.map((d) => d.filename), ["liu2019-figure-3-p5.png", "liu2019-figure-3-p5.txt"]);
  assert.deepEqual(posted.map((p) => [p.figure, p.how]), [["5|Figure 3", "png"]]);
  assert.equal(h.$("#status").textContent.endsWith("Licence: CC BY-NC-ND, check before reuse."), true);
  h.lex("setFigTxt")(false);
  await h.lex("exportFigurePng")(FIG);
  await h.settle(10);
  assert.deepEqual(h.calls.downloads.slice(2).map((d) => d.filename), ["liu2019-figure-3-p5.png"]);
});

test("Copy with credit puts the image, an HTML figure and the credit on the clipboard", async () => {
  const { h, posted } = await reader(CCBY);
  const items = [];
  h.ctx.ClipboardItem = class { constructor(types) { this.types = types; } };
  h.ctx.navigator.clipboard.write = (list) => { items.push(...list); return Promise.resolve(); };
  h.ctx.FileReader = class { readAsDataURL() { this.result = "data:image/png;base64,AAAA"; this.onload(); } };
  await h.lex("copyFigureWithCredit")(FIG);
  await h.settle(10);
  assert.equal(items.length, 1);
  assert.deepEqual(Object.keys(items[0].types).sort(), ["image/png", "text/html", "text/plain"]);
  const html = items[0].types["text/html"].parts.join("");
  assert.equal(html.startsWith('<figure><img src="data:image/png;base64,AAAA" alt="Figure 3"><figcaption>Figure 3 (p. 5) from'), true);
  assert.deepEqual(posted.map((p) => p.how), ["copy"]);
  assert.equal(h.$("#status").textContent, "Figure 3 copied with its credit.");
});

test("without image copying, the credit line is copied and the status says so", async () => {
  const { h } = await reader(CCBY);
  await h.lex("copyFigureWithCredit")(FIG); // the harness has no ClipboardItem
  await h.settle(10);
  assert.equal(h.calls.clipboard.length, 1);
  assert.equal(h.calls.clipboard[0].startsWith("Figure 3 (p. 5) from Liu et al. (2019)"), true);
  assert.equal(h.$("#status").textContent, "This browser can't copy images: the credit line was copied; use PNG for the figure.");
});

test("the credits list shows every exported figure, flags licences, and can drop one", async () => {
  const credit = (paper_id, figure, lic) => ({ paper_id, figure, label: figure.split("|")[1], page: 1,
    credit: `${figure.split("|")[1]} from ${paper_id}.`, licence: lic });
  const { h, deleted } = await reader(CCBY, [credit("liu2019", "5|Figure 3", NCND), credit("weber2019", "2|Figure 1", CCBY)]);
  h.$("#fig-licence .fig-credits-btn").click();
  await h.settle(10);
  assert.equal(h.$("#cr").hidden, false);
  assert.equal(h.$("#cr-count").textContent, "2 figures");
  assert.equal(h.$("#cr-body .cr-flag").textContent, "1 figure with an unknown or restrictive licence: check before reusing it.");
  const items = [...h.document.querySelectorAll("#cr-body .cr-item")];
  assert.deepEqual(items.map((li) => `${li.className}|${li.querySelector(".cr-badge").textContent}|${li.querySelector(".cr-credit").textContent}`),
    ["cr-item warn|CC BY-NC-ND|Figure 3 from liu2019.", "cr-item|CC BY|Figure 1 from weber2019."]);
  items[1].querySelector(".cr-del").click();
  await h.settle(10);
  assert.deepEqual(deleted, ["/api/credits?paper_id=weber2019&figure=2%7CFigure%201"]);
});
