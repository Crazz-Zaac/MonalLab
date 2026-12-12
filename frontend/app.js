"use strict";

// PDF.js worker, vendored locally (no network needed).
pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdfjs/pdf.worker.min.js";

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const MIN_SCALE = 0.4;
const MAX_SCALE = 4.0;
// Cap fit-to-width so a wide window doesn't blow the page up to a huge,
// uncomfortable line length; ~900px is a comfortable reading column.
const MAX_FIT_WIDTH = 900;
const clampScale = (s) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, s));

// Translucent fills for drawing saved highlights back onto the page.
const HL_COLORS = {
  yellow: "rgba(255, 213, 74, 0.38)",
  green: "rgba(120, 220, 120, 0.38)",
  blue: "rgba(120, 180, 255, 0.38)",
  pink: "rgba(255, 140, 190, 0.38)",
  orange: "rgba(255, 170, 90, 0.40)",
};
// Solid versions (panel card accents), matching the CSS swatch colors.
const HL_SOLID = {
  yellow: "#ffd54a", green: "#78dc78", blue: "#78b4ff",
  pink: "#ff8cbe", orange: "#ffaa5a",
};

const state = {
  paperId: null,
  paper: null,
  pdfDoc: null,
  pages: [], // { num, div, base (scale-1 viewport), rendered }
  scale: 1.0,
  fitMode: "width", // "width" | "page" | null (manual); re-applied on resize
  currentPage: 1,
  io: null, // IntersectionObserver for lazy render + current-page tracking
  pdfBaseUrl: null, // PDF endpoint without the ?repair flag
  repaired: false, // currently showing the server-repaired copy?
  repairTried: false, // have we already attempted a repair for this paper?
  hlColor: "yellow", // color the next highlight is saved with
};

// A broken xref lets PDF.js read metadata but fail mid-render; ask the server to
// rebuild the file with pypdf and reload once. Returns true if a repair started.
function maybeRepair(fromPage) {
  if (state.repaired || state.repairTried || !state.pdfBaseUrl) return false;
  state.repairTried = true;
  setStatus("repairing pdf…");
  loadPdf(state.pdfBaseUrl, fromPage || state.currentPage, true);
  return true;
}

function setStatus(msg, kind) {
  const s = $("#status");
  s.textContent = msg || "";
  s.style.color = kind === "error" ? "#f0a0a0" : "";
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch (e) { /* ignore */ }
    throw new Error(detail);
  }
  return res.status === 204 ? null : res.json();
}

// ---- Papers list -----------------------------------------------------------

async function loadPapers() {
  const papers = await api("/api/papers");
  const ul = $("#papers");
  ul.innerHTML = "";
  if (!papers.length) {
    ul.appendChild(el("li", "empty", "No papers. Add some under literature/ or `monal fetch`."));
    return;
  }
  for (const p of papers) {
    const li = el("li");
    li.dataset.id = p.paper_id;
    if (!p.has_pdf) li.classList.add("nopdf");
    li.appendChild(el("div", "ptitle", p.title || p.paper_id));
    const meta = el("div", "pmeta");
    const byline = (p.authors && p.authors.length)
      ? p.authors[0] + (p.authors.length > 1 ? " et al." : "") : "?";
    meta.append(`${byline}${p.year ? ", " + p.year : ""} · ${p.n_highlights} hl `);
    meta.append(el("span", "pill" + (p.tier === "private" ? " private" : ""), p.tier));
    if (!p.has_pdf) meta.append(el("span", "pill", "no pdf"));
    li.appendChild(meta);
    li.addEventListener("click", () => openPaper(p.paper_id));
    ul.appendChild(li);
  }
}

function markActive(paperId) {
  document.querySelectorAll("#papers li").forEach((li) => {
    li.classList.toggle("active", li.dataset.id === paperId);
  });
}

// ---- Empty state -----------------------------------------------------------

