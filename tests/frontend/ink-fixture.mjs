/**
 * Shared setup for the reader's ink tests (#121, #122): a reader with three
 * rendered pages and their ink layers, a fake server that keeps the paper
 * (POST adds a highlight, PATCH edits it, DELETE removes it, GET returns it), and helpers to
 * press keys and drive pointers over a page.
 */
import { load, withRenderedPages } from "./harness.mjs";

export const plain = (v) => JSON.parse(JSON.stringify(v));

export const TEXT_HL = {
  id: "h_text", kind: undefined, text: "a sentence", note: "", tags: [], page: 1, color: "yellow",
  rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.02 }],
};
export const CIRCLE = {
  id: "h_ink1", kind: "ink", text: "", note: "", tags: [], page: 2, color: "pink",
  rects: [{ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }],
  strokes: [{ tool: "pen", color: "#c0392b", width: 0.0025,
    points: [[0.5, 0.4], [0.6, 0.5], [0.5, 0.6], [0.4, 0.5], [0.5, 0.4]] }],
};

export function serve(h, paper) {
  const asked = [];
  let n = 0;
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    asked.push({ url, method, body });
    let out = [];
    if (method === "POST" && url.endsWith("/highlights")) {
      const id = `h_new${++n}`;
      const strokes = body.strokes.map((s) => ({ ...s, points: s.points.map(([x, y]) => [x, y]) }));
      paper.highlights.push({ ...body, id, text: "", rects: [{ x: 0, y: 0, w: 0.1, h: 0.1 }], strokes });
      // As the real server: a page-only mark unless it was sent with a note.
      const listed = body.listed !== false || !!(body.note || "").trim();
      paper.highlights[paper.highlights.length - 1].listed = listed;
      out = { id, n_highlights: paper.highlights.length, rects: [{ x: 0, y: 0, w: 0.1, h: 0.1 }], strokes, listed };
    } else if (method === "PATCH") {
      const id = decodeURIComponent(url.split("/").pop());
      const hl = paper.highlights.find((x) => x.id === id);
      Object.assign(hl, body);
      out = JSON.parse(JSON.stringify({ ...hl, listed: hl.listed !== false }));
    } else if (method === "DELETE") {
      // As the server: to the trash (an entry to undo with), unless permanent
      // (Ctrl+Z on a mark just made).
      const [path, query = ""] = url.split("?");
      const id = decodeURIComponent(path.split("/").pop());
      paper.highlights = paper.highlights.filter((x) => x.id !== id);
      out = { ok: true, entry: query.includes("permanent=true") ? null : `trash-${id}` };
    } else if (url === `/api/papers/${paper.paper_id}`) {
      out = JSON.parse(JSON.stringify(paper));
    }
    return Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(out) });
  };
  return asked;
}

export async function reader(highlights = [TEXT_HL, CIRCLE]) {
  const h = load();
  await h.settle(5);
  h.ctx.cancelAnimationFrame = (id) => clearTimeout(id);
  const confirms = [];
  h.ctx.appConfirm = async (o) => { confirms.push(`${o.title}\n${o.message || ""}`); return h.confirmAnswer !== false; };
  const server = { paper_id: "kipf2017", title: "GCN", highlights: plain(highlights) };
  const asked = serve(h, server);
  const state = h.lex("state");
  state.paperId = server.paper_id;
  state.paper = plain(server);
  state.pdfDoc = { numPages: 3 };
  h.run("syncInkDock()"); // as loadPdf does once the PDF is open
  h.run('currentView = "reader"');
  const pages = withRenderedPages(h, 3);
  // The ink layer as renderPage makes it, over each page.
  for (const p of pages) {
    const layer = h.run(`makeInkLayer(state.pages[${p.num - 1}])`);
    layer.rect = { ...p.div.rect };
    p.div.appendChild(layer);
  }
  h.run("redrawAllHighlights()");
  h.run("renderHighlights()");
  return { h, asked, server, confirms, state };
}

export const key = (h, k, extra = {}) =>
  h.document.dispatchEvent({ type: "keydown", key: k, target: h.document.body, preventDefault() {}, ...extra });
export const tool = (h) => h.run("ink.tool");
export const pressed = (h, sel) => (h.$(sel) ? h.$(sel).getAttribute("aria-pressed") : null);
export const layer = (h, page) => h.$(`.page[data-page="${page}"] .ink-layer`);
export const marks = (h, page) => [...layer(h, page).querySelectorAll(".ink-mark")].map((g) => g.dataset.hid);
export const posts = (asked) => asked.filter((a) => a.method === "POST");
export const deletes = (asked) => asked.filter((a) => a.method === "DELETE")
  .map((a) => a.url.split("?")[0].split("/").pop());

/** A pointer event at page fractions [x, y] (or [x, y, pressure]) of a page's ink layer. */
export function ptr(h, page, type, [fx, fy, pressure], extra = {}) {
  const r = layer(h, page).rect;
  layer(h, page).dispatchEvent({
    type, clientX: r.left + fx * r.width, clientY: r.top + fy * r.height,
    button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, pointerType: "mouse",
    pressure: pressure ?? (type === "pointerup" ? 0 : 0.5),
    preventDefault() {}, ...extra,
  });
}

/** Down, moves, up through `points`; `extra` goes on every event (pointerType, pointerId, ...). */
export async function drawOn(h, page, points, extra = {}) {
  ptr(h, page, "pointerdown", points[0], extra);
  for (const pt of points.slice(1)) ptr(h, page, "pointermove", pt, extra);
  await h.settle(5);
  ptr(h, page, "pointerup", points[points.length - 1], extra);
  await h.settle(10);
}
