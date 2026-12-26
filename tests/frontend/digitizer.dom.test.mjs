/**
 * Digitize a figure (#101): calibrate with four ticks (linear and log), add,
 * move and delete points in named series, sample a curve by colour, save on the
 * figure and reopen, export a CSV flagged as estimates, and put a value in the
 * synthesis table as ≈, which the charts then mark as digitized.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load, withRenderedPages } from "./harness.mjs";

const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

test("calibration maps crop positions to values, on linear and log axes", async () => {
  const h = load();
  await h.settle(5);
  const val = h.lex("dgAxisValue");
  const axes = { x: [{ x: 0.1, y: 0.9, v: 0 }, { x: 0.9, y: 0.9, v: 100 }],
    y: [{ x: 0.05, y: 0.9, v: 1 }, { x: 0.05, y: 0.1, v: 1000 }], xlog: false, ylog: true };
  near(val(axes, "x", 0.5), 50);
  near(val(axes, "x", 0.1), 0);
  near(val(axes, "x", 1.0), 112.5); // beyond the ticks: extrapolated
  near(val(axes, "y", 0.5), 10 ** 1.5); // halfway on a log axis: the geometric mean
  near(val(axes, "y", 0.1), 1000);
  assert.equal(val({ ...axes, x: [axes.x[0], null] }, "x", 0.5), null); // one tick: not yet
  assert.equal(val({ ...axes, xlog: true }, "x", 0.5), null); // log axis through 0
});

// A white image with a dark 5×5 marker at (30, 40) and a red line at y = 70.
function image() {
  const W = 100, H = 100, data = new Uint8ClampedArray(W * H * 4).fill(255);
  const set = (x, y, [r, g, b]) => { const i = (y * W + x) * 4; data[i] = r; data[i + 1] = g; data[i + 2] = b; };
  for (let y = 38; y <= 42; y++) for (let x = 28; x <= 32; x++) set(x, y, [20, 20, 20]);
  // An anti-aliased rim, pale grey, on the marker's right: a click from that
  // side must still land on the marker's middle, not on its rim.
  for (let y = 38; y <= 42; y++) set(33, y, [160, 160, 160]);
  for (let x = 10; x <= 90; x++) set(x, 70, [220, 30, 30]);
  return { width: W, height: H, data };
}

test("a click snaps to the nearest ink; on bare paper it stays put", async () => {
  const h = load();
  await h.settle(5);
  const [x, y] = h.lex("dgSnap")(image(), 0.33, 0.42);
  near(x, 0.305, 0.001); near(y, 0.405, 0.001); // the marker's middle
  // A click beside the marker, with the red line nearby: still the marker.
  const [x2, y2] = h.lex("dgSnap")(image(), 0.36, 0.45);
  near(x2, 0.305, 0.001); near(y2, 0.405, 0.001);
  assert.deepEqual([...h.lex("dgSnap")(image(), 0.6, 0.2)], [0.6, 0.2]);
});

test("a curve of one colour is sampled at evenly spaced x positions", async () => {
  const h = load();
  await h.settle(5);
  const pts = h.lex("dgSampleCurve")(image(), [220, 30, 30], 5, 0.1, 0.9);
  assert.equal(pts.length, 5);
  for (const [, y] of pts) near(y, 0.705, 0.001);
  near(pts[0][0], 0.105, 0.001); near(pts[4][0], 0.905, 0.001);
  assert.equal(h.lex("dgSampleCurve")(image(), [0, 0, 255], 5).length, 0); // no blue: nothing
});

const PAPER = { paper_id: "liu2019", title: "HGNN", year: 2019, authors: ["Qi Liu"], highlights: [] };
const FIG = { kind: "figure", label: "Figure 3", caption: "Accuracy against depth.", page: 2,
  region: { x: 0.1, y: 0.2, w: 0.6, h: 0.3 } };

async function reader() {
  const h = load();
  await h.settle(5);
  const state = h.lex("state");
  state.paperId = PAPER.paper_id;
  state.paper = JSON.parse(JSON.stringify(PAPER));
  state.pdfDoc = h.pdf;
  state.figures = { figures: [FIG] };
  withRenderedPages(h, 3);
  const puts = [], cells = [];
  h.ctx.fetch = (url, opts = {}) => {
    const ok = (j) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
    if (url === "/api/papers/liu2019/digitized" && opts.method === "PUT") {
      const body = JSON.parse(opts.body);
      puts.push(body);
      return ok({ ...body, label: body.figure.split("|")[1], updated_at: "2026-12-26T20:00:00+00:00" });
    }
    if (url === "/api/matrix") return ok({ columns: [{ id: "acc", name: "Accuracy", tag: null }], rows: [] });
    if (url.startsWith("/api/matrix/cells/") && opts.method === "PUT") {
      cells.push([url, JSON.parse(opts.body).value]);
      return ok({ columns: [], rows: [] });
    }
    return ok([]);
  };
  h.ctx.renderFigures();
  return { h, state, puts, cells };
}

const at = (h, x, y) => h.$("#dg-canvas").dispatchEvent({ type: "pointerdown", clientX: x, clientY: y });
const setValue = (h, k, v) => {
  const input = h.$("#dg-side").querySelector(`input[data-mark="${k}"]`);
  input.value = String(v);
  input.dispatchEvent({ type: "change" });
};

test("calibrate, add, move and delete points, save on the figure and export a flagged CSV", async () => {
  const { h, state, puts } = await reader();
  const digitize = h.$("#figures .fig-card").querySelectorAll(".fig-act").find((b) => b.textContent === "Digitize");
  digitize.click();
  await h.settle(10);
  assert.equal(h.$("#dg").hidden, false);
  assert.equal(h.$("#dg-title").textContent, "Digitize Figure 3");
  assert.equal(h.$("#dg .dg-warn").textContent.includes("digitized estimates, not the authors' data"), true);
  h.$("#dg-canvas").rect = { left: 0, top: 0, width: 500, height: 300 };

  // Four ticks: x 0 and 10 along the bottom, y 0 and 100 up the left.
  at(h, 50, 270); setValue(h, 0, 0);
  at(h, 450, 270); setValue(h, 1, 10);
  at(h, 30, 270); setValue(h, 2, 0);
  at(h, 30, 30); setValue(h, 3, 100);
  const modes = () => [...h.document.querySelectorAll("#dg-side .dg-modes button")]
    .map((b) => `${b.textContent}:${b.getAttribute("aria-pressed")}`);
  assert.deepEqual(modes(), ["1 Axes:false", "2 Points:true", "3 Curve:false"]);

  // A point in the middle: x = 5, y = 50.
  at(h, 250, 150);
  const rows = () => [...h.document.querySelectorAll("#dg-side .dg-points tr")].slice(1)
    .map((tr) => [...tr.querySelectorAll("td")].slice(1, 3).map((td) => td.textContent).join(" "));
  assert.deepEqual(rows(), ["≈5 ≈50"]);
  // Another, then drag it, then delete it with the Delete key.
  at(h, 350, 90);
  assert.deepEqual(rows(), ["≈5 ≈50", "≈7.5 ≈75"]);
  h.$("#dg-canvas").dispatchEvent({ type: "pointerdown", clientX: 351, clientY: 91 }); // grabs it
  h.$("#dg-canvas").dispatchEvent({ type: "pointermove", clientX: 400, clientY: 60 });
  h.$("#dg-canvas").dispatchEvent({ type: "pointerup", clientX: 400, clientY: 60 });
  assert.deepEqual(rows(), ["≈5 ≈50", "≈8.75 ≈87.5"]);
  h.$("#dg").dispatchEvent(h.makeEvent("keydown", { key: "Delete", bubbles: true }));
  assert.deepEqual(rows(), ["≈5 ≈50"]);

  // A second series, named.
  h.$("#dg-side").querySelectorAll(".dg-series button").find((b) => b.textContent === "New").click();
  at(h, 150, 210);
  assert.deepEqual(rows(), ["≈2.5 ≈25"]);

  await new Promise((r) => setTimeout(r, 650)); // the save's debounce
  await h.settle(10);
  const saved = puts.at(-1);
  assert.equal(saved.figure, "2|Figure 3");
  assert.deepEqual(JSON.parse(JSON.stringify(saved.region)), FIG.region);
  assert.deepEqual(saved.series.map((s) => [s.name, s.points]), [["Series 1", [[0.5, 0.5]]], ["Series 2", [[0.3, 0.7]]]]);
  assert.deepEqual(saved.axes.x.map((m) => m.v), [0, 10]);
  assert.equal(h.$("#dg-status").textContent, "Saved");

  h.$("#dg-side").querySelectorAll(".dg-foot button").find((b) => b.textContent === "CSV").click();
  const csv = h.calls.downloads.at(-1);
  assert.equal(csv.filename, "liu2019-figure-3-p2-digitized.csv");
  assert.equal(csv.blob.parts.join(""), "paper_id,figure,page,series,x,y,estimate,note\n"
    + "liu2019,Figure 3,2,Series 1,5,50,TRUE,\"digitized estimate, not the authors' data\"\n"
    + "liu2019,Figure 3,2,Series 2,2.5,25,TRUE,\"digitized estimate, not the authors' data\"\n");

  // Closed and reopened: the same data, and the figure says it is digitized.
  h.$("#dg-close").click();
  assert.equal(h.$("#dg").hidden, true);
  assert.equal(state.paper.digitized.length, 1);
  const card = h.$("#figures .fig-card");
  assert.equal(card.querySelectorAll(".fig-act").some((b) => b.textContent === "Digitized ✓"), true);
  card.querySelectorAll(".fig-act").find((b) => b.textContent === "Digitized ✓").click();
  await h.settle(10);
  assert.deepEqual(modes(), ["1 Axes:false", "2 Points:true", "3 Curve:false"]);
  assert.deepEqual(rows(), ["≈5 ≈50"]);
});

test("a log axis, and a value put in the synthesis table as ≈", async () => {
  const { h, cells } = await reader();
  await h.lex("openDigitizer")(FIG);
  h.$("#dg-canvas").rect = { left: 0, top: 0, width: 500, height: 300 };
  at(h, 50, 270); setValue(h, 0, 0);
  at(h, 450, 270); setValue(h, 1, 10);
  h.$("#dg-side").querySelectorAll(".dg-logs input")[1].checked = true;
  h.$("#dg-side").querySelectorAll(".dg-logs input")[1].dispatchEvent({ type: "change" });
  at(h, 30, 270); setValue(h, 2, 1);
  at(h, 30, 30); setValue(h, 3, 1000);
  at(h, 250, 150); // halfway up a log axis from 1 to 1000
  const row = h.$("#dg-side .dg-points tr.on").querySelectorAll("td").map((td) => td.textContent);
  assert.deepEqual(row.slice(1, 3), ["≈5", "≈31.62"]);
  const put = h.$("#dg-side .dg-matrix").querySelectorAll("button")[0];
  assert.equal(`${put.textContent} ${put.disabled}`, "Put y in the table false");
  put.click();
  await h.settle(10);
  assert.deepEqual(cells, [["/api/matrix/cells/liu2019/acc", "≈31.62"]]);
});

test("charts read ≈ values and mark them as digitized estimates", async () => {
  const h = load();
  await h.settle(5);
  assert.equal(h.lex("parseNumber")("≈31.62"), 31.62);
  assert.equal(h.lex("parseEstimate")("≈0.4 [0.2, 0.6]").est, 0.4);
  const pts = [{ label: "Liu 2019", value: 31.62, raw: "≈31.62", estimate: true },
    { label: "He 2016", value: 40, raw: "40", estimate: false }];
  const svg = h.lex("barChartSVG")(pts, { title: "Accuracy", kind: "dot" });
  assert.equal(svg.includes(">≈31.6<"), true);
  assert.equal(svg.includes("digitized estimates read off a figure, not the authors' data"), true);
  assert.equal((svg.match(/fill="#ffffff" stroke=/g) || []).length, 1); // one hollow dot
});