// Fill the blank viewer (before any paper is opened) with recent highlights
// and papers, so the first screen is a useful jumping-off point.
async function showWelcome() {
  if (state.paperId) return; // a paper is open — leave it be
  let data;
  try {
    data = await api("/api/recent");
  } catch (e) {
    return; // keep the plain empty viewer on error
  }
  if (state.paperId) return; // a paper opened while we were fetching

  const pagesEl = $("#pages");
  pagesEl.innerHTML = "";
  const w = el("div", "welcome");
  const papers = data.papers || [];
  const hls = data.highlights || [];

  if (!papers.length) {
    w.append(el("p", "welcome-empty",
      "No papers yet. Add PDFs under literature/ (or run `monal fetch`), then reload."));
    pagesEl.appendChild(w);
    return;
  }

  if (hls.length) {
    w.append(el("h3", "welcome-h", "Recent highlights"));
    const hb = el("div", "welcome-hls");
    for (const h of hls) {
      const card = el("button", "welcome-hl");
      if (HL_SOLID[h.color]) card.style.borderLeftColor = HL_SOLID[h.color];
      card.append(el("div", "welcome-hl-text", cleanHighlightText(h.text)));
      card.append(el("div", "welcome-hl-meta",
        `${h.title || h.paper_id}${h.page ? " · p." + h.page : ""}`));
      card.addEventListener("click", () => openPaper(h.paper_id, h.page || undefined));
      hb.appendChild(card);
    }
    w.append(hb);
  }

  w.append(el("h3", "welcome-h", "Papers"));
  const pb = el("div", "welcome-papers");
  for (const p of papers) {
    const card = el("button", "welcome-paper" + (p.has_pdf ? "" : " nopdf"));
    card.append(el("div", "welcome-paper-title", p.title || p.paper_id));
    const by = (p.authors && p.authors.length)
      ? p.authors[0] + (p.authors.length > 1 ? " et al." : "") : "?";
    card.append(el("div", "welcome-paper-meta",
      `${by}${p.year ? ", " + p.year : ""} · ${p.n_highlights} hl`));
    card.addEventListener("click", () => openPaper(p.paper_id));
    pb.appendChild(card);
  }
  w.append(pb);
  pagesEl.appendChild(w);
}

// ---- Open a paper ----------------------------------------------------------

async function openPaper(paperId, jumpPage) {
  state.paperId = paperId;
  markActive(paperId);
  const paper = await api(`/api/papers/${encodeURIComponent(paperId)}`);
  state.paper = paper;
  $("#paper-title").textContent = paper.title || paper.paper_id;
  renderHighlights();

  // Always attempt to load the PDF rather than trusting a (cacheable) has_pdf
  // flag — loadPdf distinguishes a genuine 404 from a render error. If the
  // server already has a repaired copy (this PDF needed it before), load that
  // straight away so we don't download the broken original, fail, and refetch.
  const base = `/api/papers/${encodeURIComponent(paperId)}/pdf`;
  await loadPdf(base, jumpPage, !!paper.pdf_repaired);
}

function resetToolbar() {
  // Hide and clear so a previous paper's page count / zoom never lingers.
  $("#toolbar").hidden = true;
  state.currentPage = 1;
  $("#pg-num").value = "1";
  $("#pg-count").textContent = "?";
  $("#zoom-pct").textContent = "—";
}

function teardownPdf() {
  if (state.io) { state.io.disconnect(); state.io = null; }
  if (state.pdfDoc) { try { state.pdfDoc.destroy(); } catch (e) { /* ignore */ } }
  state.pdfDoc = null;
  state.pages = [];
}

