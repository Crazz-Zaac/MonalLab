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

const state = {
  paperId: null,
  paper: null,
  pdfDoc: null,
  pages: [], // { num, div, base (scale-1 viewport), rendered }
  scale: 1.0,
  fitWidth: true,
  currentPage: 1,
  io: null, // IntersectionObserver for lazy render + current-page tracking
  pdfBaseUrl: null, // PDF endpoint without the ?repair flag
  repaired: false, // currently showing the server-repaired copy?
  repairTried: false, // have we already attempted a repair for this paper?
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

// ---- Open a paper ----------------------------------------------------------

async function openPaper(paperId, jumpPage) {
  state.paperId = paperId;
  markActive(paperId);
  const paper = await api(`/api/papers/${encodeURIComponent(paperId)}`);
  state.paper = paper;
  $("#paper-title").textContent = paper.title || paper.paper_id;
  renderHighlights();

  // Always attempt to load the PDF rather than trusting a (cacheable) has_pdf
  // flag — loadPdf distinguishes a genuine 404 from a render error.
  await loadPdf(`/api/papers/${encodeURIComponent(paperId)}/pdf`, jumpPage);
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
  setStatus(repaired ? "repairing pdf…" : "loading pdf…");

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
    if (state.fitWidth) state.scale = fitScale(base);

    state.io = new IntersectionObserver(onIntersect, {
      root: pagesEl, rootMargin: "200% 0px", threshold: [0, 0.5, 1],
    });
    state.pages = [];
    for (let num = 1; num <= pdf.numPages; num++) {
      const div = el("div", "page");
      div.dataset.page = String(num);
      sizePage(div, base);
      pagesEl.appendChild(div);
      const entry = { num, div, base, rendered: false };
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
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, avail / base.width));
}

function sizePage(div, base) {
  div.style.width = Math.floor(base.width * state.scale) + "px";
  div.style.height = Math.floor(base.height * state.scale) + "px";
}

function onIntersect(entries) {
  // Render pages that come near the viewport; track the most-visible page.
  let best = null;
  for (const e of entries) {
    const p = state.pages[Number(e.target.dataset.page) - 1];
    if (e.isIntersecting && p && !p.rendered) renderPage(p);
    if (e.isIntersecting && (!best || e.intersectionRatio > best.intersectionRatio)) best = e;
  }
  if (best) setCurrentPage(Number(best.target.dataset.page));
}

async function renderPage(p) {
  if (p.rendered || !state.pdfDoc) return;
  p.rendered = true;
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

    const textLayer = el("div", "textLayer");
    // PDF.js v3 positions every text span with calc(var(--scale-factor) * Npx);
    // without this the invisible selection layer is mis-scaled and selection
    // lands on the wrong glyphs (it even logs a --scale-factor error).
    textLayer.style.setProperty("--scale-factor", String(viewport.scale));
    p.div.appendChild(canvas);
    p.div.appendChild(textLayer);

    await page.render({
      canvasContext: canvas.getContext("2d"),
      viewport,
      transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null,
    }).promise;

    const textContent = await page.getTextContent();
    pdfjsLib.renderTextLayer({ textContent, container: textLayer, viewport, textDivs: [] });
  } catch (e) {
    // A render failure on the raw file is the real broken-xref signal (metadata
    // reads fine, content doesn't) — repair the whole document and reload once.
    if (maybeRepair(p.num)) return;
    // Already on the repaired copy: isolate this one page, keep the rest.
    p.div.innerHTML = "";
    p.div.appendChild(el("div", "pagefail", `Page ${p.num} could not be rendered`));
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

function applyScale(newScale, keepFit) {
  state.scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, newScale));
  if (!keepFit) state.fitWidth = false;
  const anchor = state.currentPage;
  for (const p of state.pages) {
    sizePage(p.div, p.base);
    // Drop rendered pixels so they re-render crisply at the new scale.
    p.div.innerHTML = "";
    p.rendered = false;
  }
  updateZoomLabel();
  // Re-render whatever is currently on screen, then keep our place.
  gotoPage(anchor);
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
  state.fitWidth = true;
  if (state.pages.length) applyScale(fitScale(state.pages[0].base), true);
}

// ---- Text selection → highlight -------------------------------------------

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

async function makeHighlight() {
  const sel = window.getSelection();
  const text = sel.toString().trim();
  const page = selectionPage(sel);
  if (!text) return;
  try {
    await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, page }),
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
    card.append(el("div", "htext", h.text || h.note));
    const meta = el("div", "hmeta");
    meta.append(el("span", null, h.page ? "p." + h.page : "p.?"));
    if (h.tags && h.tags.length) meta.append(el("span", null, h.tags.join(", ")));
    const del = el("button", "del", "delete");
    del.addEventListener("click", (ev) => { ev.stopPropagation(); deleteHighlight(h.id); });
    meta.append(del);
    card.append(meta);
    if (h.page) card.addEventListener("click", () => gotoPage(h.page));
    box.appendChild(card);
  }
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
  await loadPapers();
  markActive(state.paperId);
}

// ---- Search ----------------------------------------------------------------

let searchTimer = null;
function onSearchInput() {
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

// ---- Wire up ---------------------------------------------------------------

document.addEventListener("selectionchange", onSelectionChange);
$("#make-highlight").addEventListener("click", makeHighlight);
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

let resizeTimer = null;
window.addEventListener("resize", () => {
  if (!state.fitWidth || !state.pages.length) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(fitToWidth, 150);
});

loadPapers().catch((e) => setStatus(e.message, "error"));
