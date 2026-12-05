"use strict";

// PDF.js worker (must match the library version loaded in index.html).
pdfjsLib.GlobalWorkerOptions.workerSrc =
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const state = { paperId: null, paper: null, pageDivs: new Map() };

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
    const title = el("div", "ptitle", p.title || p.paper_id);
    const meta = el("div", "pmeta");
    const byline = (p.authors && p.authors.length) ? p.authors[0] + (p.authors.length > 1 ? " et al." : "") : "?";
    meta.append(`${byline}${p.year ? ", " + p.year : ""} · ${p.n_highlights} hl `);
    const pill = el("span", "pill" + (p.tier === "private" ? " private" : ""), p.tier);
    meta.append(pill);
    if (!p.has_pdf) meta.append(el("span", "pill", "no pdf"));
    li.append(title, meta);
    li.addEventListener("click", () => openPaper(p.paper_id));
    ul.appendChild(li);
  }
}

function markActive(paperId) {
  document.querySelectorAll("#papers li").forEach((li) => {
    li.classList.toggle("active", li.dataset.id === paperId);
  });
}

// ---- Open a paper: metadata, highlights, PDF -------------------------------

async function openPaper(paperId, jumpPage) {
  state.paperId = paperId;
  markActive(paperId);
  const paper = await api(`/api/papers/${encodeURIComponent(paperId)}`);
  state.paper = paper;
  $("#paper-title").textContent = paper.title || paper.paper_id;
  renderHighlights();

  const pages = $("#pages");
  pages.innerHTML = "";
  state.pageDivs.clear();
  if (!paper.has_pdf) {
    pages.appendChild(el("div", "empty", "No PDF on disk for this paper — highlights can still be viewed."));
    return;
  }
  await renderPdf(`/api/papers/${encodeURIComponent(paperId)}/pdf`, jumpPage);
}

async function renderPdf(url, jumpPage) {
  setStatus("loading pdf…");
  try {
    const pdf = await pdfjsLib.getDocument(url).promise;
    const pages = $("#pages");
    const scale = 1.4;
    for (let num = 1; num <= pdf.numPages; num++) {
      const page = await pdf.getPage(num);
      const viewport = page.getViewport({ scale });
      const pageDiv = el("div", "page");
      pageDiv.dataset.page = String(num);
      pageDiv.style.width = viewport.width + "px";
      pageDiv.style.height = viewport.height + "px";

      const canvas = el("canvas");
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      pageDiv.appendChild(canvas);

      const textLayer = el("div", "textLayer");
      pageDiv.appendChild(textLayer);
      pages.appendChild(pageDiv);
      state.pageDivs.set(num, pageDiv);

      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      const textContent = await page.getTextContent();
      pdfjsLib.renderTextLayer({ textContent, container: textLayer, viewport, textDivs: [] });
    }
    setStatus("");
    if (jumpPage && state.pageDivs.has(jumpPage)) {
      state.pageDivs.get(jumpPage).scrollIntoView({ behavior: "smooth", block: "start" });
    }
  } catch (e) {
    setStatus("pdf error: " + e.message, "error");
  }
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
  if (!text || !state.paperId || !sel.rangeCount) {
    floating.hidden = true;
    return;
  }
  // Only react to selections inside the PDF pages.
  if (!selectionPage(sel)) { floating.hidden = true; return; }
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) { floating.hidden = true; return; }
  floating.style.top = window.scrollY + rect.top - 40 + "px";
  floating.style.left = window.scrollX + rect.left + "px";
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
    del.addEventListener("click", () => deleteHighlight(h.id));
    meta.append(del);
    card.append(meta);
    if (h.page) card.addEventListener("click", (ev) => {
      if (ev.target.classList.contains("del")) return;
      if (state.pageDivs.has(h.page)) state.pageDivs.get(h.page).scrollIntoView({ behavior: "smooth", block: "start" });
    });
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
  // Keep the sidebar highlight-count in sync.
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

loadPapers().catch((e) => setStatus(e.message, "error"));