async function loadPdf(baseUrl, jumpPage, repaired) {
  teardownPdf();
  resetToolbar();
  const pagesEl = $("#pages");
  pagesEl.innerHTML = "";
  setStatus("loading pdf…");

  state.pdfBaseUrl = baseUrl;
  state.repaired = !!repaired;
  if (!repaired) state.repairTried = false;

  const url = repaired
    ? baseUrl + (baseUrl.includes("?") ? "&" : "?") + "repair=1"
    : baseUrl;
  try {
    const pdf = await pdfjsLib.getDocument(url).promise;
    state.pdfDoc = pdf;
    $("#pg-count").textContent = pdf.numPages;

    // Size from the first page we can actually read, then assume a uniform
    // page size for placeholders (re-sized exactly when each page renders).
    // Getting all viewports up front would let one malformed page blank the
    // whole document.
    let base = null;
    for (let n = 1; n <= pdf.numPages && !base; n++) {
      try { base = (await pdf.getPage(n)).getViewport({ scale: 1 }); } catch (e) { /* skip */ }
    }
    if (!base) throw new Error("no readable pages");

    $("#toolbar").hidden = false;
    if (state.fitMode === "page") state.scale = fitPageScale(base);
    else if (state.fitMode === "width") state.scale = fitScale(base);

    state.io = new IntersectionObserver(onIntersect, {
      root: pagesEl, rootMargin: "100% 0px", threshold: [0, 0.5, 1],
    });
    state.pages = [];
    for (let num = 1; num <= pdf.numPages; num++) {
      const div = el("div", "page");
      div.dataset.page = String(num);
      sizePage(div, base);
      pagesEl.appendChild(div);
      const entry = { num, div, base, rendered: false, rendering: false, hlLayer: null };
      state.pages.push(entry);
      state.io.observe(div);
    }
    updateZoomLabel();
    setStatus("");
    if (jumpPage) gotoPage(jumpPage);
  } catch (e) {
    $("#toolbar").hidden = true;
    if (e && e.name === "MissingPDFException") {
      pagesEl.innerHTML = "";
      pagesEl.appendChild(el("div", "empty",
        "No PDF on disk for this paper — highlights can still be viewed."));
      setStatus("");
      return;
    }
    // First failure on the raw file is usually a broken xref — let the server
    // rebuild it with pypdf and try once more before giving up.
    if (maybeRepair(jumpPage)) return;
    pagesEl.innerHTML = "";
    pagesEl.appendChild(el("div", "empty", "Could not render PDF: " + e.message));
    setStatus("pdf error: " + e.message, "error");
  }
}

function fitScale(base) {
  const avail = $("#pages").clientWidth - 48; // padding allowance
  // Fit the width, but never wider than a comfortable reading column.
  return clampScale(Math.min(avail, MAX_FIT_WIDTH) / base.width);
}

function fitPageScale(base) {
  const pagesEl = $("#pages");
  const availW = pagesEl.clientWidth - 48;
  const availH = pagesEl.clientHeight - 48;
  // Whole page visible: limited by whichever of width/height binds first.
  return clampScale(Math.min(availW / base.width, availH / base.height));
}

function sizePage(div, base) {
  div.style.width = Math.floor(base.width * state.scale) + "px";
  div.style.height = Math.floor(base.height * state.scale) + "px";
}

function onIntersect(entries) {
  // Render pages near the viewport and free pages that scroll far away (so a
  // long PDF doesn't keep all pages' canvases in memory). With rootMargin 100%,
  // "not intersecting" means >1 viewport away. The current page is derived from
  // the scroll position, not from these entries (which only report the pages
  // whose visibility just crossed a threshold — unreliable for a page counter).
  for (const e of entries) {
    const p = state.pages[Number(e.target.dataset.page) - 1];
    if (!p) continue;
    if (e.isIntersecting) {
      if (!p.rendered) renderPage(p);
    } else if (p.rendered) {
      freePage(p);
    }
  }
  scheduleCurrentPageUpdate();
}

// The current page is the one crossing a "reading line" just below the top of
// the viewport — robust regardless of which pages the observer just reported.
let pageUpdateScheduled = false;
function scheduleCurrentPageUpdate() {
  if (pageUpdateScheduled) return;
  pageUpdateScheduled = true;
  requestAnimationFrame(() => {
    pageUpdateScheduled = false;
    updateCurrentPageFromScroll();
  });
}

// The page at a "reading line" just below the top of the viewport. Prefers the
// page actually crossing the line; otherwise the last page that has started
// above it (so it never wrongly falls back to page 1 while you're further down).
function pageAtReadingLine() {
  if (!state.pages.length) return null;
  const rootRect = $("#pages").getBoundingClientRect();
  const line = rootRect.top + Math.min(rootRect.height * 0.25, 120);
  let best = null;
  for (const p of state.pages) {
    const r = p.div.getBoundingClientRect();
    if (r.top <= line) best = p;
    if (r.top <= line && r.bottom >= line) return p;
  }
  return best;
}

function updateCurrentPageFromScroll() {
  const p = pageAtReadingLine();
  if (p) setCurrentPage(p.num);
}

// Release a far-off-screen page's memory. The div keeps its explicit
// width/height (set at render time), so scroll position stays put; the page
// re-renders from scratch when it scrolls back into view.
function freePage(p) {
  const canvas = p.div.querySelector("canvas");
  if (canvas) { canvas.width = 0; canvas.height = 0; } // drop the backing store
  p.div.innerHTML = "";
  p.hlLayer = null;
  p.rendered = false;
}

async function renderPage(p) {
  // `rendering` guards against a double-start; `rendered` is set only once the
  // page is actually on screen, so onIntersect never frees a page mid-render.
  if (p.rendered || p.rendering || !state.pdfDoc) return;
  p.rendering = true;
  try {
    const page = await state.pdfDoc.getPage(p.num);
    const viewport = page.getViewport({ scale: state.scale });
    const outputScale = window.devicePixelRatio || 1;

    // Correct the placeholder to this page's real size (pages may differ).
    p.div.style.width = Math.floor(viewport.width) + "px";
    p.div.style.height = Math.floor(viewport.height) + "px";

    const canvas = el("canvas");
    canvas.width = Math.floor(viewport.width * outputScale);
    canvas.height = Math.floor(viewport.height * outputScale);
    canvas.style.width = Math.floor(viewport.width) + "px";
    canvas.style.height = Math.floor(viewport.height) + "px";

    // Saved-highlight overlay sits above the canvas but below the (selectable)
    // text layer; it takes no pointer events so selection still works.
    const hlLayer = el("div", "hl-layer");
    p.hlLayer = hlLayer;

    const textLayer = el("div", "textLayer");
    // PDF.js v3 positions every text span with calc(var(--scale-factor) * Npx);
    // without this the invisible selection layer is mis-scaled and selection
    // lands on the wrong glyphs (it even logs a --scale-factor error).
    textLayer.style.setProperty("--scale-factor", String(viewport.scale));
    p.div.appendChild(canvas);
    p.div.appendChild(hlLayer);
    p.div.appendChild(textLayer);

    await page.render({
      canvasContext: canvas.getContext("2d"),
      viewport,
      transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null,
    }).promise;

    const textContent = await page.getTextContent();
    pdfjsLib.renderTextLayer({ textContent, container: textLayer, viewport, textDivs: [] });
    drawPageHighlights(p);
    p.rendered = true;
  } catch (e) {
    // A render failure on the raw file is the real broken-xref signal (metadata
    // reads fine, content doesn't) — repair the whole document and reload once.
    if (maybeRepair(p.num)) return;
    // Already on the repaired copy: isolate this one page, keep the rest.
    p.div.innerHTML = "";
    p.div.appendChild(el("div", "pagefail", `Page ${p.num} could not be rendered`));
    p.rendered = true; // a known-bad page: don't keep retrying on every scroll
  } finally {
    p.rendering = false;
  }
}

function setCurrentPage(num) {
  if (num === state.currentPage) return;
  state.currentPage = num;
  const input = $("#pg-num");
  if (document.activeElement !== input) input.value = num;
}

function gotoPage(num) {
  num = Math.max(1, Math.min(state.pages.length, num | 0));
  const p = state.pages[num - 1];
  if (p) p.div.scrollIntoView({ behavior: "smooth", block: "start" });
}

// ---- Zoom ------------------------------------------------------------------

// Whichever element actually scrolls the pages — normally #pages, but fall back
// to the document if the layout isn't bounding #pages, so position restore
// after a zoom works either way (otherwise the view snaps back to page 1).
function pagesScroller() {
  const el = $("#pages");
  if (el && el.scrollHeight > el.clientHeight + 1) return el;
  return document.scrollingElement || document.documentElement;
}
function scrollerTop(sc) {
  return (sc === document.scrollingElement || sc === document.documentElement || sc === document.body)
    ? 0 : sc.getBoundingClientRect().top;
}

function applyScale(newScale, keepFit) {
  const prevScale = state.scale;
  const sc = pagesScroller();
  const refTop = scrollerTop(sc);
  // Anchor to the page at the reading line *now* (not the possibly-stale
  // counter), and remember how far it has scrolled past the top, so the same
  // spot stays put when the pages resize — otherwise the view jumps to page 1.
  const anchor = pageAtReadingLine() || state.pages[state.currentPage - 1];
  const prevTop = anchor ? anchor.div.getBoundingClientRect().top - refTop : 0;

  state.scale = clampScale(newScale);
  if (!keepFit) state.fitMode = null;
  for (const p of state.pages) {
    sizePage(p.div, p.base);
    // Drop rendered pixels so they re-render crisply at the new scale.
    p.div.innerHTML = "";
    p.rendered = false;
    p.rendering = false;
    p.hlLayer = null;
  }
  updateZoomLabel();

  // Restore the reading position with an instant scroll on whichever element
  // scrolls (never a smooth scroll the re-render below could cancel). The
  // within-page offset scales with the zoom so the same content stays in view.
  if (anchor) {
    const ratio = state.scale / (prevScale || state.scale);
    const curTop = anchor.div.getBoundingClientRect().top - refTop;
    sc.scrollTop += curTop - prevTop * ratio;
    setCurrentPage(anchor.num);
  }
  for (const p of state.pages) {
    const r = p.div.getBoundingClientRect();
    if (r.bottom > 0 && r.top < window.innerHeight) renderPage(p);
  }
}

function updateZoomLabel() {
  $("#zoom-pct").textContent = Math.round(state.scale * 100) + "%";
}

function zoomBy(factor) { applyScale(state.scale * factor); }

function fitToWidth() {
  state.fitMode = "width";
  if (state.pages.length) applyScale(fitScale(state.pages[0].base), true);
}

function fitToPage() {
  state.fitMode = "page";
  if (state.pages.length) applyScale(fitPageScale(state.pages[0].base), true);
}

// ---- Saved-highlight overlays ----------------------------------------------

// Paint every saved highlight that belongs to page `p`. Rects are fractions of
// the page, so percentage positioning tracks any zoom level for free.
function drawPageHighlights(p) {
  if (!p || !p.hlLayer) return;
  p.hlLayer.innerHTML = "";
  const hls = (state.paper && state.paper.highlights) || [];
  for (const h of hls) {
    if (h.page !== p.num || !Array.isArray(h.rects)) continue;
    for (const r of h.rects) {
      const d = el("div", "hl-rect");
      d.style.left = (r.x * 100) + "%";
      d.style.top = (r.y * 100) + "%";
      d.style.width = (r.w * 100) + "%";
      d.style.height = (r.h * 100) + "%";
      d.style.background = HL_COLORS[h.color] || HL_COLORS.yellow;
      d.title = h.text || h.note || "";
      p.hlLayer.appendChild(d);
    }
  }
}

function redrawAllHighlights() {
  for (const p of state.pages) if (p.rendered) drawPageHighlights(p);
}

// ---- Text selection → highlight -------------------------------------------

// Client rects of the current selection, as fractions of page `pageNum`'s box.
// getClientRects() gives one rect per line fragment; we keep those whose centre
// falls on the page (a selection can bleed past the page edges).
function selectionRects(pageNum) {
  const p = state.pages[pageNum - 1];
  if (!p) return [];
  const box = p.div.getBoundingClientRect();
  if (!box.width || !box.height) return [];
  const sel = window.getSelection();
  const out = [];
  for (let i = 0; i < sel.rangeCount; i++) {
    for (const r of sel.getRangeAt(i).getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (cx < box.left || cx > box.right || cy < box.top || cy > box.bottom) continue;
      const round = (v) => Math.round(v * 1e5) / 1e5;
      out.push({
        x: round((r.left - box.left) / box.width),
        y: round((r.top - box.top) / box.height),
        w: round(r.width / box.width),
        h: round(r.height / box.height),
      });
    }
  }
  return out;
}

function selectionPage(sel) {
  let node = sel.anchorNode;
  while (node && node.nodeType !== 1) node = node.parentNode;
  const pageEl = node ? node.closest(".page") : null;
  return pageEl ? parseInt(pageEl.dataset.page, 10) : null;
}

function onSelectionChange() {
  const floating = $("#floating");
  const sel = window.getSelection();
  const text = sel ? sel.toString().trim() : "";
  if (!text || !state.paperId || !sel.rangeCount || !selectionPage(sel)) {
    floating.hidden = true;
    return;
  }
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) { floating.hidden = true; return; }
  floating.style.top = Math.max(8, rect.top - 40) + "px";
  floating.style.left = rect.left + "px";
  floating.hidden = false;
}

function setHlColor(color) {
  if (color && HL_COLORS[color]) state.hlColor = color;
  document.querySelectorAll("#swatches .swatch").forEach((b) => {
    b.classList.toggle("active", b.dataset.color === state.hlColor);
  });
}

async function makeHighlight(color) {
  if (color) setHlColor(color);
  const sel = window.getSelection();
  const text = sel.toString().trim();
  const page = selectionPage(sel);
  if (!text) return;
  const rects = page ? selectionRects(page) : [];
  try {
    await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, page, rects, color: state.hlColor }),
    });
    $("#floating").hidden = true;
    sel.removeAllRanges();
    await refreshCurrentPaperMeta();
    setStatus("highlight saved");
  } catch (e) {
    setStatus("save failed: " + e.message, "error");
  }
}

// ---- Highlights panel ------------------------------------------------------

// Clean PDF line-break artifacts for display. New highlights are already
// cleaned server-side; this also tidies ones saved before that (and is
// idempotent). Real hyphens are kept — only hyphen-before-newline is joined.
function cleanHighlightText(s) {
  return (s || "")
    .replace(/-[ \t]*\n[ \t]*/g, "")   // "bench-\nmark" -> "benchmark"
    .replace(/[ \t]*\n[ \t]*/g, " ")    // other newlines -> single space
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function renderHighlights() {
  const box = $("#highlights");
  box.innerHTML = "";
  const hls = (state.paper && state.paper.highlights) || [];
  $("#hl-count").textContent = hls.length ? `(${hls.length})` : "";
  if (!hls.length) {
    box.appendChild(el("div", "empty", "Select text in the PDF and click “+ Highlight”."));
    return;
  }
  for (const h of hls) {
    const card = el("div", "hl");
    if (HL_SOLID[h.color]) card.style.borderLeftColor = HL_SOLID[h.color];
    const htext = el("div", "htext clamped", cleanHighlightText(h.text || h.note));
    card.append(htext);
    const meta = el("div", "hmeta");
    meta.append(el("span", null, h.page ? "p." + h.page : "p.?"));
    if (h.tags && h.tags.length) meta.append(el("span", null, h.tags.join(", ")));
    const del = el("button", "del", "delete");
    del.addEventListener("click", (ev) => { ev.stopPropagation(); deleteHighlight(h.id); });
    meta.append(del);
    card.append(meta);
    if (h.page) card.addEventListener("click", () => gotoPage(h.page));
    box.appendChild(card);
    addMoreToggle(card, htext); // after insertion so overflow can be measured
  }
}

// Show a "more"/"less" toggle only when the (clamped) text actually overflows.
function addMoreToggle(card, htext) {
  if (htext.scrollHeight - htext.clientHeight <= 2) return; // fits in the clamp
  const toggle = el("button", "more", "more");
  toggle.addEventListener("click", (ev) => {
    ev.stopPropagation(); // don't trigger the card's jump-to-page
    const clamped = htext.classList.toggle("clamped");
    toggle.textContent = clamped ? "more" : "less";
  });
  card.insertBefore(toggle, card.querySelector(".hmeta"));
}

async function deleteHighlight(hid) {
  try {
    await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights/${encodeURIComponent(hid)}`, { method: "DELETE" });
    await refreshCurrentPaperMeta();
  } catch (e) {
    setStatus("delete failed: " + e.message, "error");
  }
}

async function refreshCurrentPaperMeta() {
  state.paper = await api(`/api/papers/${encodeURIComponent(state.paperId)}`);
  renderHighlights();
  redrawAllHighlights();
  await loadPapers();
  markActive(state.paperId);
}

// ---- Search ----------------------------------------------------------------

let searchTimer = null;
function onSearchInput() {
  // The semantic/keyword switch only matters once there's a query to run.
  $("#searchmode").hidden = !$("#q").value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 250);
}

async function runSearch() {
  const q = $("#q").value.trim();
  const box = $("#results");
  if (!q) { box.innerHTML = ""; return; }
  const mode = document.querySelector('input[name=mode]:checked').value;
  try {
    const rows = await api(`/api/search?q=${encodeURIComponent(q)}&mode=${mode}&k=10`);
    box.innerHTML = "";
    if (!rows.length) { box.appendChild(el("div", "empty", "No matches.")); return; }
    for (const r of rows) {
      const d = el("div", "result");
      const head = el("div");
      head.append(el("span", "rscore", r.score.toFixed(3) + "  "));
      head.append(document.createTextNode(r.title || r.paper_id));
      d.append(head);
      d.append(el("div", null, (r.text || r.note || "").slice(0, 160)));
      d.append(el("div", "rmeta", `${mode} · ${r.page ? "p." + r.page : "p.?"} · ${r.tier}`));
      d.addEventListener("click", () => openPaper(r.paper_id, r.page || undefined));
      box.appendChild(d);
    }
  } catch (e) {
    box.innerHTML = "";
    box.appendChild(el("div", "empty", "search error: " + e.message));
  }
}

async function reindex() {
  setStatus("reindexing…");
  try {
    const r = await api("/api/reindex", { method: "POST" });
    setStatus(`indexed ${r.indexed} highlight(s)`);
  } catch (e) {
    setStatus("reindex failed: " + e.message, "error");
  }
}

// ---- Theme (light / dark / night) ------------------------------------------

const THEMES = ["light", "dark", "night"];
const THEME_LABEL = { light: "☀ Light", dark: "☾ Dark", night: "✦ Night" };

function currentTheme() {
  const t = document.documentElement.getAttribute("data-theme");
  return THEMES.includes(t) ? t : "dark";
}

function setTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const btn = $("#theme");
  if (btn) { btn.textContent = THEME_LABEL[theme]; btn.title = `Theme: ${theme} — click to switch`; }
  try { localStorage.setItem("monal-theme", theme); } catch (e) { /* storage blocked */ }
}

function cycleTheme() {
  setTheme(THEMES[(THEMES.indexOf(currentTheme()) + 1) % THEMES.length]);
}

// ---- Wire up ---------------------------------------------------------------

setTheme(currentTheme()); // sync the button label with the already-applied theme
$("#theme").addEventListener("click", cycleTheme);
document.addEventListener("selectionchange", onSelectionChange);
$("#make-highlight").addEventListener("click", () => makeHighlight());
document.querySelectorAll("#swatches .swatch").forEach((b) => {
  // mousedown would clear the selection before we read it; click keeps it.
  b.addEventListener("click", () => makeHighlight(b.dataset.color));
});
setHlColor(state.hlColor); // mark the default swatch active
$("#q").addEventListener("input", onSearchInput);
document.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener("change", runSearch));
$("#reindex").addEventListener("click", reindex);

$("#pg-prev").addEventListener("click", () => gotoPage(state.currentPage - 1));
$("#pg-next").addEventListener("click", () => gotoPage(state.currentPage + 1));
$("#pg-num").addEventListener("change", (e) => gotoPage(Number(e.target.value)));
$("#zoom-in").addEventListener("click", () => zoomBy(1.2));
$("#zoom-out").addEventListener("click", () => zoomBy(1 / 1.2));
$("#zoom-pct").addEventListener("click", () => applyScale(1.0));
$("#zoom-fit").addEventListener("click", fitToWidth);
$("#zoom-fitpage").addEventListener("click", fitToPage);

// Keyboard: arrows page, +/- zoom (ignore while typing in a field).
document.addEventListener("keydown", (e) => {
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
  if (!state.pdfDoc) return;
  if (e.key === "ArrowRight" || e.key === "PageDown") { gotoPage(state.currentPage + 1); e.preventDefault(); }
  else if (e.key === "ArrowLeft" || e.key === "PageUp") { gotoPage(state.currentPage - 1); e.preventDefault(); }
  else if (e.key === "+" || e.key === "=") { zoomBy(1.2); e.preventDefault(); }
  else if (e.key === "-") { zoomBy(1 / 1.2); e.preventDefault(); }
});

// Ctrl/Cmd + wheel to zoom over the pages area.
$("#pages").addEventListener("wheel", (e) => {
  if (!(e.ctrlKey || e.metaKey) || !state.pdfDoc) return;
  e.preventDefault();
  zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
}, { passive: false });

// Keep the page counter in sync with the scroll position (rAF-throttled).
// Listen on both #pages and the window so it works whichever one scrolls.
$("#pages").addEventListener("scroll", scheduleCurrentPageUpdate, { passive: true });
window.addEventListener("scroll", scheduleCurrentPageUpdate, { passive: true });

let resizeTimer = null;
window.addEventListener("resize", () => {
  if (!state.fitMode || !state.pages.length) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (state.fitMode === "page") fitToPage();
    else fitToWidth();
  }, 150);
});

loadPapers().catch((e) => setStatus(e.message, "error"));
showWelcome();
