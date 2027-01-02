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

// The five highlight colours: the one place they are defined. The same in every
// theme (a highlight is data, not chrome). The CSS swatches read them as
// --swatch-<name>, set on the page at startup below.
const HL_SOLID = {
  yellow: "#ffd54a", green: "#78dc78", blue: "#78b4ff",
  pink: "#ff8cbe", orange: "#ffaa5a",
};
const hexRgba = (hex, a) => `rgba(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")}, ${a})`;
// Translucent fills for drawing saved highlights back onto the page (orange a
// touch stronger, as it always was).
const HL_COLORS = Object.fromEntries(Object.entries(HL_SOLID)
  .map(([name, hex]) => [name, hexRgba(hex, name === "orange" ? "0.40" : "0.38")]));
for (const [name, hex] of Object.entries(HL_SOLID)) {
  document.documentElement.style.setProperty(`--swatch-${name}`, hex);
}
// A highlight's colour is one of the names above, or "#rrggbb" you picked.
const isHexColor = (c) => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c);
const hlSolid = (c) => (isHexColor(c) ? c.toLowerCase() : HL_SOLID[c] || HL_SOLID.yellow);
// The Highlights page's colour filter: a name, or "custom" for any picked colour.
const hlColorIs = (h, c) => (c === "custom" ? isHexColor(h.color) : h.color === c);
// How strongly a highlight's colour is laid over the text: its own opacity, or
// the default (orange a touch stronger, as it always was).
const HL_ALPHA_DEFAULT = 0.38;
const hlAlphaOf = (c, a) => (typeof a === "number" && a > 0 && a <= 1 ? a : c === "orange" ? 0.4 : HL_ALPHA_DEFAULT);
function hlFill(c, a) {
  const hex = hlSolid(c);
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${hlAlphaOf(c, a)})`;
}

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
  // The five highlight colours, shared by the text popover and the Highlight
  // tool; the colour picker replaces the selected one with "#rrggbb".
  hlPalette: ["yellow", "green", "blue", "pink", "orange"],
  hlAlpha: 0.38,     // how strongly new text highlights colour the text
  cites: null, // { style, byKey: Map } parsed bibliography for the open paper
  outline: null, // { source, sections } section outline (#65)
  citegraph: null, // { references, cited_by } citation graph (#61)
  figures: null, // { figures } figure/table gallery (#63)
};

// The zoom you chose last (Width, Page, or a zoom of your own) opens the next
// paper and survives a reload.
const ZOOM_KEY = "monal-zoom";
function saveZoom() {
  const v = state.fitMode ? { mode: state.fitMode } : { mode: "manual", scale: state.scale };
  try { localStorage.setItem(ZOOM_KEY, JSON.stringify(v)); } catch (e) { /* not kept */ }
}
function restoreZoom() {
  let v = null;
  try { v = JSON.parse(localStorage.getItem(ZOOM_KEY)); } catch (e) { /* none or unreadable */ }
  if (!v || typeof v !== "object") return;
  if (v.mode === "width" || v.mode === "page") state.fitMode = v.mode;
  else if (v.mode === "manual" && Number.isFinite(v.scale) && v.scale > 0) {
    state.fitMode = null;
    state.scale = clampScale(v.scale);
  }
}
restoreZoom();

// A broken xref lets PDF.js read metadata but fail mid-render; ask the server to
// rebuild the file with pypdf and reload once. Returns true if a repair started.
function maybeRepair(fromPage) {
  if (state.repaired || state.repairTried || !state.pdfBaseUrl) return false;
  state.repairTried = true;
  setStatus("repairing pdf…");
  loadPdf(state.pdfBaseUrl, fromPage || state.currentPage, true);
  return true;
}

// Messages arrive as a toast at the foot of the page. It is a live region, so
// screen readers hear it too. It clears itself after a while, but not while the
// pointer or focus is on it. Errors stay up longer, and so does a message that
// offers something to do (an Undo button appended after it), so it can be reached.
const STATUS_MS = { info: 7000, error: 15000 };
let statusTimer = null;
function setStatus(msg, kind) {
  const s = $("#status");
  s.textContent = msg || "";
  if (kind === "error") s.setAttribute("data-kind", "error");
  else s.removeAttribute("data-kind");
  clearTimeout(statusTimer);
  if (!msg) return;
  let shown = kind === "error" ? STATUS_MS.error : STATUS_MS.info;
  const clear = () => {
    let busy = false;
    try { busy = s.matches(":hover") || s.matches(":focus-within"); } catch (e) { /* no :hover here */ }
    if (busy) statusTimer = setTimeout(clear, 2000);
    else if (shown < STATUS_MS.error && s.querySelector("button")) {
      statusTimer = setTimeout(clear, STATUS_MS.error - shown);
      shown = STATUS_MS.error;
    } else { s.textContent = ""; s.removeAttribute("data-kind"); }
  };
  statusTimer = setTimeout(clear, shown);
}

// The toast clears the drawing tools' pill by the pill's real height (its 20 px
// off the foot plus a 12 px gap): on a narrow page a sideways scrollbar makes
// it taller than the 54 px the CSS fallback assumes. With the colour menu open
// above the pill (12 px up), it clears that too, or "Pen mark erased" would sit
// over the colours.
function toastClearance() {
  const bar = $("#ink-bar"), menu = $("#ink-menu");
  const h = bar ? bar.offsetHeight : 0;
  if (!h) return;
  const m = menu && !menu.hidden ? menu.offsetHeight : 0;
  document.documentElement.style.setProperty("--toast-clear", `${h + 32 + (m ? m + 12 : 0)}px`);
}
if (typeof ResizeObserver !== "undefined" && $("#ink-bar")) {
  const ro = new ResizeObserver(toastClearance);
  ro.observe($("#ink-bar"));
  if ($("#ink-menu")) ro.observe($("#ink-menu")); // shown or hidden, its size changes
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch (e) { /* ignore */ }
    const err = new Error(detail);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

// The frontend is served from disk and so is always current, while `monal
// serve` can be a process started before a route existed. A 404 on a route
// (rather than on a paper id) means exactly that, and the fix is a restart —
// worth saying, because the bare console 404 explains nothing.
const STALE_SERVER = "this build of the UI is newer than the running server — restart `monal serve`";

function looksLikeOldServer(e) {
  return !!e && e.status === 404;
}

function featureError(e, what) {
  return looksLikeOldServer(e) ? `${what} needs a newer server: ${STALE_SERVER}` : e.message;
}


// ---- Claims (#102) ------------------------------------------------------------
// The literature by idea: each claim lists the highlights (or whole papers)
// that support, challenge or extend it, why their findings differ and the gap
// left; the gaps lead to the research question. Stored in claims.json; the
// client holds the whole document and saves it back. Text edits save after a
// pause without re-rendering (so typing isn't interrupted); structural changes
// save at once and re-render from the server's resolved copy.

const clView = { data: null, saveTimer: null, focus: null, loading: null, unavailable: false };
const CL_RELATIONS = [["supports", "Supports"], ["challenges", "Challenges"], ["extends", "Extends"]];
const clRelLabel = (r) => (CL_RELATIONS.find((x) => x[0] === r) || [r, r])[1];
const clShort = (t, n = 60) => (t && t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t || "Untitled claim");
const clNewId = () => "c-" + Math.random().toString(16).slice(2, 10);

async function loadClaims(force = false) {
  if (clView.data && !force) return clView.data;
  if (clView.loading && !force) return clView.loading;
  clView.loading = api("/api/claims").then((d) => {
    clView.data = d;
    clView.unavailable = false;
    syncClaimsCount();
    return d;
  }).finally(() => { clView.loading = null; });
  return clView.loading;
}

function syncClaimsCount() {
  const n = clView.data ? clView.data.claims.length : 0;
  $("#nav-claims").textContent = n || "";
}

// What is stored: the document without what the server resolved.
function claimsDoc() {
  const d = clView.data;
  return {
    question: d.question || "",
    claims: d.claims.map((c) => ({
      id: c.id, text: c.text || "", differ: c.differ || "", gap: c.gap || "", from: c.from || null,
      links: c.links.map((l) => ({
        paper_id: l.paper_id, highlight_id: l.highlight_id || "", relation: l.relation, note: l.note || "",
      })),
    })),
  };
}

async function saveClaims({ rerender = true } = {}) {
  clearTimeout(clView.saveTimer);
  clView.saveTimer = null;
  if (!clView.data) return;
  try {
    const out = await api("/api/claims", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(claimsDoc()),
    });
    // After typing, keep the local copy (the page's fields are bound to it);
    // after a structural change, take the server's resolved one.
    if (rerender) clView.data = out;
    else clView.data.candidates = out.candidates;
    if (out.kept) delete clView.data.problem; // the file is readable again
    syncClaimsCount();
    if (rerender && currentView === "claims") renderClaimsView();
    if (currentView === "reader") renderHighlights();
    if (state.paperId) refreshCurrentPaperMeta().catch(() => {});
    setStatus(out.kept ? `claims saved; the unreadable file was kept as ${out.kept}` : "claims saved");
  } catch (e) {
    setStatus("could not save claims: " + e.message, "error");
  }
}

function saveClaimsSoon() {
  clearTimeout(clView.saveTimer);
  clView.saveTimer = setTimeout(() => saveClaims({ rerender: false }), 600);
}

async function renderClaimsView() {
  const list = $("#cl-list");
  if (!clView.data) {
    list.innerHTML = "";
    list.append(el("p", "muted", "Loading…"));
    try {
      await loadClaims();
    } catch (e) {
      list.innerHTML = "";
      list.append(el("p", "addp-msg error",
        looksLikeOldServer(e) ? `Claims need a newer server: ${STALE_SERVER}` : "could not load claims: " + e.message));
      return;
    }
    if (currentView !== "claims") return;
  }
  const d = clView.data;
  const q = $("#cl-question");
  if (document.activeElement !== q) q.value = d.question || "";
  $("#cl-count").textContent = d.claims.length ? plural(d.claims.length, "claim") : "";
  renderClaimCandidates();
  list.innerHTML = "";
  // claims.json couldn't be read (a slip editing it by hand?): nothing is lost,
  // the next save keeps the file aside, but the page shouldn't look empty silently.
  if (d.problem) {
    list.append(el("p", "notice", `${d.problem}. Your claims there aren't shown. `
      + "Fix the file and reload, or carry on: saving keeps it as claims.json.unreadable-… beside it."));
  }
  if (!d.claims.length) {
    // What the page is for, and two ways to begin.
    const empty = el("div", "cl-empty");
    empty.append(el("p", "cl-empty-h", "No claims yet"));
    const steps = el("ol", "cl-empty-steps");
    steps.append(
      el("li", null, "Write a claim your review makes in the box above, e.g. “Hyperbolic embeddings suit tree-like graphs”."),
      el("li", null, "Or tag a highlight “claim” while reading: it shows up here, ready to make a claim of."),
      el("li", null, "Then link highlights or whole papers to it as supporting, challenging or extending it."));
    empty.append(steps);
    list.append(empty);
  }
  d.claims.forEach((c, i) => list.append(claimCard(c, i)));
  if (clView.focus) {
    const card = list.querySelector(`[data-claim="${CSS && CSS.escape ? CSS.escape(clView.focus) : clView.focus}"]`);
    clView.focus = null;
    if (card) {
      if (card.scrollIntoView) card.scrollIntoView({ block: "center" });
      card.classList.add("flash");
      setTimeout(() => card.classList.remove("flash"), 1600);
    }
  }
}

// Highlights tagged "claim" that aren't a claim yet: one click makes each one.
function renderClaimCandidates() {
  const box = $("#cl-candidates");
  box.innerHTML = "";
  const cands = (clView.data && clView.data.candidates) || [];
  if (!cands.length) return;
  box.append(el("h2", "cl-cand-head", `Highlights tagged “claim” (${cands.length})`));
  for (const c of cands) {
    const row = el("div", "cl-cand");
    row.append(el("span", "cl-cand-text", `“${clShort(c.text, 160)}”`), el("span", "muted", `${c.cite}, p. ${c.page || "?"}`));
    const b = el("button", null, "Make it a claim");
    b.type = "button";
    b.addEventListener("click", () => {
      clView.data.claims.push({
        id: clNewId(), text: clShort(c.text, 300), differ: "", gap: "",
        from: { paper_id: c.paper_id, highlight_id: c.highlight_id },
        links: [{ paper_id: c.paper_id, highlight_id: c.highlight_id, relation: "supports", note: "" }],
      });
      saveClaims();
    });
    row.append(b);
    box.append(row);
  }
}

function claimCard(c, i) {
  const d = clView.data;
  const card = el("article", "cl-card");
  card.dataset.claim = c.id;
  const head = el("div", "cl-head");
  head.append(el("span", "cl-num", `${i + 1}.`));
  const text = el("input", "cl-text");
  text.type = "text";
  text.value = c.text || "";
  text.placeholder = "The claim";
  text.setAttribute("aria-label", `Claim ${i + 1}`);
  text.addEventListener("input", () => { c.text = text.value; saveClaimsSoon(); });
  head.append(text);
  const move = (by, label, glyph) => {
    const b = el("button", "cl-move", glyph);
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.disabled = i + by < 0 || i + by >= d.claims.length;
    b.addEventListener("click", () => {
      const [it] = d.claims.splice(i, 1);
      d.claims.splice(i + by, 0, it);
      saveClaims();
    });
    return b;
  };
  head.append(move(-1, "Move up", "↑"), move(1, "Move down", "↓"));
  if (projView.projects.length > 1) {
    const cp = el("button", "cl-copy", "copy to…");
    cp.type = "button";
    cp.title = "Copy this claim, with its evidence links, to another project";
    cp.addEventListener("click", () => copyToProject({ claims: [c.id] }, `The claim “${(c.text || "").slice(0, 60)}”`));
    head.append(cp);
  }
  const del = el("button", "del", "delete");
  del.type = "button";
  del.title = "Delete this claim (its evidence stays in the library)";
  del.addEventListener("click", () => {
    if (!del.classList.contains("confirm")) {
      del.classList.add("confirm");
      del.textContent = "Delete?";
      setTimeout(() => { del.classList.remove("confirm"); del.textContent = "delete"; }, 4000);
      return;
    }
    d.claims.splice(i, 1);
    saveClaims();
  });
  head.append(del);
  card.append(head);
  // The experiments and datasets that test it or use it (#158).
  if (c.uses && (c.uses.experiments.length || c.uses.datasets.length)) {
    const u = el("div", "cl-uses");
    u.append(el("span", "cl-uses-label", "Tested in"), usesLinks(c.uses));
    card.append(u);
  }

  const groups = el("div", "cl-groups");
  for (const [rel, label] of CL_RELATIONS) {
    const links = c.links.filter((l) => l.relation === rel);
    const g = el("section", "cl-group");
    g.dataset.rel = rel;
    g.append(el("h3", "cl-rel", `${label} (${links.length})`));
    if (!links.length) g.append(el("p", "muted cl-none", "—"));
    for (const l of links) g.append(claimEvidence(c, l));
    groups.append(g);
  }
  card.append(groups);

  const add = el("button", "cl-add", "+ Add evidence");
  add.type = "button";
  add.addEventListener("click", () => openEvidencePicker(card, c, add));
  card.append(add);

  for (const [key, label, hint] of [
    ["differ", "Why findings differ", "Design, sample, measures…"],
    ["gap", "Gap: what this leaves open", "What no paper here answers yet"],
  ]) {
    const lab = el("label", "cl-field", label);
    const ta = el("textarea");
    ta.rows = 2;
    ta.dataset.field = key;
    ta.placeholder = hint;
    ta.value = c[key] || "";
    ta.addEventListener("input", () => { c[key] = ta.value; saveClaimsSoon(); });
    lab.append(ta);
    card.append(lab);
  }
  return card;
}

function claimEvidence(c, l) {
  const item = el("div", "cl-ev");
  if (l.missing) item.classList.add("missing");
  const href = `#/paper/${encodeURIComponent(l.paper_id)}` + (l.highlight_id ? `?hl=${encodeURIComponent(l.highlight_id)}` : "");
  const a = el("a", "cl-ev-link");
  a.setAttribute("href", href);
  a.append(el("span", "cl-ev-cite", l.cite || l.paper_id));
  const what = l.missing
    ? (l.highlight_id ? "highlight deleted" : "paper not in the library")
    : l.text ? `“${clShort(l.text, 180)}”${l.page ? ` p. ${l.page}` : ""}` : l.title || "whole paper";
  a.append(el("span", "cl-ev-text", what));
  item.append(a);
  const sel = el("select", "cl-ev-rel");
  sel.setAttribute("aria-label", "Relation");
  for (const [rel, label] of CL_RELATIONS) {
    const o = el("option", null, label);
    o.value = rel;
    o.selected = l.relation === rel;
    sel.append(o);
  }
  sel.addEventListener("change", () => { l.relation = sel.value; saveClaims(); });
  const rm = el("button", "cl-ev-rm", "×");
  rm.type = "button";
  rm.setAttribute("aria-label", "Remove this evidence from the claim");
  rm.addEventListener("click", () => { c.links.splice(c.links.indexOf(l), 1); saveClaims(); });
  item.append(sel, rm);
  return item;
}

// Search the library's highlights and papers; add one with its relation.
async function openEvidencePicker(card, c, button) {
  const old = card.querySelector(".cl-picker");
  if (old) { old.remove(); return; }
  const box = el("div", "cl-picker");
  const input = el("input", "filter-input");
  input.type = "search";
  input.placeholder = "Search your highlights and papers";
  input.setAttribute("aria-label", "Search your highlights and papers");
  const results = el("div", "cl-results");
  box.append(input, results);
  button.parentNode.insertBefore(box, button.nextSibling);
  input.focus();
  let hls = [];
  try { hls = await ensureHighlights(); } catch (e) { /* papers only */ }
  const has = (pid, hid) => c.links.some((l) => l.paper_id === pid && (l.highlight_id || "") === (hid || ""));
  const show = () => {
    const q = (input.value || "").trim().toLowerCase();
    results.innerHTML = "";
    const pool = [
      ...hls.filter((h) => h.kind !== "ink").map((h) => ({
        paper_id: h.paper_id, highlight_id: h.id, label: `“${clShort(cleanHighlightText(h.text || h.note), 140)}”`,
        cite: byline(h), hay: `${h.text || ""} ${h.note || ""} ${h.title || ""}`.toLowerCase(),
      })),
      ...lib.papers.map((p) => ({
        paper_id: p.paper_id, highlight_id: "", label: `${p.title || p.paper_id} (whole paper)`,
        cite: byline(p), hay: `${p.title || ""} ${(p.authors || []).join(" ")}`.toLowerCase(),
      })),
    ].filter((x) => !has(x.paper_id, x.highlight_id) && (!q || x.hay.includes(q))).slice(0, 8);
    if (!pool.length) results.append(el("p", "muted", q ? "Nothing matches." : "No highlights or papers yet."));
    for (const x of pool) {
      const row = el("div", "cl-result");
      row.append(el("span", "cl-ev-cite", x.cite), el("span", "cl-ev-text", x.label));
      const acts = el("span", "cl-result-acts");
      for (const [rel, label] of CL_RELATIONS) {
        const b = el("button", null, label);
        b.type = "button";
        b.dataset.rel = rel;
        b.addEventListener("click", () => {
          c.links.push({ paper_id: x.paper_id, highlight_id: x.highlight_id, relation: rel, note: "" });
          saveClaims();
        });
        acts.append(b);
      }
      row.append(acts);
      results.append(row);
    }
  };
  input.addEventListener("input", show);
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); box.remove(); button.focus(); } });
  show();
}

// --- from the Reader: which claims a highlight is evidence for, and linking it

// From the claims document once loaded, else from the open paper, which the
// server sends with the claims it is evidence for.
function claimsFor(paperId, highlightId) {
  if (!clView.data) {
    const p = state.paper;
    if (!p || p.paper_id !== paperId) return [];
    return (p.claims || [])
      .filter((x) => highlightId === undefined || (x.highlight_id || "") === highlightId)
      .map((x) => ({ claim: { id: x.id, text: x.text }, relation: x.relation }));
  }
  const out = [];
  for (const c of clView.data.claims) {
    for (const l of c.links) {
      if (l.paper_id === paperId && (highlightId === undefined || (l.highlight_id || "") === highlightId)) {
        out.push({ claim: c, relation: l.relation });
      }
    }
  }
  return out;
}

function claimChips(paperId, highlightId) {
  const found = claimsFor(paperId, highlightId);
  if (!found.length) return null;
  const row = el("div", "hl-claims");
  for (const { claim, relation } of found) {
    const a = el("a", "hl-claim", `${clRelLabel(relation)}: ${clShort(claim.text, 48)}`);
    a.setAttribute("href", `#/claims?c=${encodeURIComponent(claim.id)}`);
    a.setAttribute("title", claim.text);
    a.addEventListener("click", (e) => e.stopPropagation());
    row.append(a);
  }
  return row;
}

async function toggleClaimLinker(card, h) {
  const old = card.querySelector(".hl-claim-form");
  if (old) { old.remove(); return; }
  // The claims to choose from (the Claims page may not have been opened yet).
  if (!clView.data) { try { await loadClaims(); } catch (e) { /* only "new claim" */ } }
  if (card.querySelector(".hl-claim-form")) return; // a second click while loading
  const form = el("div", "hl-claim-form");
  form.addEventListener("click", (e) => e.stopPropagation());
  const which = el("select");
  which.setAttribute("aria-label", "Claim");
  const fresh = el("option", null, "＋ New claim from this highlight");
  fresh.value = "";
  which.append(fresh);
  const known = (clView.data && clView.data.claims) || [];
  for (const c of known) {
    const o = el("option", null, clShort(c.text, 70));
    o.value = c.id;
    which.append(o);
  }
  which.value = known.length ? known[0].id : ""; // an existing claim, if there is one
  const rel = el("select");
  rel.setAttribute("aria-label", "Relation");
  for (const [r, label] of CL_RELATIONS) {
    const o = el("option", null, label);
    o.value = r;
    rel.append(o);
  }
  const go = el("button", "primary", "Link");
  go.type = "button";
  go.addEventListener("click", async () => {
    try { await loadClaims(); } catch (e) { setStatus("claims need a newer server: " + STALE_SERVER, "error"); return; }
    const link = { paper_id: state.paperId, highlight_id: h.id, relation: rel.value, note: "" };
    let claim = clView.data.claims.find((c) => c.id === which.value);
    if (!claim) {
      claim = { id: clNewId(), text: clShort(cleanHighlightText(h.text || h.note), 300), differ: "", gap: "",
        from: { paper_id: state.paperId, highlight_id: h.id }, links: [] };
      clView.data.claims.push(claim);
    }
    if (!claim.links.some((l) => l.paper_id === link.paper_id && l.highlight_id === link.highlight_id)) {
      claim.links.push(link);
    }
    await saveClaims();
    setStatus(`linked to “${clShort(claim.text, 40)}” as ${clRelLabel(link.relation).toLowerCase()}`);
  });
  form.append(which, rel, go);
  const meta = card.querySelector(".hmeta");
  meta.parentNode.insertBefore(form, meta.nextSibling);
  which.focus();
}

// ---- Library data (shared by Home, Papers, Highlights) ---------------------

const lib = {
  papers: [], // /api/papers summaries
  byId: new Map(),
  highlights: null, // /api/highlights, fetched on first need
};

async function refreshLibrary() {
  lib.papers = await api("/api/papers");
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  projCount("papers", lib.papers.length);
  lib.highlights = null; // counts may have changed; refetch lazily
  const total = lib.papers.reduce((n, p) => n + (p.n_highlights || 0), 0);
  $("#nav-papers").textContent = lib.papers.length || "";
  $("#nav-highlights").textContent = total || "";
  syncFetchButton();
  syncResumeLink(); // its paper may be new, renamed or gone
  if (currentView && currentView !== "reader") renderCurrentView();
}

async function ensureHighlights() {
  if (lib.highlights) return lib.highlights;
  try {
    lib.highlights = await api("/api/highlights");
  } catch (e) {
    // An older server (started before /api/highlights existed) still serves
    // every paper; assemble the list from those so the page never goes blank.
    const withHl = lib.papers.filter((p) => p.n_highlights);
    const full = await Promise.all(withHl.map((p) => api(`/api/papers/${encodeURIComponent(p.paper_id)}`)));
    lib.highlights = full.flatMap((p) => (p.highlights || []).filter(hlListed).map((h) => ({
      ...h, paper_id: p.paper_id, title: p.title, authors: p.authors, year: p.year, tier: p.tier,
    }))).sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
    setStatus("restart `monal serve` to finish the update");
  }
  return lib.highlights;
}

const byline = (p) => {
  const a = (p && p.authors) || [];
  const who = a.length ? a[0].split(/\s+/).pop() + (a.length > 1 ? " et al." : "") : "Unknown authors";
  return who + (p && p.year ? ` (${p.year})` : "");
};

function timeAgo(ms) {
  if (!ms) return "Never";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "Just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86400);
  if (d === 1) return "Yesterday";
  if (d < 30) return `${d} days ago`;
  return new Date(ms).toLocaleDateString();
}

// Where you stopped in each paper, kept in this browser only (per-viewer
// convenience, not library data — the sidecars stay the source of truth).
const READING_KEY = "monal-reading";
function readingMemory() {
  try { return JSON.parse(localStorage.getItem(READING_KEY)) || {}; } catch (e) { return {}; }
}
function rememberReading(paperId, page, pages) {
  if (!paperId) return;
  const m = readingMemory();
  m[paperId] = { page: page || 1, pages: pages || (m[paperId] && m[paperId].pages) || null, t: Date.now() };
  try { localStorage.setItem(READING_KEY, JSON.stringify(m)); } catch (e) { /* storage blocked */ }
}
function lastReadPaper() {
  const m = readingMemory();
  let best = null;
  for (const [id, r] of Object.entries(m)) {
    if (!lib.byId.has(id)) continue; // deleted since
    if (!best || r.t > m[best].t) best = id;
  }
  return best;
}

// The menu's way back to the paper you were reading. Hidden while you are in
// it (Papers is marked instead) and when there is nothing to go back to.
function syncResumeLink() {
  const a = $("#nav-reader");
  const id = lib.byId.has(state.paperId) ? state.paperId : lastReadPaper();
  a.hidden = !id || currentView === "reader";
  if (!id) return;
  const title = lib.byId.get(id).title || id;
  a.href = "#/paper/" + encodeURIComponent(id);
  a.title = "Resume reading: " + title;
  $("#nav-reader-title").textContent = title;
}

// ---- Router -----------------------------------------------------------------
// #/home · #/papers?show=&has= · #/highlights?q=&paper= · #/matrix · #/paper/<id>?page=N

const VIEWS = ["papers", "highlights", "map", "matrix", "claims", "notes", "writing", "experiments", "datasets", "visualization", "trash", "settings", "reader"];
// Views of the Experiments space (#158); the rest are Literature.
const EXP_VIEWS = new Set(["experiments", "datasets", "visualization"]);
let currentView = null;
let readerNeedsRefit = false;
let readerScrollTop = 0; // display:none drops the scroll offset; keep it ourselves

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, qs] = raw.split("?");
  const parts = path.split("/").filter(Boolean);
  const params = new URLSearchParams(qs || "");
  // Suggested is a tab of Papers now; its old route still lands there.
  if (parts[0] === "suggested") return { view: "papers", tab: "suggested", legacy: true, params };
  if (parts[0] === "papers") {
    return { view: "papers", tab: parts[1] === "suggested" ? "suggested" : "library", params };
  }
  if (parts[0] === "paper" && parts[1]) {
    return {
      view: "reader", paperId: decodeURIComponent(parts[1]),
      page: Number(params.get("page")) || undefined,
      hl: params.get("hl") || undefined, params,
    };
  }
  if (parts[0] === "vision") return { view: "vision", id: parts[1] || null, params };
  if (parts[0] === "writing") return { view: "writing", id: parts[1] ? decodeURIComponent(parts[1]) : null, params };
  if (parts[0] === "notes" || parts[0] === "notebook") return { view: "notes", id: parts[1] ? decodeURIComponent(parts[1]) : null, params };
  if (EXP_VIEWS.has(parts[0])) return { view: parts[0], id: parts[1] ? decodeURIComponent(parts[1]) : null, params };
  // Home and Papers are one page now: #/home (and anything unknown) lands there.
  if (!VIEWS.includes(parts[0])) {
    return { view: "papers", tab: "library", params, unknown: parts[0] && parts[0] !== "home" ? path : null };
  }
  return { view: parts[0], params };
}

// ---- The menu: every page in one column -------------------------------------------
// Literature, Review, Experiments and Visualization are sections of one menu
// now, not spaces to switch between.
function showView(view) {
  narrowState.navOpen = false; // a page chosen from the menu laid over it folds it
  if (currentView === "reader" && view !== "reader") readerScrollTop = $("#pages").scrollTop;
  if (currentView === "writing" && view !== "writing" && wr.saveTimer) wrSaveNow();
  const wasHidden = currentView !== "reader";
  currentView = view;
  for (const v of VIEWS) $("#view-" + v).hidden = v !== view;
  if (view === "reader" && wasHidden && state.pages.length) {
    if (state.pendingPage) gotoPage(state.pendingPage, true);
    else $("#pages").scrollTop = readerScrollTop;
  }
  document.querySelectorAll(".navlink[data-view], #nav-trash-link, #nav-settings-link").forEach((a) => {
    // Visualization's three links share a view: only the open workspace is current.
    if (a.dataset.view === view && (!a.dataset.vmode || a.dataset.vmode === visionView.mode)) a.setAttribute("aria-current", "page");
    // An open paper is inside Papers: "true" marks the section, not the page.
    else if (view === "reader" && a.dataset.view === "papers") a.setAttribute("aria-current", "true");
    // The trash lives inside Settings now.
    else if (view === "trash" && a.id === "nav-settings-link") a.setAttribute("aria-current", "true");
    else a.removeAttribute("aria-current");
  });
  if (view !== "notes") document.querySelectorAll(".nav-note[aria-current]").forEach((a) => a.removeAttribute("aria-current"));
  syncResumeLink();
  applyNavLayout();
  if (view !== "visualization") pauseVision();
  if (view !== "reader") {
    $("#floating").hidden = true;
    hideCiteCard();
    if (activeCapture) activeCapture.cancel();
  } else if (readerNeedsRefit && state.pages.length) {
    // The window was resized while the reader was hidden (0 px wide), so the
    // fit was skipped then; redo it now that the pages have a real width.
    readerNeedsRefit = false;
    if (state.fitMode === "page") fitToPage(); else if (state.fitMode === "width") fitToWidth();
  }
  const titles = { home: "Home", papers: "Papers", highlights: "Highlights", map: "Topic map", matrix: "Synthesis table", claims: "Argument map", notes: "Notes", writing: "Writing", experiments: "Experiments", datasets: "Datasets", visualization: VISION_TITLES[visionView.mode], trash: "Trash", settings: "Settings", reader: (state.paper && state.paper.title) || "Reader" };
  document.title = `${titles[view]} · ${projView.active ? projName() + " · " : ""}MonalLab`;
}

async function route() {
  // An experiment being edited, with changes not saved: going elsewhere asks first.
  if (exRec.editing && exRecChangeCount() && location.hash !== exRec.hash) {
    const n = exRecChangeCount();
    if (!await appConfirm({ title: "Leave without saving?", message: `${plural(n, "unsaved change")} to this experiment will be lost.`,
      ok: "Discard changes", danger: true })) {
      try { history.replaceState(null, "", exRec.hash); } catch (e) { /* no history */ }
      return;
    }
    exRec.editing = false;
  }
  // Settings with changes not saved: going elsewhere asks first; Stay keeps the page.
  if (currentView === "settings" && parseRoute().view !== "settings" && stDirty()) {
    if (!await leaveSettings()) {
      try { history.replaceState(null, "", "#/settings"); } catch (e) { /* no history */ }
      return;
    }
  }
  // A dialog belongs to the page it was opened on: going elsewhere (a link,
  // Back) closes it. Focus moves with the page, so it isn't put back.
  if (addp.open) closeAddPaper(false);
  if (zot.open) closeZotero(false);
  if (dg.open) closeDigitizer(false);
  if (crView.open) closeCredits(false);
  if (exView.saveTimer) await exSaveNow(); // an edit waiting to be saved goes first
  if (nb.saveTimer) await nbSaveNow();
  const r = parseRoute();
  if (r.legacy) {
    location.replace("#/papers/suggested");
    return;
  }
  if (r.view === "reader" && !r.paperId) {
    const id = state.paperId || lastReadPaper();
    location.replace(id ? "#/paper/" + encodeURIComponent(id) : "#/papers");
    return;
  }
  if (r.view === "vision") {
    // Its earlier name and addresses (#/vision/images, …) still land here.
    const mode = r.id === "images" || !VISION_MODES.includes(r.id) ? "browse" : r.id;
    location.replace("#/visualization/" + mode);
    return;
  }
  if (r.view === "visualization") visionView.mode = VISION_MODES.includes(r.id) ? r.id : "browse";
  showView(r.view);
  if (r.unknown) setStatus(`There's no page at #/${r.unknown}; here are your papers.`);
  if (r.view === "visualization") return openVision(r.params);
  if (r.view === "highlights") {
    hlsView.q = r.params.get("q") || "";
    hlsView.paper = r.params.get("paper") || null;
    hlsView.tag = r.params.get("tag") || null;
    hlsView.kind = ["text", "ink"].includes(r.params.get("kind")) ? r.params.get("kind") : "all";
    $("#hls-q").value = hlsView.q;
    if (focusHighlightSearch) { focusHighlightSearch = false; $("#hls-q").focus(); }
  } else if (r.view === "papers") {
    readPapersRoute(r.params, r.tab);
  } else if (r.view === "matrix") {
    // Tag-bound cells are derived from highlights, so a matrix cached from an
    // earlier visit can be stale after tagging. Always re-fetch on entry.
    mxView.data = null;
  } else if (r.view === "map") {
    // Status and tags change elsewhere; the server's layout cache makes this cheap.
    mapView.data = null;
  } else if (r.view === "notes") {
    nb.want = r.id;
  } else if (r.view === "claims") {
    // Evidence is resolved against highlights that may have changed: refetch,
    // unless an edit is still waiting to be saved.
    if (!clView.saveTimer) clView.data = null;
    clView.focus = r.params.get("c") || null;
  }
  if (r.view === "reader") {
    if (r.paperId !== state.paperId) await openPaper(r.paperId, r.page);
    else {
      rnRefresh(); // the note may have been written in Notes meanwhile
      if (r.page) gotoPage(r.page);
    }
    if (r.hl) flashHighlight(r.hl);
    return;
  }
  renderCurrentView();
}

function renderCurrentView() {
  if (currentView === "papers") renderPapers();
  else if (currentView === "highlights") renderHighlightsView();
  else if (currentView === "matrix") renderMatrixView();
  else if (currentView === "map") renderMapView();
  else if (currentView === "claims") renderClaimsView();
  else if (currentView === "notes") renderNotesView();
  else if (currentView === "writing") renderWritingView();
  else if (currentView === "experiments") renderExperimentsView();
  else if (currentView === "datasets") renderDatasetsView();
  else if (currentView === "trash") renderTrashView();
  else if (currentView === "settings") renderSettingsView();
}

// ---- Projects (#76) -----------------------------------------------------------
// One library, any number of projects in it: each holds some of its papers (by
// reference: one copy, the same highlights) and its own table, claims, credits,
// experiments and datasets. The choice is a cookie, so every request carries
// it (Visualization's and downloads too); switching reloads the app in it.
const projView = { active: "", projects: [], total: 0, loaded: false };
const projCur = () => projView.projects.find((x) => x.id === projView.active) || { id: "", name: "Main project", main: true, papers: 0, notes: 0 };
const projName = () => projCur().name;
// The main project's id is "" (the library folder); URLs call it _main.
const projUrlId = (id) => (id ? encodeURIComponent(id) : "_main");

async function loadProjects() {
  try {
    const r = await api("/api/projects");
    projView.active = r.active || "";
    projView.projects = r.projects || [];
    projView.total = r.papers_total || 0;
    projView.loaded = true;
  } catch (e) { /* one project, as before */ }
  syncProjectUi();
}

// A project's colour, from its id: one of the highlight colours, so it reads
// in every theme. Its initials: of its first two words ("GNN survey" -> GS).
const PROJ_COLOURS = ["blue", "green", "orange", "pink", "yellow"];
function projColour(id) {
  let h = 0;
  for (const c of String(id || "_main")) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `var(--swatch-${PROJ_COLOURS[h % PROJ_COLOURS.length]})`;
}
function projInitials(name) {
  const w = String(name || "").split(/[\s_-]+/).filter((x) => /[\p{L}\p{N}]/u.test(x));
  const s = w.length > 1 ? w[0][0] + w[1][0] : (w[0] || "?").slice(0, 2);
  return s.toUpperCase();
}

// Every project alike: its initials on its colour, the main one too.
function projMono(box, id, name) {
  box.setAttribute("style", `--pc: ${projColour(id)}`);
  box.textContent = projInitials(name);
}

// Keep the counts in step as papers and notes come and go.
function projCount(key, n) {
  const cur = projView.projects.find((x) => x.id === projView.active);
  if (cur) cur[key] = n;
  if (projView.loaded) syncProjectUi();
}
const projCounts = (p) => [plural(p.papers || 0, "paper"), plural(p.notes || 0, "note")].join(" · ");
const projOthers = () => projView.projects.filter((x) => x.id !== projView.active);

function syncProjectUi() {
  const cur = projCur();
  const name = cur.name;
  const counts = projCounts(cur);
  const switchTip = projView.projects.length > 1 ? "Open another project, or start one" : "Start another project";
  const tip = `Project: ${name} (${counts}). ${switchTip}`;
  projMono($("#proj-mono"), cur.id, name);
  $("#proj-tile-label").textContent = name;
  $("#proj-tile").title = tip;
  $("#proj-tile").setAttribute("aria-label", `Project: ${name}. Projects`);
  if (projOthers().length) $("#papers-fromlib").removeAttribute("hidden"); else $("#papers-fromlib").setAttribute("hidden", "");
}

function switchProject(id) {
  document.cookie = `monal_project=${encodeURIComponent(id || "")}; path=/; max-age=31536000; SameSite=Strict`;
  location.hash = "#/papers";
  location.reload();
}

// The Projects panel: every project as a card, alike, the main one first.
function renderProjectPanel() {
  const box = $("#proj-cards");
  box.textContent = "";
  for (const p of projView.projects) {
    const cur = p.id === projView.active;
    const c = el("div", "proj-card");
    if (cur) c.setAttribute("aria-current", "true");
    const open = el("button", "proj-card-open");
    open.type = "button";
    const mono = el("span", "proj-mono");
    mono.setAttribute("aria-hidden", "true");
    projMono(mono, p.id, p.name);
    open.append(mono, el("span", "proj-card-name", p.name),
      el("span", "proj-card-meta", projCounts(p) + (p.updated_at ? ` · edited ${relTime(p.updated_at)}` : "")));
    open.title = cur ? "The one in use" : `Open ${p.name}`;
    open.addEventListener("click", () => { closeProjectPanel(); if (!cur) switchProject(p.id); });
    c.append(open);
    const tags = el("div", "proj-card-tags");
    if (cur) tags.append(el("span", "proj-card-now", "In use"));
    if (p.main) {
      const t = el("span", "proj-card-main", "Main");
      t.title = "Papers in no other project are kept here, so it can't be deleted";
      tags.append(t);
    }
    if (tags.childNodes.length) c.append(tags);
    const more = el("button", "proj-card-more", "⋯");
    more.type = "button";
    more.setAttribute("aria-label", `More for ${p.name}`);
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.addEventListener("click", () => {
      if (nbMenuOpen && nbMenuOpen.button === more) { closeNbMenu(); return; }
      openNbMenu(more, [
        { label: "Rename…", fn: () => renameProject(p.id) },
        { label: "Code folder…", hint: "Where its experiments' code lives", fn: () => { closeProjectPanel(); openCodeFolder(p.id); } },
        { label: "Import from another project…", hint: cur ? "Into this project" : "Opens it first",
          fn: () => { if (cur) { closeProjectPanel(); openProjectAdd(); } else switchProject(p.id); },
          disabled: projView.projects.length < 2 },
        { sep: true },
        p.main
          ? { label: "Delete…", hint: "The main project keeps every paper no other project holds", disabled: true, fn: () => {} }
          : { label: "Delete…", hint: "To the trash; papers in no other project go to the main one",
            fn: () => deleteProject(p.id), danger: true },
      ]);
    });
    c.append(more);
    box.append(c);
  }
  const add = el("button", "proj-card proj-card-new", "＋ New project");
  add.type = "button";
  add.addEventListener("click", () => { closeProjectPanel(); openNewProject(); });
  box.append(add);
}

function openProjectPanel() {
  renderProjectPanel();
  const d = $("#proj-panel");
  if (typeof d.showModal === "function") d.showModal(); else d.setAttribute("open", "");
  const first = $("#proj-cards").querySelector('[aria-current="true"] .proj-card-open') || $("#proj-cards").querySelector(".proj-card-open");
  if (first) first.focus();
}

function closeProjectPanel() {
  const d = $("#proj-panel");
  if (d.open) { try { d.close(); } catch (e) { /* closed */ } }
  d.removeAttribute("open");
}

const showDlg = (d) => { if (typeof d.showModal === "function") d.showModal(); else d.setAttribute("open", ""); };
const hideDlg = (d) => { if (d.open) { try { d.close(); } catch (e) { /* closed */ } } d.removeAttribute("open"); };

// ---- what can go from one project to another ----
const PROJ_KINDS = [
  ["papers", "Papers and highlights", "shared: one copy, the same highlights"],
  ["matrix", "Synthesis table", "its columns, and cells of the papers brought"],
  ["claims", "Argument map", "a copy of its claims"],
  ["notes", "Notes", "copies, with their pictures"],
  ["experiments", "Experiments and datasets", "copies; outputs folders are linked"],
];

// Ticks for the kinds of thing to bring, each with how many there are.
function renderKinds(box, contents, checked) {
  box.textContent = "";
  const n = contents ? { papers: contents.papers.length, matrix: contents.columns, claims: contents.claims,
    notes: contents.notes.length, experiments: contents.experiments.length } : {};
  for (const [k, label, hint] of PROJ_KINDS) {
    const lab = el("label", "proj-kind");
    const c = el("input");
    c.type = "checkbox";
    c.value = k;
    const count = n[k] || 0;
    c.disabled = !contents || !count;
    c.checked = !c.disabled && checked(k);
    const unit = { papers: "paper", matrix: "column", claims: "claim", notes: "note", experiments: "experiment" }[k];
    const text = el("span", "proj-kind-label", label);
    text.append(el("span", "proj-kind-hint", contents ? `${count ? plural(count, unit) : "none"}; ${hint}` : hint));
    lab.append(c, text);
    box.append(lab);
  }
}
const kindsPicked = (box) => new Set([...box.querySelectorAll("input")].filter((c) => c.checked).map((c) => c.value));

function fillProjectSelect(sel, list, none) {
  sel.textContent = "";
  if (none) { const o = el("option", null, none); o.value = "\u0000"; sel.append(o); }
  for (const p of list) {
    const o = el("option", null, `${p.name} (${projCounts(p)})`);
    o.value = p.id;
    sel.append(o);
  }
}

const projContents = (id) => api(`/api/projects/${projUrlId(id)}/contents`);

// ---- A project's code folder (#264) ----
// One repo, many runs: the folder its experiments' code lives in. Made inside
// the project (a Git repo by default) or an existing folder or repo; MonalLab
// adds a README, a .gitignore and .monallab/project.json where missing, and
// never changes or deletes anything there.
function codeFields(box, { later = true, where = "", legend = true } = {}) {
  box.textContent = "";
  const fs = el("fieldset", "code-fields" + (legend ? "" : " bare"));
  // In its own dialog the heading says it; the fieldset is named for assistive tech.
  if (legend) fs.append(el("legend", null, "Code for experiments"));
  else fs.setAttribute("aria-labelledby", "code-dlg-title");
  const name = "code-mode-" + Math.random().toString(36).slice(2, 8);
  const radio = (value, label, hint) => {
    const l = el("label", "code-opt");
    const r = el("input");
    r.type = "radio";
    r.name = name;
    r.value = value;
    l.append(r, el("span", "code-opt-label", label));
    if (hint) l.append(el("span", "code-opt-hint", hint));
    fs.append(l);
    return r;
  };
  const create = radio("create", "Create a folder for it", where || "Inside the project, as code/");
  const existing = radio("existing", "Use a folder or repo I have", "");
  const path = el("input", "code-path");
  path.type = "text";
  path.placeholder = "/home/you/code/my-repo";
  path.setAttribute("aria-label", "Path of the folder or repo");
  path.autocomplete = "off";
  path.spellcheck = false;
  fs.append(path);
  const none = later ? radio("none", "Later", "Set it from Experiments when you need it") : null;
  const gitL = el("label", "code-git");
  const git = el("input");
  git.type = "checkbox";
  git.checked = true;
  gitL.append(git, " Start a Git repo", el("span", "code-opt-hint", " (unless it is in one already)"));
  fs.append(gitL);
  fs.append(el("p", "code-note", "A README.md, a .gitignore and .monallab/project.json are added where missing. Nothing there is changed or deleted."));
  const err = el("p", "code-err");
  err.setAttribute("role", "alert");
  fs.append(err);
  box.append(fs);
  create.checked = true;
  const sync = () => {
    const m = [create, existing, none].find((r) => r && r.checked);
    path.hidden = !(m === existing);
    gitL.hidden = m === none;
    err.textContent = "";
  };
  for (const r of [create, existing, none]) if (r) r.addEventListener("change", () => { sync(); if (existing.checked) path.focus(); });
  path.addEventListener("input", () => { err.textContent = ""; });
  sync();
  return {
    read: () => ({ mode: create.checked ? "create" : existing.checked ? "existing" : "none",
      path: existing.checked ? (path.value || "").trim() : "", git: !!git.checked }),
    error: (msg) => { err.textContent = msg; },
    focusPath: () => path.focus(),
  };
}

// Whether a setting would work, before anything is made (or the project is).
async function codeCheck(pid, v) {
  if (v.mode === "none") return "";
  if (v.mode === "existing" && !v.path) return "Give the path of the folder.";
  try {
    const r = await api(`/api/projects/${projUrlId(pid)}/code?mode=${encodeURIComponent(v.mode)}&path=${encodeURIComponent(v.path)}`);
    return r.ok ? "" : capFirst(r.detail) + ".";
  } catch (e) { return e.message; }
}
const capFirst = (t) => { t = String(t || ""); return t.charAt(0).toUpperCase() + t.slice(1); };

async function codeSet(pid, v) {
  const out = await api(`/api/projects/${projUrlId(pid)}/code`, { method: "PUT",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) });
  return out;
}
function codeSaidMade(out) {
  if (!out || !out.path) return "";
  const notes = (out.notes || []).map((n) => capFirst(n) + ".").join(" ");
  return `Code for experiments: ${out.path}.${notes ? " " + notes : ""}`;
}

// The dialog, for a project made before this or to change it.
const codeDlg = { pid: "", fields: null, after: null };
async function openCodeFolder(pid = projView.active, after = null) {
  codeDlg.pid = pid || "";
  codeDlg.after = after;
  let now = null;
  try { now = await api(`/api/projects/${projUrlId(codeDlg.pid)}/code`); } catch (e) { now = null; }
  $("#code-dlg-now").textContent = now && now.code_dir
    ? `Now: ${now.path}${now.exists ? "" : " (not there any more)"}. A new choice replaces it; the folder itself is left as it is.`
    : "Each experiment gets a folder in it, with its notes and outputs, and opens in VS Code.";
  codeDlg.fields = codeFields($("#code-dlg-fields"), { later: false, legend: false, where: now && now.default ? now.default : "" });
  showDlg($("#code-dlg"));
}
async function submitCodeFolder() {
  const v = codeDlg.fields.read();
  const bad = await codeCheck(codeDlg.pid, v);
  if (bad) { codeDlg.fields.error(bad); return; }
  try {
    const out = await codeSet(codeDlg.pid, v);
    hideDlg($("#code-dlg"));
    setStatus(codeSaidMade(out));
    if (codeDlg.after) codeDlg.after(out);
  } catch (e) { codeDlg.fields.error(e.message); }
}
$("#code-dlg-cancel").addEventListener("click", () => hideDlg($("#code-dlg")));
$("#code-dlg-form").addEventListener("submit", (e) => { e.preventDefault(); submitCodeFolder(); });

// A message to show after the reload that opens another project.
const FLASH_KEY = "monal-flash";
function flashAfterReload(text) { try { localStorage.setItem(FLASH_KEY, text); } catch (e) { /* not kept */ } }
function showFlash() {
  let t = null;
  try { t = localStorage.getItem(FLASH_KEY); if (t) localStorage.setItem(FLASH_KEY, ""); } catch (e) { return; }
  if (t) setStatus(t);
}

// ---- New project ----
const projNew = { contents: null, code: null };

async function openNewProject() {
  if (!projView.loaded) await loadProjects();
  $("#proj-new-name").value = "";
  fillProjectSelect($("#proj-new-src"), projView.projects, "Nothing: an empty project");
  projNew.contents = null;
  renderKinds($("#proj-new-kinds"), null, () => false);
  $("#proj-new-kinds").setAttribute("hidden", "");
  projNew.code = codeFields($("#proj-new-code"));
  showDlg($("#proj-new"));
  $("#proj-new-name").focus();
}

async function projNewSource() {
  const v = $("#proj-new-src").value;
  if (v === "\u0000") { projNew.contents = null; $("#proj-new-kinds").setAttribute("hidden", ""); return; }
  try { projNew.contents = await projContents(v); } catch (e) { projNew.contents = null; }
  // Papers and the table by default; the rest when asked for.
  renderKinds($("#proj-new-kinds"), projNew.contents, (k) => k === "papers" || k === "matrix");
  $("#proj-new-kinds").removeAttribute("hidden");
}

async function createProjectFromForm() {
  const name = $("#proj-new-name").value.trim();
  if (!name) { $("#proj-new-name").focus(); return; }
  // An existing folder is checked before the project is made; a new one is
  // made inside the new project, so there is nothing to check yet.
  const code = projNew.code ? projNew.code.read() : { mode: "none" };
  if (code.mode === "existing") {
    const bad = await codeCheck("", code);
    if (bad) { projNew.code.error(bad); projNew.code.focusPath(); return; }
  }
  const src = $("#proj-new-src").value;
  const body = { name };
  if (src !== "\u0000" && projNew.contents) {
    const k = kindsPicked($("#proj-new-kinds"));
    if (k.size) {
      body.source = src || "_main";
      body.bring = { papers: k.has("papers") ? "all" : null, matrix: k.has("matrix"), claims: k.has("claims"),
        notes: k.has("notes") ? "all" : null, experiments: k.has("experiments") ? "all" : null };
    }
  }
  try {
    const p = await api("/api/projects", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    if (code.mode !== "none") {
      try { flashAfterReload(codeSaidMade(await codeSet(p.id, code))); }
      catch (e) { flashAfterReload(`The project is made, but its code folder isn't: ${e.message}. Set it from Experiments.`); }
    }
    hideDlg($("#proj-new"));
    switchProject(p.id);
  } catch (e) {
    setStatus("Couldn't create the project: " + e.message, "error");
  }
}

// Kept for callers (and tests) that make one straight away.
async function newProject() { return openNewProject(); }

async function renameProject(id = projView.active) {
  const it = projView.projects.find((x) => x.id === id);
  if (!it) return;
  const name = await appPrompt({ title: "Rename the project", label: "Name", value: it.name, ok: "Rename" });
  if (name == null) return;
  try {
    const p = await api(`/api/projects/${projUrlId(id)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    it.name = p.name;
    syncProjectUi();
    if (id === projView.active) renderCurrentView();
    setStatus(`Renamed to “${p.name}”.`);
  } catch (e) {
    setStatus("Couldn't rename the project: " + e.message, "error");
  }
}

async function deleteProject(id = projView.active) {
  const it = projView.projects.find((x) => x.id === id);
  if (!it || it.main) return;
  if (!await appConfirm({ title: `Delete the project “${it.name}”?`,
    message: "Its notes, Synthesis table, Argument map, credits, experiments and datasets go to the trash, "
      + "where Restore brings them back. Its papers stay: those in no other project go to the main project.",
    ok: "Delete project", danger: true })) return;
  try {
    await api(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (id === projView.active) { switchProject(""); return; }
    projView.projects = projView.projects.filter((x) => x.id !== id);
    syncProjectUi();
    setStatus(`“${it.name}” moved to the trash.`);
  } catch (e) {
    setStatus("Couldn't delete the project: " + e.message, "error");
  }
}

// Papers in, out of the project in use.
async function changeProjectPapers(add, remove) {
  return api(`/api/projects/${projUrlId(projView.active)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ add, remove }) });
}

async function removeFromProject(p) {
  try {
    await changeProjectPapers([], [p.paper_id]);
    await refreshLibrary();
    setStatus(`“${p.title || p.paper_id}” is out of ${projName()}.`);
  } catch (e) {
    setStatus("Couldn't take it out of the project: " + e.message, "error");
  }
}

// ---- Import from another project ----
const projAdd = { all: [], picked: new Set(), contents: null };

async function openProjectAdd() {
  if (!projView.loaded) await loadProjects();
  const others = projOthers();
  if (!others.length) { setStatus("There's no other project to import from yet."); return; }
  fillProjectSelect($("#proj-add-src"), others, null);
  $("#proj-add-title").textContent = `Import into ${projName()}`;
  await projAddSource();
  showDlg($("#proj-add"));
  $("#proj-add-src").focus();
}

async function projAddSource() {
  try { projAdd.contents = await projContents($("#proj-add-src").value); }
  catch (e) { setStatus("Couldn't list that project: " + e.message, "error"); projAdd.contents = null; }
  const c = projAdd.contents || { papers: [], notes: [], experiments: [], columns: 0, claims: 0 };
  projAdd.all = c.papers.filter((p) => !lib.byId.has(p.paper_id));
  projAdd.picked = new Set();
  renderKinds($("#proj-add-kinds"), { ...c, papers: projAdd.all }, () => false);
  for (const box of $("#proj-add-kinds").querySelectorAll("input")) box.addEventListener("change", renderProjectAdd);
  $("#proj-add-q").value = "";
  renderProjectAdd();
}

function renderProjectAdd() {
  const kinds = kindsPicked($("#proj-add-kinds"));
  const q = $("#proj-add-q").value.trim().toLowerCase();
  const box = $("#proj-add-list");
  box.textContent = "";
  // Papers: all of them once ticked above, or some, picked here.
  const showPapers = projAdd.all.length > 0;
  if (showPapers) $("#proj-add-q").removeAttribute("hidden"); else $("#proj-add-q").setAttribute("hidden", "");
  const shown = projAdd.all.filter((p) => !q || [p.title, (p.authors || []).join(" "), p.year].join(" ").toLowerCase().includes(q));
  if (showPapers && !shown.length) box.append(el("p", "muted", "No papers match."));
  for (const p of showPapers ? shown : []) {
    const lab = el("label");
    const c = el("input");
    c.type = "checkbox";
    c.value = p.paper_id;
    c.checked = kinds.has("papers") || projAdd.picked.has(p.paper_id);
    c.disabled = kinds.has("papers");
    c.addEventListener("change", () => {
      if (c.checked) projAdd.picked.add(p.paper_id); else projAdd.picked.delete(p.paper_id);
      syncProjectAddOk();
    });
    const text = el("span", null, p.title || p.paper_id);
    text.append(" ", el("span", "proj-add-meta", citeLine(shortAuthors(p.authors || []), p.year)));
    lab.append(c, text);
    box.append(lab);
  }
  syncProjectAddOk();
}

function projAddBody() {
  const k = kindsPicked($("#proj-add-kinds"));
  const papers = k.has("papers") ? projAdd.all.map((p) => p.paper_id) : [...projAdd.picked];
  return { source: $("#proj-add-src").value || "_main", papers, matrix: k.has("matrix"), claims: k.has("claims"),
    notes: k.has("notes") ? "all" : null, experiments: k.has("experiments") ? "all" : null };
}

function syncProjectAddOk() {
  const b = projAddBody();
  const n = b.papers.length;
  const any = n || b.matrix || b.claims || b.notes || b.experiments;
  $("#proj-add-ok").disabled = !any;
  $("#proj-add-ok").textContent = !any ? "Import" : n && !(b.matrix || b.claims || b.notes || b.experiments)
    ? `Import ${plural(n, "paper")}` : "Import";
}

function closeProjectAdd() { hideDlg($("#proj-add")); }

// What came across, in words.
function broughtLine(d) {
  const parts = [["papers", "paper"], ["columns", "column"], ["claims", "claim"], ["notes", "note"],
    ["experiments", "experiment"], ["datasets", "dataset"]]
    .filter(([k]) => d[k]).map(([k, u]) => plural(d[k], u));
  return parts.length ? parts.join(", ") : "nothing new";
}

// ---- Copy one thing to another project ----
function chooseProject(what) {
  const others = projOthers();
  return new Promise((resolve) => {
    const d = $("#proj-pick");
    const list = $("#proj-pick-list");
    list.textContent = "";
    $("#proj-pick-msg").textContent = others.length
      ? `${what} goes into the project you pick; it stays here too.`
      : "There's no other project yet: make one in the Projects panel (the tile at the top left).";
    let done = false;
    const finish = (v) => { if (done) return; done = true; hideDlg(d); resolve(v); };
    for (const p of others) {
      const b = el("button", "proj-pick-item");
      b.type = "button";
      b.setAttribute("role", "option");
      const mono = el("span", "proj-mono");
      mono.setAttribute("aria-hidden", "true");
      projMono(mono, p.id, p.name);
      b.append(mono, el("span", "proj-card-name", p.name), el("span", "proj-card-meta", projCounts(p)));
      b.addEventListener("click", () => finish(p));
      list.append(b);
    }
    $("#proj-pick-cancel").onclick = () => finish(null);
    d.onclose = () => finish(null);
    showDlg(d);
    const first = list.querySelector("button") || $("#proj-pick-cancel");
    first.focus();
  });
}

// what: { papers | notes | experiments | claims: [ids] }; label: "“Title”".
async function copyToProject(what, label) {
  const dest = await chooseProject(label);
  if (!dest) return;
  try {
    const out = await api(`/api/projects/${projUrlId(dest.id)}/import`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source: projUrlId(projView.active), ...what }) });
    setStatus(`${label} copied to ${dest.name}: ${broughtLine(out)}.`);
    loadProjects();
  } catch (e) {
    setStatus(`Couldn't copy it to ${dest.name}: ${e.message}`, "error");
  }
}

$("#proj-tile").addEventListener("click", openProjectPanel);
$("#proj-panel-close").addEventListener("click", closeProjectPanel);
$("#proj-panel").addEventListener("keydown", (e) => e.stopPropagation());
$("#proj-panel").addEventListener("click", (e) => { if (e.target === $("#proj-panel")) closeProjectPanel(); });
$("#papers-fromlib").addEventListener("click", openProjectAdd);
$("#proj-add-q").addEventListener("input", renderProjectAdd);
$("#proj-add-src").addEventListener("change", projAddSource);
$("#proj-add-cancel").addEventListener("click", closeProjectAdd);
$("#proj-add").addEventListener("keydown", (e) => e.stopPropagation());
$("#proj-add-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = projAddBody();
  try {
    const out = await api(`/api/projects/${projUrlId(projView.active)}/import`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    closeProjectAdd();
    await refreshLibrary();
    await loadProjects();
    renderCurrentView();
    setStatus(`Into ${projName()}: ${broughtLine(out)}.`);
  } catch (err) {
    setStatus("Couldn't import them: " + err.message, "error");
  }
});
$("#proj-new-src").addEventListener("change", projNewSource);
$("#proj-new-cancel").addEventListener("click", () => hideDlg($("#proj-new")));
$("#proj-new").addEventListener("keydown", (e) => e.stopPropagation());
$("#proj-new-form").addEventListener("submit", (e) => { e.preventDefault(); createProjectFromForm(); });
$("#proj-pick").addEventListener("keydown", (e) => e.stopPropagation());

// ---- Notes (#75) --------------------------------------------------------------
// Markdown notes of the project in use, one file each (notes/*.md): written
// on the left, shown on the right. [@key] cites a paper (pandoc's syntax, so a
// LaTeX export keeps it), $…$ and $$…$$ are math (KaTeX); a highlight goes in
// as a quote whose citation links back to it, a figure or a plot as a picture
// with a line saying where it came from. Saved as you type.
const nb = { notes: [], pandoc: false, folder: "", name: null, text: "", version: null, saveTimer: null, renderTimer: null,
  want: null, all: null, md: null, kind: "md", bust: {} };
const NB_LAST = () => "monal-nb-last:" + (projView.active || "");

function nbLast() { try { return localStorage.getItem(NB_LAST()) || ""; } catch (e) { return ""; } }
function setNbLast(name) { try { localStorage.setItem(NB_LAST(), name); } catch (e) { /* not kept */ } }

async function loadNotes() {
  const r = await api("/api/notes");
  nb.notes = r.notes || [];
  nb.pandoc = !!r.pandoc;
  nb.folder = r.folder || "";
  $("#nav-notes").textContent = nb.notes.length || "";
  renderNoteList();
  projCount("notes", nb.notes.length);
  return nb.notes;
}

// Every paper, for citations of papers outside the project (still in the library).
async function nbPapers() {
  if (!nb.all) {
    try { nb.all = new Map((await api("/api/papers?scope=all")).map((p) => [p.paper_id, p])); }
    catch (e) { nb.all = new Map(); }
  }
  return nb.all;
}

async function renderNotesView() {
  try { await loadNotes(); } catch (e) { setStatus(featureError(e, "Notes"), "error"); return; }
  await nbPapers();
  const names = nb.notes.map((n) => n.name);
  let name = nb.want && names.includes(nb.want) ? nb.want : null;
  if (!name) name = names.includes(nbLast()) ? nbLast() : names[0] || null;
  nb.want = null;
  if (name && name !== nb.name) {
    try {
      if (nb.saveTimer) await nbSaveNow();
      if (inkNote.saveTimer) await inkNoteSaveNow();
      const note = await api(`/api/notes/${encodeURIComponent(name)}`);
      nb.name = note.name;
      nb.kind = note.kind === "ink" ? "ink" : "md";
      if (nb.kind === "ink") {
        nb.text = "";
        $("#nb-text").value = "";
        inkNote.current = 0;
        inkNoteOpen(note);
      } else {
        inkNote.name = null;
        nb.text = note.text;
        nb.version = note.version || null;
        $("#nb-text").value = note.text;
      }
    } catch (e) { setStatus("Couldn't open the note: " + e.message, "error"); name = null; }
  } else if (!name) {
    nb.name = null;
  } else if (nb.kind === "md" && !nb.saveTimer) {
    // The same note again: it may have been written from the reader's Notes
    // tab meanwhile, so take the saved one if it is newer.
    await nbTakeSaved(name);
  }
  if (nb.name) {
    setNbLast(nb.name);
    if (location.hash !== "#/notes/" + nb.name) {
      try { history.replaceState(null, "", "#/notes/" + encodeURIComponent(nb.name)); } catch (e) { /* no history */ }
    }
  }
  renderNoteList();
  renderNoteBar();
  const has = !!nb.name;
  if (has && nb.kind === "md") $("#nb-panes").removeAttribute("hidden"); else $("#nb-panes").setAttribute("hidden", "");
  if (has && nb.kind === "ink") $("#nb-ink").removeAttribute("hidden"); else $("#nb-ink").setAttribute("hidden", "");
  const empty = $("#nb-empty");
  if (has) empty.setAttribute("hidden", "");
  else {
    empty.removeAttribute("hidden");
    $("#nb-empty-msg").textContent = `No notes in ${projName()} yet. Highlights, figures and plots from `
      + "the rest of the app can go into either kind.";
  }
  if (has && nb.kind === "md") nbRenderPreview();
}

// Notes' group in the menu folds away; kept so in this browser.
const NOTES_FOLD_KEY = "monallab.nav.notesFolded";
function setNotesFolded(folded) {
  const g = $("#nav-notes-group");
  if (folded) g.setAttribute("hidden", ""); else g.removeAttribute("hidden");
  $("#nav-notes-fold").setAttribute("aria-expanded", String(!folded));
  try { localStorage.setItem(NOTES_FOLD_KEY, folded ? "1" : ""); } catch (e) { /* storage blocked */ }
}
$("#nav-notes-fold").addEventListener("click", () => setNotesFolded($("#nav-notes-fold").getAttribute("aria-expanded") === "true"));
try { if (localStorage.getItem(NOTES_FOLD_KEY) === "1") setNotesFolded(true); } catch (e) { /* storage blocked */ }

// The notes, under Notes in the menu: a line each, the open one marked.
function renderNoteList() {
  const box = $("#nav-notes-list");
  box.textContent = "";
  const seen = new Map();
  for (const n of nb.notes) seen.set(n.title, (seen.get(n.title) || 0) + 1);
  for (const n of nb.notes) {
    const a = el("a", "navlink nav-sub nav-note" + (n.kind === "ink" ? " ink" : ""));
    a.setAttribute("href", "#/notes/" + encodeURIComponent(n.name));
    if (n.name === nb.name && currentView === "notes") a.setAttribute("aria-current", "page");
    const when = relTime(n.updated_at);
    a.title = `${n.title}: ${n.kind === "ink" ? `handwritten, ${plural(n.pages || 1, "page")}` : n.cites ? `cites ${plural(n.cites, "paper")}` : "typed"}${when ? ", edited " + when : ""}`;
    a.append(el("span", "nav-note-ic"), el("span", "nav-sub-label", n.title));
    // Two notes of one title: when each was last edited tells them apart.
    if (seen.get(n.title) > 1 && when) a.append(el("span", "nav-sub-when", when));
    box.append(a);
  }
}

const relTime = (iso) => {
  const t = Date.parse(iso || "");
  if (!t) return "";
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  // "29 Dec", with the year only when it isn't this one.
  const d = new Date(t);
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short",
    ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
};

// The head of an open note: its title and whether it is saved, then three
// controls (Insert, Export, and ⋯ for the rest) instead of a row of buttons.
function renderNoteBar() {
  const bar = $("#nb-bar");
  bar.textContent = "";
  if (!nb.name) return;
  const n = nb.notes.find((x) => x.name === nb.name);
  const ink = nb.kind === "ink";
  const head = el("div", "nb-head-title");
  head.append(el("h2", "nb-title", n ? n.title : nb.name));
  const st = el("span", "nb-save", "Saved");
  st.setAttribute("aria-live", "polite");
  head.append(el("span", "nb-kind", ink ? "Handwritten" : "Markdown"), st);
  bar.append(head);
  const acts = el("div", "nb-head-acts");
  const menuBtn = (label, cls, items) => {
    const b = el("button", cls, label);
    b.type = "button";
    b.setAttribute("aria-haspopup", "menu");
    b.setAttribute("aria-expanded", "false");
    b.addEventListener("click", () => {
      if (nbMenuOpen && nbMenuOpen.button === b) closeNbMenu(); else openNbMenu(b, items());
    });
    acts.append(b);
    return b;
  };
  const insert = ink
    ? () => [
      { label: "Highlight…", hint: "The passage, linked back to it", fn: () => openNbPick("highlight") },
      { label: "Picture…", hint: "From this computer; or drop one on a page", fn: () => $("#nb-ink-file").click() },
      { label: "Page", hint: "A new page at the end", fn: addInkPage },
    ]
    : () => [
      { label: "Citation…", hint: "[@key] at the cursor", fn: () => openNbPick("cite") },
      { label: "Highlight…", hint: "A quote that links back to it", fn: () => openNbPick("highlight") },
      { label: nbSketchAtCursor() ? "Redraw this sketch" : "Sketch…", hint: "Draw a picture into the note",
        fn: () => openSketch(nbSketchAtCursor()) },
    ];
  menuBtn("Insert", "nb-head-btn nb-insert", insert);
  const noPandoc = "Needs pandoc on this computer (pandoc.org)";
  const exp = ink
    ? () => [
      { label: "PDF", hint: "The pages as they look, A4", fn: exportNotePdf },
      { label: "JSON", hint: "Strokes, text and pictures, to keep or move", fn: () => nbDownload("json") },
    ]
    : () => [
      { label: "PDF", hint: `As shown, with references (${citeStyleName(citeStyle())})`, fn: exportNotePdf },
      { label: "Word (.docx)", hint: nb.pandoc ? `Citations and references in ${citeStyleName(citeStyle())}` : noPandoc,
        fn: () => nbDownload("docx"), disabled: !nb.pandoc },
      { label: "LaTeX (.zip)", hint: nb.pandoc ? ".tex, refs.bib and its pictures" : noPandoc,
        fn: () => nbDownload("latex"), disabled: !nb.pandoc },
      { sep: true },
      { label: "Markdown (.md)", hint: "The note as written", fn: () => nbDownload("md") },
      { label: "BibTeX (.bib)", hint: "The papers it cites", fn: () => nbDownload("bib") },
    ];
  menuBtn("Export", "nb-head-btn nb-export", exp);
  const more = menuBtn("⋯", "nb-head-btn nb-more", () => [
    { label: "Copy the folder's path", hint: nb.folder || "Plain files, one per note", fn: () => {
      if (navigator.clipboard && nb.folder) navigator.clipboard.writeText(nb.folder).then(() => setStatus("Path copied."), () => {});
    }, disabled: !nb.folder },
    { label: "Copy to project…", hint: "A copy, with its pictures, in another project",
      fn: () => copyToProject({ notes: [nb.name] }, `“${n ? n.title : nb.name}”`), disabled: projView.projects.length < 2 },
    { sep: true },
    { label: "Delete note", hint: "To the trash, where Restore brings it back", fn: deleteNote, danger: true },
  ]);
  more.setAttribute("aria-label", "More for this note");
  more.title = "More";
  bar.append(acts);
}

// A small menu under a button: a label and a line saying what it does.
let nbMenuOpen = null; // { button, box }

function closeNbMenu(refocus = false) {
  if (!nbMenuOpen) return;
  const { button, box } = nbMenuOpen;
  nbMenuOpen = null;
  box.remove();
  button.setAttribute("aria-expanded", "false");
  if (refocus) button.focus();
}

function openNbMenu(button, items) {
  closeNbMenu();
  const box = el("div", "nb-menu");
  box.setAttribute("role", "menu");
  box.setAttribute("aria-label", button.getAttribute("aria-label") || button.textContent);
  for (const it of items) {
    if (it.sep) { box.append(el("div", "nb-menu-sep")); continue; }
    const b = el("button", "nb-menu-item" + (it.danger ? " danger" : ""));
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.append(el("span", "nb-menu-label", it.label));
    if (it.hint) b.append(el("span", "nb-menu-hint", it.hint));
    if (it.disabled) b.disabled = true;
    b.addEventListener("click", () => { closeNbMenu(); it.fn(); });
    box.append(b);
  }
  box.addEventListener("keydown", (e) => {
    e.stopPropagation();
    const all = [...box.querySelectorAll("button")].filter((b) => !b.disabled);
    const i = all.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); all[(i + 1) % all.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); all[(i - 1 + all.length) % all.length].focus(); }
    else if (e.key === "Escape") { e.preventDefault(); closeNbMenu(true); }
  });
  button.parentNode.append(box);
  button.setAttribute("aria-expanded", "true");
  nbMenuOpen = { button, box };
  // Fixed to the button, so a scrolling column can't clip it; kept on screen.
  const r = button.getBoundingClientRect(), w = box.offsetWidth || 288;
  // Menus in a left-hand column open to the right of their button.
  const left = button.id === "nb-new" || button.classList.contains("wr-row-more") || button.classList.contains("nav-ms-more") || button.id === "wr-spell-anchor" ? r.left : r.right - w;
  box.style.left = `${Math.max(8, Math.min(left, (window.innerWidth || 1400) - w - 8))}px`;
  box.style.top = `${r.bottom + 6}px`;
  const first = [...box.querySelectorAll("button")].find((b) => !b.disabled);
  if (first) first.focus();
}

document.addEventListener("pointerdown", (e) => {
  if (!nbMenuOpen) return;
  const t = e.target;
  if (t && (nbMenuOpen.box.contains(t) || nbMenuOpen.button.contains(t))) return;
  closeNbMenu();
});

// ---- PDF: printed from the browser (Save as PDF), so nothing to install ----

function printHtml(title, body, css) {
  const f = document.createElement("iframe");
  f.setAttribute("style", "position: fixed; right: 0; bottom: 0; width: 0; height: 0; border: 0");
  f.setAttribute("aria-hidden", "true");
  document.body.append(f);
  try {
    const d = f.contentDocument;
    d.open();
    d.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>`
      + `<base href="${location.origin}/"><link rel="stylesheet" href="vendor/katex/katex.min.css">`
      + `<style>${css}</style></head><body>${body}</body></html>`);
    d.close();
    const go = () => {
      try { f.contentWindow.focus(); f.contentWindow.print(); } catch (e) { /* closed */ }
      setTimeout(() => f.remove(), 60000);
    };
    // Pictures in first, so they are in the PDF.
    const imgs = [...d.images].filter((i) => !i.complete);
    if (!imgs.length) setTimeout(go, 150);
    else Promise.all(imgs.map((i) => new Promise((ok) => { i.onload = ok; i.onerror = ok; })))
      .then(() => setTimeout(go, 150));
    return true;
  } catch (e) {
    f.remove();
    return false;
  }
}

const NB_PRINT_CSS = `
@page { size: A4; margin: 22mm 20mm; }
body { font: 11pt/1.55 Georgia, "Times New Roman", serif; color: #111; }
h1 { font-size: 20pt; margin: 0 0 12pt; } h2 { font-size: 15pt; } h3 { font-size: 12.5pt; }
img { max-width: 100%; } figure { margin: 12pt 0; break-inside: avoid; }
figcaption { font-size: 9.5pt; color: #444; } blockquote { margin: 10pt 0; padding-left: 12pt; border-left: 2pt solid #999; }
a { color: inherit; text-decoration: none; } pre { white-space: pre-wrap; font-size: 9.5pt; }
table { border-collapse: collapse; } th, td { border: 0.5pt solid #999; padding: 3pt 6pt; }
.nb-redraw { display: none; } .nb-refs h2 { margin-top: 24pt; } .nb-refs p { margin: 0 0 6pt; padding-left: 2em; text-indent: -2em; }
.nb-cite.missing { color: #b00020; }`;

const INK_PRINT_CSS = `@page { size: A4; margin: 0; } body { margin: 0; }
svg { display: block; width: 210mm; height: 297mm; break-after: page; }`;

async function exportNotePdf() {
  const n = nb.notes.find((x) => x.name === nb.name);
  const title = n ? n.title : nb.name;
  if (nb.kind === "ink") {
    if (inkNote.saveTimer) await inkNoteSaveNow();
    const body = inkNote.pages.map((pg) => inkPadSvg(pg, INKPAD_PAGE, { images: true, background: false })).join("");
    if (!printHtml(title, body, INK_PRINT_CSS)) setStatus("Couldn't make the PDF here.", "error");
    else setStatus("In the print window, choose Save as PDF.");
    return;
  }
  if (nb.saveTimer) await nbSaveNow();
  nbRenderPreview();
  let refs = "";
  const keys = [...new Set([...(nb.text || "").matchAll(/@([A-Za-z0-9_][A-Za-z0-9_:.\-]*[A-Za-z0-9_])/g)].map((m) => m[1]))]
    .filter((k) => lib.byId.has(k));
  if (keys.length) {
    try {
      const r = await formatCitations({ paper_ids: keys, bibliography: true, cached_only: true });
      const entries = (r.entries || []).map((e) => `<p>${e.html || escapeHtml(e.text || "")}</p>`).join("");
      if (entries) refs = `<section class="nb-refs"><h2>References</h2>${entries}</section>`;
    } catch (e) { /* the note without its references */ }
  }
  if (!printHtml(title, (nb.html || "") + refs, NB_PRINT_CSS)) setStatus("Couldn't make the PDF here.", "error");
  else setStatus("In the print window, choose Save as PDF.");
}

function nbDownload(fmt) {
  const a = el("a");
  const style = fmt === "docx" ? "&style=" + encodeURIComponent(citeStyle()) : "";
  a.setAttribute("href", `/api/notes/${encodeURIComponent(nb.name)}/export?format=${fmt}${style}`);
  a.setAttribute("download", "");
  document.body.append(a);
  a.click();
  a.remove();
}

async function newNote(kind = "md") {
  const ink = kind === "ink";
  const title = await appPrompt({ title: ink ? "New handwritten note" : "New note", label: "Title", value: "",
    ok: "Create note" });
  if (title == null) return;
  if (nb.saveTimer) await nbSaveNow();
  if (inkNote.saveTimer) await inkNoteSaveNow();
  try {
    const n = await api("/api/notes", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ink ? { title, kind: "ink" } : { title }) });
    nb.name = null;
    location.hash = "#/notes/" + encodeURIComponent(n.name);
  } catch (e) {
    setStatus("Couldn't create the note: " + e.message, "error");
  }
}

async function deleteNote() {
  const n = nb.notes.find((x) => x.name === nb.name);
  if (!n || !await appConfirm({ title: `Delete “${n.title}”?`,
    message: "It goes to the trash, where Restore brings it back. Pictures in it stay.",
    ok: "Delete note", danger: true })) return;
  if (nb.saveTimer) await nbSaveNow();
  if (inkNote.saveTimer) await inkNoteSaveNow();
  try {
    await api(`/api/notes/${encodeURIComponent(n.name)}`, { method: "DELETE" });
    nb.name = null;
    inkNote.name = null;
    setNbLast("");
    setStatus(`“${n.title}” moved to the trash.`);
    if (location.hash === "#/notes") renderNotesView(); else location.hash = "#/notes";
  } catch (e) {
    setStatus("Couldn't delete the note: " + e.message, "error");
  }
}

function nbEdited() {
  nb.text = $("#nb-text").value;
  const st = $("#nb-bar").querySelector(".nb-save");
  if (st) st.textContent = "…";
  clearTimeout(nb.saveTimer);
  nb.saveTimer = setTimeout(nbSaveNow, 800);
  clearTimeout(nb.renderTimer);
  nb.renderTimer = setTimeout(nbRenderPreview, 150);
}

// The saved copy of the open note, when it is newer than the one being shown
// (written from the reader's Notes tab, or another window). `mine` is text
// that lost to it, offered back.
async function nbTakeSaved(name, mine = null) {
  let note;
  try { note = await api(`/api/notes/${encodeURIComponent(name)}`); } catch (e) { return false; }
  if (nb.name !== name || nb.saveTimer || note.kind !== "md" || note.version === nb.version) return false;
  nb.text = note.text;
  nb.version = note.version || null;
  const ta = $("#nb-text");
  const at = [ta.selectionStart, ta.selectionEnd];
  ta.value = note.text;
  if (ta.setSelectionRange && document.activeElement === ta) ta.setSelectionRange(at[0], at[1]);
  if (currentView === "notes") nbRenderPreview();
  if (mine != null) {
    const st = $("#nb-bar").querySelector(".nb-save");
    if (st) {
      st.textContent = "Changed elsewhere; showing that version. ";
      const back = el("button", "linkish", "Use mine");
      back.type = "button";
      back.title = "Put back what you typed here, over the other version";
      back.addEventListener("click", () => {
        if (nb.name !== name) return;
        ta.value = mine;
        nbEdited();
      });
      st.append(back);
    }
  }
  return true;
}

async function nbSaveNow() {
  clearTimeout(nb.saveTimer);
  nb.saveTimer = null;
  const name = nb.name, text = nb.text;
  if (!name) return;
  try {
    const out = await api(`/api/notes/${encodeURIComponent(name)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, base: nb.version || undefined }) });
    if (nb.name === name && out.version) nb.version = out.version;
    const n = nb.notes.find((x) => x.name === name);
    if (n && (n.title !== out.title)) {
      n.title = out.title;
      renderNoteList();
      const t = $("#nb-bar").querySelector(".nb-title");
      if (t && nb.name === name) t.textContent = out.title;
    }
    const st = $("#nb-bar").querySelector(".nb-save");
    if (st && nb.name === name) st.textContent = "Saved";
  } catch (e) {
    if (e.status === 409) { await nbTakeSaved(name, text); return; }
    const st = $("#nb-bar").querySelector(".nb-save");
    if (st) st.textContent = "Not saved: " + e.message;
  }
}

// Put text in at the cursor (or the end), as its own block when it is one.
function nbInsert(text, block = false) {
  const ta = $("#nb-text");
  const v = ta.value;
  const at = typeof ta.selectionStart === "number" ? ta.selectionStart : v.length;
  const end = typeof ta.selectionEnd === "number" ? ta.selectionEnd : at;
  let ins = text;
  if (block) {
    const before = v.slice(0, at);
    ins = (before && !before.endsWith("\n\n") ? (before.endsWith("\n") ? "\n" : "\n\n") : "") + text + "\n\n";
  }
  ta.value = v.slice(0, at) + ins + v.slice(end);
  const pos = at + ins.length;
  try { ta.setSelectionRange(pos, pos); } catch (e) { /* not focusable here */ }
  ta.focus();
  nbEdited();
}

// ---- what goes into a note ----

// "> the passage\n> — [@key, p. 3](#/paper/key?hl=h_0001)"
function nbHighlightBlock(h) {
  const body = (h.latex ? `$$${h.latex}$$` : (h.text || h.note || `A mark on page ${h.page}`)).trim();
  const quote = body.split("\n").map((l) => "> " + l).join("\n");
  const loc = h.page ? `, p. ${h.page}` : "";
  return `${quote}\n> — [@${h.paper_id}${loc}](#/paper/${encodeURIComponent(h.paper_id)}?hl=${encodeURIComponent(h.id)})`;
}

// The note new things go into: the one open last, or a new "Notes".
async function nbTarget() {
  const notes = await loadNotes();
  const last = nbLast();
  if (notes.some((n) => n.name === last)) return notes.find((n) => n.name === last);
  if (notes.length) return notes[0];
  const n = await api("/api/notes", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Notes" }) });
  return { name: n.name, title: n.title, kind: "md" };
}

// Add a block to the end of the note in use; if it is open, into the editor.
// A handwritten note takes `inkItem` instead (a promise of it, or a function
// making it), placed below what's on its last page.
async function nbAppend(block, what, inkItem = null) {
  try {
    const t = await nbTarget();
    if (t.kind === "ink") {
      const item = typeof inkItem === "function" ? await inkItem() : await inkItem;
      if (!item) throw new Error("it can't go on a handwritten page");
      if (currentView === "notes" && inkNote.name === t.name) inkNoteAdd(item);
      else {
        const note = await api(`/api/notes/${encodeURIComponent(t.name)}`);
        const pages = note.pages && note.pages.length ? note.pages : [{ items: [] }];
        inkPlace(pages, item, pages.length - 1);
        await api(`/api/notes/${encodeURIComponent(t.name)}`, { method: "PUT",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pages }) });
        if (inkNote.name === t.name) { inkNote.pages = pages; renderInkPages(); }
      }
    } else if (currentView === "notes" && nb.name === t.name) {
      $("#nb-text").setSelectionRange && $("#nb-text").setSelectionRange($("#nb-text").value.length, $("#nb-text").value.length);
      nbInsert(block, true);
    } else {
      const note = await api(`/api/notes/${encodeURIComponent(t.name)}`);
      const text = note.text.replace(/\s*$/, "") + "\n\n" + block + "\n";
      const out = await api(`/api/notes/${encodeURIComponent(t.name)}`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
      if (nb.name === t.name) { nb.text = text; nb.version = (out && out.version) || null; $("#nb-text").value = text; }
      if (rn.name === t.name && !rn.timer) rnRefresh();
    }
    setNbLast(t.name);
    setStatus(`${what} added to “${t.title}” in Notes.`);
    return true;
  } catch (e) {
    setStatus(`Couldn't add it to Notes: ${e.message}`, "error");
    return false;
  }
}

async function highlightToNotes(h) {
  return nbAppend(nbHighlightBlock(h), "The highlight", () => inkHighlightItem(h));
}

async function figureToNotes(fig) {
  if (!figRegion(fig) || !(await waitForPdf())) return;
  try {
    const blob = await figurePngBlob(fig);
    if (!blob) return;
    const res = await fetch(`/api/note-assets?hint=${encodeURIComponent(figureFileName(fig))}`,
      { method: "POST", headers: { "Content-Type": "image/png" }, body: blob });
    if (!res.ok) throw new Error(`the server said ${res.status}`);
    const { path } = await res.json();
    const pid = state.paperId;
    const cap = (fig.caption || "").replace(/\s+/g, " ").replace(/[[\]]/g, "").slice(0, 300);
    const block = `![${fig.label}${cap ? ": " + cap : ""}](${path})\n— [@${pid}, p. ${fig.page}](#/paper/${encodeURIComponent(pid)}?page=${fig.page})`;
    const ink = () => inkImageItem(path, `${fig.label}${cap ? ": " + cap : ""}`,
      `#/paper/${encodeURIComponent(pid)}?page=${fig.page}`);
    if (await nbAppend(block, fig.label, ink)) recordCredit(fig, "notes", await loadLicence(pid));
  } catch (e) {
    setStatus(`Couldn't add ${fig.label} to Notes: ${e.message}`, "error");
  }
}

// A plot annotated in Visualization, sent here with where it came from.
function snapshotBlock(src) {
  const name = String(src.name || "picture").replace(/[[\]]/g, "");
  const n = src.annotations ? `, ${plural(src.annotations, "annotation")}` : "";
  const from = src.experiment
    ? `— From the outputs of [${String(src.experiment.title).replace(/[[\]]/g, "")}](#/experiments/${encodeURIComponent(src.experiment.id)}): ${src.file}${n}`
    : `— From Visualization: ${src.file}${n}`;
  return `![${name}](${src.path})\n${from}`;
}

// ---- the picker: a paper to cite, a highlight to quote ----
const nbPick = { mode: "cite", items: [], onPick: null };

// onPick(value): what to do with the paper or highlight picked (Writing's
// \cite, say); without it, it goes into the open note.
async function openNbPick(mode, onPick = null) {
  nbPick.mode = mode;
  nbPick.onPick = onPick;
  $("#nb-pick-title").textContent = mode === "cite" ? "Cite a paper" : "Insert a highlight";
  if (mode === "cite") nbPick.items = lib.papers.map((p) => ({ key: p.paper_id, label: p.title || p.paper_id,
    meta: `${citeLine(shortAuthors(p.authors || []), p.year)} · @${p.paper_id}`, value: p }));
  else {
    await ensureHighlights();
    nbPick.items = (lib.highlights || []).map((h) => ({ key: h.paper_id + "/" + h.id,
      label: (h.text || h.note || "(a mark)").slice(0, 200), meta: `${h.title || h.paper_id}${h.page ? ", p. " + h.page : ""}`, value: h }));
  }
  $("#nb-pick-q").value = "";
  renderNbPick();
  const d = $("#nb-pick");
  if (typeof d.showModal === "function") d.showModal(); else d.setAttribute("open", "");
  $("#nb-pick-q").focus();
}

function renderNbPick() {
  const q = $("#nb-pick-q").value.trim().toLowerCase();
  const list = $("#nb-pick-list");
  list.textContent = "";
  const shown = nbPick.items.filter((it) => !q || (it.label + " " + it.meta).toLowerCase().includes(q)).slice(0, 200);
  if (!shown.length) list.append(el("p", "muted", nbPick.items.length ? "Nothing matches." : "Nothing here yet."));
  for (const it of shown) {
    const b = el("button", null, it.label);
    b.type = "button";
    b.setAttribute("role", "option");
    b.append(el("span", "nb-pick-meta", it.meta));
    b.addEventListener("click", () => {
      closeNbPick();
      const onPick = nbPick.onPick;
      nbPick.onPick = null;
      if (onPick) { onPick(it.value); return; }
      if (nbPick.mode === "cite") nbInsert(`[@${it.value.paper_id}]`);
      else if (nb.kind === "ink") inkNoteAdd(inkHighlightItem(it.value));
      else nbInsert(nbHighlightBlock(it.value), true);
    });
    list.append(b);
  }
}

function closeNbPick() {
  const d = $("#nb-pick");
  if (d.open) { try { d.close(); } catch (e) { /* closed */ } }
  d.removeAttribute("open");
}

// ---- the preview ----

function nbSurname(name) {
  const n = String(name || "").trim();
  if (n.includes(",")) return n.split(",")[0].trim();
  return n.split(/\s+/).pop() || n;
}

function nbCiteName(p) {
  const a = (p.authors || []).map(nbSurname);
  const who = !a.length ? (p.title || p.paper_id) : a.length === 1 ? a[0] : a.length === 2 ? `${a[0]} & ${a[1]}` : `${a[0]} et al.`;
  return `${who}, ${p.year || "n.d."}`;
}

// "[see @a; @b, p. 2]" -> "(see Kipf & Welling, 2017; He, 2016, p. 2)"
function nbCiteHtml(group, link) {
  const inner = group.slice(1, -1);
  let missing = false;
  const parts = inner.split(";").map((part) => {
    const m = part.match(/^(.*?)(-?)@([A-Za-z0-9_][A-Za-z0-9_:.\-]*[A-Za-z0-9_])(.*)$/s);
    if (!m) return escapeHtml(part.trim());
    const p = (nb.all && nb.all.get(m[3])) || lib.byId.get(m[3]);
    if (!p) missing = true;
    const name = p ? (m[2] ? String(p.year || "n.d.") : nbCiteName(p)) : "@" + m[3] + "?";
    return escapeHtml(m[1].trimStart()) + escapeHtml(name) + escapeHtml(m[4].replace(/\s+$/, ""));
  });
  const text = "(" + parts.join("; ") + ")";
  const keys = [...inner.matchAll(/@([A-Za-z0-9_][A-Za-z0-9_:.\-]*[A-Za-z0-9_])/g)].map((m) => m[1]);
  const href = link ? link.slice(1, -1) : keys.length === 1 && !missing ? "#/paper/" + encodeURIComponent(keys[0]) : "";
  const title = missing ? "Not in the library" : keys.map((k) => { const p = (nb.all && nb.all.get(k)) || lib.byId.get(k); return p ? p.title : k; }).join("; ");
  const cls = "nb-cite" + (missing ? " missing" : "");
  return href && /^#\//.test(href)
    ? `<a class="${cls}" href="${escapeHtml(href)}" title="${escapeHtml(title)}">${text}</a>`
    : `<span class="${cls}" title="${escapeHtml(title)}">${text}</span>`;
}

function nbMath(tex, display) {
  if (typeof katex === "undefined") return `<code>${escapeHtml(display ? `$$${tex}$$` : `$${tex}$`)}</code>`;
  try { return katex.renderToString(tex, { displayMode: display, throwOnError: true, output: "html" }); }
  catch (e) { return `<span class="nb-math-err" title="${escapeHtml(e.message)}">${escapeHtml(tex)}</span>`; }
}

// A picture in a note: assets/x.png from the server, with its caption (which
// may cite); a web address as it is; nothing else (no local files).
function nbImageHtml(alt, src, cite) {
  let url = "";
  const file = /^assets\/[a-z0-9][a-z0-9._-]*$/.test(src) ? src.slice(7) : "";
  if (file) url = "/api/note-assets/" + file + (nb.bust[file] ? "?v=" + nb.bust[file] : "");
  else if (/^https?:\/\//i.test(src)) url = src;
  const cap = cite(alt);
  if (!url) return `<span class="muted">[picture: ${escapeHtml(src)}]</span>`;
  // A sketch drawn here can be drawn on again.
  const redraw = /^sketch[a-z0-9-]*\.svg$/.test(file)
    ? `<button type="button" class="nb-redraw" data-sketch="${escapeHtml(file)}">Redraw</button>` : "";
  return `<figure${redraw ? ' class="nb-sketch-fig"' : ""}><img src="${escapeHtml(url)}" alt="${escapeHtml(alt.replace(/\[[^\]]*@[^\]]*\]/g, "").trim())}" loading="lazy">`
    + redraw + (cap ? `<figcaption>${cap}</figcaption>` : "") + "</figure>";
}

function nbMarked() {
  if (nb.md || typeof marked === "undefined") return nb.md;
  const safe = (href) => /^(#\/|https?:\/\/|mailto:)/i.test(href || "");
  nb.md = new marked.Marked({ gfm: true, breaks: false });
  nb.md.use({ renderer: {
    // Raw HTML in a note is shown as text, never run.
    html(token) { return escapeHtml(token.text || token.raw || ""); },
    link(token) {
      const inner = this.parser.parseInline(token.tokens);
      if (!safe(token.href)) return inner;
      const ext = /^https?:/i.test(token.href);
      return `<a href="${escapeHtml(token.href)}"${ext ? ' target="_blank" rel="noopener noreferrer"' : ""}>${inner}</a>`;
    },
    image(token) { return nbImageHtml(token.text || "", token.href || "", (t) => escapeHtml(t)); },
  } });
  return nb.md;
}

// Markdown -> HTML: code left alone; math, citations and pictures made here,
// held out of Markdown's way as placeholders and put back after it.
function nbToHtml(md) {
  const stash = [];
  const keep = (html) => `NBX${stash.push(html) - 1}XNB`;
  const cites = (s) => s.replace(/(\[[^[\]]*@[^[\]]*\])(\(#\/[^)\s]*\))?/g, (_, c, link) => keep(nbCiteHtml(c, link)));
  const inline = (s) => cites(s
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => keep(nbMath(t.trim(), true)))
    .replace(/(^|[^\\$\w])\$([^\s$](?:[^$\n]*?[^\s$\\])?)\$(?![\w$])/g, (_, pre, t) => pre + keep(nbMath(t, false))));
  const parts = md.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/);
  const out = parts.map((seg, i) => (i % 2 ? seg : inline(seg
    // A picture whose caption cites: ![Figure 1 [@key, p. 4]](assets/x.png)
    .replace(/!\[((?:[^[\]]|\[[^[\]]*\])*)\]\(([^)\s]+)\)/g, (_, alt, src) =>
      keep(nbImageHtml(alt, src, (t) => cites(escapeHtml(t)).replace(/NBX(\d+)XNB/g, (__, n) => stash[n]))))))).join("");
  const m = nbMarked();
  let html = m ? m.parse(out) : `<pre>${escapeHtml(out)}</pre>`;
  // A picture on its own line is a figure, not inside a paragraph.
  html = html.replace(/<p>\s*NBX(\d+)XNB\s*<\/p>/g, (all, n) => (String(stash[n] || "").startsWith("<figure") ? stash[n] : all));
  for (let k = 0; k < 3 && /NBX\d+XNB/.test(html); k++) html = html.replace(/NBX(\d+)XNB/g, (_, n) => stash[n] ?? "");
  return html;
}

function nbRenderPreview() {
  clearTimeout(nb.renderTimer);
  nb.renderTimer = null;
  // Our own HTML: Markdown's raw HTML is escaped, links are #/, http(s) or
  // mailto only, and citations and captions are escaped text.
  nb.html = nbToHtml(nb.text || "");
  try { $("#nb-preview").innerHTML = nb.html; } catch (e) { /* a DOM without HTML parsing (tests) */ }
}

$("#nb-new").addEventListener("click", () => {
  const b = $("#nb-new");
  if (nbMenuOpen && nbMenuOpen.button === b) { closeNbMenu(); return; }
  openNbMenu(b, [
    { label: "Typed note", hint: "Markdown: citations, math, sketches; to Word, PDF or LaTeX", fn: () => newNote("md") },
    { label: "Handwritten note", hint: "Pages to write and draw on with a pen; to PDF", fn: () => newNote("ink") },
  ]);
});
$("#nb-empty-md").addEventListener("click", () => newNote("md"));
$("#nb-empty-ink").addEventListener("click", () => newNote("ink"));
$("#nb-text").addEventListener("input", nbEdited);
// ---- Markdown formatting (#269) --------------------------------------------------
// Each action takes the text and the selection and says what to put where:
// { start, end, text, selStart, selEnd }, the range [start, end) replaced by
// text and the selection after it. Inline marks toggle (bold on bold text takes
// it off); line actions (headings, lists, quotes) work on whole lines.
const MD_INLINE = { bold: "**", italic: "*", strike: "~~", code: "`" };
function mdLineRange(v, s, e) {
  const a = v.lastIndexOf("\n", s - 1) + 1;
  let b = v.indexOf("\n", e > s && v[e - 1] === "\n" ? e - 1 : e);
  if (b < 0) b = v.length;
  return [a, b];
}
function mdInline(v, s, e, m) {
  const sel = v.slice(s, e);
  // Already marked just outside the selection: take the marks off.
  if (v.slice(s - m.length, s) === m && v.slice(e, e + m.length) === m
    && !(m === "*" && (v[s - 2] === "*" || v[e + 1] === "*"))) {
    return { start: s - m.length, end: e + m.length, text: sel, selStart: s - m.length, selEnd: e - m.length };
  }
  // Marked inside the selection: the same.
  if (sel.length >= 2 * m.length && sel.startsWith(m) && sel.endsWith(m)
    && !(m === "*" && sel.startsWith("**") && !sel.startsWith("***"))) {
    const inner = sel.slice(m.length, sel.length - m.length);
    return { start: s, end: e, text: inner, selStart: s, selEnd: s + inner.length };
  }
  // Nothing selected: the word the caret is in, or an empty pair to type into.
  if (s === e) {
    const word = /[\p{L}\p{N}_-]/u;
    let a = s, b = e;
    while (a > 0 && word.test(v[a - 1])) a--;
    while (b < v.length && word.test(v[b])) b++;
    if (a < b) return { start: a, end: b, text: m + v.slice(a, b) + m, selStart: s + m.length, selEnd: s + m.length };
    return { start: s, end: e, text: m + m, selStart: s + m.length, selEnd: s + m.length };
  }
  // Spaces at the edges stay outside the marks (**word **is not bold).
  const lead = sel.length - sel.trimStart().length, trail = sel.length - sel.trimEnd().length;
  const core = sel.trim();
  return { start: s, end: e, text: sel.slice(0, lead) + m + core + m + sel.slice(sel.length - trail),
    selStart: s + lead + m.length, selEnd: s + lead + m.length + core.length };
}
function mdLines(v, s, e, kind) {
  const [a, b] = mdLineRange(v, s, e);
  const lines = v.slice(a, b).split("\n");
  const heading = /^(#{1,6})\s+/;
  const pre = {
    ul: [/^\s*[-*+]\s+(?!\[[ xX]\]\s)/, () => "- "],
    ol: [/^\s*\d+[.)]\s+/, (i) => `${i + 1}. `],
    task: [/^\s*[-*+]\s+\[[ xX]\]\s+/, () => "- [ ] "],
    quote: [/^>\s?/, () => "> "],
  };
  let out;
  if (/^h[1-6]$/.test(kind)) {
    const level = Number(kind[1]);
    const all = lines.every((l) => { const m = l.match(heading); return m && m[1].length === level; });
    out = lines.map((l) => {
      const bare = l.replace(heading, "");
      return all || !l.trim() ? bare : "#".repeat(level) + " " + bare;
    });
  } else {
    const [re, mk] = pre[kind];
    const text = lines.filter((l) => l.trim());
    const all = text.length && text.every((l) => re.test(l));
    // Lists take the place of one another: bullets to numbers, numbers to tasks.
    const other = Object.entries(pre).filter(([k]) => k !== kind && k !== "quote").map(([, [r]]) => r);
    let n = 0;
    out = lines.map((l) => {
      if (!l.trim()) return l;
      if (all) return l.replace(re, "");
      let bare = l.replace(heading, "");
      if (kind !== "quote") for (const r of other) bare = bare.replace(r, "");
      return mk(n++) + bare.replace(/^\s+/, "");
    });
  }
  const text = out.join("\n");
  return { start: a, end: b, text, selStart: a, selEnd: a + text.length };
}
// A block on lines of its own: blank lines around it, as Markdown wants.
function mdBlock(v, s, e, block, selIn = null) {
  const before = v.slice(0, s), after = v.slice(e);
  const pre = !before ? "" : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const post = !after ? "\n" : after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
  const text = pre + block + post;
  const at = s + pre.length;
  return { start: s, end: e, text, selStart: at + (selIn ? selIn[0] : block.length), selEnd: at + (selIn ? selIn[1] : block.length) };
}
function mdFormat(v, s, e, act) {
  if (MD_INLINE[act]) return mdInline(v, s, e, MD_INLINE[act]);
  if (/^h[1-6]$/.test(act) || ["ul", "ol", "task", "quote"].includes(act)) return mdLines(v, s, e, act);
  if (act === "link") {
    const sel = v.slice(s, e);
    if (/^https?:\/\/\S+$/.test(sel.trim())) {
      return { start: s, end: e, text: `[text](${sel.trim()})`, selStart: s + 1, selEnd: s + 5 };
    }
    const label = sel || "text";
    const text = `[${label}](https://)`;
    const u = s + label.length + 3;
    return { start: s, end: e, text, selStart: sel ? u : s + 1, selEnd: sel ? u + 8 : s + 1 + label.length };
  }
  if (act === "block") {
    const [a, b] = s === e ? [s, e] : mdLineRange(v, s, e);
    const inner = v.slice(a, b);
    const fenced = inner.match(/^```[^\n]*\n([\s\S]*)\n```$/);
    if (fenced) return { start: a, end: b, text: fenced[1], selStart: a, selEnd: a + fenced[1].length };
    const block = "```\n" + inner + "\n```";
    return mdBlock(v, a, b, block, [4, 4 + inner.length]);
  }
  if (act === "table") {
    const block = "| Column | Column |\n| --- | --- |\n|  |  |";
    return mdBlock(v, s, e, block, [2, 8]);
  }
  if (act === "hr") return mdBlock(v, s, e, "---");
  return null;
}
// Put it in the note as one step that Undo takes back.
function mdApply(act) {
  const ta = $("#nb-text");
  if (!ta || nb.kind !== "md" || !nb.name) return;
  const v = ta.value;
  const s = typeof ta.selectionStart === "number" ? ta.selectionStart : v.length;
  const e = typeof ta.selectionEnd === "number" ? ta.selectionEnd : s;
  const r = mdFormat(v, s, e, act);
  if (!r) return;
  ta.focus();
  let done = false;
  try {
    ta.setSelectionRange(r.start, r.end);
    done = typeof document.execCommand === "function" && document.execCommand("insertText", false, r.text);
  } catch (err) { done = false; }
  if (!done || ta.value !== v.slice(0, r.start) + r.text + v.slice(r.end)) {
    ta.value = v.slice(0, r.start) + r.text + v.slice(r.end);
  }
  try { ta.setSelectionRange(r.selStart, r.selEnd); } catch (err) { /* not focusable here */ }
  nbEdited();
}
document.querySelectorAll("#nb-fmt [data-md]").forEach((b) => {
  b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the selection in the note
  b.addEventListener("click", () => mdApply(b.dataset.md));
});
const MD_KEYS = { b: "bold", i: "italic", e: "code", k: "link" };
$("#nb-text").addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); nbSaveNow(); }
  else if (e.ctrlKey || e.metaKey) {
    const k = String(e.key).toLowerCase();
    let act = null;
    if (!e.shiftKey && !e.altKey) act = MD_KEYS[k] || null;
    else if (e.shiftKey && !e.altKey) act = { x: "strike", 7: "ol", "&": "ol", 8: "ul", "*": "ul", 9: "quote", "(": "quote" }[k] || null;
    else if (e.altKey && !e.shiftKey && /^[1-3]$/.test(k)) act = "h" + k;
    if (act) { e.preventDefault(); mdApply(act); }
  }
  e.stopPropagation(); // typing here is writing, not shortcuts
});
$("#nb-pick-q").addEventListener("input", renderNbPick);
$("#nb-pick-cancel").addEventListener("click", closeNbPick);
$("#nb-pick").addEventListener("keydown", (e) => e.stopPropagation());
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !e.data || !e.data.monalNotebook) return;
  if (e.source !== $("#vision-frame").contentWindow) return;
  const src = e.data.monalNotebook;
  nbAppend(snapshotBlock(src), "The annotated plot", () => inkImageItem(src.path, String(src.name || src.file || ""),
    src.experiment ? `#/experiments/${encodeURIComponent(src.experiment.id)}` : ""));
});
window.addEventListener("beforeunload", () => {
  if (nb.saveTimer) nbSaveNow();
  if (inkNote.saveTimer) inkNoteSaveNow();
});

// ---- Handwriting in Notes ---------------------------------------------------------
// One drawing surface for two things: a sketch inside a Markdown note (drawn in
// a dialog, saved as an SVG picture that keeps its strokes, so Redraw opens it
// again), and a handwritten note (pages of strokes, text boxes and pictures).
// Everything is in fractions of the page's width: x 0..1, y 0..aspect.
const inkPadTool = { tool: "pen", color: "#222222", size: 3, penSeen: false };
const INKPAD_PAGE = 1.414; // a handwritten page: A4, portrait
const INKPAD_SKETCH = 0.6; // a sketch: landscape
const INKPAD_W = 1000; // SVG units across a page

function inkPadColours() {
  return [["black", "#222222"], ...INK_COLORS.map(([name, hex]) => [name, hex])];
}

function inkPadWidth(tool, size) {
  const t = (Math.min(Math.max(Number(size) || 3, 1), 10) - 1) / 9;
  return tool === "highlighter" ? 0.008 + t * 0.032 : 0.0008 + t * 0.0072;
}

// Text in a box `w` wide breaks at words (an estimate: no measuring needed).
function inkPadLines(it) {
  const per = Math.max(4, Math.floor(it.w / (it.size * 0.52)));
  const out = [];
  for (const line of String(it.text || "").split("\n")) {
    let cur = "";
    for (const word of line.split(/(\s+)/)) {
      if ((cur + word).length > per && cur.trim()) { out.push(cur.trimEnd()); cur = word.trimStart(); }
      else cur += word;
      while (cur.length > per) { out.push(cur.slice(0, per)); cur = cur.slice(per); }
    }
    out.push(cur);
  }
  return out;
}

function inkPadBox(it) {
  if (it.t === "image") return { x: it.x, y: it.y, w: it.w, h: it.h };
  if (it.t === "text") {
    const lines = inkPadLines(it);
    const longest = Math.max(1, ...lines.map((l) => l.length));
    return { x: it.x, y: it.y, w: Math.min(it.w, longest * it.size * 0.52), h: lines.length * it.size * 1.3 };
  }
  const xs = it.pts.map((p) => p[0]), ys = it.pts.map((p) => p[1]), pad = it.width / 2;
  const x = Math.min(...xs) - pad, y = Math.min(...ys) - pad;
  return { x, y, w: Math.max(...xs) + pad - x, h: Math.max(...ys) + pad - y };
}

// The outline of a stroke (perfect-freehand, as on a paper), or its line.
function inkPadPathD(it) {
  const d = inkFreehandPath({ tool: it.tool, width: it.width, points: it.pts }, INKPAD_W, INKPAD_W);
  if (d) return { d, fill: true };
  const pts = it.pts.map((p) => `${(p[0] * INKPAD_W).toFixed(1)} ${(p[1] * INKPAD_W).toFixed(1)}`);
  return { d: "M" + pts.join("L") + (pts.length === 1 ? "l0.1 0" : ""), fill: false };
}

function inkPadNear(it, x, y, r) {
  if (it.t !== "stroke") {
    const b = inkPadBox(it);
    return x >= b.x - r && x <= b.x + b.w + r && y >= b.y - r && y <= b.y + b.h + r;
  }
  const reach = r + it.width / 2;
  for (let i = 0; i < it.pts.length; i++) {
    const a = it.pts[i], b = it.pts[i + 1] || a;
    const dx = b[0] - a[0], dy = b[1] - a[1], len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len)) : 0;
    if (Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy)) <= reach) return true;
  }
  return false;
}

function inkPadAssetUrl(src) {
  return /^assets\/[a-z0-9][a-z0-9._-]*$/.test(src || "") ? "/api/note-assets/" + src.slice(7) : "";
}

function inkPadSvgEl(tag, attrs, parent) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, String(v));
  if (parent) parent.append(n);
  return n;
}

function inkPadDraw(g, it, i) {
  const s = (v) => (v * INKPAD_W).toFixed(1);
  if (it.t === "stroke") {
    const { d, fill } = inkPadPathD(it);
    inkPadSvgEl("path", fill
      ? { d, fill: it.color, class: "inkpad-stroke" + (it.tool === "highlighter" ? " highlighter" : ""), "data-i": i }
      : { d, fill: "none", stroke: it.color, "stroke-width": s(it.width), "stroke-linecap": "round",
        "stroke-linejoin": "round", class: "inkpad-stroke" + (it.tool === "highlighter" ? " highlighter" : ""), "data-i": i }, g);
  } else if (it.t === "text") {
    const t = inkPadSvgEl("text", { x: s(it.x), y: s(it.y + it.size), "font-size": s(it.size), fill: it.color,
      class: "inkpad-text" + (it.link ? " linked" : ""), "data-i": i }, g);
    inkPadLines(it).forEach((line, k) => {
      const span = inkPadSvgEl("tspan", { x: s(it.x), dy: k ? s(it.size * 1.3) : 0 }, t);
      span.textContent = line || " ";
    });
  } else if (it.t === "image") {
    const url = inkPadAssetUrl(it.src);
    inkPadSvgEl("rect", { x: s(it.x), y: s(it.y), width: s(it.w), height: s(it.h), class: "inkpad-frame", "data-i": i }, g);
    if (url) {
      inkPadSvgEl("image", { href: url, x: s(it.x), y: s(it.y), width: s(it.w), height: s(it.h),
        preserveAspectRatio: "xMidYMid meet", class: "inkpad-image" + (it.link ? " linked" : ""), "data-i": i }, g);
    }
    if (it.caption) {
      const cap = inkPadSvgEl("text", { x: s(it.x), y: s(it.y + it.h + 0.018), "font-size": s(0.012),
        class: "inkpad-caption" }, g);
      cap.textContent = it.caption.slice(0, 140);
    }
  }
}

// A drawing surface on `host` for `page` ({ items }). opts.aspect: its height
// over its width; opts.before(): about to change (for Undo); opts.changed().
function makeInkPad(host, page, opts) {
  const aspect = opts.aspect || INKPAD_PAGE;
  host.textContent = "";
  const svg = inkPadSvgEl("svg", { viewBox: `0 0 ${INKPAD_W} ${(INKPAD_W * aspect).toFixed(0)}`,
    class: "inkpad-svg", role: "img", "aria-label": opts.label || "A page to write on", tabindex: "0" });
  const g = inkPadSvgEl("g", {}, svg);
  const over = inkPadSvgEl("g", { class: "inkpad-over" }, svg);
  host.append(svg);
  const pad = { host, svg, page, aspect, sel: -1, editing: null };

  pad.redraw = () => {
    g.textContent = "";
    page.items.forEach((it, i) => inkPadDraw(g, it, i));
    pad.drawSel();
  };
  pad.drawSel = () => {
    over.textContent = "";
    const it = page.items[pad.sel];
    if (!it) { pad.sel = -1; return; }
    const b = inkPadBox(it), s = (v) => (v * INKPAD_W).toFixed(1);
    inkPadSvgEl("rect", { x: s(b.x - 0.006), y: s(b.y - 0.006), width: s(b.w + 0.012), height: s(b.h + 0.012),
      class: "inkpad-sel" }, over);
    if (it.t === "image") {
      inkPadSvgEl("rect", { x: s(b.x + b.w - 0.008), y: s(b.y + b.h - 0.008), width: s(0.016), height: s(0.016),
        class: "inkpad-handle" }, over);
    }
  };
  const change = (fn) => {
    if (opts.before) opts.before();
    fn();
    pad.redraw();
    if (opts.changed) opts.changed();
  };
  pad.change = change;
  const at = (e) => {
    const r = svg.getBoundingClientRect();
    const w = r.width || 1;
    return [(e.clientX - r.left) / w, (e.clientY - r.top) / w];
  };
  const hit = (x, y) => {
    for (let i = page.items.length - 1; i >= 0; i--) if (inkPadNear(page.items[i], x, y, 0.006)) return i;
    return -1;
  };

  let live = null; // { id, item, path } while drawing; { id, erase } erasing; { id, move } moving
  const pressure = (e) => {
    const p = Number(e.pressure);
    return !p ? 0.5 : Math.min(p, 1);
  };
  const point = (e, item) => {
    const [x, y] = at(e);
    return item.tool === "pen" && e.pointerType === "pen" ? [x, y, pressure(e)] : [x, y];
  };

  svg.addEventListener("pointerdown", (e) => {
    if (opts.readOnly || live) return;
    if (e.pointerType === "pen" && !inkPadTool.penSeen) {
      inkPadTool.penSeen = true;
      document.documentElement.classList.add("inkpad-pen");
    }
    if (e.pointerType === "touch" && inkPadTool.penSeen) return; // a palm, or a finger scrolling
    if (e.button && e.button !== 0 && e.button !== 5) return;
    if (pad.editing) pad.commitText();
    try { svg.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ }
    if (e.preventDefault) e.preventDefault();
    if (opts.focus) opts.focus(pad);
    const [x, y] = at(e);
    const tool = e.button === 5 || (e.buttons & 32) ? "eraser" : inkPadTool.tool;
    if (tool === "pen" || tool === "highlighter") {
      const item = { t: "stroke", tool, color: inkPadTool.color, width: inkPadWidth(tool, inkPadTool.size), pts: [] };
      item.pts.push(point(e, item));
      const path = inkPadSvgEl("path", { class: "inkpad-stroke live" + (tool === "highlighter" ? " highlighter" : ""),
        fill: item.color }, over);
      live = { id: e.pointerId, item, path };
      pad.sel = -1;
      return;
    }
    if (tool === "eraser") {
      live = { id: e.pointerId, erase: true, gone: false };
      pad.eraseAt(x, y, live);
      return;
    }
    if (tool === "text") {
      const i = hit(x, y);
      if (i >= 0 && page.items[i].t === "text") pad.editText(i);
      else pad.editText(-1, x, y);
      return;
    }
    // Select: pick the top thing under the pen and drag it (its corner resizes a picture).
    const cur = page.items[pad.sel];
    if (cur && cur.t === "image") {
      const b = inkPadBox(cur);
      if (Math.abs(x - (b.x + b.w)) < 0.014 && Math.abs(y - (b.y + b.h)) < 0.014) {
        live = { id: e.pointerId, resize: pad.sel, from: [x, y], w: cur.w, h: cur.h, moved: false };
        return;
      }
    }
    pad.sel = hit(x, y);
    pad.drawSel();
    if (pad.sel >= 0) live = { id: e.pointerId, move: pad.sel, from: [x, y], orig: JSON.stringify(page.items[pad.sel]), moved: false };
  });

  svg.addEventListener("pointermove", (e) => {
    if (!live || e.pointerId !== live.id) return;
    const evs = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
    if (live.item) {
      for (const ev of evs.length ? evs : [e]) live.item.pts.push(point(ev, live.item));
      const { d, fill } = inkPadPathD(live.item);
      live.path.setAttribute("d", d);
      if (!fill) {
        live.path.setAttribute("fill", "none");
        live.path.setAttribute("stroke", live.item.color);
        live.path.setAttribute("stroke-width", (live.item.width * INKPAD_W).toFixed(1));
      }
      return;
    }
    const [x, y] = at(e);
    if (live.erase) { pad.eraseAt(x, y, live); return; }
    if (live.resize != null) {
      const it = page.items[live.resize];
      const k = Math.max(0.05, (live.w + (x - live.from[0])) / live.w);
      if (!live.moved && opts.before) opts.before();
      live.moved = true;
      it.w = Math.min(1, live.w * k);
      it.h = live.h * (it.w / live.w);
      pad.redraw();
      return;
    }
    if (live.move != null) {
      const dx = x - live.from[0], dy = y - live.from[1];
      if (!live.moved && Math.hypot(dx, dy) < 0.003) return;
      if (!live.moved && opts.before) opts.before();
      live.moved = true;
      const orig = JSON.parse(live.orig), it = page.items[live.move];
      if (it.t === "stroke") it.pts = orig.pts.map((p) => [p[0] + dx, p[1] + dy, ...p.slice(2)]);
      else { it.x = orig.x + dx; it.y = orig.y + dy; }
      pad.redraw();
    }
  });

  const finish = (e) => {
    if (!live || e.pointerId !== live.id) return;
    const was = live;
    live = null;
    if (was.item) {
      was.path.remove();
      const pts = [];
      for (const p of was.item.pts) {
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= 0.0015) pts.push(p.map((v) => Math.round(v * 10000) / 10000));
      }
      const end = was.item.pts[was.item.pts.length - 1];
      if (end && pts.length > 1 && pts[pts.length - 1] !== end) pts[pts.length - 1] = end.map((v) => Math.round(v * 10000) / 10000);
      was.item.pts = pts;
      change(() => page.items.push(was.item));
      return;
    }
    if (was.erase) { if (was.gone && opts.changed) opts.changed(); return; }
    if (was.moved && opts.changed) opts.changed();
  };
  svg.addEventListener("pointerup", finish);
  svg.addEventListener("pointercancel", finish);

  pad.eraseAt = (x, y, state) => {
    const r = Math.max(0.008, inkPadWidth("pen", inkPadTool.size) * 2);
    const keep = page.items.filter((it) => !inkPadNear(it, x, y, r));
    if (keep.length === page.items.length) return;
    if (!state.gone && opts.before) opts.before();
    state.gone = true;
    page.items.splice(0, page.items.length, ...keep);
    pad.sel = -1;
    pad.redraw();
  };

  svg.addEventListener("dblclick", (e) => {
    const [x, y] = at(e);
    const i = hit(x, y);
    if (i < 0) return;
    const it = page.items[i];
    if (it.t === "text" && !opts.readOnly) pad.editText(i);
    else if (it.link) location.hash = it.link;
  });
  svg.addEventListener("keydown", (e) => {
    e.stopPropagation(); // drawing here, not the app's shortcuts
    if ((e.key === "Delete" || e.key === "Backspace") && pad.sel >= 0 && !opts.readOnly) {
      e.preventDefault();
      const i = pad.sel;
      pad.sel = -1;
      change(() => page.items.splice(i, 1));
    } else if (e.key === "Escape" && pad.sel >= 0) {
      pad.sel = -1;
      pad.drawSel();
    }
  });

  // A text box: typed in a box over the page; Esc or a click elsewhere keeps it.
  pad.editText = (i, x, y) => {
    const it = i >= 0 ? page.items[i] : null;
    const box = el("textarea", "inkpad-edit");
    box.setAttribute("aria-label", "Text on the page");
    box.value = it ? it.text : "";
    const px = it ? it.x : x, py = it ? it.y : y;
    const size = it ? it.size : Math.max(0.014, Math.min(0.04, 0.01 + inkPadTool.size * 0.003));
    box.setAttribute("style", `left: ${(px * 100).toFixed(2)}%; top: ${(py / aspect * 100).toFixed(2)}%; `
      + `width: ${((it ? it.w : Math.min(0.6, 0.98 - px)) * 100).toFixed(2)}%; --inkpad-fs: ${size}; color: ${it ? it.color : inkPadTool.color}`);
    pad.editing = { box, i, x: px, y: py, size, color: it ? it.color : inkPadTool.color, w: it ? it.w : Math.min(0.6, 0.98 - px) };
    host.append(box);
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape" || ((e.ctrlKey || e.metaKey) && e.key === "Enter")) { e.preventDefault(); pad.commitText(); }
    });
    box.addEventListener("blur", () => pad.commitText());
    box.focus();
  };
  pad.commitText = () => {
    const ed = pad.editing;
    if (!ed) return;
    pad.editing = null;
    ed.box.remove();
    const text = ed.box.value.replace(/\s+$/, "");
    const old = ed.i >= 0 ? page.items[ed.i] : null;
    if (old && old.text === text) return;
    if (!old && !text) return;
    change(() => {
      if (old && !text) page.items.splice(ed.i, 1);
      else if (old) old.text = text;
      else page.items.push({ t: "text", x: ed.x, y: ed.y, w: ed.w, size: ed.size, color: ed.color, text });
    });
  };

  pad.redraw();
  return pad;
}

// The tools above a surface: pen, highlighter, eraser, text, select; colour;
// width; Undo and Redo. `owner` has undo() and redo(), and canUndo/canRedo.
function inkPadToolbar(bar, owner) {
  bar.textContent = "";
  bar.setAttribute("role", "toolbar");
  const tools = [["pen", "Pen (P)"], ["highlighter", "Highlighter (H)"], ["eraser", "Eraser (E)"],
    ["text", "Text box (T)"], ["select", "Select, move, resize; Delete removes (V)"]];
  const tb = el("div", "inkpad-tools");
  for (const [t, label] of tools) {
    const b = el("button", "ink-tool");
    b.type = "button";
    b.dataset.inkpadTool = t;
    b.setAttribute("aria-label", label.replace(/ \(.\)$/, ""));
    b.title = label;
    b.setAttribute("aria-pressed", String(inkPadTool.tool === t));
    const ic = el("span", "ink-ic");
    ic.setAttribute("data-tool", t);
    ic.setAttribute("aria-hidden", "true");
    b.append(ic);
    b.addEventListener("click", () => setInkPadTool(t, bar));
    tb.append(b);
  }
  bar.append(tb, el("span", "ink-sep"));
  const cols = el("div", "inkpad-colours");
  cols.setAttribute("role", "group");
  cols.setAttribute("aria-label", "Colour");
  for (const [name, hex] of inkPadColours()) {
    const b = el("button", "ink-color");
    b.type = "button";
    b.dataset.color = hex;
    b.style.background = hex;
    b.setAttribute("aria-label", colourName(name));
    b.setAttribute("aria-pressed", String(inkPadTool.color === hex));
    b.addEventListener("click", () => {
      inkPadTool.color = hex;
      for (const c of cols.querySelectorAll(".ink-color")) c.setAttribute("aria-pressed", String(c.dataset.color === hex));
    });
    cols.append(b);
  }
  bar.append(cols, el("span", "ink-sep"));
  const wl = el("label", "inkpad-width");
  wl.append(el("span", "ink-size-label", "Width"));
  const range = el("input", "ink-size");
  range.type = "range";
  range.setAttribute("min", "1");
  range.setAttribute("max", "10");
  range.setAttribute("step", "0.1");
  range.value = String(inkPadTool.size);
  const num = el("output", "ink-size-num", String(inkPadTool.size));
  range.addEventListener("input", () => {
    inkPadTool.size = Number(range.value) || 3;
    num.textContent = (Math.round(inkPadTool.size * 10) / 10).toString();
  });
  wl.append(range, num);
  bar.append(wl, el("span", "ink-sep"));
  for (const [act, label] of [["undo", "Undo (Ctrl+Z)"], ["redo", "Redo (Ctrl+Shift+Z)"]]) {
    const b = el("button", "ink-tool");
    b.type = "button";
    b.dataset.inkpadAct = act;
    b.setAttribute("aria-label", label.replace(/ \(.*\)$/, ""));
    b.title = label;
    const ic = el("span", "ink-ic");
    ic.setAttribute("data-tool", act);
    ic.setAttribute("aria-hidden", "true");
    b.append(ic);
    b.addEventListener("click", () => owner[act]());
    bar.append(b);
  }
  inkPadSyncUndo(bar, owner);
}

function inkPadSyncUndo(bar, owner) {
  for (const b of bar.querySelectorAll("[data-inkpad-act]")) {
    b.disabled = !(b.dataset.inkpadAct === "undo" ? owner.undoStack.length : owner.redoStack.length);
  }
}

function setInkPadTool(t, bar) {
  inkPadTool.tool = t;
  const bars = bar ? [bar] : [...document.querySelectorAll(".inkpad-bar")];
  for (const b of bars) {
    for (const x of b.querySelectorAll("[data-inkpad-tool]")) x.setAttribute("aria-pressed", String(x.dataset.inkpadTool === t));
  }
  for (const s of document.querySelectorAll(".inkpad-svg")) s.setAttribute("data-tool", t);
}

// Keys while a surface (or its toolbar) has focus: tools and Undo.
function inkPadKeys(e, owner, bar) {
  if (e.target && /^(TEXTAREA|INPUT)$/.test(e.target.tagName || "")) return false;
  const k = (e.key || "").toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); owner[e.shiftKey ? "redo" : "undo"](); return true; }
  if ((e.ctrlKey || e.metaKey) && k === "y") { e.preventDefault(); owner.redo(); return true; }
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  const t = { p: "pen", h: "highlighter", e: "eraser", t: "text", v: "select" }[k];
  if (!t) return false;
  e.preventDefault();
  setInkPadTool(t, bar);
  return true;
}

// Undo and Redo of what a surface holds: snapshots of `get()`, put back by `set()`.
function inkPadHistory(get, set) {
  const h = { undoStack: [], redoStack: [], bar: null };
  h.before = () => {
    h.undoStack.push(JSON.stringify(get()));
    if (h.undoStack.length > 100) h.undoStack.shift();
    h.redoStack.length = 0;
    if (h.bar) inkPadSyncUndo(h.bar, h);
  };
  const step = (from, to) => {
    if (!from.length) return;
    to.push(JSON.stringify(get()));
    set(JSON.parse(from.pop()));
    if (h.bar) inkPadSyncUndo(h.bar, h);
  };
  h.undo = () => step(h.undoStack, h.redoStack);
  h.redo = () => step(h.redoStack, h.undoStack);
  h.reset = () => { h.undoStack.length = 0; h.redoStack.length = 0; if (h.bar) inkPadSyncUndo(h.bar, h); };
  return h;
}

// ---- a page as an SVG file (a sketch) ----


// The SVG of a sketch, its strokes kept inside (<metadata>) so it can be drawn on again.
function inkPadSvg(page, aspect, { images = false, background = true } = {}) {
  const H = (INKPAD_W * aspect).toFixed(0);
  const s = (v) => (v * INKPAD_W).toFixed(1);
  const body = page.items.map((it) => {
    if (it.t === "stroke") {
      const { d, fill } = inkPadPathD(it);
      const hl = it.tool === "highlighter" ? ' opacity="0.38" style="mix-blend-mode:multiply"' : "";
      return fill
        ? `<path d="${xmlEsc(d)}" fill="${xmlEsc(it.color)}"${hl}/>`
        : `<path d="${xmlEsc(d)}" fill="none" stroke="${xmlEsc(it.color)}" stroke-width="${s(it.width)}" stroke-linecap="round" stroke-linejoin="round"${hl}/>`;
    }
    if (it.t === "text") {
      const spans = inkPadLines(it).map((l, k) => `<tspan x="${s(it.x)}" dy="${k ? s(it.size * 1.3) : 0}">${xmlEsc(l || " ")}</tspan>`).join("");
      return `<text x="${s(it.x)}" y="${s(it.y + it.size)}" font-size="${s(it.size)}" fill="${xmlEsc(it.color)}" font-family="Inter, system-ui, sans-serif">${spans}</text>`;
    }
    if (it.t === "image" && images && inkPadAssetUrl(it.src)) {
      const cap = it.caption ? `<text x="${s(it.x)}" y="${s(it.y + it.h + 0.018)}" font-size="${s(0.012)}" fill="#555555" font-family="Inter, system-ui, sans-serif">${xmlEsc(it.caption.slice(0, 140))}</text>` : "";
      return `<image href="${xmlEsc(inkPadAssetUrl(it.src))}" x="${s(it.x)}" y="${s(it.y)}" width="${s(it.w)}" height="${s(it.h)}" preserveAspectRatio="xMidYMid meet"/>${cap}`;
    }
    return "";
  }).join("");
  const keep = xmlEsc(JSON.stringify({ schema_version: 1, aspect, items: page.items }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${INKPAD_W} ${H}" width="${INKPAD_W}" height="${H}" data-monal-sketch="1">`
    + `<metadata id="monal-ink">${keep}</metadata>${background ? '<rect width="100%" height="100%" fill="#ffffff"/>' : ""}${body}</svg>`;
}

function inkPadFromSvg(text) {
  const m = String(text || "").match(/<metadata id="monal-ink">([\s\S]*?)<\/metadata>/);
  if (!m) return null;
  const raw = m[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  try {
    const data = JSON.parse(raw);
    return { aspect: Number(data.aspect) || INKPAD_SKETCH, items: Array.isArray(data.items) ? data.items : [] };
  } catch (e) { return null; }
}

// A PNG of the SVG (LaTeX takes no SVG), twice the size; null where it can't be drawn.
async function inkPadPng(svgText, aspect) {
  try {
    const url = URL.createObjectURL(new Blob([svgText], { type: "image/svg+xml" }));
    const img = new Image();
    await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = url; });
    const c = document.createElement("canvas");
    c.width = INKPAD_W * 2;
    c.height = Math.round(INKPAD_W * aspect * 2);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    return await new Promise((ok) => c.toBlob(ok, "image/png"));
  } catch (e) { return null; }
}

// ---- a sketch in a Markdown note ----
const nbSketch = { file: null, page: { items: [] }, pad: null, hist: null };

async function openSketch(file = null) {
  nbSketch.file = file;
  nbSketch.page = { items: [] };
  if (file) {
    try {
      const r = await fetch("/api/note-assets/" + encodeURIComponent(file), { cache: "no-store" });
      const kept = r.ok ? inkPadFromSvg(await r.text()) : null;
      if (!kept) { setStatus("This picture wasn't drawn here, so it can't be drawn on again.", "error"); return; }
      nbSketch.page = { items: kept.items };
    } catch (e) { setStatus("Couldn't open the sketch: " + e.message, "error"); return; }
  }
  $("#nb-sketch-title").textContent = file ? "Redraw the sketch" : "Sketch";
  $("#nb-sketch-ok").textContent = file ? "Save sketch" : "Insert sketch";
  nbSketch.hist = inkPadHistory(() => nbSketch.page.items, (items) => {
    nbSketch.page.items.splice(0, nbSketch.page.items.length, ...items);
    nbSketch.pad.sel = -1;
    nbSketch.pad.redraw();
  });
  nbSketch.hist.bar = $("#nb-sketch-tools");
  inkPadToolbar($("#nb-sketch-tools"), nbSketch.hist);
  nbSketch.pad = makeInkPad($("#nb-sketch-pad"), nbSketch.page, { aspect: INKPAD_SKETCH, label: "The sketch",
    before: nbSketch.hist.before });
  setInkPadTool(inkPadTool.tool === "select" ? "pen" : inkPadTool.tool);
  const d = $("#nb-sketch");
  if (typeof d.showModal === "function") d.showModal(); else d.setAttribute("open", "");
}

function closeSketch() {
  const d = $("#nb-sketch");
  if (nbSketch.pad && nbSketch.pad.editing) nbSketch.pad.commitText();
  if (d.open) { try { d.close(); } catch (e) { /* closed */ } }
  d.removeAttribute("open");
}

async function saveSketch() {
  if (nbSketch.pad && nbSketch.pad.editing) nbSketch.pad.commitText();
  const page = nbSketch.page;
  if (!page.items.length && !nbSketch.file) { closeSketch(); return; }
  const file = nbSketch.file || `sketch-${Date.now().toString(36)}.svg`;
  const svg = inkPadSvg(page, INKPAD_SKETCH);
  try {
    const put = async (name, body, type) => {
      const r = await fetch("/api/note-assets/" + encodeURIComponent(name), { method: "PUT",
        headers: { "Content-Type": type }, body });
      if (!r.ok) throw new Error(`the server said ${r.status}`);
    };
    await put(file, svg, "image/svg+xml");
    const png = await inkPadPng(svg, INKPAD_SKETCH);
    if (png) await put(file.replace(/\.svg$/, ".png"), png, "image/png");
  } catch (e) {
    setStatus("Couldn't save the sketch: " + e.message, "error");
    return;
  }
  const was = nbSketch.file;
  closeSketch();
  nb.bust[file] = Date.now();
  if (was) { nbRenderPreview(); setStatus("Sketch saved."); }
  else nbInsert(`![Sketch](assets/${file})`, true);
}

// The sketch on the cursor's line, if there is one.
function nbSketchAtCursor() {
  const ta = $("#nb-text");
  const v = ta.value || "";
  const at = typeof ta.selectionStart === "number" ? ta.selectionStart : 0;
  const line = v.slice(v.lastIndexOf("\n", at - 1) + 1, (v.indexOf("\n", at) + 1 || v.length + 1) - 1);
  const m = line.match(/\]\(assets\/(sketch[a-z0-9-]*\.svg)\)/);
  return m ? m[1] : null;
}

// ---- a handwritten note: pages to write on ----
const inkNote = { name: null, title: "", pages: [], pads: [], current: 0, saveTimer: null, hist: null };

function inkNoteOpen(note) {
  inkNote.name = note.name;
  inkNote.title = note.title;
  inkNote.pages = (note.pages && note.pages.length ? note.pages : [{ items: [] }]).map((p) => ({ items: p.items || [] }));
  inkNote.current = Math.min(inkNote.current, inkNote.pages.length - 1);
  inkNote.hist = inkPadHistory(() => inkNote.pages, (pages) => {
    inkNote.pages = pages;
    renderInkPages();
    inkNoteEdited();
  });
  inkNote.hist.bar = $("#nb-ink-tools");
  inkPadToolbar($("#nb-ink-tools"), inkNote.hist);
  renderInkPages();
}

function renderInkPages() {
  const box = $("#nb-ink-pages");
  box.textContent = "";
  inkNote.pads = inkNote.pages.map((page, i) => {
    const wrap = el("div", "inkpad-page");
    wrap.dataset.page = String(i);
    const host = el("div", "inkpad-host");
    wrap.append(host);
    const foot = el("div", "inkpad-foot");
    foot.append(el("span", "inkpad-num", `Page ${i + 1} of ${inkNote.pages.length}`));
    if (inkNote.pages.length > 1) {
      const del = el("button", "inkpad-del", "Remove page");
      del.type = "button";
      del.addEventListener("click", () => removeInkPage(i));
      foot.append(del);
    }
    wrap.append(foot);
    box.append(wrap);
    const pad = makeInkPad(host, page, { aspect: INKPAD_PAGE, label: `Page ${i + 1}`,
      before: inkNote.hist.before, changed: inkNoteEdited, focus: () => { inkNote.current = i; } });
    inkPadDrop(host, pad, i);
    return pad;
  });
  setInkPadTool(inkPadTool.tool);
}

function inkNoteEdited() {
  const st = $("#nb-bar").querySelector(".nb-save");
  if (st) st.textContent = "…";
  clearTimeout(inkNote.saveTimer);
  inkNote.saveTimer = setTimeout(inkNoteSaveNow, 800);
}

async function inkNoteSaveNow() {
  clearTimeout(inkNote.saveTimer);
  inkNote.saveTimer = null;
  const name = inkNote.name;
  if (!name) return;
  try {
    await api(`/api/notes/${encodeURIComponent(name)}`, { method: "PUT",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pages: inkNote.pages }) });
    const st = $("#nb-bar").querySelector(".nb-save");
    if (st && inkNote.name === name) st.textContent = "Saved";
  } catch (e) {
    const st = $("#nb-bar").querySelector(".nb-save");
    if (st) st.textContent = "Not saved: " + e.message;
  }
}

function addInkPage() {
  inkNote.hist.before();
  inkNote.pages.push({ items: [] });
  inkNote.current = inkNote.pages.length - 1;
  renderInkPages();
  inkNoteEdited();
  const last = $("#nb-ink-pages").querySelector(`[data-page="${inkNote.current}"]`);
  if (last && last.scrollIntoView) last.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function removeInkPage(i) {
  const page = inkNote.pages[i];
  if (page.items.length && !await appConfirm({ title: `Remove page ${i + 1}?`,
    message: "What's on it goes too. Undo brings it back.", ok: "Remove page", danger: true })) return;
  inkNote.hist.before();
  inkNote.pages.splice(i, 1);
  inkNote.current = Math.min(inkNote.current, inkNote.pages.length - 1);
  renderInkPages();
  inkNoteEdited();
}

// Where a new thing goes on a page: below what's there, or null when it won't fit.
function inkPageRoom(page, h) {
  const bottom = page.items.reduce((y, it) => { const b = inkPadBox(it); return Math.max(y, b.y + b.h); }, 0.06);
  const y = bottom + (page.items.length ? 0.03 : 0);
  return y + h <= INKPAD_PAGE - 0.05 ? y : null;
}

// Put an item on the page in use (or a new page after it, when it's full).
function inkPlace(pages, item, current) {
  const h = item.t === "image" ? item.h + 0.03 : inkPadBox(item).h;
  let i = Math.min(Math.max(current, 0), pages.length - 1);
  let y = inkPageRoom(pages[i], h);
  if (y == null) { pages.splice(i + 1, 0, { items: [] }); i += 1; y = 0.06; }
  pages[i].items.push({ ...item, y });
  return i;
}

// A highlight on a handwritten page: the passage, and who said it, linked back.
function inkHighlightItem(h) {
  const p = (nb.all && nb.all.get(h.paper_id)) || lib.byId.get(h.paper_id);
  const who = p ? nbCiteName(p) : h.paper_id;
  const body = (h.latex ? h.latex : (h.text || h.note || `A mark on page ${h.page}`)).trim().slice(0, 1200);
  return { t: "text", x: 0.07, w: 0.86, size: 0.017, color: "#222222",
    text: `“${body}”\n— ${who}${h.page ? ", p. " + h.page : ""}`,
    link: `#/paper/${encodeURIComponent(h.paper_id)}?hl=${encodeURIComponent(h.id)}` };
}

async function inkImageSize(src) {
  try {
    const img = new Image();
    await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = inkPadAssetUrl(src); });
    return img.naturalWidth && img.naturalHeight ? img.naturalHeight / img.naturalWidth : 0.7;
  } catch (e) { return 0.7; }
}

async function inkImageItem(src, caption = "", link = "") {
  const ratio = await inkImageSize(src);
  const w = Math.min(0.8, 0.9 / Math.max(ratio, 0.01) * 0.6);
  const item = { t: "image", src, x: (1 - w) / 2, w, h: w * ratio, caption: caption.slice(0, 600) };
  if (link) item.link = link;
  return item;
}

// Something from elsewhere in the app onto the open handwritten note.
function inkNoteAdd(item) {
  inkNote.hist.before();
  inkNote.current = inkPlace(inkNote.pages, item, inkNote.current);
  renderInkPages();
  inkNoteEdited();
  const pg = $("#nb-ink-pages").querySelector(`[data-page="${inkNote.current}"]`);
  if (pg && pg.scrollIntoView) pg.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// A picture file dropped on a page, or chosen with Insert a picture.
async function inkUploadPicture(file) {
  if (!file || !/^image\/(png|jpeg|gif|webp)$/.test(file.type || "")) {
    setStatus("Only pictures (PNG, JPEG, GIF, WebP) go on a page.", "error");
    return null;
  }
  const res = await fetch(`/api/note-assets?hint=${encodeURIComponent((file.name || "picture").replace(/\.[^.]+$/, ""))}`,
    { method: "POST", headers: { "Content-Type": file.type }, body: file });
  if (!res.ok) throw new Error(`the server said ${res.status}`);
  return (await res.json()).path;
}

function inkPadDrop(host, pad, i) {
  host.addEventListener("dragover", (e) => {
    if (e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files")) { e.preventDefault(); host.classList.add("drop"); }
  });
  host.addEventListener("dragleave", () => host.classList.remove("drop"));
  host.addEventListener("drop", async (e) => {
    host.classList.remove("drop");
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    e.preventDefault();
    try {
      const src = await inkUploadPicture(f);
      if (!src) return;
      const item = await inkImageItem(src);
      const r = pad.svg.getBoundingClientRect();
      const x = r.width ? (e.clientX - r.left) / r.width : item.x;
      const y = r.width ? (e.clientY - r.top) / r.width : 0.1;
      pad.change(() => { pad.page.items.push({ ...item, x: Math.max(0, Math.min(1 - item.w, x - item.w / 2)), y: Math.max(0, y - item.h / 2) }); });
      inkNote.current = i;
    } catch (err) { setStatus("Couldn't put the picture on the page: " + err.message, "error"); }
  });
}

$("#nb-sketch-ok").addEventListener("click", saveSketch);
$("#nb-sketch-cancel").addEventListener("click", closeSketch);
$("#nb-sketch").addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape") { e.preventDefault(); closeSketch(); return; }
  if (nbSketch.hist) inkPadKeys(e, nbSketch.hist, $("#nb-sketch-tools"));
});
$("#nb-ink").addEventListener("keydown", (e) => {
  if (inkNote.hist && inkPadKeys(e, inkNote.hist, $("#nb-ink-tools"))) e.stopPropagation();
});
$("#nb-preview").addEventListener("click", (e) => {
  const b = e.target && e.target.closest ? e.target.closest(".nb-redraw") : null;
  if (b) { e.preventDefault(); openSketch(b.getAttribute("data-sketch")); }
});
$("#nb-ink-file").addEventListener("change", async () => {
  const f = $("#nb-ink-file").files && $("#nb-ink-file").files[0];
  $("#nb-ink-file").value = "";
  if (!f) return;
  try {
    const src = await inkUploadPicture(f);
    if (src) inkNoteAdd(await inkImageItem(src));
  } catch (e) { setStatus("Couldn't put the picture on the page: " + e.message, "error"); }
});

// ---- Writing (#223): your own paper in LaTeX ------------------------------------
// The project's manuscript (writing/main.tex and its files) in an editor, the
// PDF compiled on this computer beside it, errors linked to their lines, and
// \cite{ completed from the library. CodeMirror (MIT) loads on first use; a
// plain text box stands in where it can't.
const wr = { info: null, file: "main.tex", text: "", dirty: false, saveTimer: null, compileTimer: null,
  compiling: false, again: false, result: null, cm: null, pdf: null, scale: 1, pages: [], keys: new Set(),
  marks: [], loaded: null, lastCompile: 0, proj: null, closed: new Set(), uploadDir: null, tab: "pdf" };

function loadCodeMirror() {
  if (typeof CodeMirror !== "undefined") return Promise.resolve(true);
  if (wr.loaded) return wr.loaded;
  wr.loaded = new Promise((resolve) => {
    try {
      const css = document.createElement("link");
      css.setAttribute("rel", "stylesheet");
      css.setAttribute("href", "vendor/codemirror/codemirror.css");
      document.head.append(css);
      const js = document.createElement("script");
      js.setAttribute("src", "vendor/codemirror/codemirror.js");
      js.onload = () => resolve(true);
      js.onerror = () => resolve(false);
      document.head.append(js);
      setTimeout(() => resolve(false), 8000); // the text box will do

    } catch (e) { resolve(false); }
  });
  return wr.loaded;
}

// The editor: CodeMirror when it loaded, else a text box with the same few calls.
function wrMakeEditor(host) {
  host.textContent = "";
  if (typeof CodeMirror !== "undefined") {
    const cm = CodeMirror(host, { mode: "stex", lineNumbers: true, lineWrapping: true, matchBrackets: true,
      autoCloseBrackets: "{}[]()", styleActiveLine: true, indentUnit: 2, tabSize: 2,
      spellcheck: false, // MonalLab's own spell check marks the words (wrSpell)
      extraKeys: { "Ctrl-S": () => wrCompileNow(), "Cmd-S": () => wrCompileNow(), "Ctrl-Enter": () => wrToPdf(),
        "Cmd-Enter": () => wrToPdf(), "Ctrl-Space": (c) => wrHint(c, true), "Ctrl-F": "findPersistent",
        "Cmd-F": "findPersistent", "Alt-G": "jumpToLine", "Shift-Ctrl-F": () => wrFindSelection(), "Shift-Cmd-F": () => wrFindSelection() } });
    // Drops from the Files panel or the computer: placed where they're dropped.
    cm.on("dragover", (c, e) => { if (wrDragHas(e.dataTransfer, WR_DRAG)) e.preventDefault(); });
    cm.on("drop", (c, e) => {
      if (!wrDragHas(e.dataTransfer, WR_DRAG) && !wrDragHas(e.dataTransfer, "Files")) return;
      e.preventDefault(); // CodeMirror leaves it to us
      wrDropOnSource(e, c.coordsChar({ left: e.clientX, top: e.clientY }, "window"));
    });
    cm.on("cursorActivity", () => wrOutlineMark());
    // A right-click on a misspelt word: suggestions.
    cm.on("contextmenu", (c, e) => { wrSpellMenu(c, e); });
    // Double-click a line: its place in the PDF (the word stays selected).
    cm.on("dblclick", () => setTimeout(() => wrToPdf({ quiet: true }), 0));
    // Typing (auto-closed braces too, which aren't "input") may open the \cite list.
    cm.on("change", (c, ch) => {
      if (ch.origin === "setValue") return;
      wrEdited();
      if (ch.origin && ch.origin[0] === "+" && !(c.state.completionActive)) wrHint(c, false);
    });
    return {
      kind: "cm", cm,
      get: () => cm.getValue(),
      set: (t) => { cm.setValue(t); cm.clearHistory(); },
      line: () => cm.getCursor().line + 1,
      go: (line) => { cm.focus(); cm.setCursor({ line: Math.max(0, line - 1), ch: 0 }); cm.scrollIntoView(null, 120); },
      insert: (t) => { cm.replaceSelection(t); cm.focus(); },
      refresh: () => cm.refresh(),
    };
  }
  const ta = el("textarea", "wr-plain");
  ta.setAttribute("spellcheck", String(wrSpellLang() !== "off")); // the browser's, as a fallback
  ta.setAttribute("aria-label", "LaTeX source");
  ta.addEventListener("input", wrEdited);
  ta.addEventListener("dblclick", () => wrToPdf({ quiet: true }));
  ta.addEventListener("dragover", (e) => { if (wrDragHas(e.dataTransfer, WR_DRAG) || wrDragHas(e.dataTransfer, "Files")) e.preventDefault(); });
  ta.addEventListener("drop", (e) => { wrDropOnSource(e, null); });
  ta.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); wrCompileNow(); }
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); wrToPdf(); }
  });
  host.append(ta);
  const lineOf = () => (ta.value.slice(0, ta.selectionStart || 0).match(/\n/g) || []).length + 1;
  return {
    kind: "plain", ta,
    get: () => ta.value,
    set: (t) => { ta.value = t; },
    line: lineOf,
    go: (line) => {
      const lines = ta.value.split("\n");
      const at = lines.slice(0, Math.max(0, line - 1)).join("\n").length + (line > 1 ? 1 : 0);
      ta.focus();
      try { ta.setSelectionRange(at, at); } catch (e) { /* not in this DOM */ }
    },
    insert: (t) => {
      const a = ta.selectionStart || 0, b = ta.selectionEnd || a;
      ta.value = ta.value.slice(0, a) + t + ta.value.slice(b);
      wrEdited();
    },
    refresh: () => {},
  };
}

// The manuscripts under Writing in the menu: a line each, the open one marked.
function renderWritingNav(list) {
  wr.list = list || [];
  const box = $("#nav-writing-list");
  box.textContent = "";
  for (const m of wr.list) {
    const row = el("div", "nav-ms-row");
    const a = el("a", "navlink nav-sub nav-note nav-ms");
    a.setAttribute("href", "#/writing/" + encodeURIComponent(m.id));
    if (currentView === "writing" && m.id === wr.id && !wr.creating && !wr.home) a.setAttribute("aria-current", "page");
    a.title = `${m.title}${m.pdf ? "" : " (not compiled yet)"}`;
    a.append(el("span", "nav-note-ic"), el("span", "nav-sub-label", m.title));
    const more = el("button", "nav-ms-more", "⋮");
    more.type = "button";
    more.setAttribute("aria-label", `More for ${m.title}`);
    more.setAttribute("aria-haspopup", "menu");
    more.addEventListener("click", (e) => { e.preventDefault(); wrMsMenu(more, m); });
    a.addEventListener("contextmenu", (e) => { e.preventDefault(); wrMsMenu(more, m); });
    row.append(a, more);
    box.append(row);
  }
  $("#nav-writing").textContent = wr.list.length > 1 ? String(wr.list.length) : "";
  const nw = $("#nav-writing-new");
  const lk = document.querySelector('.navlink[data-view="writing"]');
  if (lk && currentView === "writing") {
    if (wr.home) lk.setAttribute("aria-current", "page"); else lk.setAttribute("aria-current", "true");
  }
  if (currentView === "writing" && wr.creating) nw.setAttribute("aria-current", "page"); else nw.removeAttribute("aria-current");
}

// A download from Writing, and a line saying what it is.
function wrDownload(href, name, what) {
  const a = document.createElement("a");
  a.setAttribute("href", href);
  a.setAttribute("download", name);
  document.body.append(a); a.click(); a.remove();
  setStatus(`Downloading ${name}: ${what}.`);
}

// A manuscript's menu, in the list under Writing.
function wrMsMenu(button, m) {
  if (nbMenuOpen && nbMenuOpen.button === button) { closeNbMenu(); return; }
  const q = "m=" + encodeURIComponent(m.id);
  openNbMenu(button, [
    { label: "Rename…", hint: "Its title, and its folder to match", fn: async () => {
      const t = await appPrompt({ title: "Rename the manuscript", label: "Title", value: m.title, ok: "Rename" });
      if (t != null && t !== m.title) await wrRenameManuscript(m.id, t);
    } },
    { label: "Duplicate", hint: "A copy beside it, to try something out", fn: async () => {
      try {
        if (m.id === wr.id) await wrSaveNow();
        const r = await api(`/api/writing/duplicate?${q}`, { method: "POST" });
        location.hash = "#/writing/" + encodeURIComponent(r.id);
      } catch (e) { setStatus("Couldn't duplicate it: " + e.message, "error"); }
    } },
    { label: "Export as zip", hint: "For Overleaf or a co-author", fn: () =>
      wrDownload(`/api/writing/export?${q}`, `${m.id}.zip`, `the source of “${m.title}”, without build files`) },
    { label: "Download the PDF", hint: m.pdf ? "As last compiled" : "Not compiled yet", disabled: !m.pdf, fn: () =>
      wrDownload(`/api/writing/pdf?${q}`, `${m.title.replace(/[^A-Za-z0-9 ._-]+/g, "").trim() || m.id}.pdf`, "the PDF as last compiled") },
    { sep: true },
    { label: "Delete…", hint: "To the Trash, where you can restore it", danger: true, fn: async () => {
      if (!await appConfirm({ title: `Delete “${m.title}”?`, message: "The manuscript, every file of it, goes to the Trash, where you can restore it.",
        ok: "Delete", danger: true })) return;
      try {
        if (m.id === wr.id) { wr.dirty = false; clearTimeout(wr.saveTimer); wr.saveTimer = null; }
        await api(`/api/writing?${q}`, { method: "DELETE" });
        setStatus(`“${m.title}” is in the Trash.`);
        await loadWritings();
        if (currentView === "writing" && wr.home) { wrRenderHome(); return; }
        if (currentView === "writing" && m.id === wr.id) {
          await wrReset();
          const next = (wr.list || [])[0];
          wr.id = "";
          location.hash = next ? "#/writing" : "#/writing/new";
        }
      } catch (e) { setStatus("Couldn't delete it: " + e.message, "error"); }
    } },
  ]);
}

// ---- Writing's home ----------------------------------------------------------------
async function wrRenderHome() {
  let r;
  try { r = await api("/api/writing/overview"); }
  catch (e) { setStatus("Couldn't list the manuscripts: " + e.message, "error"); return; }
  wr.overview = r.manuscripts || [];
  renderWritingNav(wr.overview.map((m) => ({ id: m.id, title: m.title, pdf: !!m.pdf_at })));
  if (!wr.overview.length) { location.hash = "#/writing/new"; return; }
  const words = wr.overview.reduce((n, m) => n + (m.words || 0), 0);
  $("#wr-home-sum").textContent = `${plural(wr.overview.length, "manuscript")} · ${words.toLocaleString()} words in all`;
  wrDrawCards();
}

function wrDrawCards() {
  const grid = $("#wr-home-grid");
  grid.textContent = "";
  const q = ($("#wr-home-q").value || "").trim().toLowerCase();
  const sort = $("#wr-home-sort").value || "edited";
  let list = wr.overview.filter((m) => !q || m.title.toLowerCase().includes(q) || m.id.includes(q));
  if (sort === "title") list = list.slice().sort((a, b) => a.title.localeCompare(b.title));
  else if (sort === "words") list = list.slice().sort((a, b) => (b.words || 0) - (a.words || 0));
  if (!list.length) { grid.append(el("p", "wr-home-empty", "No manuscript has that in its title.")); return; }
  const thumbs = [];
  for (const m of list) {
    const card = el("div", "wr-card");
    card.setAttribute("role", "listitem");
    const a = el("a", "wr-card-link");
    a.setAttribute("href", "#/writing/" + encodeURIComponent(m.id));
    const sheet = el("div", "wr-sheet");
    if (m.pdf_at) thumbs.push({ m, sheet });
    else sheet.append(el("span", "wr-sheet-none", "Not compiled yet"));
    if (m.stale && m.pdf_at) sheet.append(el("span", "wr-sheet-flag", "Edited since"));
    const tex = { pdflatex: "pdfLaTeX", xelatex: "XeLaTeX", lualatex: "LuaLaTeX" }[m.tex];
    const facts = [`${(m.words || 0).toLocaleString()} words`, m.pages ? plural(m.pages, "page") : "", m.cites ? plural(m.cites, "citation") : ""]
      .filter(Boolean).join(" · ");
    // One status line: the worst thing first.
    const st = m.status;
    let state = ["", "Not compiled yet"];
    if (st && !st.ok) state = ["bad", st.errors ? `${plural(st.errors, "error")} at the last compile` : "Didn't compile last time"];
    else if (m.stale) state = ["stale", "Changed since the PDF"];
    else if (st && st.missing) state = ["stale", `${plural(st.missing, "citation")} not in the library`];
    else if (m.pdf_at) state = ["ok", `Compiled ${relTime(new Date(m.pdf_at * 1000).toISOString())}`];
    a.append(sheet, el("span", "wr-card-t", m.title),
      el("span", "wr-card-meta", [m.class, tex].filter(Boolean).join(" · ") || "LaTeX"),
      el("span", "wr-card-meta", facts),
      el("span", "wr-card-state " + state[0], state[1]),
      el("span", "wr-card-meta", `Edited ${relTime(new Date(m.edited * 1000).toISOString())}${m.named ? ` · “${m.named}”` : ""}${m.versions ? ` · ${plural(m.versions, "version")}` : ""}`));
    a.title = `Open “${m.title}”`;
    const more = el("button", "nav-ms-more", "⋮");
    more.type = "button";
    more.setAttribute("aria-label", `More for ${m.title}`);
    more.setAttribute("aria-haspopup", "menu");
    more.addEventListener("click", (e) => { e.preventDefault(); wrMsMenu(more, { id: m.id, title: m.title, pdf: !!m.pdf_at }); });
    a.addEventListener("contextmenu", (e) => { e.preventDefault(); wrMsMenu(more, { id: m.id, title: m.title, pdf: !!m.pdf_at }); });
    card.append(a, more);
    grid.append(card);
  }
  wrDrawThumbs(thumbs);
}

// The first page of each PDF, one after another (pdf.js), sized to its card.
async function wrDrawThumbs(list) {
  const ticket = (wr.thumbTicket || 0) + 1;
  wr.thumbTicket = ticket;
  for (const { m, sheet } of list) {
    if (wr.thumbTicket !== ticket || !wr.home) return;
    try {
      const doc = await pdfjsLib.getDocument({ url: `/api/writing/pdf?m=${encodeURIComponent(m.id)}&t=${m.pdf_at}` }).promise;
      const page = await doc.getPage(1);
      const vp1 = page.getViewport({ scale: 1 });
      const w = (sheet.clientWidth || 240) * (window.devicePixelRatio || 1);
      const vp = page.getViewport({ scale: w / vp1.width });
      const canvas = document.createElement("canvas");
      canvas.width = vp.width;
      canvas.height = vp.height;
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
      sheet.prepend(canvas);
      doc.destroy();
    } catch (e) { sheet.prepend(el("span", "wr-sheet-none", "The PDF couldn't be shown")); }
  }
}

$("#wr-home-q").addEventListener("input", () => wrDrawCards());
$("#wr-home-sort").addEventListener("change", () => wrDrawCards());
$("#wr-home-new").addEventListener("click", () => { location.hash = "#/writing/new"; });
$("#wr-home-import").addEventListener("click", () => $("#wr-import-file").click());
$("#wr-home").addEventListener("dragover", (e) => { if (wrDragHas(e.dataTransfer, "Files")) e.preventDefault(); });
$("#wr-home").addEventListener("drop", (e) => {
  if (!wrDragHas(e.dataTransfer, "Files")) return;
  e.preventDefault();
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (f && /\.zip$/i.test(f.name)) wrImportZip(f); else setStatus("Drop a .zip here to import it as a manuscript.");
});

async function loadWritings() {
  try { renderWritingNav((await api("/api/writing?m=")).manuscripts); } catch (e) { /* comes with the page */ }
}

// Import a .zip as a new manuscript: picked, or dropped on the new-manuscript page.
async function wrImportZip(file) {
  if (!file) return;
  if (!/\.zip$/i.test(file.name || "") && file.type !== "application/zip") { setStatus("That isn't a .zip file.", "error"); return; }
  const box = $("#wr-import-drop");
  box.classList.add("busy");
  setStatus(`Importing ${file.name}…`);
  try {
    const q = `title=${encodeURIComponent($("#wr-new-title").value.trim())}&filename=${encodeURIComponent(file.name || "")}`;
    const res = await fetch(`/api/writing/import?${q}`, { method: "POST", headers: { "Content-Type": "application/zip" }, body: file });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.detail || `the server said ${res.status}`);
    await wrReset();
    wr.id = out.id;
    const said = [`Imported ${plural(out.files_in || 0, "file")}${out.skipped ? ` (${plural(out.skipped, "build file")} left out)` : ""}`, ...(out.notes || [])];
    setStatus(said.join(". ") + ".");
    location.hash = "#/writing/" + encodeURIComponent(out.id);
  } catch (e) {
    setStatus("Couldn't import it: " + e.message, "error");
  } finally { box.classList.remove("busy"); }
}
$("#wr-import").addEventListener("click", () => $("#wr-import-file").click());
$("#wr-import-file").addEventListener("change", () => {
  const f = $("#wr-import-file").files && $("#wr-import-file").files[0];
  $("#wr-import-file").value = "";
  wrImportZip(f);
});
for (const ev of ["dragenter", "dragover"]) {
  $("#wr-empty").addEventListener(ev, (e) => { e.preventDefault(); $("#wr-import-drop").classList.add("over"); });
}
$("#wr-empty").addEventListener("dragleave", (e) => { if (e.target === $("#wr-empty")) $("#wr-import-drop").classList.remove("over"); });
$("#wr-empty").addEventListener("drop", (e) => {
  e.preventDefault();
  $("#wr-import-drop").classList.remove("over");
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  wrImportZip(f);
});

// Rename a manuscript: click its title, type, Enter (Esc keeps it).
function wrEditTitle() {
  if (!wr.info || !wr.info.exists || wr.creating) return;
  const h = $("#wr-h"), input = $("#wr-h-edit");
  input.value = wr.info.title || "";
  h.setAttribute("hidden", "");
  input.removeAttribute("hidden");
  input.focus();
  if (input.select) input.select();
}
async function wrSaveTitle(keep) {
  const h = $("#wr-h"), input = $("#wr-h-edit");
  if (input.hasAttribute("hidden")) return;
  input.setAttribute("hidden", "");
  h.removeAttribute("hidden");
  const title = input.value.trim();
  if (!keep || !title || title === wr.info.title) return;
  await wrRenameManuscript(wr.id, title);
}
async function wrRenameManuscript(mid, title) {
  try {
    if (mid === wr.id) await wrSaveNow();
    const r = await api(`/api/writing/title?m=${encodeURIComponent(mid)}`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }) });
    if (mid === wr.id) {
      wr.info.title = r.title;
      $("#wr-h").textContent = r.title;
      document.title = `${r.title} · ${projView.active ? projName() + " · " : ""}MonalLab`;
      if (r.id && r.id !== wr.id) {
        // Its folder, and so its address, follow the new title.
        wr.id = r.id;
        wr.info.id = r.id;
        try { history.replaceState(null, "", "#/writing/" + encodeURIComponent(r.id)); } catch (e) { /* no history */ }
      }
      if (wr.file === "main.tex") await wrOpen("main.tex"); // the editor shows the new \title
      wrEdited();
    }
    await loadWritings();
    if (wr.home && currentView === "writing") wrRenderHome();
  } catch (e) { setStatus("Couldn't rename it: " + e.message, "error"); }
}
$("#wr-h").addEventListener("click", wrEditTitle);
$("#wr-h-edit").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); wrSaveTitle(true); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); wrSaveTitle(false); }
});
$("#wr-h-edit").addEventListener("blur", () => wrSaveTitle(true));

// Another manuscript (or project): its own files and PDF, from the top.
async function wrReset() {
  if (wr.saveTimer) await wrSaveNow();
  wr.file = "main.tex"; wr.result = null; wr.pages = []; wr.dirty = false;
  if (wr.pdf) { try { wr.pdf.destroy(); } catch (e) { /* gone */ } }
  wr.pdf = null;
  $("#wr-pdf").textContent = "";
  $("#wr-problems").textContent = "";
  $("#wr-log").textContent = "";
  wr.runSources = [];
  wr.count = null; wr.version = null; wr.versions = []; wr.outline = []; wr.refsMissing = []; wr.labels = []; wr.labelsKnown = false;
  $("#wr-find-results").textContent = ""; $("#wr-find-n").textContent = "";
  $("#wr-count").setAttribute("hidden", "");
  $("#wr-hist-diff").setAttribute("hidden", "");
  $("#wr-badge").setAttribute("hidden", "");
  wrShowTab("pdf");
}

async function renderWritingView() {
  const pid = projView.active ? projCur().id : "";
  const want = parseRoute().id;
  wr.creating = want === "new";
  if (wr.proj !== pid) { await wrReset(); wr.proj = pid; wr.id = ""; }
  const show = (sel, on) => { if (on) $(sel).removeAttribute("hidden"); else $(sel).setAttribute("hidden", ""); };
  wr.home = !want;
  show("#wr-home", wr.home);
  if (wr.home) {
    // Home: every manuscript; nothing open, so its edits are saved first.
    await wrSaveNow();
    for (const sel of ["#wr-empty", "#wr-body", "#wr-acts", "#wr-count"]) show(sel, false);
    $("#wr-file").textContent = ""; $("#wr-state").textContent = "";
    $("#wr-h").textContent = "Writing";
    $("#wr-h").classList.remove("editable");
    $("#wr-h").title = "";
    document.title = `Writing · ${projView.active ? projName() + " · " : ""}MonalLab`;
    await wrRenderHome();
    return;
  }
  let info;
  try { info = await api(`/api/writing?m=${encodeURIComponent(wr.creating ? "" : want || wr.id || "")}`); }
  catch (e) { setStatus("Couldn't open Writing: " + e.message, "error"); return; }
  if (want && !wr.creating && info.id !== want) {
    // Asked for one that isn't there (deleted, or another project's): the list.
    setStatus(`There's no manuscript “${want}” here.`);
    location.hash = "#/writing";
    return;
  }
  if (!wr.creating && info.exists && info.id !== wr.id) { await wrReset(); wr.id = info.id; }
  wr.info = info;
  renderWritingNav(info.manuscripts);
  const has = info.exists && !wr.creating;
  show("#wr-empty", !has);
  show("#wr-body", has);
  show("#wr-acts", has);
  show("#wr-cancel", !has && info.manuscripts.length > 0);
  $("#wr-empty-h").textContent = info.manuscripts.length ? "A new manuscript" : "Write your paper here";
  $("#wr-h").textContent = has ? (info.title || info.id) : "Writing";
  $("#wr-h").classList.toggle("editable", has);
  $("#wr-h").title = has ? "Click to rename" : "";
  document.title = `${has ? (info.title || info.id) : "Writing"} · ${projView.active ? projName() + " · " : ""}MonalLab`;
  wrEngineLine();
  if (!has) { $("#wr-new-title").value = ""; wrRenderTemplates(); $("#wr-file").textContent = ""; $("#wr-state").textContent = ""; return; }
  wr.keys = new Set(lib.papers.map((p) => p.paper_id));
  if (!nb.all) { try { await nbPapers(); } catch (e) { /* the project's papers will do */ } }
  if (nb.all) for (const id of nb.all.keys()) wr.keys.add(id);
  for (const k of info.own_keys || []) wr.keys.add(k); // an imported project's own .bib
  wrApplyLayout();
  wrRenderFiles();
  if (!wr.editor) {
    await loadCodeMirror();
    wr.editor = wrMakeEditor($("#wr-editor"));
    wrSpellStart(wrSpellLang());
  }
  if (!wr.info.files.some((f) => f.path === wr.file)) wr.file = "main.tex";
  if (!wr.dirty) await wrOpen(wr.file);
  wr.editor.refresh();
  wrLoadOutline(); // the labels of every file, for \ref; the outline if it shows
  wrLoadRunSources();
  if (!wr.count) api(`/api/writing/count?${wrM()}`).then((c) => { wr.count = c; wrShowCount(); }).catch(() => {});
  if (wr.info.pdf && !wr.pdf) wrShowPdf();
  else if (!wr.info.pdf && !wr.compiling && wr.info.engine) wrCompileNow();
}

function wrEngineLine() {
  const e = wr.info && wr.info.engine_info;
  const line = $("#wr-engine");
  if (!e || !e.name) {
    line.textContent = "No LaTeX found on this computer: install Tectonic (tectonic-typesetting.github.io; it fetches "
      + "packages as needed) or TeX Live, then reload. You can write now and compile later.";
  } else {
    line.textContent = `Compiled here with ${e.name}${e.synctex ? ", with SyncTeX to jump between source and PDF" : ""}.`;
  }
}

function wrRenderTemplates() {
  const box = $("#wr-templates");
  box.textContent = "";
  for (const t of wr.info.templates) {
    const b = el("button", "wr-template");
    b.type = "button";
    b.append(el("span", "wr-template-h", t.name), el("span", "wr-template-p", t.hint));
    if (t.available === false) {
      b.classList.add("missing");
      b.append(el("span", "wr-template-warn", `Not in your LaTeX yet: needs the ${t.needs} package`));
    }
    b.addEventListener("click", async () => {
      try {
        const made = await api("/api/writing", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ template: t.id, title: $("#wr-new-title").value.trim() }) });
        await wrReset();
        wr.id = made.id;
        location.hash = "#/writing/" + encodeURIComponent(made.id);
      } catch (e) { setStatus("Couldn't start the manuscript: " + e.message, "error"); }
    });
    box.append(b);
  }
}

// The manuscript's folder as a tree, like Overleaf's: folders fold, and each row's
// ⋯ (or a right-click) renames, deletes, or adds into a folder.
const WR_ICON = {
  folder: "M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z",
  text: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6",
  picture: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4",
  other: "M6 3h8l4 4v14H6zM14 3v4h4",
};
function wrIcon(kind) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "wr-ico");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", WR_ICON[kind] || WR_ICON.other);
  svg.append(path);
  return svg;
}

function wrTree() {
  const root = { dirs: new Map(), files: [], path: "" };
  const dirOf = (path) => {
    let node = root;
    for (const part of path.split("/").filter(Boolean)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [], path: node.path ? node.path + "/" + part : part });
      node = node.dirs.get(part);
    }
    return node;
  };
  for (const d of wr.info.dirs || []) dirOf(d);
  for (const f of wr.info.files) {
    const at = f.path.lastIndexOf("/");
    dirOf(at < 0 ? "" : f.path.slice(0, at)).files.push({ ...f, name: f.path.slice(at + 1) });
  }
  return root;
}

function wrRenderFiles() {
  const box = $("#wr-files");
  box.textContent = "";
  const row = (depth, cls, name, kind) => {
    const r = el("div", "wr-row " + cls);
    r.setAttribute("style", `padding-left: ${4 + depth * 14}px`);
    const b = el("button", "wr-f");
    b.type = "button";
    b.append(wrIcon(kind), el("span", "wr-f-name", name));
    const more = el("button", "wr-row-more", "⋯");
    more.type = "button";
    r.append(b, more);
    box.append(r);
    return { r, b, more };
  };
  const walk = (node, depth) => {
    // Folders first, then files, main.tex at the top of its folder.
    for (const [name, sub] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
      const open = !wr.closed.has(sub.path);
      const { r: dr, b, more } = row(depth, "wr-dir" + (open ? " open" : ""), name, "folder");
      wrDraggable(dr, sub.path, "folder");
      dr.dataset.dir = sub.path;
      b.setAttribute("aria-expanded", String(open));
      b.prepend(el("span", "wr-caret", open ? "▾" : "▸"));
      b.addEventListener("click", () => { if (open) wr.closed.add(sub.path); else wr.closed.delete(sub.path); wrRenderFiles(); });
      more.setAttribute("aria-label", `More for the folder ${sub.path}`);
      const menu = () => wrRowMenu(more, { path: sub.path, kind: "folder" });
      more.addEventListener("click", menu);
      b.addEventListener("contextmenu", (e) => { e.preventDefault(); menu(); });
      if (open) walk(sub, depth + 1);
    }
    const files = node.files.sort((a, b) => (a.path === "main.tex" ? -1 : b.path === "main.tex" ? 1 : a.name.localeCompare(b.name)));
    for (const f of files) {
      const { r, b, more } = row(depth, "wr-file-row" + (f.path === wr.file ? " current" : ""), f.name, f.kind);
      r.dataset.path = f.path;
      if (!f.generated) wrDraggable(r, f.path, f.kind);
      if (f.path === wr.file) b.setAttribute("aria-current", "true");
      if (f.generated) { b.title = "Written from the library on every compile"; b.append(el("span", "wr-f-tag", "auto")); }
      const run = (wr.runSources || []).find((x) => x.file === f.path);
      if (run) {
        const tag = el("span", "wr-f-run" + (run.state === "changed" ? " changed" : ""), run.state === "changed" ? "newer" : "run");
        tag.title = run.state === "changed" ? `The run “${run.title}” has a newer ${run.path}: Update from the run in its menu`
          : run.state === "gone" ? `From “${run.title}” (${run.path}), which isn't there any more` : `From the run “${run.title}”: ${run.path}`;
        b.append(tag);
      }
      more.setAttribute("aria-label", `More for ${f.path}`);
      const menu = () => wrRowMenu(more, f);
      if (f.generated) more.remove();
      else { more.addEventListener("click", menu); b.addEventListener("contextmenu", (e) => { e.preventDefault(); menu(); }); }
      if (f.kind === "text") b.addEventListener("click", () => wrSwitch(f.path));
      else if (f.kind === "picture") { b.title = `${f.path}: click to put it in the text as a figure`; b.addEventListener("click", () => wrInsertPicture(f.path)); }
    }
  };
  walk(wrTree(), 0);
}

function wrRowMenu(button, item) {
  if (nbMenuOpen && nbMenuOpen.button === button) { closeNbMenu(); return; }
  const folder = item.kind === "folder";
  const items = [];
  if (folder) {
    items.push({ label: "New file here…", fn: () => wrNewFile(item.path) },
      { label: "New folder here…", fn: () => wrNewFolder(item.path) },
      { label: "Add a diagram…", hint: "A picture from your computer", fn: () => wrPickPicture(item.path) },
      { label: "Import diagrams from run…", hint: "An experiment's plots, some or all", fn: () => wrOpenRuns(item.path) }, { sep: true });
  }
  if (item.kind === "picture") items.push({ label: "Put it in the text", hint: "As a figure, at the cursor", fn: () => wrInsertPicture(item.path) }, { sep: true });
  const run = (wr.runSources || []).find((x) => x.file === item.path);
  if (run && run.state === "changed") items.unshift({ label: "Update from the run", hint: `The newer ${run.path} of “${run.title}”`, fn: () => wrUpdateFromRuns([item.path]) }, { sep: true });
  items.push({ label: "Rename or move…", fn: () => wrRename(item.path) },
    { label: "Delete", hint: item.path === "main.tex" ? "Writing then starts over from a template; the other files stay" : "To the Trash, where you can restore it",
      fn: () => wrDelete(item.path, folder), danger: true });
  openNbMenu(button, items);
}

function wrInsertPicture(path) {
  if (!/\.tex$/.test(wr.file)) { setStatus("Open a .tex file to put the picture in."); return; }
  const label = path.replace(/^.*\//, "").replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9-]+/g, "-");
  wrInsertBlock(`\\begin{figure}[t]\n  \\centering\n  \\includegraphics[width=\\linewidth]{${path}}\n  \\caption{}\n  \\label{fig:${label}}\n\\end{figure}\n`);
}

// A block (a figure, an \input) on lines of its own, never in the middle of a sentence.
function wrInsertBlock(text) {
  if (wr.editor && wr.editor.kind === "cm") {
    const cm = wr.editor.cm;
    // Outside the document's body (the preamble, after \end{document}): a figure
    // there breaks the compile, so it goes at the end of the body instead.
    const all = cm.getValue().split("\n");
    const begin = all.findIndex((l) => /^\s*\\begin\{document\}/.test(l));
    const end = all.findIndex((l) => /^\s*\\end\{document\}/.test(l));
    if (begin >= 0 && end > begin) {
      const at = cm.getCursor().line;
      if (at <= begin || at >= end) {
        let to = end;
        const back = all.findIndex((l, i) => i > begin && i < end && /^\s*\\(bibliographystyle|bibliography|printbibliography)\b/.test(l));
        if (back > 0) to = back;
        cm.setCursor({ line: to, ch: 0 });
        wr.editor.insert(text.endsWith("\n") ? text : text + "\n");
        return;
      }
    }
    const cur = cm.getCursor(), line = cm.getLine(cur.line);
    const before = line.slice(0, cur.ch);
    if (line.trim()) {
      // In a sentence: after its line, so the sentence stays whole.
      cm.setCursor({ line: cur.line, ch: line.length });
      wr.editor.insert("\n" + text.replace(/\n$/, ""));
      return;
    }
    if (before) cm.replaceRange("", { line: cur.line, ch: 0 }, cur); // no stray indent
    wr.editor.insert(text);
    return;
  }
  wr.editor.insert(text);
}

// ---- drag and drop ------------------------------------------------------------
// In the Files panel: a file or folder dragged onto a folder (or the panel's empty
// space, the top) moves there; files dragged in from the computer (a folder too)
// are uploaded there. Onto the source: a picture goes in as a figure and a .tex
// file as \input, where it's dropped; pictures from the computer go to figures/.
const WR_DRAG = "application/x-monallab-writing";
function wrDraggable(row, path, kind) {
  row.setAttribute("draggable", "true");
  row.addEventListener("dragstart", (e) => {
    if (!e.dataTransfer) return;
    e.dataTransfer.setData(WR_DRAG, JSON.stringify({ path, kind }));
    e.dataTransfer.setData("text/plain", path);
    e.dataTransfer.effectAllowed = "copyMove";
    row.classList.add("dragging");
  });
  row.addEventListener("dragend", () => { row.classList.remove("dragging"); wrDropMark(null); });
}

function wrDragged(dt) {
  if (!dt) return null;
  try { const v = dt.getData(WR_DRAG); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
const wrDragHas = (dt, type) => !!(dt && dt.types && [...dt.types].includes(type));

// The folder a drop in the panel lands in: the folder row's, a file's folder, or the top.
function wrDropDir(target) {
  const row = target && target.closest ? target.closest(".wr-row") : null;
  if (!row) return "";
  if (row.classList.contains("wr-dir")) return row.dataset.dir || "";
  const p = row.dataset.path || "";
  return p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
}

function wrDropMark(dir) {
  const box = $("#wr-files");
  box.classList.toggle("drop-top", dir === "");
  box.querySelectorAll(".wr-row.drop-in").forEach((r) => r.classList.remove("drop-in"));
  if (dir) { const r = [...box.querySelectorAll(".wr-dir")].find((x) => x.dataset.dir === dir); if (r) r.classList.add("drop-in"); }
}

async function wrMoveTo(path, dir) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dst = dir ? `${dir}/${name}` : name;
  if (dst === path) return;
  if (dir === path || dir.startsWith(path + "/")) { setStatus("A folder can't go inside itself.", "error"); return; }
  if (path === "refs.bib") return;
  try {
    await wrSaveNow();
    await api(`/api/writing/rename?${wrM()}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ src: path, dst }) });
    if (wr.file === path) wr.file = dst;
    else if (wr.file.startsWith(path + "/")) wr.file = dst + wr.file.slice(path.length);
    $("#wr-file").textContent = wr.file;
    if (dir) wr.closed.delete(dir);
    await wrRefreshFiles();
    setStatus(`${name} moved to ${dir ? dir + "/" : "the top"}.${/\.(tex|png|jpe?g|pdf|eps)$/i.test(name) ? " Change any \\input or \\includegraphics that names it." : ""}`);
  } catch (e) { setStatus("Couldn't move it: " + e.message, "error"); }
}

// A name LaTeX reads without trouble: pictures and sources lose spaces and odd characters.
const wrSafeName = (n) => (n || "file").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "") || "file";

async function wrUploadOne(file, path) {
  const r = await fetch(`/api/writing/upload?${wrM()}&path=${encodeURIComponent(path)}`, { method: "POST", body: file });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(out.detail || `the server said ${r.status}`);
  return out.path;
}

// Files (with the folders they came in) from the computer, into a folder here.
async function wrUploadAll(entries, dir) {
  const done = [], failed = [];
  for (const { file, rel } of entries) {
    const parts = rel.split("/").filter(Boolean).map(wrSafeName);
    const path = [dir, ...parts].filter(Boolean).join("/");
    try { done.push(await wrUploadOne(file, path)); } catch (e) { failed.push(`${rel} (${e.message})`); }
  }
  if (dir) wr.closed.delete(dir);
  await wrRefreshFiles();
  if (done.length) setStatus(`${plural(done.length, "file")} added to ${dir ? dir + "/" : "the top"}${failed.length ? `; not added: ${failed.join(", ")}` : "."}`,
    failed.length ? "error" : undefined);
  else if (failed.length) setStatus("Couldn't add them: " + failed.join(", "), "error");
  return done;
}

// What was dropped from the computer: files, and the files inside dropped folders.
async function wrDroppedFiles(dt) {
  const items = dt.items ? [...dt.items] : [];
  const entries = items.map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
  if (!entries.length) return [...(dt.files || [])].map((file) => ({ file, rel: file.name }));
  const out = [];
  const walk = async (entry, prefix) => {
    if (out.length > 500) return;
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      if (!/^\./.test(file.name)) out.push({ file, rel: prefix + file.name });
    } else if (entry.isDirectory && !/^\./.test(entry.name)) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child, prefix + entry.name + "/");
      }
    }
  };
  for (const e of entries) await walk(e, "");
  return out;
}

async function wrDropOnFiles(e) {
  e.preventDefault();
  const dir = wrDropDir(e.target);
  wrDropMark(null);
  const moved = wrDragged(e.dataTransfer);
  if (moved) { await wrMoveTo(moved.path, dir); return; }
  if (wrDragHas(e.dataTransfer, "Files")) await wrUploadAll(await wrDroppedFiles(e.dataTransfer), dir);
}

// Dropped on the source, at the place it's dropped.
async function wrDropOnSource(e, at) {
  const dt = e.dataTransfer;
  const moved = wrDragged(dt);
  if (!moved && !wrDragHas(dt, "Files")) return false; // text: the editor's own drop
  e.preventDefault();
  if (!/\.tex$/.test(wr.file)) { setStatus("Open a .tex file to drop into."); return true; }
  if (at && wr.editor.kind === "cm") { wr.editor.cm.focus(); wr.editor.cm.setCursor(at); }
  const put = (path, kind) => {
    if (kind === "picture" || /\.(png|jpe?g|pdf|eps)$/i.test(path)) wrInsertPicture(path);
    else if (/\.tex$/.test(path)) wrInsertBlock(`\\input{${path.replace(/\.tex$/, "")}}\n`);
    else if (/\.bib$/.test(path)) setStatus(`${path} is a bibliography: name it in \\bibliography{…}.`);
    else wr.editor.insert(path);
  };
  if (moved) { if (moved.kind !== "folder") put(moved.path, moved.kind); return true; }
  const files = await wrDroppedFiles(dt);
  const pics = files.filter((f) => /\.(png|jpe?g|pdf|eps|svg)$/i.test(f.rel));
  const rest = files.filter((f) => !pics.includes(f));
  const added = [...(pics.length ? await wrUploadAll(pics.map((f) => ({ ...f, rel: f.rel.split("/").pop() })), "figures") : []),
    ...(rest.length ? await wrUploadAll(rest, "") : [])];
  if (at && wr.editor.kind === "cm") wr.editor.cm.setCursor(at);
  for (const p of added) put(p, "");
  return true;
}

function wrInitDrops() {
  const box = $("#wr-files");
  box.addEventListener("dragover", (e) => {
    const dt = e.dataTransfer;
    if (!wrDragHas(dt, WR_DRAG) && !wrDragHas(dt, "Files")) return;
    e.preventDefault();
    if (dt) dt.dropEffect = wrDragHas(dt, WR_DRAG) ? "move" : "copy";
    wrDropMark(wrDropDir(e.target));
  });
  box.addEventListener("dragleave", (e) => { if (e.target === box) wrDropMark(null); });
  box.addEventListener("drop", wrDropOnFiles);
  // Anywhere else on the page, a stray file mustn't replace MonalLab with itself.
  $("#wr-body").addEventListener("dragover", (e) => { if (wrDragHas(e.dataTransfer, "Files")) e.preventDefault(); });
  $("#wr-body").addEventListener("drop", (e) => { if (wrDragHas(e.dataTransfer, "Files")) e.preventDefault(); });
}
wrInitDrops();

function wrPickPicture(dir) {
  wr.uploadDir = dir;
  $("#wr-upload").click();
}

async function wrRefreshFiles() {
  wr.info = await api(`/api/writing?${wrM()}`);
  wrRenderFiles();
}

async function wrOpen(path) {
  try {
    const r = await api(`/api/writing/file?${wrM()}&path=${encodeURIComponent(path)}`);
    wr.file = path;
    wr.text = r.text;
    wr.editor.set(r.text);
    wr.dirty = false;
    $("#wr-file").textContent = path;
    wrRenderFiles();
    wrMarkKeys();
    wrShowProblems();
  } catch (e) { setStatus(`Couldn't open ${path}: ${e.message}`, "error"); }
}

async function wrSwitch(path) {
  if (path === wr.file) return;
  await wrSaveNow();
  await wrOpen(path);
}

function wrEdited() {
  wr.dirty = true;
  wrState("Editing…");
  clearTimeout(wr.saveTimer);
  wr.saveTimer = setTimeout(async () => {
    await wrSaveNow();
    wrMarkKeys();
    // Compile a moment after you stop typing.
    clearTimeout(wr.compileTimer);
    if (wr.auto !== false) wr.compileTimer = setTimeout(() => wrCompileNow(), 900);
  }, 600);
}

async function wrSaveNow() {
  clearTimeout(wr.saveTimer);
  wr.saveTimer = null;
  if (!wr.dirty || !wr.editor) return;
  const text = wr.editor.get();
  const file = wr.file;
  try {
    await api(`/api/writing/file?${wrM()}`, { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file, text }) });
    if (wr.file === file && wr.editor.get() === text) wr.dirty = false;
    if (wr.sideTab === "outline" && /\.tex$/.test(file)) { clearTimeout(wr.olTimer); wr.olTimer = setTimeout(wrLoadOutline, 400); }
    wr.text = text;
  } catch (e) { wrState("Not saved: " + e.message, true); }
}

function wrState(text, bad = false) {
  const s = $("#wr-state");
  s.textContent = text;
  s.classList.toggle("bad", !!bad);
}

async function wrCompileNow(opts = {}) {
  clearTimeout(wr.compileTimer);
  if (!wr.info || !wr.info.exists) return;
  if (wr.compiling) { wr.again = true; return; }
  await wrSaveNow();
  if (!wr.info.engine) { wrState("No LaTeX on this computer: see the note in Writing's start page", true); return; }
  wr.compiling = true;
  wrState("Compiling…");
  try {
    wr.result = await api(`/api/writing/compile?${wrM()}${opts.clean ? "&clean=true" : ""}`, { method: "POST" });
    if (wr.result && wr.result.labels) wr.labels = wr.result.labels;
    if (wr.result && wr.result.refs_missing) { wr.refsMissing = wr.result.refs_missing; wr.labelsKnown = true; }
    if (wr.sideTab === "outline") wrLoadOutline();
    if (wr.result && wr.result.count) { wr.count = wr.result.count; wrShowCount(); }
    if (wr.tab === "history") wrLoadHistory();
    const listed = (wr.list || []).find((m) => m.id === wr.id);
    if (listed && wr.result && wr.result.ok && !listed.pdf) loadWritings(); // no stale "not compiled yet"
    wr.lastCompile = Date.now();
    const r = wr.result;
    const n = r.errors.length;
    if (r.ok) wrState(r.missing.length ? `Compiled · ${plural(r.missing.length, "key")} not in the library` : "Compiled");
    else wrState(n ? plural(n, "error") : "Didn't compile: see the log", true);
    if (r.ok) await wrShowPdf();
    else if (!wr.pages.length) {
      const box = $("#wr-pdf");
      box.textContent = "";
      box.append(el("p", "wr-pdf-empty", "No PDF yet: it didn't compile. See Problems, or the Log."));
    }
  } catch (e) {
    wr.result = null;
    wrState("Couldn't compile: " + e.message, true);
  }
  wr.compiling = false;
  wrShowProblems();
  const bad = wr.result && !wr.result.ok;
  $("#wr-state").classList.toggle("link", !!bad);
  $("#wr-state").title = bad ? "Show the problems" : "";
  if (bad && !wr.pages.length && wr.tab === "pdf") wrShowTab("problems");
  wrMarkKeys();
  if (wr.again) { wr.again = false; wrCompileNow(); }
}

// Errors (and undefined citations) under the editor, each going to its line.
function wrShowProblems() {
  const box = $("#wr-problems");
  box.textContent = "";
  const r = wr.result;
  $("#wr-log").textContent = r && r.log ? r.log : "No compile yet.";
  const badge = $("#wr-badge");
  if (!r) { badge.setAttribute("hidden", ""); box.append(el("p", "wr-prob-empty", "No compile yet.")); return; }
  const unknown = (w) => (r.missing || []).find((k) => w.message.includes("`" + k + "'"));
  const items = [...r.errors.map((e) => ({ ...e, bad: true })),
    ...r.warnings.map((w) => ({ ...w, bad: false, message: unknown(w) ? `${w.message}: it isn't in your library` : w.message }))];
  // A \ref with no \label anywhere: where the \ref is (not the log's line).
  const noLabel = (r.refs_missing || []);
  for (let i = items.length - 1; i >= 0; i--) {
    const m = /^Reference `([^']+)'/.exec(items[i].message || "");
    if (m && noLabel.some((x) => x.key === m[1])) items.splice(i, 1);
  }
  for (const x of noLabel) items.push({ file: x.file, line: x.line, bad: false, message: `\\ref{${x.key}}: no \\label{${x.key}} anywhere` });
  const warned = (k) => r.warnings.some((w) => w.message.includes("`" + k + "'"));
  for (const k of (r.missing || []).filter((k) => !warned(k))) items.push({ file: null, line: null, bad: false, message: `\\cite{${k}}: not in the library` });
  // The badge: how many, red for errors, amber for warnings; it pulses when new.
  const nBad = items.filter((x) => x.bad).length + (!r.ok && !items.some((x) => x.bad) ? 1 : 0);
  const n = nBad || items.length;
  if (n) {
    const was = badge.textContent;
    badge.textContent = String(n);
    badge.classList.toggle("bad", nBad > 0);
    badge.removeAttribute("hidden");
    badge.classList.remove("new");
    if (String(n) !== was || nBad) { void badge.offsetWidth; badge.classList.add("new"); }
    $("#wr-ptab-problems").setAttribute("aria-label", `Problems: ${plural(nBad || items.length, nBad ? "error" : "warning")}`);
  } else {
    badge.setAttribute("hidden", "");
    $("#wr-ptab-problems").setAttribute("aria-label", "Problems: none");
  }
  if (!items.length) {
    box.append(el("p", "wr-prob-empty", r.ok ? "No problems: it compiled cleanly."
      : "It didn't compile, and the log names no line. The Log tab has all of it."));
    if (!r.ok) {
      const go = el("button", "wr-prob-act", "Open the log");
      go.type = "button";
      go.addEventListener("click", () => wrShowTab("log"));
      box.append(go);
    }
    return;
  }
  for (const it of items.slice(0, 50)) {
    const b = el("button", "wr-prob" + (it.bad ? " bad" : ""));
    b.type = "button";
    const msg = el("span", "wr-prob-msg", it.message);
    if (it.hint) msg.append(el("span", "wr-prob-hint", it.hint));
    b.append(el("span", "wr-prob-where", it.file ? `${it.file}${it.line ? ":" + it.line : ""}` : "refs"), msg);
    b.disabled = !it.line;
    b.addEventListener("click", async () => {
      if (!wr.layout.src) wrTogglePane("src");
      if (it.file && it.file !== wr.file && wr.info.files.some((f) => f.path === it.file)) await wrSwitch(it.file);
      if (it.line) wr.editor.go(it.line);
    });
    box.append(b);
  }
  // A document class this LaTeX lacks: install it, or take another template.
  if (r.errors.some((e) => e.missing_class)) {
    const again = el("button", "wr-prob-act", "Start over with another template…");
    again.type = "button";
    again.addEventListener("click", wrStartOver);
    box.append(again);
  }
}

// PDF, Problems or Log over the compiled output.
function wrShowTab(tab) {
  wr.tab = tab;
  if (wr.layout && !wr.layout.pdf) wrTogglePane("pdf");
  for (const [t, panel] of [["pdf", "#wr-pdf"], ["problems", "#wr-problems"], ["log", "#wr-logview"], ["history", "#wr-history"]]) {
    $("#wr-ptab-" + t).setAttribute("aria-selected", String(t === tab));
    if (t === tab) $(panel).removeAttribute("hidden"); else $(panel).setAttribute("hidden", "");
  }
  $("#wr-pdfbar").classList.toggle("tab-other", tab !== "pdf");
  if (tab === "pdf" && wr.layout) wrRefitSoon();
  if (tab === "log") { const v = $("#wr-logview"); v.scrollTop = v.scrollHeight; } // the end is where TeX stopped
  if (tab === "history") wrLoadHistory();
}
$("#wr-ptab-pdf").addEventListener("click", () => wrShowTab("pdf"));
$("#wr-ptab-problems").addEventListener("click", () => wrShowTab("problems"));
$("#wr-ptab-log").addEventListener("click", () => wrShowTab("log"));
$("#wr-ptab-history").addEventListener("click", () => wrShowTab("history"));

// ---- History (#253): the manuscript's versions, compared with now, restored ----
const WR_REASON = { compile: "Compiled", manual: "Saved", "before restore": "Before a restore" };
async function wrLoadHistory() {
  const list = $("#wr-hist-list");
  try { wr.versions = (await api(`/api/writing/history?${wrM()}`)).versions || []; }
  catch (e) { list.textContent = ""; list.append(el("li", "wr-hist-empty", "Couldn't read the history: " + e.message)); return; }
  list.textContent = "";
  if (!wr.versions.length) {
    list.append(el("li", "wr-hist-empty", "No versions yet. One is kept after a compile when the text changed, or save one now."));
    $("#wr-hist-diff").setAttribute("hidden", "");
    return;
  }
  wr.versions.forEach((v, i) => {
    const li = el("li");
    const b = el("button", "wr-hist-item");
    b.type = "button";
    b.setAttribute("aria-pressed", String(v.id === wr.version));
    const what = v.label ? `“${v.label}”` : (WR_REASON[v.reason] || (v.reason ? v.reason[0].toUpperCase() + v.reason.slice(1) : "A version"));
    const older = wr.versions[i + 1];
    const dw = older ? v.words - older.words : 0;
    const files = [...(v.changed || [])].filter((f) => !(v.added || []).includes(f));
    const parts = [...files, ...(v.added || []).map((f) => "+" + f), ...(v.removed || []).map((f) => "−" + f)];
    b.append(el("span", "wr-hist-what" + (v.label ? " named" : ""), what),
      el("span", "wr-hist-when", relTime(v.at)),
      el("span", "wr-hist-files", parts.length ? parts.join(", ") : `${plural(v.files, "file")}, as before`));
    if (dw) b.querySelector(".wr-hist-when").textContent += ` · ${dw > 0 ? "+" : "−"}${Math.abs(dw).toLocaleString()} words`;
    b.title = new Date(v.at).toLocaleString();
    b.addEventListener("click", () => wrPickVersion(v.id));
    li.append(b);
    list.append(li);
  });
  if (wr.version && wr.versions.some((v) => v.id === wr.version)) wrShowDiff();
}

async function wrPickVersion(id) {
  wr.version = id;
  $("#wr-hist-list").querySelectorAll(".wr-hist-item").forEach((b, i) =>
    b.setAttribute("aria-pressed", String(wr.versions[i] && wr.versions[i].id === id)));
  const v = wr.versions.find((x) => x.id === id);
  // The files to compare: the open one first, then those that changed.
  const sel = $("#wr-hist-file");
  sel.textContent = "";
  const names = [...new Set([wr.file, ...(v.changed || []), ...(v.removed || []), ...wr.info.files.filter((f) => f.kind === "text" && !f.generated).map((f) => f.path)])];
  for (const n of names) { const o = el("option", null, n); o.value = n; sel.append(o); }
  sel.value = (v.changed || []).includes(wr.file) || !(v.changed || []).length ? wr.file : v.changed[0];
  await wrShowDiff();
}

// A line diff (longest common subsequence), with long unchanged stretches folded.
function wrDiff(a, b) {
  const A = a.split("\n"), B = b.split("\n");
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let e = 0;
  while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
  const a2 = A.slice(s, A.length - e), b2 = B.slice(s, B.length - e);
  const mid = [];
  if (a2.length * b2.length > 4e6) {
    a2.forEach((x) => mid.push({ t: "-", s: x }));
    b2.forEach((x) => mid.push({ t: "+", s: x }));
  } else {
    const n = a2.length, m = b2.length;
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      L[i][j] = a2[i] === b2[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a2[i] === b2[j]) { mid.push({ t: "=", s: a2[i] }); i++; j++; }
      else if (L[i + 1][j] >= L[i][j + 1]) mid.push({ t: "-", s: a2[i++] });
      else mid.push({ t: "+", s: b2[j++] });
    }
    while (i < n) mid.push({ t: "-", s: a2[i++] });
    while (j < m) mid.push({ t: "+", s: b2[j++] });
  }
  return [...A.slice(0, s).map((x) => ({ t: "=", s: x })), ...mid, ...A.slice(A.length - e).map((x) => ({ t: "=", s: x }))];
}

async function wrShowDiff() {
  const box = $("#wr-diff");
  const path = $("#wr-hist-file").value;
  $("#wr-hist-diff").removeAttribute("hidden");
  box.textContent = "";
  let then = null, now = null;
  try {
    then = (await api(`/api/writing/history/file?${wrM()}&v=${encodeURIComponent(wr.version)}&path=${encodeURIComponent(path)}`)).text;
    if (path === wr.file && wr.editor) now = wr.editor.get();
    else if (wr.info.files.some((f) => f.path === path)) now = (await api(`/api/writing/file?${wrM()}&path=${encodeURIComponent(path)}`)).text;
  } catch (e) { box.append(el("p", "wr-hist-empty", "Couldn't compare: " + e.message)); return; }
  const ops = wrDiff(then == null ? "" : then, now == null ? "" : now);
  const add = ops.filter((o) => o.t === "+").length, del = ops.filter((o) => o.t === "-").length;
  $("#wr-hist-stat").textContent = then == null ? "Not in that version: all of it is new since"
    : now == null ? "Gone since that version" : add + del ? `Since then: ${plural(add, "line")} added, ${del} removed` : "No change since then";
  $("#wr-hist-restore-file").disabled = then == null || (!add && !del);
  // Unchanged stretches longer than 6 lines fold to their first and last 2.
  for (let k = 0; k < ops.length;) {
    if (ops[k].t !== "=") { box.append(el("span", "wr-d " + (ops[k].t === "+" ? "add" : "del"), ops[k].s || " ")); k++; continue; }
    let r = k;
    while (r < ops.length && ops[r].t === "=") r++;
    const run = ops.slice(k, r);
    if (run.length > 6) {
      const head = k === 0 ? [] : run.slice(0, 2), tail = r === ops.length ? [] : run.slice(-2);
      head.forEach((o) => box.append(el("span", "wr-d same", o.s || " ")));
      box.append(el("span", "wr-d gap", `⋯ ${run.length - head.length - tail.length} unchanged lines`));
      tail.forEach((o) => box.append(el("span", "wr-d same", o.s || " ")));
    } else run.forEach((o) => box.append(el("span", "wr-d same", o.s || " ")));
    k = r;
  }
  const first = box.querySelector(".wr-d.add, .wr-d.del");
  if (first && first.scrollIntoView) first.scrollIntoView({ block: "center" });
}

async function wrRestore(all) {
  const v = wr.versions.find((x) => x.id === wr.version);
  const path = $("#wr-hist-file").value;
  const when = new Date(v.at).toLocaleString();
  if (!await appConfirm({ title: all ? `Restore everything as it was on ${when}?` : `Restore ${path} as it was on ${when}?`,
    message: "What's there now is kept as a version first, so this can be undone from History. Files made since stay.",
    ok: "Restore" })) return;
  try {
    await wrSaveNow();
    const r = await api(`/api/writing/history/restore?${wrM()}&v=${encodeURIComponent(v.id)}${all ? "" : "&path=" + encodeURIComponent(path)}`, { method: "POST" });
    if (r.restored.includes(wr.file)) { wr.dirty = false; await wrOpen(wr.file); }
    await wrRefreshFiles();
    setStatus(`${all ? plural(r.restored.length, "file") : path} restored as on ${when}.`);
    await wrLoadHistory();
    wrCompileNow();
  } catch (e) { setStatus("Couldn't restore it: " + e.message, "error"); }
}

async function wrSaveVersion() {
  const label = await appPrompt({ title: "Save a version", label: "A name for it (e.g. Sent to my supervisor)", value: "", ok: "Save" });
  if (label == null) return;
  try {
    await wrSaveNow();
    const r = await api(`/api/writing/history?${wrM()}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label }) });
    setStatus(r.saved ? `Saved the version “${label}”.` : "Nothing to save: no text yet.");
    await wrLoadHistory();
  } catch (e) { setStatus("Couldn't save it: " + e.message, "error"); }
}
$("#wr-hist-save").addEventListener("click", wrSaveVersion);
$("#wr-hist-file").addEventListener("change", wrShowDiff);
$("#wr-hist-restore-file").addEventListener("click", () => wrRestore(false));
$("#wr-hist-restore-all").addEventListener("click", () => wrRestore(true));
$("#wr-state").addEventListener("click", () => { if ($("#wr-state").classList.contains("link")) wrShowTab("problems"); });

// \cite{…} keys not in the library: underlined.
function wrMarkKeys() {
  if (!wr.editor || wr.editor.kind !== "cm") return;
  const cm = wr.editor.cm;
  for (const m of wr.marks) m.clear();
  wr.marks = [];
  const labels = new Set([...(wr.labels || []), ...[...cm.getValue().matchAll(/\\label\{([^}]+)\}/g)].map((x) => x[1].trim())]);
  cm.eachLine((lh) => {
    const ln = cm.getLineNumber(lh);
    const cut = lh.text.search(/(?<!\\)%/);
    for (const m of lh.text.matchAll(/\\(?:ref|eqref|autoref|cref|Cref|pageref|vref|nameref)\*?\{([^}]*)\}/g)) {
      if (cut >= 0 && m.index > cut) break;
      let at = m.index + m[0].indexOf("{") + 1;
      for (const part of m[1].split(",")) {
        const key = part.trim();
        const start = at + part.indexOf(key);
        if (key && wr.labelsKnown && !labels.has(key)) {
          wr.marks.push(cm.markText({ line: ln, ch: start }, { line: ln, ch: start + key.length },
            { className: "wr-badkey", attributes: { title: `No \\label{${key}} anywhere` } }));
        }
        at += part.length + 1;
      }
    }
  });
  const re = /\\(?:[a-zA-Z]*cite[a-zA-Z]*|nocite)\*?(?:\[[^\]]*\]){0,2}\{([^}]*)\}/g;
  cm.eachLine((lh) => {
    const text = lh.text;
    const ln = cm.getLineNumber(lh);
    const cut = text.search(/(?<!\\)%/);
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      if (cut >= 0 && m.index > cut) break;
      let at = m.index + m[0].indexOf("{") + 1;
      for (const part of m[1].split(",")) {
        const key = part.trim();
        const start = at + part.indexOf(key);
        if (key && !wr.keys.has(key)) {
          wr.marks.push(cm.markText({ line: ln, ch: start }, { line: ln, ch: start + key.length },
            { className: "wr-badkey", attributes: { title: `${key} isn't in your library` } }));
        }
        at += part.length + 1;
      }
    }
  });
}

// Typing \cite{ (or after a comma inside one) offers the library's papers.
function wrCiteHint(cm, forced) {
  const cur = cm.getCursor();
  const before = cm.getLine(cur.line).slice(0, cur.ch);
  const m = before.match(/\\[a-zA-Z]*cite[a-zA-Z]*\*?(?:\[[^\]]*\]){0,2}\{(?:[^}]*,\s*)?([^,}\s]*)$/);
  if (!m) return;
  if (!forced && !/[{,\w:.-]$/.test(before)) return;
  const q = m[1].toLowerCase();
  const papers = nb.all ? [...nb.all.values()] : lib.papers;
  const list = papers.map((p) => ({ p, hay: `${p.paper_id} ${p.title || ""} ${(p.authors || []).join(" ")} ${p.year || ""}`.toLowerCase() }))
    .filter((x) => !q || x.hay.includes(q)).slice(0, 40)
    .map(({ p }) => ({ text: p.paper_id, displayText: `${p.paper_id} · ${(p.title || "").slice(0, 70)} (${p.year || "n.d."})` }));
  if (!list.length) return;
  cm.showHint({ completeSingle: false, hint: () => ({ list, from: { line: cur.line, ch: cur.ch - m[1].length }, to: cur }) });
}

// ---- LaTeX suggestions as you type --------------------------------------------
// After a backslash: commands (with their braces, the cursor inside). After
// \begin{: environments, which come with their \end. After \ref{, \includegraphics{,
// \input{, \usepackage{ and \cite{: the labels, pictures, files, packages and papers
// there are. "$" in a snippet is where the cursor goes; Ctrl+Space asks anywhere.
const WR_COMMANDS = [
  ["section", "\\section{$}", "A numbered section"], ["subsection", "\\subsection{$}", "A subsection"],
  ["subsubsection", "\\subsubsection{$}", "A subsubsection"], ["paragraph", "\\paragraph{$}", "A run-in heading"],
  ["chapter", "\\chapter{$}", "A chapter (report, book)"], ["section*", "\\section*{$}", "A section without a number"],
  ["label", "\\label{$}", "A name to \\ref this by"], ["ref", "\\ref{$}", "The number of a \\label"],
  ["eqref", "\\eqref{$}", "An equation's number, in brackets"], ["autoref", "\\autoref{$}", "\"Figure 3\" (hyperref)"],
  ["cref", "\\cref{$}", "\"fig. 3\" (cleveref)"], ["pageref", "\\pageref{$}", "The page of a \\label"],
  ["cite", "\\cite{$}", "Cite a paper from the library"], ["citet", "\\citet{$}", "Smith et al. (2020)"],
  ["citep", "\\citep{$}", "(Smith et al., 2020)"], ["footnote", "\\footnote{$}", "A footnote"],
  ["textbf", "\\textbf{$}", "Bold"], ["textit", "\\textit{$}", "Italic"], ["emph", "\\emph{$}", "Emphasis"],
  ["underline", "\\underline{$}", "Underlined"], ["texttt", "\\texttt{$}", "Typewriter"], ["textsc", "\\textsc{$}", "Small caps"],
  ["url", "\\url{$}", "A link, as typed"], ["href", "\\href{$}{}", "A link with text"],
  ["includegraphics", "\\includegraphics[width=\\linewidth]{$}", "A picture"], ["caption", "\\caption{$}", "A figure's or table's caption"],
  ["centering", "\\centering", "Centre the rest of the float"], ["item", "\\item $", "A list item"],
  ["newpage", "\\newpage", "A new page"], ["clearpage", "\\clearpage", "A new page, floats placed first"],
  ["maketitle", "\\maketitle", "The title block"], ["title", "\\title{$}", "The title"], ["author", "\\author{$}", "The authors"],
  ["date", "\\date{$}", "The date (empty: none)"], ["tableofcontents", "\\tableofcontents", "The contents"],
  ["frac", "\\frac{$}{}", "A fraction"], ["sqrt", "\\sqrt{$}", "A square root"], ["sum", "\\sum_{$}^{}", "A sum"],
  ["prod", "\\prod_{$}^{}", "A product"], ["int", "\\int_{$}^{}", "An integral"], ["lim", "\\lim_{$}", "A limit"],
  ["mathbb", "\\mathbb{$}", "ℝ, ℕ (amssymb)"], ["mathbf", "\\mathbf{$}", "Bold maths"], ["mathcal", "\\mathcal{$}", "Calligraphic"],
  ["mathrm", "\\mathrm{$}", "Upright maths"], ["text", "\\text{$}", "Text inside maths (amsmath)"],
  ["left(", "\\left( $ \\right)", "Brackets that grow"], ["cdot", "\\cdot", "·"], ["times", "\\times", "×"],
  ["leq", "\\leq", "≤"], ["geq", "\\geq", "≥"], ["neq", "\\neq", "≠"], ["approx", "\\approx", "≈"], ["infty", "\\infty", "∞"],
  ["rightarrow", "\\rightarrow", "→"], ["Rightarrow", "\\Rightarrow", "⇒"], ["mid", "\\mid", "∣"],
  ["alpha", "\\alpha", "α"], ["beta", "\\beta", "β"], ["gamma", "\\gamma", "γ"], ["delta", "\\delta", "δ"],
  ["epsilon", "\\epsilon", "ε"], ["theta", "\\theta", "θ"], ["lambda", "\\lambda", "λ"], ["mu", "\\mu", "μ"],
  ["sigma", "\\sigma", "σ"], ["phi", "\\phi", "φ"], ["omega", "\\omega", "ω"],
  ["hline", "\\hline", "A rule across a table"], ["toprule", "\\toprule", "booktabs: the top rule"],
  ["midrule", "\\midrule", "booktabs: under the header"], ["bottomrule", "\\bottomrule", "booktabs: the last rule"],
  ["multicolumn", "\\multicolumn{$}{c}{}", "A cell over several columns"], ["vspace", "\\vspace{$}", "Vertical space"],
  ["hspace", "\\hspace{$}", "Horizontal space"], ["noindent", "\\noindent", "No indent for this paragraph"],
  ["input", "\\input{$}", "Another .tex file, here"], ["include", "\\include{$}", "A chapter's file, on a new page"],
  ["usepackage", "\\usepackage{$}", "A package"], ["newcommand", "\\newcommand{\\$}{}", "Your own command"],
  ["bibliography", "\\bibliography{$}", "The .bib files"], ["bibliographystyle", "\\bibliographystyle{$}", "The reference style"],
  ["begin", "\\begin{$}", "An environment"], ["linewidth", "\\linewidth", "The line's width"], ["textwidth", "\\textwidth", "The text's width"],
  ["small", "\\small", "Smaller text"], ["footnotesize", "\\footnotesize", "Footnote-sized text"], ["large", "\\large", "Larger text"],
];
const WR_ENVS = [
  ["figure", "[t]\n  \\centering\n  \\includegraphics[width=\\linewidth]{$}\n  \\caption{}\n  \\label{fig:}\n", "A figure with a caption"],
  ["figure*", "[t]\n  \\centering\n  $\n  \\caption{}\n", "A figure across both columns"],
  ["table", "[t]\n  \\centering\n  \\caption{$}\n  \\label{tab:}\n  \\begin{tabular}{ll}\n    \\toprule\n    A & B \\\\\n    \\midrule\n     &  \\\\\n    \\bottomrule\n  \\end{tabular}\n", "A table with a caption"],
  ["tabular", "{$ll}\n  A & B \\\\\n", "Rows and columns"], ["itemize", "\n  \\item $\n", "A list with bullets"],
  ["enumerate", "\n  \\item $\n", "A numbered list"], ["description", "\n  \\item[$] \n", "Terms and what they mean"],
  ["equation", "\n  $\n  \\label{eq:}\n", "A numbered equation"], ["equation*", "\n  $\n", "An equation without a number"],
  ["align", "\n  $ &=  \\\\\n", "Equations lined up at & (amsmath)"], ["align*", "\n  $ &=  \\\\\n", "Lined up, no numbers"],
  ["abstract", "\n  $\n", "The abstract"], ["center", "\n  $\n", "Centred"], ["quote", "\n  $\n", "A quotation"],
  ["minipage", "{0.48\\linewidth}\n  $\n", "A box of its own width"], ["proof", "\n  $\n", "A proof (amsthm)"],
  ["theorem", "\n  $\n", "A theorem (once \\newtheorem'd)"], ["verbatim", "\n$\n", "Text as typed"],
  ["algorithm", "[t]\n  \\caption{$}\n  \\begin{algorithmic}[1]\n    \\State \n  \\end{algorithmic}\n", "An algorithm (algpseudocode)"],
  ["subfigure", "{0.48\\linewidth}\n  \\centering\n  \\includegraphics[width=\\linewidth]{$}\n  \\caption{}\n", "One of several pictures (subcaption)"],
  ["lstlisting", "[language=Python]\n$\n", "Code (listings)"], ["frame", "{$}\n  \n", "A slide (beamer)"],
];
const WR_PACKAGES = ["amsmath", "amssymb", "amsthm", "graphicx", "hyperref", "booktabs", "xcolor", "geometry", "natbib",
  "biblatex", "cleveref", "siunitx", "subcaption", "caption", "algorithm", "algpseudocode", "listings", "tikz", "pgfplots",
  "multirow", "float", "enumitem", "microtype", "inputenc", "fontenc", "babel", "url", "xspace", "todonotes", "lipsum", "makecell", "tabularx"];

// The suggestions for the text before the cursor on its line: { start, items }, where
// start is where the typed word begins; each item { text, label, desc, cursor? }.
function wrHintsFor(before, forced = false) {
  const words = (q, all, key) => all.filter((x) => key(x).toLowerCase().startsWith(q.toLowerCase()))
    .concat(q.length > 1 ? all.filter((x) => !key(x).toLowerCase().startsWith(q.toLowerCase()) && key(x).toLowerCase().includes(q.toLowerCase())) : []);
  let m;
  if ((m = before.match(/\\(?:ref|eqref|autoref|cref|Cref|pageref|vref|nameref)\{([^}]*)$/))) {
    const q = m[1];
    const labels = [...new Set([...(wr.labels || []), ...wrLabelsIn(wr.editor ? wr.editor.get() : "")])];
    return { start: before.length - q.length, items: words(q, labels, (x) => x).slice(0, 50).map((l) => ({ text: l, label: l, desc: "label" })) };
  }
  if ((m = before.match(/\\includegraphics(?:\[[^\]]*\])?\{([^}]*)$/))) {
    const q = m[1];
    const pics = (wr.info && wr.info.files || []).filter((f) => f.kind === "picture").map((f) => f.path);
    return { start: before.length - q.length, items: words(q, pics, (x) => x).slice(0, 50).map((p) => ({ text: p, label: p, desc: "picture" })) };
  }
  if ((m = before.match(/\\(?:input|include|subfile)\{([^}]*)$/))) {
    const q = m[1];
    const texs = (wr.info && wr.info.files || []).filter((f) => /\.tex$/.test(f.path) && f.path !== wr.file && f.path !== "main.tex")
      .map((f) => f.path.replace(/\.tex$/, ""));
    return { start: before.length - q.length, items: words(q, texs, (x) => x).map((p) => ({ text: p, label: p, desc: ".tex" })) };
  }
  if ((m = before.match(/\\usepackage(?:\[[^\]]*\])?\{(?:[^}]*,\s*)?([^,}\s]*)$/))) {
    const q = m[1];
    return { start: before.length - q.length, items: words(q, WR_PACKAGES, (x) => x).map((p) => ({ text: p, label: p, desc: "package" })) };
  }
  if ((m = before.match(/\\begin\{([a-zA-Z*]*)$/))) {
    const q = m[1];
    return { start: before.length - q.length, env: true,
      items: words(q, WR_ENVS, (e) => e[0]).map(([name, body, desc]) => {
        // name}…\end{name}: the cursor at the $ in the body.
        const full = `${name}}${body}\\end{${name}}`;
        return { text: full.replace("$", ""), label: name, desc, cursor: full.indexOf("$") >= 0 ? full.indexOf("$") : name.length + 1 };
      }) };
  }
  if ((m = before.match(/\\end\{([a-zA-Z*]*)$/))) {
    const q = m[1];
    const open = wrOpenEnv(wrTextBefore(before).slice(0, -m[0].length));
    return { start: before.length - q.length, env: true, items: open && open.startsWith(q) ? [{ text: open + "}", label: open, desc: "closes the open one" }] : [] };
  }
  if ((m = before.match(/\\([a-zA-Z]*\*?\(?)$/)) && (m[1].length >= 1 || forced)) {
    const q = m[1];
    const own = wrCommandsIn(wr.editor ? wr.editor.get() : "").map((c) => [c, "\\" + c, "yours (\\newcommand)"]);
    const all = [...own, ...WR_COMMANDS];
    const items = words(q, all, (c) => c[0]).filter((c, i, a) => a.findIndex((d) => d[0] === c[0]) === i).slice(0, 40)
      .map(([name, snip, desc]) => ({ text: snip.replace("$", ""), label: "\\" + name, desc, cursor: snip.indexOf("$") }));
    // Already typed in full, nothing more to add: no list.
    if (items.length === 1 && items[0].label === "\\" + q && items[0].cursor < 0) return null;
    return { start: before.length - q.length - 1, items };
  }
  return null;
}

function wrLabelsIn(text) {
  return [...text.matchAll(/\\label\{([^}]+)\}/g)].map((x) => x[1]);
}
function wrCommandsIn(text) {
  return [...text.matchAll(/\\(?:re)?newcommand\*?\{?\\([a-zA-Z]+)/g)].map((x) => x[1]);
}
// The environment still open at the cursor (in this file).
function wrOpenEnv(upto) {
  const stack = [];
  for (const m of upto.matchAll(/\\(begin|end)\{([a-zA-Z*]+)\}/g)) {
    if (m[1] === "begin") stack.push(m[2]);
    else if (stack.length && stack[stack.length - 1] === m[2]) stack.pop();
  }
  return stack.length ? stack[stack.length - 1] : "";
}
function wrTextBefore(before) {
  if (!wr.editor || wr.editor.kind !== "cm") return before;
  const cm = wr.editor.cm;
  return cm.getRange({ line: 0, ch: 0 }, cm.getCursor());
}

// CodeMirror's list, worked out again as you type on; \cite{ keeps its own list.
function wrHintData(cm, forced) {
  const cur = cm.getCursor();
  const line = cm.getLine(cur.line);
  const before = line.slice(0, cur.ch);
  if (/(^|[^\\])%/.test(before)) return null; // in a comment
  const got = wrHintsFor(before, forced);
  if (!got || !got.items.length) return null;
  // A closing brace the editor typed for us is replaced too, so it isn't doubled.
  const after = line.slice(cur.ch);
  const from = { line: cur.line, ch: got.start };
  const to = { line: cur.line, ch: cur.ch + (got.env && after.startsWith("}") ? 1 : 0) };
  const indent = (line.match(/^\s*/) || [""])[0];
  const list = got.items.map((it) => ({
    text: it.text, displayText: it.label,
    render: (elt) => { elt.append(el("span", "wr-hint-name", it.label), el("span", "wr-hint-desc", it.desc || "")); },
    hint: (c, data, self) => {
      // Lines after the first keep the indent of the line they start on.
      const text = self.text.replace(/\n/g, "\n" + indent);
      c.replaceRange(text, data.from, data.to, "complete");
      if (it.cursor != null && it.cursor >= 0) {
        const rows = self.text.slice(0, it.cursor).replace(/\n/g, "\n" + indent).split("\n");
        c.setCursor({ line: data.from.line + rows.length - 1, ch: (rows.length === 1 ? data.from.ch : 0) + rows[rows.length - 1].length });
      }
    },
  }));
  return { list, from, to };
}

function wrHint(cm, forced) {
  const before = cm.getLine(cm.getCursor().line).slice(0, cm.getCursor().ch);
  if (/\\[a-zA-Z]*cite[a-zA-Z]*\*?(?:\[[^\]]*\]){0,2}\{[^}]*$/.test(before)) { wrCiteHint(cm, forced); return; }
  if (!wrHintData(cm, forced)) return;
  cm.showHint({ completeSingle: false, hint: (c) => wrHintData(c, forced) });
}
// ---- Spell check (#253): MonalLab's own -------------------------------------------
// nspell with an English Hunspell dictionary, in a worker (vendor/spell/), so it is
// the same in every browser and never slows typing. Only the words of the text are
// checked: commands, environment names, keys and labels, maths and comments aren't.
// A misspelling gets a wavy line; a right-click on it gives suggestions and "Add to
// your dictionary" (kept in this browser).
const WR_SPELL_LANGS = { en: "English (US)", "en-gb": "English (UK)" };
const WR_SPELL_DICT_KEY = "monallab.writing.dictionary";
const WR_SPELL_SKIP_ARGS = new Set(["ref", "eqref", "autoref", "cref", "Cref", "pageref", "vref", "nameref", "label",
  "url", "href", "includegraphics", "input", "include", "subfile", "usepackage", "documentclass", "bibliography",
  "bibliographystyle", "addbibresource", "graphicspath", "newcommand", "renewcommand", "providecommand",
  "newenvironment", "hypersetup", "setlength", "addtolength", "vspace", "hspace", "color", "textcolor",
  "definecolor", "colorbox", "lstset", "captionsetup", "pagestyle", "thispagestyle", "numberwithin", "newtheorem",
  "settowidth", "fontsize", "selectfont", "setmainfont", "setsansfont", "setmonofont", "bibitem"]);
const WR_SPELL_MATH_ENVS = new Set(["equation", "align", "gather", "multline", "eqnarray", "displaymath", "math",
  "alignat", "flalign", "split", "tikzpicture", "lstlisting", "verbatim", "minted", "algorithmic", "comment"]);
const WR_SPELL_SPEC_ENVS = new Set(["tabular", "tabularx", "array", "longtable", "tabu", "minipage", "subfigure", "wrapfigure"]);

const wrSpell = { worker: null, lang: null, ready: false, ok: new Set(), bad: new Set(), pending: new Set(),
  timer: null, overlay: null, waits: new Map(), seq: 0 };

function wrSpellLang() {
  let v = null;
  try { v = localStorage.getItem("monallab.writing.spell"); } catch (e) { /* storage blocked */ }
  if (v === "0" || v === "off") return "off";
  return WR_SPELL_LANGS[v] ? v : "en";
}
function wrPersonal() {
  try { return JSON.parse(localStorage.getItem(WR_SPELL_DICT_KEY)) || []; } catch (e) { return []; }
}

// The words of one line to check, with where they are; ctx carries maths and
// environments from line to line ({ math, env }), and is returned updated.
function wrSpellTokens(line, ctx) {
  const c = { math: !!(ctx && ctx.math), env: !!(ctx && ctx.env) };
  const out = [];
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "%" ) break; // a comment to the end of the line (an escaped \% is passed below)
    if (ch === "\\") {
      const m = /^\\([A-Za-z@]+)\*?/.exec(line.slice(i));
      if (m) {
        const name = m[1];
        i += m[0].length;
        if (name === "begin" || name === "end") {
          const e = /^\s*\{([^}]*)\}/.exec(line.slice(i));
          if (e) {
            const env = e[1].replace(/\*$/, "");
            if (WR_SPELL_MATH_ENVS.has(env)) c.env = name === "begin";
            i += e[0].length;
            if (name === "begin" && WR_SPELL_SPEC_ENVS.has(env)) {
              const spec = /^\s*(?:\[[^\]]*\])?\s*\{[^}]*\}/.exec(line.slice(i)); // {ll}, {0.5\linewidth}
              if (spec) i += spec[0].length;
            }
          }
        } else if (WR_SPELL_SKIP_ARGS.has(name) || /cite/i.test(name)) {
          const a = /^\s*(?:\[[^\]]*\]\s*){0,2}\{[^}]*\}/.exec(line.slice(i));
          if (a) i += a[0].length;
        }
        continue;
      }
      const nx = line[i + 1];
      if (nx === "[" || nx === "(") c.math = true;
      else if (nx === "]" || nx === ")") c.math = false;
      i += 2; // \%, \&, \\ and the like
      continue;
    }
    if (ch === "$") { c.math = !c.math; i += line[i + 1] === "$" ? 2 : 1; continue; }
    if (c.math || c.env) { i++; continue; }
    const w = /^[A-Za-zÀ-ÖØ-öø-ÿ]+(?:['’][A-Za-zÀ-ÖØ-öø-ÿ]+)*/.exec(line.slice(i));
    if (w) {
      const word = w[0];
      // Not checked: single letters, acronyms (GCN, CNNs), words glued to digits (GPT4).
      if (word.length > 1 && !/^[A-Z]+s?$/.test(word) && !/\d/.test(line[i + word.length] || "") && !/\d/.test(line[i - 1] || "")) {
        out.push({ start: i, end: i + word.length, word: word.replace(/’/g, "'") });
      }
      i += word.length;
      continue;
    }
    i++;
  }
  return { toks: out, ctx: c };
}

// The editor's layer of wavy lines: words known to be wrong get "spell-error";
// words not yet checked are sent to the worker, and the layer redrawn when it answers.
function wrSpellOverlay() {
  // CodeMirror's overlays can't keep state between lines, so maths and
  // environments carried over from line to line are worked out for the whole
  // text (when it has changed) and read by line number.
  const ctxAt = (ln) => {
    const cm = wr.editor && wr.editor.cm;
    if (!cm || ln < 0) return {};
    const gen = cm.changeGeneration();
    if (wrSpell.gen !== gen || !wrSpell.ctxs) {
      const ctxs = [];
      let c = { math: false, env: false };
      cm.eachLine((lh) => { ctxs.push(c); c = wrSpellTokens(lh.text, c).ctx; });
      wrSpell.ctxs = ctxs;
      wrSpell.gen = gen;
      wrSpell.lineToks = new Map();
    }
    return wrSpell.ctxs[ln] || {};
  };
  return {
    name: "monallab-spell",
    token(stream) {
      const ln = stream.lineOracle && typeof stream.lineOracle.line === "number" ? stream.lineOracle.line : -1;
      const ctx = ctxAt(ln);
      const key = ln + "\u0000" + stream.string;
      let toks = wrSpell.lineToks && wrSpell.lineToks.get(key);
      if (!toks) {
        toks = wrSpellTokens(stream.string, ctx).toks;
        if (wrSpell.lineToks) wrSpell.lineToks.set(key, toks);
      }
      const t = toks.find((x) => x.end > stream.pos);
      if (!t) { stream.skipToEnd(); return null; }
      if (stream.pos < t.start) { stream.pos = t.start; return null; }
      stream.pos = t.end;
      const w = t.word;
      if (wrSpell.bad.has(w)) return "spell-error";
      if (!wrSpell.ok.has(w)) { wrSpell.pending.add(w); wrSpellFlushSoon(); }
      return null;
    },
  };
}

function wrSpellFlushSoon() {
  if (wrSpell.timer || !wrSpell.ready) return;
  wrSpell.timer = setTimeout(() => {
    wrSpell.timer = null;
    const words = [...wrSpell.pending].slice(0, 4000);
    words.forEach((w) => wrSpell.pending.delete(w));
    if (words.length && wrSpell.worker) wrSpell.worker.postMessage({ type: "check", words });
  }, 120);
}

function wrSpellRedraw() {
  const cm = wr.editor && wr.editor.kind === "cm" ? wr.editor.cm : null;
  if (!cm || !wrSpell.overlay) return;
  cm.removeOverlay(wrSpell.overlay);
  cm.addOverlay(wrSpell.overlay);
}

function wrSpellStart(lang) {
  const cm = wr.editor && wr.editor.kind === "cm" ? wr.editor.cm : null;
  if (wrSpell.overlay && cm) { cm.removeOverlay(wrSpell.overlay); }
  wrSpell.overlay = null;
  wrSpell.ok = new Set(); wrSpell.bad = new Set(); wrSpell.pending = new Set(); wrSpell.ready = false;
  if (lang === "off" || !cm || typeof Worker === "undefined") { wrSpell.lang = lang; return; }
  if (!wrSpell.worker) {
    try { wrSpell.worker = new Worker("vendor/spell/spell-worker.js"); } catch (e) { setStatus("Spell check couldn't start: " + e.message, "error"); return; }
    wrSpell.worker.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === "ready" && m.lang === wrSpell.lang) {
        wrSpell.ready = true;
        wrSpell.overlay = wrSpellOverlay();
        if (wr.editor && wr.editor.kind === "cm") wr.editor.cm.addOverlay(wrSpell.overlay);
      } else if (m.type === "checked") {
        const bad = new Set(m.bad);
        for (const w of m.words) (bad.has(w) ? wrSpell.bad : wrSpell.ok).add(w);
        if (bad.size) wrSpellRedraw();
      } else if (m.type === "suggested") {
        const done = wrSpell.waits.get(m.id);
        wrSpell.waits.delete(m.id);
        if (done) done(m.list || []);
      } else if (m.type === "error") {
        setStatus("Spell check: " + m.message, "error");
      }
    };
  }
  wrSpell.lang = lang;
  wrSpell.worker.postMessage({ type: "load", lang, base: lang, personal: wrPersonal() });
}

function wrSpellSuggest(word) {
  return new Promise((resolve) => {
    if (!wrSpell.worker || !wrSpell.ready) { resolve([]); return; }
    const id = ++wrSpell.seq;
    wrSpell.waits.set(id, resolve);
    wrSpell.worker.postMessage({ type: "suggest", id, word });
    setTimeout(() => { if (wrSpell.waits.has(id)) { wrSpell.waits.delete(id); resolve([]); } }, 4000);
  });
}

function wrSpellAdd(word) {
  const list = wrPersonal();
  if (!list.includes(word)) list.push(word);
  try { localStorage.setItem(WR_SPELL_DICT_KEY, JSON.stringify(list.slice(-5000))); } catch (e) { /* storage blocked */ }
  wrSpell.bad.delete(word);
  wrSpell.ok.add(word);
  if (wrSpell.worker) wrSpell.worker.postMessage({ type: "add", word });
  wrSpellRedraw();
}

// Right-click on a wavy word: what it might be, or "it's right".
async function wrSpellMenu(cm, e) {
  if (!wrSpell.ready) return false;
  const pos = cm.coordsChar({ left: e.clientX, top: e.clientY }, "window");
  const range = cm.findWordAt(pos);
  const word = cm.getRange(range.anchor, range.head).replace(/’/g, "'");
  if (!wrSpell.bad.has(word)) return false;
  e.preventDefault();
  const anchor = $("#wr-spell-anchor");
  anchor.setAttribute("style", `left: ${e.clientX}px; top: ${e.clientY - 6}px`);
  const list = await wrSpellSuggest(word);
  const items = list.length
    ? list.map((s) => ({ label: s, fn: () => { cm.replaceRange(s, range.anchor, range.head, "+spell"); cm.focus(); } }))
    : [{ label: "No suggestions", disabled: true, fn: () => {} }];
  openNbMenu(anchor, [...items, { sep: true },
    { label: `Add “${word}” to your dictionary`, hint: "Never marked again, in this browser", fn: () => wrSpellAdd(word) }]);
  return true;
}

// ---- the PDF beside the source ----
// ---- the three panes: files, source and PDF, each shown or hidden, the dividers
// dragged (Overleaf's layout). Kept for the next visit in this browser.
const WR_LAYOUT_KEY = "monallab.writing.layout";
// Which manuscript a request is about: ?m=<its id>.
const wrM = () => "m=" + encodeURIComponent(wr.id || "");
const WR_FILES_MIN = 150, WR_FILES_MAX = 480, WR_PANE_MIN = 0.15;
function wrLoadLayout() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(WR_LAYOUT_KEY)); } catch (e) { /* storage blocked */ }
  const narrow = (window.innerWidth || 1400) < 1100;
  const l = { files: !narrow, src: true, pdf: true, fw: 220, ratio: 0.5, ...(saved || {}) };
  if (!l.src && !l.pdf) l.src = true;
  l.fw = Math.min(WR_FILES_MAX, Math.max(WR_FILES_MIN, Number(l.fw) || 220));
  l.ratio = Math.min(1 - WR_PANE_MIN, Math.max(WR_PANE_MIN, Number(l.ratio) || 0.5));
  return l;
}
function wrSaveLayout() {
  try { localStorage.setItem(WR_LAYOUT_KEY, JSON.stringify(wr.layout)); } catch (e) { /* storage blocked */ }
}

function wrApplyLayout() {
  const l = wr.layout || (wr.layout = wrLoadLayout());
  const show = (sel, on) => { if (on) $(sel).removeAttribute("hidden"); else $(sel).setAttribute("hidden", ""); };
  show("#wr-side", l.files);
  show("#wr-src", l.src);
  show("#wr-preview", l.pdf);
  // A divider stays when the pane beside it is hidden: an edge with a tab to bring it back.
  $("#wr-split-files").classList.toggle("edge", !l.files);
  $("#wr-split-main").classList.toggle("edge", !(l.src && l.pdf));
  const tab = (id, label, toRight) => {
    const t = $(id);
    t.title = label;
    t.setAttribute("aria-label", label);
    t.classList.toggle("to-right", toRight);
  };
  tab("#wr-tab-files", l.files ? "Hide the files" : "Show the files", !l.files);
  if (l.src && l.pdf) tab("#wr-tab-pdf", "Hide the PDF", true);
  else if (!l.pdf) tab("#wr-tab-pdf", "Show the PDF", false);
  else tab("#wr-tab-pdf", "Show the source", true);
  $("#wr-side").setAttribute("style", `flex: 0 0 ${Math.round(l.fw)}px`);
  $("#wr-src").setAttribute("style", `flex: ${l.pdf ? l.ratio.toFixed(3) : 1} 1 0`);
  $("#wr-preview").setAttribute("style", `flex: ${l.src ? (1 - l.ratio).toFixed(3) : 1} 1 0`);
  for (const [id, on] of [["#wr-pane-files", l.files], ["#wr-pane-src", l.src], ["#wr-pane-pdf", l.pdf]]) $(id).setAttribute("aria-pressed", String(on));
  $("#wr-split-files").setAttribute("aria-valuenow", String(Math.round(l.fw)));
  $("#wr-split-main").setAttribute("aria-valuenow", String(Math.round(l.ratio * 100)));
  if (wr.editor) wr.editor.refresh();
  wrRefitSoon();
}

// Source and PDF: one of them always stays.
function wrTogglePane(which) {
  const l = wr.layout;
  l[which] = !l[which];
  if (!l.src && !l.pdf) l[which === "src" ? "pdf" : "src"] = true;
  wrApplyLayout();
  wrSaveLayout();
}

// The PDF is drawn to its pane's width: again when that changes much.
function wrRefitSoon() {
  clearTimeout(wr.refitTimer);
  wr.refitTimer = setTimeout(() => {
    const box = $("#wr-pdf");
    if (!wr.pages.length || !box.clientWidth || !wr.layout.pdf) return;
    if (typeof wr.zoom === "number") return; // a percentage doesn't follow the pane
    if (Math.abs(box.clientWidth - (wr.drawnWidth || 0)) > 24) wrDrawPages();
  }, 200);
}

function wrDrag(split, onMove) {
  split.addEventListener("pointerdown", (e) => {
    if (split.classList.contains("edge") || (e.target.closest && e.target.closest(".wr-split-tab"))) return;
    e.preventDefault();
    const body = $("#wr-body");
    body.classList.add("dragging");
    split.classList.add("dragging");
    try { split.setPointerCapture(e.pointerId); } catch (err) { /* not this pointer */ }
    const move = (ev) => { onMove(ev.clientX, body.getBoundingClientRect()); wrApplyLayout(); };
    const up = () => {
      split.removeEventListener("pointermove", move);
      split.removeEventListener("pointerup", up);
      split.removeEventListener("pointercancel", up);
      body.classList.remove("dragging");
      split.classList.remove("dragging");
      wrSaveLayout();
    };
    split.addEventListener("pointermove", move);
    split.addEventListener("pointerup", up);
    split.addEventListener("pointercancel", up);
  });
}

wrDrag($("#wr-split-files"), (x, r) => {
  wr.layout.fw = Math.min(WR_FILES_MAX, Math.max(WR_FILES_MIN, x - r.left));
});
wrDrag($("#wr-split-main"), (x) => {
  const a = $("#wr-src").getBoundingClientRect(), b = $("#wr-preview").getBoundingClientRect();
  const span = b.right - a.left;
  if (span > 0) wr.layout.ratio = Math.min(1 - WR_PANE_MIN, Math.max(WR_PANE_MIN, (x - a.left) / span));
});
$("#wr-split-files").addEventListener("keydown", (e) => {
  if (!wr.layout.files) return;
  const d = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
  if (!d) return;
  e.preventDefault();
  wr.layout.fw = Math.min(WR_FILES_MAX, Math.max(WR_FILES_MIN, wr.layout.fw + d));
  wrApplyLayout(); wrSaveLayout();
});
$("#wr-split-main").addEventListener("keydown", (e) => {
  if (!(wr.layout.src && wr.layout.pdf)) return;
  const d = e.key === "ArrowLeft" ? -0.03 : e.key === "ArrowRight" ? 0.03 : 0;
  if (!d) return;
  e.preventDefault();
  wr.layout.ratio = Math.min(1 - WR_PANE_MIN, Math.max(WR_PANE_MIN, wr.layout.ratio + d));
  wrApplyLayout(); wrSaveLayout();
});
$("#wr-split-main").addEventListener("dblclick", () => { wr.layout.ratio = 0.5; wrApplyLayout(); wrSaveLayout(); });
$("#wr-split-files").addEventListener("dblclick", () => { wr.layout.fw = 220; wrApplyLayout(); wrSaveLayout(); });
$("#wr-pane-files").addEventListener("click", () => wrTogglePane("files"));
$("#wr-pane-src").addEventListener("click", () => wrTogglePane("src"));
$("#wr-pane-pdf").addEventListener("click", () => wrTogglePane("pdf"));
$("#wr-files-hide").addEventListener("click", () => wrTogglePane("files"));
$("#wr-tab-files").addEventListener("click", () => wrTogglePane("files"));
$("#wr-tab-pdf").addEventListener("click", () => {
  const l = wr.layout;
  wrTogglePane(l.src && l.pdf ? "pdf" : !l.pdf ? "pdf" : "src");
});
window.addEventListener("resize", () => { if (currentView === "writing") wrRefitSoon(); });

// The PDF: loaded after each compile, drawn at the zoom (fit the width, fit a
// page, or a percentage), its place kept, the page in view shown in the bar.
const WR_ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
async function wrShowPdf() {
  let doc;
  try { doc = await pdfjsLib.getDocument({ url: `/api/writing/pdf?${wrM()}&t=${Date.now()}` }).promise; }
  catch (e) { return; }
  if (wr.pdf) { try { wr.pdf.destroy(); } catch (e) { /* gone */ } }
  wr.pdf = doc;
  await wrDrawPages();
}

// The scale for a page at the zoom chosen; 100% is the page's real size on screen.
function wrScaleFor(vp1, box) {
  const z = wr.zoom || "width";
  const w = Math.max(160, (box.clientWidth || 600) - 28), h = Math.max(160, (box.clientHeight || 800) - 28);
  if (z === "width") return w / vp1.width;
  if (z === "page") return Math.min(w / vp1.width, h / vp1.height);
  return z * 96 / 72;
}

async function wrDrawPages() {
  const doc = wr.pdf;
  if (!doc) return;
  const box = $("#wr-pdf");
  const keepY = box.scrollHeight ? box.scrollTop / box.scrollHeight : 0;
  const keepX = box.scrollWidth > box.clientWidth ? box.scrollLeft / box.scrollWidth : 0.5;
  const ticket = (wr.drawTicket || 0) + 1;
  wr.drawTicket = ticket;
  wr.drawnWidth = box.clientWidth || 600;
  const frag = document.createDocumentFragment();
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    if (wr.drawTicket !== ticket) return; // a newer zoom took over
    const vp1 = page.getViewport({ scale: 1 });
    const scale = wrScaleFor(vp1, box);
    const vp = page.getViewport({ scale: scale * (window.devicePixelRatio || 1) });
    const canvas = document.createElement("canvas");
    canvas.width = vp.width;
    canvas.height = vp.height;
    canvas.setAttribute("style", `width: ${Math.round(vp1.width * scale)}px; height: ${Math.round(vp1.height * scale)}px`);
    const wrap = el("div", "wr-page");
    wrap.dataset.page = String(i);
    wrap.append(canvas);
    frag.append(wrap);
    pages.push({ num: i, wrap, scale });
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
  }
  if (wr.drawTicket !== ticket) return;
  box.textContent = "";
  box.append(frag);
  wr.pages = pages;
  box.scrollTop = keepY * box.scrollHeight;
  if (box.scrollWidth > box.clientWidth) box.scrollLeft = keepX * box.scrollWidth - (keepX === 0.5 ? box.clientWidth / 2 : 0);
  for (const p of pages) {
    p.wrap.addEventListener("click", (e) => {
      const r = p.wrap.getBoundingClientRect();
      wrToSource(p.num, (e.clientX - r.left) / p.scale, (e.clientY - r.top) / p.scale);
    });
  }
  wrPdfBar();
}

// Words and pages in the bar; the breakdown on a click.
function wrShowCount() {
  const b = $("#wr-count"), c = wr.count;
  if (!c || c.total == null) { b.setAttribute("hidden", ""); return; }
  const pages = wr.pages.length;
  b.textContent = `${c.total.toLocaleString()} words${pages ? ` · ${plural(pages, "page")}` : ""}`;
  b.removeAttribute("hidden");
}
$("#wr-count").addEventListener("click", () => {
  const b = $("#wr-count"), c = wr.count;
  if (nbMenuOpen && nbMenuOpen.button === b) { closeNbMenu(); return; }
  if (!c) return;
  const goTo = (title) => () => {
    // To that section's heading, in the open file when it's there.
    if (!wr.editor) return;
    const lines = wr.editor.get().split("\n");
    const at = lines.findIndex((l) => new RegExp(`\\\\(?:chapter|section)\\*?(\\[[^\\]]*\\])?\\{${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(l));
    if (at >= 0) wr.editor.go(at + 1); else setStatus(`“${title}” is in another file.`);
  };
  openNbMenu(b, [
    { label: `${c.total.toLocaleString()} words in all`, hint: `Abstract ${c.abstract.toLocaleString()} · body ${c.body.toLocaleString()} · captions ${c.captions.toLocaleString()}${wr.pages.length ? ` · ${plural(wr.pages.length, "page")}` : ""}. Without commands, maths, comments or references.`, fn: () => {} },
    { sep: true },
    ...c.sections.map((sct) => ({ label: sct.title, hint: `${sct.words.toLocaleString()} words`, fn: goTo(sct.title) })),
  ]);
});

// The bar over the PDF: which page is in view, the zoom, download and open.
function wrPdfBar() {
  const has = wr.pages.length > 0;
  $("#wr-pdfbar").classList.toggle("off", !has); // only the PDF's own tools go grey
  wrShowCount();
  $("#wr-pg-n").textContent = has ? `/ ${wr.pages.length}` : "/ –";
  const z = wr.zoom || "width";
  $("#wr-zoom").textContent = z === "width" ? "Fit width" : z === "page" ? "Fit page" : `${Math.round(z * 100)}%`;
  const name = ((wr.info && wr.info.title) || "main").replace(/[^A-Za-z0-9 ._-]+/g, "").trim() || "main";
  $("#wr-pdf-download").setAttribute("download", name + ".pdf");
  $("#wr-pdf-download").title = has ? `Download ${name}.pdf (${plural(wr.pages.length, "page")})` : "Download the PDF";
  $("#wr-pdf-download").setAttribute("href", `/api/writing/pdf?${wrM()}`);
  $("#wr-pdf-open").setAttribute("href", `/api/writing/pdf?${wrM()}`);
  wrPageInView();
}

function wrPageInView() {
  if (document.activeElement === $("#wr-pg-in")) return;
  const box = $("#wr-pdf");
  const mid = box.scrollTop + box.clientHeight / 3;
  let n = wr.pages.length ? 1 : 0;
  for (const p of wr.pages) if (p.wrap.offsetTop <= mid) n = p.num;
  $("#wr-pg-in").value = n ? String(n) : "–";
}

function wrGoPage(n) {
  const p = wr.pages[Math.min(wr.pages.length, Math.max(1, n)) - 1];
  if (!p) return;
  const box = $("#wr-pdf");
  box.scrollTop = p.wrap.offsetTop - 14;
  $("#wr-pg-in").value = String(p.num);
}

// The zoom as a number now (a fit zoom becomes the percentage it was), stepped.
function wrZoomBy(dir) {
  let cur = wr.zoom;
  if (typeof cur !== "number") cur = wr.pages.length ? wr.pages[0].scale * 72 / 96 : 1;
  const next = dir > 0 ? WR_ZOOMS.find((z) => z > cur + 0.01) : [...WR_ZOOMS].reverse().find((z) => z < cur - 0.01);
  wrSetZoom(next || (dir > 0 ? WR_ZOOMS[WR_ZOOMS.length - 1] : WR_ZOOMS[0]));
}

function wrSetZoom(z) {
  wr.zoom = z;
  try { localStorage.setItem("monallab.writing.zoom", String(z)); } catch (e) { /* storage blocked */ }
  wrPdfBar();
  clearTimeout(wr.zoomTimer);
  wr.zoomTimer = setTimeout(wrDrawPages, 60);
}

function wrZoomMenu() {
  const b = $("#wr-zoom");
  if (nbMenuOpen && nbMenuOpen.button === b) { closeNbMenu(); return; }
  openNbMenu(b, [
    { label: "Fit width", hint: "The page as wide as the pane", fn: () => wrSetZoom("width") },
    { label: "Fit page", hint: "A whole page in view", fn: () => wrSetZoom("page") },
    { sep: true },
    ...WR_ZOOMS.map((z) => ({ label: `${Math.round(z * 100)}%`, fn: () => wrSetZoom(z) })),
  ]);
}

try {
  const z = localStorage.getItem("monallab.writing.zoom");
  if (z === "width" || z === "page") wr.zoom = z;
  else if (Number(z) > 0) wr.zoom = Number(z);
} catch (e) { /* storage blocked */ }
$("#wr-zoom").addEventListener("click", wrZoomMenu);
$("#wr-zoom-in").addEventListener("click", () => wrZoomBy(1));
$("#wr-zoom-out").addEventListener("click", () => wrZoomBy(-1));
$("#wr-pdf").addEventListener("scroll", () => wrPageInView(), { passive: true });
$("#wr-pdf").addEventListener("wheel", (e) => {
  if (!(e.ctrlKey || e.metaKey) || !wr.pages.length) return;
  e.preventDefault();
  wrZoomBy(e.deltaY < 0 ? 1 : -1);
}, { passive: false });
$("#wr-pg-in").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); wrGoPage(parseInt($("#wr-pg-in").value, 10) || 1); $("#wr-pg-in").blur(); }
  else if (e.key === "Escape") { $("#wr-pg-in").blur(); }
});
$("#wr-pg-in").addEventListener("focus", () => $("#wr-pg-in").select && $("#wr-pg-in").select());
$("#wr-pg-in").addEventListener("blur", () => wrPageInView());

async function wrToSource(page, x, y) {
  if (!wr.info.engine_info || !wr.info.engine_info.synctex) return;
  try {
    const r = await api(`/api/writing/synctex/source?${wrM()}&page=${page}&x=${x.toFixed(1)}&y=${y.toFixed(1)}`);
    if (!wr.layout.src) wrTogglePane("src");
    if (r.file !== wr.file && wr.info.files.some((f) => f.path === r.file)) await wrSwitch(r.file);
    wr.editor.go(r.line);
  } catch (e) { /* nothing there */ }
}

async function wrToPdf(opts = {}) {
  // A double-click (quiet) only shows the place when the PDF is there to show it.
  const quiet = opts && opts.quiet === true;
  if (quiet && (!wr.layout.pdf || !wr.pages.length || !(wr.info.engine_info && wr.info.engine_info.synctex))) return;
  if (!wr.layout.pdf) { wrTogglePane("pdf"); await new Promise((r) => setTimeout(r, 260)); }
  if (!wr.pages.length) { setStatus("Compile first: there's no PDF yet."); return; }
  if (!wr.info.engine_info || !wr.info.engine_info.synctex) { setStatus("Jumping to the PDF needs SyncTeX (it comes with TeX Live)."); return; }
  await wrSaveNow();
  try {
    const r = await api(`/api/writing/synctex/pdf?${wrM()}&path=${encodeURIComponent(wr.file)}&line=${wr.editor.line()}`);
    const p = wr.pages[r.page - 1];
    if (!p) return;
    p.wrap.querySelectorAll(".wr-spot").forEach((n) => n.remove());
    const spot = el("span", "wr-spot");
    spot.setAttribute("style", `left: ${Math.max(0, r.x * p.scale - 4)}px; top: ${Math.max(0, (r.y - r.h) * p.scale - 4)}px; `
      + `width: ${Math.max(40, r.w * p.scale + 8)}px; height: ${Math.max(14, r.h * p.scale + 8)}px`);
    p.wrap.append(spot);
    const box = $("#wr-pdf");
    box.scrollTop = p.wrap.offsetTop + (r.y - r.h) * p.scale - box.clientHeight / 3;
    setTimeout(() => spot.remove(), 2500);
  } catch (e) { setStatus("That line isn't in the PDF yet: compile first."); }
}

// "~" before a citation right after a word ("as shown~\cite{…}"): LaTeX's
// no-break space, so the reference never starts a line on its own.
function wrTie() {
  if (!wr.editor || wr.editor.kind !== "cm") return "";
  const cm = wr.editor.cm, cur = cm.getCursor();
  const prev = cm.getLine(cur.line).slice(0, cur.ch);
  return /[A-Za-z0-9.,;:)\]}]$/.test(prev) ? "~" : "";
}

// A highlight as a quote, cited with its page.
function wrQuote(h) {
  const body = (h.latex ? `$${h.latex}$` : (h.text || h.note || "").replace(/([#$%&_{}])/g, "\\$1")).trim();
  const page = h.page ? `[p.~${h.page}]` : "";
  return `\\begin{quote}\n${body}~\\cite${page}{${h.paper_id}}\n\\end{quote}\n`;
}

function wrMoreMenu() {
  const b = $("#wr-more");
  if (nbMenuOpen && nbMenuOpen.button === b) { closeNbMenu(); return; }
  openNbMenu(b, [
    { label: "Export as zip", hint: "The folder, without build files: for Overleaf or a co-author", fn: () => {
      const files = (wr.info.files || []).length;
      wrDownload(`/api/writing/export?${wrM()}`, `${wr.id || "writing"}.zip`, `${plural(files, "file")} of “${wr.info.title || wr.id}”, without build files`);
    } },
    { label: "Copy the folder's path", hint: wr.info.folder, fn: () => {
      if (navigator.clipboard) navigator.clipboard.writeText(wr.info.folder).then(() => setStatus("Path copied."), () => {});
    } },
    { sep: true },
    { label: "New writing…", hint: "Another manuscript beside this one: a template, or a .zip to import", fn: () => { location.hash = "#/writing/new"; } },
    ...[...Object.entries(WR_SPELL_LANGS), ["off", "Off"]].map(([id, name]) => ({
      label: `${wrSpellLang() === id ? "✓ " : ""}Spell check: ${name}`,
      hint: id === "off" ? "No wavy lines" : id === "en" ? "Right-click a marked word for suggestions" : "colour, organise, analyse",
      fn: () => {
        try { localStorage.setItem("monallab.writing.spell", id); } catch (e) { /* storage blocked */ }
        wrSpellStart(id);
        setStatus(id === "off" ? "Spell check off." : `Spell check: ${name}.`);
      },
    })),
    { label: "Save a version…", hint: "A named point to come back to, in History", fn: wrSaveVersion },
    { label: "Import diagrams from run…", hint: "An experiment's plots into figures/", fn: () => wrOpenRuns("figures") },
    ...((wr.runSources || []).some((x) => x.state === "changed")
      ? [{ label: "Update diagrams from their runs", hint: `${plural(wr.runSources.filter((x) => x.state === "changed").length, "diagram")} newer there`, fn: () => wrUpdateFromRuns() }] : []),
    { sep: true },
    { label: "Start over…", hint: "Another template; this manuscript goes to the Trash", fn: wrStartOver, danger: true },
    { label: "Delete this manuscript…", hint: "To the Trash, where you can restore it", fn: wrDeleteThis, danger: true },
  ]);
}

async function wrNewFile(dir = "") {
  const name = await appPrompt({ title: "New file", label: dir ? `In ${dir}/` : "In the manuscript's folder", value: "", ok: "Create" });
  if (name == null) return;
  const clean = name.trim().replace(/^\/+/, "");
  const file = (dir ? dir + "/" : "") + (/\.(tex|bib|sty|cls|bst|txt|md)$/.test(clean) ? clean : clean + ".tex");
  if (wr.info.files.some((f) => f.path === file)) { setStatus(`${file} is there already.`, "error"); return; }
  try {
    await api(`/api/writing/file?${wrM()}`, { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file, text: "" }) });
    await wrSaveNow();
    if (dir) wr.closed.delete(dir);
    await wrRefreshFiles();
    await wrOpen(file);
    if (/\.tex$/.test(file)) setStatus(`${file} made: \\input{${file.replace(/\.tex$/, "")}} in main.tex puts it in the paper.`);
  } catch (e) { setStatus("Couldn't make it: " + e.message, "error"); }
}

async function wrNewFolder(dir = "") {
  const name = await appPrompt({ title: "New folder", label: dir ? `In ${dir}/` : "In the manuscript's folder", value: "", ok: "Create" });
  if (name == null) return;
  const path = (dir ? dir + "/" : "") + name.trim().replace(/^\/+|\/+$/g, "");
  try {
    await api(`/api/writing/folder?${wrM()}&path=${encodeURIComponent(path)}`, { method: "POST" });
    if (dir) wr.closed.delete(dir);
    await wrRefreshFiles();
  } catch (e) { setStatus("Couldn't make the folder: " + e.message, "error"); }
}

async function wrRename(path) {
  const to = await appPrompt({ title: `Rename or move ${path}`, label: "New name (with a / it goes into a folder)", value: path, ok: "Rename" });
  if (to == null) return;
  const dst = to.replace(/^\/+|\/+$/g, "");
  if (dst === path) return;
  try {
    await wrSaveNow();
    await api(`/api/writing/rename?${wrM()}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ src: path, dst }) });
    // The open file moved with it?
    if (wr.file === path) wr.file = dst;
    else if (wr.file.startsWith(path + "/")) wr.file = dst + wr.file.slice(path.length);
    $("#wr-file").textContent = wr.file;
    await wrRefreshFiles();
    if (/\.tex$/.test(path)) setStatus("Renamed: change any \\input or \\include that names it.");
  } catch (e) { setStatus("Couldn't rename it: " + e.message, "error"); }
}

async function wrDelete(path, folder = false) {
  const main = path === "main.tex";
  if (!await appConfirm({ title: `Delete ${path}${folder ? " and what's in it" : ""}?`,
    message: main ? "It goes to the Trash. Without main.tex, Writing starts over from a template; the other files stay."
      : "It goes to the Trash, where you can restore it.", ok: "Delete", danger: true })) return;
  const open = wr.file === path || wr.file.startsWith(path + "/");
  try {
    if (open) { wr.dirty = false; clearTimeout(wr.saveTimer); wr.saveTimer = null; }
    await api(`/api/writing/file?${wrM()}&path=${encodeURIComponent(path)}`, { method: "DELETE" });
    setStatus(`${path} is in the Trash.`);
    if (main) { await wrReset(); wr.id = ""; await renderWritingView(); return; }
    await wrRefreshFiles();
    if (open) await wrOpen("main.tex");
  } catch (e) { setStatus("Couldn't delete it: " + e.message, "error"); }
}

// Everything to the Trash, and a template to start from again.
async function wrStartOver() {
  if (!await appConfirm({ title: "Start over with another template?",
    message: `“${wr.info.title || wr.id}” (every file of it) goes to the Trash, where you can restore it.`,
    ok: "Start over", danger: true })) return;
  if (await wrDeleteManuscript()) location.hash = "#/writing/new";
}

async function wrDeleteThis() {
  if (!await appConfirm({ title: `Delete “${wr.info.title || wr.id}”?`,
    message: "The manuscript, every file of it, goes to the Trash, where you can restore it.",
    ok: "Delete", danger: true })) return;
  if (await wrDeleteManuscript()) {
    const next = (wr.list || []).find((m) => m.id !== wr.id);
    wr.id = "";
    location.hash = next ? "#/writing" : "#/writing/new";
  }
}

async function wrDeleteManuscript() {
  try {
    wr.dirty = false; clearTimeout(wr.saveTimer); wr.saveTimer = null;
    await api(`/api/writing?${wrM()}`, { method: "DELETE" });
    setStatus(`“${wr.info.title || wr.id}” is in the Trash.`);
    await wrReset();
    return true;
  } catch (e) { setStatus("Couldn't delete it: " + e.message, "error"); return false; }
}

$("#wr-compile").addEventListener("click", () => wrCompileNow());
$("#wr-compile-menu").addEventListener("click", () => {
  const b = $("#wr-compile-menu");
  if (nbMenuOpen && nbMenuOpen.button === b) { closeNbMenu(); return; }
  openNbMenu(b, [
    { label: wr.auto ? "✓ Compile as you type" : "Compile as you type",
      hint: wr.auto ? "On: a moment after you stop typing" : "Off: only on Compile or Ctrl+S",
      fn: () => { wr.auto = !wr.auto; try { localStorage.setItem("monallab.writing.auto", wr.auto ? "1" : "0"); } catch (e) { /* storage blocked */ } } },
    { sep: true },
    { label: "Clean build and compile", hint: "Without the old .aux, .bbl…: for an error that stays after its fix",
      fn: () => wrCompileNow({ clean: true }) },
    { sep: true },
    ...[["auto", "Default", `As found here: ${(wr.info.engine_info && wr.info.engine_info.name) || "none"}`],
      ["pdflatex", "pdfLaTeX", "The usual one"],
      ["xelatex", "XeLaTeX", "Your fonts by name (fontspec), Unicode"],
      ["lualatex", "LuaLaTeX", "fontspec too, and Lua"]].map(([id, name, hint]) => {
      const can = id === "auto" || (wr.info.tex_available || {})[id];
      return { label: `${(wr.info.tex || "auto") === id ? "✓ " : ""}Compiler: ${name}`, hint: can ? hint : `${name} isn't installed here`,
        disabled: !can, fn: () => wrSetTex(id) };
    }),
  ]);
});
$("#wr-figure").addEventListener("click", () => wrPickPicture("figures"));
async function wrSetTex(tex) {
  try {
    const r = await api(`/api/writing/settings?${wrM()}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tex }) });
    wr.info.tex = r.tex;
    setStatus(`This manuscript compiles with ${{ auto: "the default compiler", pdflatex: "pdfLaTeX", xelatex: "XeLaTeX", lualatex: "LuaLaTeX" }[r.tex]} now.`);
    wrCompileNow({ clean: true });
  } catch (e) { setStatus("Couldn't change it: " + e.message, "error"); }
}
$("#nav-writing-fold").addEventListener("click", () => {
  const g = $("#nav-writing-group"), open = !g.hasAttribute("hidden");
  if (open) g.setAttribute("hidden", ""); else g.removeAttribute("hidden");
  $("#nav-writing-fold").setAttribute("aria-expanded", String(!open));
  try { localStorage.setItem("monallab.nav.writingFolded", open ? "1" : ""); } catch (e) { /* storage blocked */ }
});
try {
  if (localStorage.getItem("monallab.nav.writingFolded") === "1") {
    $("#nav-writing-group").setAttribute("hidden", "");
    $("#nav-writing-fold").setAttribute("aria-expanded", "false");
  }
  wr.auto = localStorage.getItem("monallab.writing.auto") !== "0";

} catch (e) { wr.auto = true; }
$("#wr-new-file").addEventListener("click", () => wrNewFile(""));

// ---- Pictures from a run (#242) ----------------------------------------------------
// An experiment's outputs folder, as a grid to tick; the pictures are copied into a
// folder of the manuscript (so it still compiles anywhere) and remember where they
// came from, so a newer plot from a later run can be brought in with Update.
const wrRuns = { runs: [], files: [], exp: "", picked: new Set() };

async function wrOpenRuns(dest = "figures") {
  try { wrRuns.runs = (await api("/api/writing/runs")).runs || []; }
  catch (e) { setStatus("Couldn't list the runs: " + e.message, "error"); return; }
  if (!wrRuns.runs.length) {
    setStatus("No experiment has an outputs folder yet: set one in Experiments, then its plots can come here.", "error");
    return;
  }
  const sel = $("#wr-runs-exp");
  sel.textContent = "";
  for (const r of wrRuns.runs) {
    const o = el("option", null, `${r.title}${r.date ? ` (${r.date})` : ""}${r.exists ? "" : ", folder not found"}`);
    o.value = r.id;
    sel.append(o);
  }
  if (!wrRuns.runs.some((r) => r.id === wrRuns.exp)) wrRuns.exp = wrRuns.runs[0].id;
  sel.value = wrRuns.exp;
  const dsel = $("#wr-runs-dest");
  dsel.textContent = "";
  for (const d of ["", ...new Set(["figures", ...(wr.info.dirs || [])])]) {
    const o = el("option", null, d ? d + "/" : "The top folder");
    o.value = d;
    dsel.append(o);
  }
  dsel.value = dest;
  $("#wr-runs-q").value = "";
  $("#wr-runs-note").textContent = "";
  const d = $("#wr-runs");
  if (typeof d.showModal === "function") d.showModal(); else d.setAttribute("open", "");
  await wrLoadRunFigures();
}

async function wrLoadRunFigures() {
  wrRuns.exp = $("#wr-runs-exp").value;
  wrRuns.picked = new Set();
  $("#wr-runs-grid").textContent = "";
  let r;
  try { r = await api(`/api/writing/runs/${encodeURIComponent(wrRuns.exp)}/figures`); }
  catch (e) { $("#wr-runs-note").textContent = "Couldn't read the run: " + e.message; return; }
  wrRuns.files = r.files || [];
  $("#wr-runs-note").textContent = !r.exists ? `The folder ${r.folder} isn't on this computer.`
    : !wrRuns.files.length ? "No diagrams in this run's folder (PNG, JPEG, PDF, EPS or SVG)."
    : r.truncated ? "A large folder: the first 2000 diagrams are shown." : "";
  wrDrawRunFigures();
}

function wrDrawRunFigures() {
  const grid = $("#wr-runs-grid");
  grid.textContent = "";
  const q = ($("#wr-runs-q").value || "").trim().toLowerCase();
  const shown = wrRuns.files.filter((f) => !q || f.path.toLowerCase().includes(q));
  const newest = Math.max(0, ...wrRuns.files.map((f) => f.mtime));
  for (const f of shown) {
    const lab = el("label", "wr-run-pic");
    const box = el("input");
    box.type = "checkbox";
    box.checked = wrRuns.picked.has(f.path);
    box.setAttribute("aria-label", f.path);
    box.addEventListener("change", () => { if (box.checked) wrRuns.picked.add(f.path); else wrRuns.picked.delete(f.path); wrRunsCount(); });
    const th = el("span", "wr-run-thumb");
    if (["png", "jpg", "jpeg", "svg"].includes(f.ext)) {
      const img = el("img");
      img.setAttribute("loading", "lazy");
      img.setAttribute("alt", "");
      img.setAttribute("src", `/api/writing/runs/${encodeURIComponent(wrRuns.exp)}/file?path=${encodeURIComponent(f.path)}&t=${f.mtime}`);
      th.append(img);
    } else {
      th.append(el("span", "wr-run-kind", f.ext.toUpperCase()));
      if (f.ext === "pdf") wrRunPdfThumb(th, f);
    }
    const fresh = newest - f.mtime < 10 * 60 * 1000 && wrRuns.files.length > 1; // the run's latest plots
    lab.append(box, th, el("span", "wr-run-name", f.path),
      el("span", "wr-run-meta" + (fresh ? " new" : ""), `${relTime(new Date(f.mtime).toISOString())} · ${Math.max(1, Math.round(f.size / 1024))} KB`));
    lab.title = f.path;
    grid.append(lab);
  }
  wrRunsCount();
}

// A PDF plot's first page, drawn small (pdf.js); its name stays until then.
async function wrRunPdfThumb(th, f) {
  if (typeof pdfjsLib === "undefined") return;
  try {
    const doc = await pdfjsLib.getDocument({ url: `/api/writing/runs/${encodeURIComponent(wrRuns.exp)}/file?path=${encodeURIComponent(f.path)}&t=${f.mtime}` }).promise;
    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const w = 300 / vp1.width;
    const vp = page.getViewport({ scale: w });
    const c = document.createElement("canvas");
    c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
    th.textContent = "";
    th.append(c);
    doc.destroy();
  } catch (e) { /* the name will do */ }
}

function wrRunsCount() {
  const n = wrRuns.picked.size, all = wrRuns.files.length;
  $("#wr-runs-count").textContent = n ? `${n} of ${all} chosen` : `Select all ${all}`;
  $("#wr-runs-all").checked = n > 0 && n === all;
  $("#wr-runs-ok").disabled = !n;
  $("#wr-runs-ok").textContent = n ? `Import ${plural(n, "diagram")}` : "Import";
}

function wrCloseRuns() {
  const d = $("#wr-runs");
  if (typeof d.close === "function" && d.open) d.close(); else d.removeAttribute("open");
}

async function wrImportRun() {
  const dest = $("#wr-runs-dest").value;
  const paths = wrRuns.files.map((f) => f.path).filter((p) => wrRuns.picked.has(p));
  $("#wr-runs-ok").disabled = true;
  try {
    const r = await api(`/api/writing/runs/import?${wrM()}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ experiment: wrRuns.exp, paths, dest, prefix: !!$("#wr-runs-prefix").checked }) });
    wrCloseRuns();
    if (dest) wr.closed.delete(dest);
    await wrRefreshFiles();
    wrLoadRunSources();
    if ($("#wr-runs-insert").checked) for (const p of r.imported) if (!/\.svg$/i.test(p)) wrInsertPicture(p);
    setStatus([`${plural(r.imported.length, "diagram")} from the run in ${dest ? dest + "/" : "the top folder"}`, ...(r.notes || [])].join(". ") + ".");
  } catch (e) { $("#wr-runs-note").textContent = "Couldn't import them: " + e.message; $("#wr-runs-ok").disabled = false; }
}

$("#wr-runs-exp").addEventListener("change", wrLoadRunFigures);
$("#wr-runs-q").addEventListener("input", wrDrawRunFigures);
$("#wr-runs-all").addEventListener("change", () => {
  wrRuns.picked = $("#wr-runs-all").checked ? new Set(wrRuns.files.map((f) => f.path)) : new Set();
  wrDrawRunFigures();
});
$("#wr-runs-cancel").addEventListener("click", wrCloseRuns);
$("#wr-runs-ok").addEventListener("click", wrImportRun);

// Which pictures came from a run, and which have a newer version there.
async function wrLoadRunSources() {
  try { wr.runSources = (await api(`/api/writing/runs/sources?${wrM()}`)).figures || []; }
  catch (e) { wr.runSources = []; }
  wrRenderFiles();
}

async function wrUpdateFromRuns(files = null) {
  try {
    const r = await api(`/api/writing/runs/update?${wrM()}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: files || [] }) });
    await wrLoadRunSources();
    setStatus(r.updated.length ? `${plural(r.updated.length, "picture")} brought up to date from the run.` : "Every picture is as in its run.");
    if (r.updated.length) wrCompileNow();
  } catch (e) { setStatus("Couldn't update them: " + e.message, "error"); }
}

// ---- The side panel: Files, Outline, Search ----------------------------------------
function wrSideTab(tab) {
  wr.sideTab = tab;
  if (wr.layout && !wr.layout.files) wrTogglePane("files");
  for (const [t, panel] of [["files", "#wr-files"], ["outline", "#wr-outline"], ["search", "#wr-search"]]) {
    $("#wr-stab-" + t).setAttribute("aria-selected", String(t === tab));
    if (t === tab) $(panel).removeAttribute("hidden"); else $(panel).setAttribute("hidden", "");
  }
  if (tab === "files") $("#wr-side-tools").removeAttribute("hidden"); else $("#wr-side-tools").setAttribute("hidden", "");
  if (tab === "outline") wrLoadOutline();
  if (tab === "search") { const q = $("#wr-find-q"); q.focus(); if (q.select) q.select(); }
}
$("#wr-stab-files").addEventListener("click", () => wrSideTab("files"));
$("#wr-stab-outline").addEventListener("click", () => wrSideTab("outline"));
$("#wr-stab-search").addEventListener("click", () => wrSideTab("search"));

// The outline: the headings across every file, in reading order; the one the
// cursor is under is marked as you move.
async function wrLoadOutline() {
  try {
    const r = await api(`/api/writing/outline?${wrM()}`);
    wr.outline = r.outline || [];
    wr.refsMissing = r.missing || [];
    wr.labels = [...new Set([...(wr.labels || []), ...(r.labels || [])])];
    wr.labelsKnown = true; // every file's labels: a \\ref to none of them can be marked
  } catch (e) { return; }
  wrRenderOutline();
  wrMarkKeys();
}
function wrRenderOutline() {
  const box = $("#wr-outline");
  box.textContent = "";
  const list = wr.outline || [];
  if (!list.length) { box.append(el("p", "wr-ol-empty", "No headings yet: \\section{…} and \\subsection{…} show here.")); return; }
  const top = Math.min(...list.map((h) => h.level));
  for (const h of list) {
    const b = el("button", `wr-ol lv${h.level}${h.starred ? " starred" : ""}`);
    b.type = "button";
    b.setAttribute("style", `padding-left: ${6 + (h.level - top) * 14}px`);
    b.append(el("span", "wr-ol-t", h.title));
    if (h.file !== "main.tex") b.append(el("span", "wr-ol-f", h.file.replace(/^.*\//, "")));
    b.title = `${h.title} (${h.file}, line ${h.line})`;
    b.dataset.file = h.file;
    b.dataset.line = String(h.line);
    b.addEventListener("click", () => wrGoTo(h.file, h.line));
    box.append(b);
  }
  wrOutlineMark();
}
function wrOutlineMark() {
  if (wr.sideTab !== "outline" || !wr.editor) return;
  const line = wr.editor.line();
  let cur = null;
  for (const b of $("#wr-outline").querySelectorAll(".wr-ol")) {
    if (b.dataset.file === wr.file && Number(b.dataset.line) <= line) cur = b;
    b.classList.remove("current");
  }
  if (cur) cur.classList.add("current");
}
async function wrGoTo(file, line, from = null, to = null) {
  if (!wr.layout.src) wrTogglePane("src");
  if (file !== wr.file) await wrSwitch(file);
  wr.editor.go(line);
  if (from != null && wr.editor.kind === "cm") {
    wr.editor.cm.setSelection({ line: line - 1, ch: from }, { line: line - 1, ch: to });
    wr.editor.cm.scrollIntoView({ line: line - 1, ch: from }, 120);
  }
}

// Search: every text file of the manuscript, as you type.
async function wrFind() {
  const q = $("#wr-find-q").value;
  const box = $("#wr-find-results");
  box.textContent = "";
  if (!q) { $("#wr-find-n").textContent = ""; return; }
  const ask = `q=${encodeURIComponent(q)}&case=${$("#wr-find-case").getAttribute("aria-pressed")}&regex=${$("#wr-find-re").getAttribute("aria-pressed")}`;
  wr.findAsk = ask;
  let r;
  try { await wrSaveNow(); r = await api(`/api/writing/search?${wrM()}&${ask}`); }
  catch (e) { $("#wr-find-n").textContent = e.message; return; }
  if (wr.findAsk !== ask) return; // a newer search took over
  const files = new Set(r.matches.map((m) => m.file));
  $("#wr-find-n").textContent = r.matches.length
    ? `${r.matches.length}${r.more ? "+" : ""} ${r.matches.length === 1 ? "match" : "matches"} in ${plural(files.size, "file")}` : "No matches.";
  let last = null;
  for (const m of r.matches) {
    if (m.file !== last) { box.append(el("div", "wr-find-file", m.file)); last = m.file; }
    const b = el("button", "wr-find-hit");
    b.type = "button";
    const tx = el("span", "wr-find-tx");
    const a = Math.max(0, m.col - 30);
    tx.append((a ? "…" : "") + m.text.slice(a, m.col), el("mark", null, m.text.slice(m.col, m.end)), m.text.slice(m.end, m.end + 80));
    b.append(el("span", "wr-find-ln", String(m.line)), tx);
    b.addEventListener("click", () => wrGoTo(m.file, m.line, m.col, m.end));
    box.append(b);
  }
}
$("#wr-find-q").addEventListener("input", () => { clearTimeout(wr.findTimer); wr.findTimer = setTimeout(wrFind, 220); });
$("#wr-find-q").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); const first = $("#wr-find-results").querySelector(".wr-find-hit"); if (first) first.click(); }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); wrSideTab("files"); if (wr.editor && wr.editor.kind === "cm") wr.editor.cm.focus(); }
});
for (const id of ["#wr-find-case", "#wr-find-re"]) {
  $(id).addEventListener("click", () => { $(id).setAttribute("aria-pressed", String($(id).getAttribute("aria-pressed") !== "true")); wrFind(); });
}
function wrFindSelection() {
  const cm = wr.editor && wr.editor.kind === "cm" ? wr.editor.cm : null;
  const sel = cm ? cm.getSelection() : "";
  wrSideTab("search");
  if (sel && !sel.includes("\n")) { $("#wr-find-q").value = sel; wrFind(); }
}
$("#wr-new-folder").addEventListener("click", () => wrNewFolder(""));
$("#wr-add-picture").addEventListener("click", () => wrPickPicture(""));
$("#wr-topdf").addEventListener("click", wrToPdf);
$("#wr-more").addEventListener("click", wrMoreMenu);
$("#wr-cite").addEventListener("click", () => openNbPick("cite", (p) => wr.editor.insert(wrTie() + `\\cite{${p.paper_id}}`)));
$("#wr-quote").addEventListener("click", () => openNbPick("highlight", (h) => wrInsertBlock(wrQuote(h))));
$("#wr-upload").addEventListener("change", async () => {
  const f = $("#wr-upload").files && $("#wr-upload").files[0];
  $("#wr-upload").value = "";
  if (!f) return;
  const name = wrSafeName((f.name || "picture").toLowerCase());
  const dir = wr.uploadDir == null ? "figures" : wr.uploadDir;
  wr.uploadDir = null;
  try {
    const r = await fetch(`/api/writing/upload?${wrM()}&path=${encodeURIComponent((dir ? dir + "/" : "") + name)}`, { method: "POST", body: f });
    if (!r.ok) throw new Error(`the server said ${r.status}`);
    const out = await r.json();
    if (dir) wr.closed.delete(dir);
    await wrRefreshFiles();
    if (/\.(png|jpe?g|pdf|eps)$/i.test(out.path)) wrInsertPicture(out.path);
  } catch (e) { setStatus("Couldn't add the picture: " + e.message, "error"); }
});
window.addEventListener("beforeunload", () => { if (wr.saveTimer) wrSaveNow(); });

// ---- The app's own dialogs ----------------------------------------------------
// confirm() and prompt() in the app's look, in place of the browser's ("127.0.0.1
// says"): a title, the consequence below it, and a button that names the action.
// Resolves to true / the typed text, or null for Cancel, Esc or a click outside.
// One at a time: a second call while one is open cancels the first.
const appDialog = { done: null, back: null };

function askDialog({ title, message = "", ok = "OK", cancel = "Cancel", danger = false, input = null, label = "" }) {
  const dlg = $("#app-dialog");
  if (appDialog.done) appDialog.done(null);
  $("#app-dialog-title").textContent = title;
  $("#app-dialog-msg").textContent = message;
  const field = $("#app-dialog-field"), box = $("#app-dialog-input");
  field.hidden = input == null;
  $("#app-dialog-label").textContent = label;
  box.value = input == null ? "" : String(input);
  const okBtn = $("#app-dialog-ok");
  okBtn.textContent = ok;
  okBtn.className = danger ? "danger-solid" : "primary";
  $("#app-dialog-cancel").textContent = cancel;
  appDialog.back = document.activeElement;
  return new Promise((resolve) => {
    appDialog.done = (v) => {
      appDialog.done = null;
      if (dlg.open) { try { dlg.close(); } catch (e) { dlg.removeAttribute("open"); } }
      dlg.removeAttribute("open");
      const back = appDialog.back;
      appDialog.back = null;
      if (back && back.isConnected !== false && typeof back.focus === "function") { try { back.focus(); } catch (e) { /* gone */ } }
      resolve(v);
    };
    if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", "");
    // The text to edit, all selected; otherwise the button that answers.
    if (input != null) { box.focus(); try { box.select(); } catch (e) { /* no selection */ } } else okBtn.focus();
  });
}

// true if confirmed.
async function appConfirm(opts) { return (await askDialog(opts)) !== null; }
// The text typed (trimmed), or null when cancelled or left empty.
async function appPrompt(opts) {
  const v = await askDialog({ ok: "Save", ...opts, input: opts.value ?? "" });
  return v === null || !String(v).trim() ? null : String(v).trim();
}

$("#app-dialog-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (appDialog.done) appDialog.done($("#app-dialog-field").hidden ? true : $("#app-dialog-input").value);
});
$("#app-dialog-cancel").addEventListener("click", () => { if (appDialog.done) appDialog.done(null); });
// Esc (the dialog's own cancel), and a click on the backdrop around it.
$("#app-dialog").addEventListener("cancel", (e) => { e.preventDefault(); if (appDialog.done) appDialog.done(null); });
$("#app-dialog").addEventListener("click", (e) => { if (e.target === $("#app-dialog") && appDialog.done) appDialog.done(null); });
// Keys typed in it are its own: not the reader's, the map's or the shortcuts'.
$("#app-dialog").addEventListener("keydown", (e) => e.stopPropagation());

// ---- Visualization (Experiments) ---------------------------------------------
// vision/index.html is its own page; it runs in a frame in #view-visualization so the
// menu stays beside it. The frame is loaded on the first visit and kept, so
// switching views keeps its open folders and position. Its workspace follows
// the route (#/visualization/browse | compare | videos), and a switch made inside it
// comes back as a message so the menu and the address follow.
const VISION_MODES = ["browse", "compare", "videos"];
const VISION_TITLES = { browse: "Visualization: browse", compare: "Visualization: compare", videos: "Visualization: videos" };
const visionView = { mode: "browse", ready: false, pending: null };

// Ask Visualization to open experiments' outputs (#74), once it says it's ready.
function sendVision() {
  const frame = $("#vision-frame");
  if (!visionView.pending || !visionView.ready || !frame.contentWindow) return;
  try { frame.contentWindow.postMessage({ monalOpen: visionView.pending }, location.origin); } catch (e) { return; }
  visionView.pending = null;
}

// The outputs of one experiment (Browse), or of several side by side (Compare).
function openOutputs(ids, compare) {
  location.hash = `#/visualization/${compare ? "compare" : "browse"}?experiments=${ids.map(encodeURIComponent).join(",")}`
    + (compare ? "&compare=1" : "");
}

function openVision(params) {
  const frame = $("#vision-frame");
  const ids = ((params && params.get("experiments")) || "").split(",").filter(Boolean);
  if (ids.length) {
    visionView.pending = { experiments: ids, compare: params.get("compare") === "1" };
    // Asked once: a reload or Back doesn't open them again over what's there.
    try { history.replaceState(null, "", "#/visualization/" + visionView.mode); } catch (e) { /* no history */ }
  }
  if (!frame.getAttribute("src")) frame.setAttribute("src", "vision/#" + visionView.mode);
  else {
    try {
      const w = frame.contentWindow;
      // replace(): a fragment change, without an entry in the history.
      if (w.location.hash !== "#" + visionView.mode) w.location.replace(new URL("#" + visionView.mode, w.location.href).href);
    } catch (e) { /* not loaded yet: the src carries the workspace */ }
  }
  try { frame.focus(); } catch (e) { /* no focus without a window */ }
  sendVision();
}

// Leaving Visualization stops a playing video (the frame stays loaded, out of view).
function pauseVision() {
  try {
    const doc = $("#vision-frame").contentDocument;
    if (doc) doc.querySelectorAll("video").forEach((v) => v.pause());
  } catch (e) { /* not loaded */ }
}

window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !e.data || e.source !== $("#vision-frame").contentWindow) return;
  if (e.data.monalVisionReady) { visionView.ready = true; sendVision(); return; }
  const mode = e.data.monalVision;
  if (!VISION_MODES.includes(mode)) return;
  visionView.mode = mode;
  if (currentView !== "visualization") return;
  if (location.hash !== "#/visualization/" + mode) {
    try { history.replaceState(null, "", "#/visualization/" + mode); } catch (err) { /* no history */ }
  }
  showView("visualization");
});

// A link to the route we're already on doesn't fire hashchange; re-run it so
// e.g. "Open at p.5" still jumps when that paper is already open.
document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest('a[href^="#/"]');
  if (a && a.getAttribute("href") === location.hash) { e.preventDefault(); route(); }
});

// ---- Shared highlight card ---------------------------------------------------

// Link to a highlight: the page to jump to, plus its id so the passage is
// flashed on arrival (see flashHighlight).
function paperHref(h) {
  const qs = new URLSearchParams();
  if (h.page) qs.set("page", String(h.page));
  if (h.id) qs.set("hl", h.id);
  const q = qs.toString();
  return `#/paper/${encodeURIComponent(h.paper_id)}${q ? "?" + q : ""}`;
}

function highlightCard(h, { showPaper = true, compact = false, match = null, selectable = false } = {}) {
  // A margin note, like the reader's: the page leads, a rule in the highlight's
  // colour (--hl-c), the paper's words in the paper serif. Its buttons are
  // always there (#177), muted until the card is hovered or focused.
  const card = el("article", "hlc" + (compact ? " compact" : ""));
  card.style.setProperty("--hl-c", hlSolid(h.color));
  card.append(el("span", "hlc-page", h.page ? `p. ${h.page}` : "p. ?"));
  if (selectable) {
    // Pick hits to copy as cited quotes. Keyed by hlKey so a selection survives
    // re-renders (filtering, grouping) without holding on to DOM nodes.
    const key = hlKey(h);
    const pick = el("input", "hlc-pick");
    pick.type = "checkbox";
    pick.checked = hlsView.selected.has(key);
    pick.setAttribute("aria-label", "Select this highlight for copying");
    pick.addEventListener("click", (ev) => ev.stopPropagation());
    pick.addEventListener("change", () => {
      if (pick.checked) hlsView.selected.add(key); else hlsView.selected.delete(key);
      card.classList.toggle("picked", pick.checked);
      updateSelectionBar();
    });
    if (pick.checked) card.classList.add("picked");
    card.classList.add("selectable");
    card.append(pick);
  }
  const ink = isInkMark(h);
  if (ink) card.classList.add("ink");
  let text;
  if (h.latex) {
    // An equation shows as itself, rendered as on the reader's card, not as
    // its text layer (Home's Recent showed "F1 = 2 TP + FP + FN ,"); its
    // LaTeX is one tooltip away.
    text = el("div", "hlc-text hlc-eq");
    renderTex(text, h.latex, null);
    text.setAttribute("title", h.latex);
  } else text = el("p", "hlc-text clamped", (ink ? "✎ " : "") + hlShownText(h));
  card.append(text);
  if (ink && !compact) card.append(inkPreview(h, h.paper_id));
  if (!compact && h.note && h.text) card.append(el("p", "hlc-note", h.note));
  const meta = el("div", "hlc-meta");
  if (showPaper) {
    const p = lib.byId.get(h.paper_id);
    meta.append(el("span", "hlc-paper", (p && p.title) || h.title || h.paper_id));
  }
  if (ink) meta.append(el("span", null, `ink · ${inkVerb(h)}`));
  for (const t of h.tags || []) {
    // Clickable: jump straight to "only highlights tagged X".
    const chip = el("button", "tag", t);
    chip.type = "button";
    chip.title = `Show only highlights tagged “${t}”`;
    chip.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      hlsView.tag = t;
      location.hash = "#/highlights";
      syncHlsHash();
      renderHighlightsView();
    });
    meta.append(chip);
  }
  if (match) {
    const m = el("span", "score", match.label);
    m.dataset.strength = match.strength;
    m.setAttribute("title", match.tip);
    meta.append(m);
  }
  if (!compact) {
    const actions = el("span", "hlc-actions");
    const copy = el("button", null, "Copy as quote");
    copy.type = "button";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(quoteFor(h));
        copy.textContent = "Copied ✓";
        setTimeout(() => { copy.textContent = "Copy as quote"; }, 1200);
      } catch (e) { setStatus("clipboard blocked", "error"); }
    });
    const cite = el("button", null, "Copy as citation");
    cite.type = "button";
    cite.title = "LaTeX: the quote plus \\cite{" + h.paper_id + "}";
    cite.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        await navigator.clipboard.writeText(latexCitation(h));
        cite.textContent = "Copied ✓";
        setTimeout(() => { cite.textContent = "Copy as citation"; }, 1200);
      } catch (e) { setStatus("clipboard blocked", "error"); }
    });
    const toNb = el("button", null, "To notes");
    toNb.type = "button";
    toNb.title = "Add it to the note in use, as a quote that links back here";
    toNb.addEventListener("click", (ev) => { ev.stopPropagation(); highlightToNotes(h); });
    const open = el("a", "open", "Open");
    open.href = paperHref(h);
    open.setAttribute("aria-label", h.page ? `Open at page ${h.page}` : "Open in the reader");
    // Edit notes/tags without leaving the library-wide view.
    const note = el("button", null, h.note || (h.tags || []).length ? "Note ✎" : "+ Note");
    note.type = "button";
    note.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleHighlightEditor(card, h, h.paper_id, () => {
        // The card's own object is updated in place by the editor, so the view
        // is already correct; just drop the vocabulary cache so a brand-new
        // tag shows up as a suggestion next time.
        loadTagVocab();
      });
    });
    actions.append(open, copy, cite, toNb, note, deleteButton(h));
    meta.append(actions);
    card.append(meta);
  } else {
    card.append(meta);
    const link = el("a", "stretched");
    link.href = paperHref(h);
    link.setAttribute("aria-label", `Open ${hlShownText(h).slice(0, 60)} at page ${h.page || "?"}`);
    card.append(link);
  }
  return card;
}

// Delete, from the library-wide list. Two steps, as in the reader: the first
// click arms it ("Delete?", or "Delete with its note?"), the second deletes; it
// disarms itself after 4 s. Focus moves to the next card, so a keyboard user
// can go on working down the list.
function deleteButton(h) {
  const del = el("button", "del", "Delete");
  del.type = "button";
  const idle = () => {
    del.classList.remove("confirm");
    del.textContent = "Delete";
    del.title = "Delete this highlight";
  };
  idle();
  let disarm = null;
  del.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    if (!del.classList.contains("confirm")) {
      del.classList.add("confirm");
      del.textContent = h.note ? "Delete with its note?" : "Delete?";
      del.title = "Click again to delete this highlight";
      disarm = setTimeout(idle, 4000);
      return;
    }
    clearTimeout(disarm);
    del.disabled = true;
    await deleteListedHighlight(h, del.closest(".hlc"));
  });
  return del;
}

async function deleteListedHighlight(h, card) {
  const cards = [...document.querySelectorAll("#hls-list .hlc")];
  const at = cards.indexOf(card);
  let out;
  try {
    out = await api(`/api/papers/${encodeURIComponent(h.paper_id)}/highlights/${encodeURIComponent(h.id)}`,
      { method: "DELETE" });
  } catch (e) {
    setStatus("could not delete the highlight: " + e.message, "error");
    const del = card && card.querySelector(".del");
    if (del) del.disabled = false;
    return;
  }
  const key = hlKey(h);
  hlsView.selected.delete(key);
  if (hlsView.results) hlsView.results = hlsView.results.filter((x) => hlKey(x) !== key);
  // The reader keeps its open paper while you are away: bring it up to date
  // (it refreshes the library too), or just the library.
  if (state.paperId === h.paper_id && state.paper) await refreshCurrentPaperMeta();
  else await refreshLibrary(); // counts, and the list itself (lib.highlights refetched)
  showUndo("Highlight moved to the trash.", out.entry, h.paper_id);
  // refreshLibrary starts the re-render without waiting for it; wait for the
  // new list, or focus would land on a card that is about to be replaced.
  if (currentView === "highlights") await renderHighlightsView();
  const next = [...document.querySelectorAll("#hls-list .hlc")][Math.max(0, at)];
  const focus = next && next.querySelector("a.open");
  if (focus) focus.focus();
}

// LaTeX special characters. Mirrors storage/bibtex.py's table — a quote
// containing "50% of the _data_" would otherwise break the document it is
// pasted into. Backslash goes first or it doubles the ones added below.
const TEX_ESCAPES = [
  ["\\", "\\textbackslash{}"],
  ["&", "\\&"], ["%", "\\%"], ["$", "\\$"], ["#", "\\#"],
  ["_", "\\_"], ["{", "\\{"], ["}", "\\}"],
  ["~", "\\textasciitilde{}"], ["^", "\\textasciicircum{}"],
];

function texEscape(text) {
  let out = String(text || "");
  for (const [ch, rep] of TEX_ESCAPES) out = out.split(ch).join(rep);
  return out;
}

// A LaTeX-ready citation for one highlight: the passage in LaTeX quotes
// followed by \cite{key}. paper_id is the citation key (#59), the same key the
// .bib export emits, so this pastes straight into a document that includes it.
function latexCitation(h) {
  const page = h.page ? `[p.~${h.page}]` : "";
  // An equation goes in as maths, not escaped as text.
  if (h.latex) return `\\(${h.latex.trim()}\\) \\cite${page}{${h.paper_id}}`;
  const body = texEscape(hlQuoteText(h).replace(/\n/g, " "));
  return `\`\`${body}'' \\cite${page}{${h.paper_id}}`;
}

function quoteFor(h) {
  const p = lib.byId.get(h.paper_id) || {};
  const src = [byline(p), p.title || h.title, h.page ? "p. " + h.page : ""].filter(Boolean).join(", ");
  return `> ${hlQuoteText(h)}\n> — ${src}\n`;
}

// ---- Literature matrix (#60) -------------------------------------------------

const mxView = { data: null, error: "", chart: null };

async function loadMatrix() {
  mxView.data = await api("/api/matrix");
  return mxView.data;
}

function putColumns(columns) {
  return api("/api/matrix/columns", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ columns }),
  });
}

function putCell(paperId, columnId, value) {
  return api(
    `/api/matrix/cells/${encodeURIComponent(paperId)}/${encodeURIComponent(columnId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value }),
    },
  );
}

// Re-render from a server response (every write returns the rebuilt matrix, so
// the table can never drift from what is on disk).
function applyMatrix(data) {
  mxView.data = data;
  renderMatrixView();
}

async function renderMatrixView() {
  const wrap = $("#mx-wrap");
  if (!mxView.data) {
    try {
      await loadMatrix();
    } catch (e) {
      wrap.innerHTML = "";
      wrap.append(el("p", "muted", featureError(e, "The synthesis table")));
      return;
    }
  }
  if (currentView !== "matrix") return;
  const { columns, rows } = mxView.data;

  // Tag suggestions for binding a column, shared with the highlight picker.
  const dl = $("#mx-taglist");
  if (dl) {
    dl.innerHTML = "";
    for (const t of tagSuggestions()) dl.append(el("option", null, t));
  }

  document.querySelectorAll("[data-export]").forEach((b) => {
    b.disabled = !columns.length;
    b.title = columns.length ? "" : "Add a column first";
  });
  $("#mx-count").textContent = columns.length
    ? `${rows.length} paper${rows.length === 1 ? "" : "s"} × ${columns.length} column${columns.length === 1 ? "" : "s"}`
    : "";
  const navCount = $("#nav-matrix");
  if (navCount) navCount.textContent = columns.length ? String(columns.length) : "";

  wrap.innerHTML = "";
  if (!columns.length) {
    wrap.append(el("p", "muted",
      "No columns yet. Add one above — bind it to a tag like “dataset” to fill it from your highlights."));
    return;
  }
  if (!rows.length) {
    wrap.append(el("p", "muted", "No papers in the library yet."));
    return;
  }

  const table = el("table", "mx");
  const thead = el("thead");
  const hrow = el("tr");
  hrow.append(el("th", "mx-paper-h", "Paper"));
  columns.forEach((col, i) => {
    const th = el("th");
    const title = el("div", "mx-col-name", col.name);
    th.append(title);
    th.append(matrixBinding(col, i, columns, rows));
    const tools = el("div", "mx-col-tools");
    const mk = (label, aria, fn, disabled) => {
      const b = el("button", "mx-tool", label);
      b.type = "button";
      b.setAttribute("aria-label", `${aria} ${col.name}`);
      b.disabled = !!disabled;
      b.addEventListener("click", fn);
      return b;
    };
    const move = async (delta) => {
      const next = [...columns];
      const [moved] = next.splice(i, 1);
      next.splice(i + delta, 0, moved);
      applyMatrix(await putColumns(next));
    };
    const chartable = chartValues(rows, col, parseNumber).points.length >= 2
      || chartValues(rows, col, parseEstimate).points.length >= 1;
    const chartBtn = mk("Chart", "Chart", () => openMatrixChart(col), !chartable);
    chartBtn.title = chartable ? `Chart ${col.name}` : "Needs numbers (or estimates with a CI) in at least two papers";
    tools.append(
      chartBtn,
      mk("←", "Move left", () => move(-1), i === 0),
      mk("→", "Move right", () => move(1), i === columns.length - 1),
      mk("✎", "Rename", async () => {
        const name = await appPrompt({ title: "Rename the column", label: "Name", value: col.name, ok: "Rename" });
        if (name == null) return;
        const next = columns.map((c, j) => (j === i ? { ...c, name } : c));
        applyMatrix(await putColumns(next));
      }),
      mk("×", "Remove", async () => {
        if (!await appConfirm({ title: `Remove the column “${col.name}”?`, message: "The values typed in it are lost.",
          ok: "Remove column", danger: true })) return;
        applyMatrix(await putColumns(columns.filter((_, j) => j !== i)));
      }),
    );
    th.append(tools);
    hrow.append(th);
  });
  thead.append(hrow);
  table.append(thead);

  const tbody = el("tbody");
  for (const row of rows) {
    const tr = el("tr");
    const th = el("th", "mx-paper");
    const link = el("a", null, row.title || row.paper_id);
    link.href = `#/paper/${encodeURIComponent(row.paper_id)}`;
    th.append(link);
    const by = byline(row); // already "Ying et al. · 2018"
    if (by) th.append(el("div", "muted", by));
    tr.append(th);
    for (const col of columns) tr.append(matrixCell(row, col));
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  renderMatrixChart();
}

// Which tag fills a column, and how much of the table it fills: a column
// bound to a tag nobody has used looks broken unless it says so.
async function bindColumn(columns, i, tag) {
  const next = columns.map((c, j) => (j === i ? { ...c, tag: tag || null } : c));
  applyMatrix(await putColumns(next));
}

function matrixBinding(col, i, columns, rows) {
  const box = el("div", "mx-bind");
  const sel = el("select", "mx-bind-select");
  sel.setAttribute("aria-label", `Tag that fills ${col.name}`);
  const counts = new Map((tagVocab.used || []).map((u) => [u.tag, u.count]));
  const opt = (value, label) => {
    const o = el("option", null, label);
    o.value = value;
    sel.append(o);
  };
  opt("", "Typed by hand");
  const tags = tagSuggestions();
  if (col.tag && !tags.includes(col.tag)) tags.unshift(col.tag);
  for (const t of tags) {
    const n = counts.get(t);
    opt(t, n ? `From tag “${t}” (${n})` : `From tag “${t}”`);
  }
  sel.value = col.tag || "";
  sel.addEventListener("change", () => bindColumn(columns, i, sel.value));
  box.append(sel);
  if (col.tag) {
    const found = rows.filter((r) => (r.cells[col.id]?.highlights || []).length).length;
    box.append(found
      ? el("div", "mx-col-tag", `Found in ${found} of ${rows.length} paper${rows.length === 1 ? "" : "s"}`)
      : el("div", "mx-col-tag mx-col-empty",
        `No highlight is tagged “${col.tag}” yet. Tag one in the reader, or pick another tag.`));
  }
  return box;
}

// "tag:method" typed into a cell is a binding, not a value (the old
// placeholder read that way). Offer to bind the column instead.
const TAG_TYPED = /^\s*tag:\s*([\w-]+)\s*$/i;

function tagOffer(row, col, tag) {
  const box = el("div", "mx-offer");
  box.append(el("span", null, `“tag:${tag}” looks like a tag, not a value.`));
  const bind = el("button", "mx-tool", `Fill the column from “${tag}”`);
  bind.type = "button";
  bind.addEventListener("click", async () => {
    const cols = mxView.data.columns;
    const i = cols.findIndex((c) => c.id === col.id);
    // Clear the typed text first, so the tag can show through.
    await putCell(row.paper_id, col.id, "");
    await bindColumn(cols, i, tag.toLowerCase());
  });
  box.append(bind);
  return box;
}

// One cell: an editable value, plus provenance when it came from a tag.
function matrixCell(row, col) {
  const cell = row.cells[col.id] || { value: "", source: "", derived: "", highlights: [] };
  const td = el("td", "mx-cell" + (cell.source ? " mx-" + cell.source : ""));

  const input = el("textarea", "mx-input");
  input.rows = 2;
  input.value = cell.value || "";
  input.setAttribute("aria-label", `${col.name} for ${row.title || row.paper_id}`);
  input.placeholder = col.tag ? "Nothing tagged here. Type to fill in" : "Type a value";
  let timer = null;
  const commit = async () => {
    if (input.value === (cell.value || "")) return;
    try {
      applyMatrix(await putCell(row.paper_id, col.id, input.value));
    } catch (e) {
      setStatus("could not save cell: " + e.message, "error");
    }
  };
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(commit, 700); });
  input.addEventListener("blur", () => { clearTimeout(timer); commit(); });
  input.addEventListener("keydown", (e) => e.stopPropagation());
  td.append(input);
  const typedTag = (cell.value || "").match(TAG_TYPED);
  if (typedTag && typedTag[1].toLowerCase() !== (col.tag || "")) td.append(tagOffer(row, col, typedTag[1]));

  // Where the value came from, and a way back to the highlight behind it.
  if (cell.highlights && cell.highlights.length) {
    const src = el("div", "mx-src");
    for (const h of cell.highlights) {
      const a = el("a", null, h.page ? `p.${h.page}` : "source");
      a.href = paperHref({ paper_id: row.paper_id, page: h.page, id: h.id });
      a.title = h.text || "";
      src.append(a);
    }
    if (cell.source === "manual") {
      // Make the override explicit rather than silently hiding the highlights.
      src.append(el("span", "muted", "overridden"));
      const undo = el("button", "mx-tool", "use tag");
      undo.type = "button";
      undo.title = `Clear the typed value and go back to: ${cell.derived}`;
      undo.addEventListener("click", async () => {
        applyMatrix(await putCell(row.paper_id, col.id, ""));
      });
      src.append(undo);
    }
    td.append(src);
  }
  return td;
}

function exportMatrix(fmt) {
  const d = mxView.data;
  if (!d || !d.columns.length) { setStatus("Add a column first: the table has nothing to export yet.", "error"); return; }
  // A plain navigation: the endpoint sets Content-Disposition.
  window.location.href = `/api/matrix/export?format=${encodeURIComponent(fmt)}`;
  setStatus(`Downloading the synthesis table as ${{ csv: "CSV", md: "Markdown", tex: "LaTeX" }[fmt] || fmt}: ${plural(d.rows.length, "paper")} × ${plural(d.columns.length, "column")}.`);
}

// ---- Matrix charts (#107) --------------------------------------------------------

// A numeric column read as a chart, to judge effect sizes, accuracies or
// sample sizes at a glance: a bar or dot plot per paper, a scatter of two
// columns, or a forest plot of estimates with their CIs and an optional pooled
// estimate (inverse-variance fixed effect, or DerSimonian–Laird random
// effects), labelled as exploratory. The chart is plain SVG text with every
// label escaped, shown through an <img> so no cell ever becomes markup; the
// same text is the SVG download, and the PNG is it drawn on a canvas.

// Okabe–Ito: distinguishable with every common colour-vision deficiency.
const CHART_COLORS = { main: "#0072b2", accent: "#d55e00", pooled: "#000000", ink: "#222222",
  muted: "#6b6b6b", grid: "#e4e4e4", bg: "#ffffff" };
// The interface font first; a chart shown through an <img> can't load the
// bundled fonts, so it falls back to the next one installed.
const CHART_FONT = "'IBM Plex Sans', 'Helvetica Neue', Arial, sans-serif";
const NUM = String.raw`[-+\u2212]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?`;

const toNum = (s) => Number(String(s).replace(/\u2212/g, "-").replace(/,(?=\d{3}\b)/g, "").replace(/,/g, "."));

// "0.82", "82%", "n = 1,204", "−0.3": one number, nothing else (so a cell
// like "ResNet-50" or "ImageNet; CIFAR" isn't read as a number).
const DIGITIZED = /^\s*[≈~]\s*/; // "≈0.82": read off a figure (#101), an estimate

function parseNumber(text) {
  const m = String(text || "").replace(DIGITIZED, "").trim().match(new RegExp(`^(?:[a-zA-Z]\\w{0,3}\\s*=\\s*)?(${NUM})\\s*(%?)$`, "i"));
  if (!m) return null;
  const v = toNum(m[1]);
  return Number.isFinite(v) ? v : null;
}

// An estimate with its CI, as papers write it: "0.45 [0.30, 0.60]",
// "0.45 (0.30–0.60)", "0.45 (95% CI 0.30 to 0.60)", "OR 1.8, 95% CI: 1.2-2.7",
// or an estimate with a standard error, "0.45 ± 0.07" (CI = ± 1.96 SE).
function parseEstimate(text) {
  const s = String(text || "").replace(DIGITIZED, "").replace(/\u2212/g, "-").replace(/\b9[05]\s*%\s*(?:CI|confidence interval)\s*:?/ig, " ")
    .replace(/\bCI\s*:?/ig, " ").replace(/^\s*[A-Za-z]{1,6}\s*[=:]?\s*(?=[-+.\d])/, "");
  const n = `(${NUM})`;
  // The estimate must end before a space or a bracket, comma or semicolon:
  // without that, "2019-2020" split its first number into "201" and "9".
  let m = s.match(new RegExp(`^\\s*${n}(?=[\\s\\[(,;])\\s*[\\[(,;]?\\s*${n}\\s*(?:,|;|to|–|—|-(?=\\s*[-+.\\d]))\\s*${n}\\s*[\\])]?\\s*$`, "i"));
  if (m) {
    const [est, a, b] = [m[1], m[2], m[3]].map(toNum);
    const lo = Math.min(a, b), hi = Math.max(a, b);
    if ([est, lo, hi].every(Number.isFinite) && lo <= est && est <= hi && hi > lo) return { est, lo, hi, se: null };
    return null;
  }
  m = s.match(new RegExp(`^\\s*${n}\\s*(?:±|\\+/-|\\+-)\\s*${n}\\s*$`));
  if (m) {
    const est = toNum(m[1]), se = toNum(m[2]);
    if (Number.isFinite(est) && se > 0) return { est, lo: est - 1.96 * se, hi: est + 1.96 * se, se };
  }
  return null;
}

// A title cut to fit a chart's axis: at a word, with an ellipsis.
function shortTitle(t, max = 28) {
  t = String(t).replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  // A cut that ends a word ("… Scientific| Papers") keeps that word.
  const word = t[max - 1] === " " ? cut.length : cut.lastIndexOf(" ");
  return (word > max / 2 ? cut.slice(0, word) : cut).replace(/[\s,;:.\-–—]+$/, "") + "…";
}

// "Vaswani 2017": short enough for a chart's axis.
function chartLabel(row) {
  const a = row.authors || [];
  const who = a.length ? a[0].split(/\s+/).pop() + (a.length > 1 ? " et al." : "") : shortTitle(row.title || row.paper_id);
  return who + (row.year ? ` ${row.year}` : "");
}

// One column's cells as numbers (or estimates), and the papers left out.
function chartValues(rows, col, parse) {
  const points = [], left = [];
  for (const row of rows) {
    const raw = ((row.cells[col.id] || {}).value || "").trim();
    const v = raw ? parse(raw) : null;
    if (v == null) left.push({ label: chartLabel(row), empty: !raw });
    else points.push({ label: chartLabel(row), paper_id: row.paper_id, title: row.title || "", value: v, raw,
      estimate: DIGITIZED.test(raw) });
  }
  return { points, left };
}

// Inverse-variance pooling. Ratios (OR, RR, HR) are pooled on the log scale.
// Returns the estimate and CI on the original scale, Q, I² and τ².
function poolEstimates(items, { model = "random", log = false } = {}) {
  const tr = log ? Math.log : (x) => x;
  const k = items.length;
  if (k < 2) return null;
  const ys = [], vs = [];
  for (const it of items) {
    if (log && !(it.est > 0 && it.lo > 0 && it.hi > 0)) return null;
    const y = tr(it.est);
    const se = it.se != null && !log ? it.se : (tr(it.hi) - tr(it.lo)) / (2 * 1.959964);
    if (!(se > 0)) return null;
    ys.push(y); vs.push(se * se);
  }
  const w = vs.map((v) => 1 / v);
  const sw = w.reduce((a, b) => a + b, 0);
  const fixed = w.reduce((a, wi, i) => a + wi * ys[i], 0) / sw;
  const Q = w.reduce((a, wi, i) => a + wi * (ys[i] - fixed) ** 2, 0);
  const df = k - 1;
  const I2 = Q > df ? (Q - df) / Q : 0;
  const c = sw - w.reduce((a, wi) => a + wi * wi, 0) / sw;
  const tau2 = model === "random" ? Math.max(0, (Q - df) / c) : 0;
  const ws = vs.map((v) => 1 / (v + tau2));
  const sws = ws.reduce((a, b) => a + b, 0);
  const est = ws.reduce((a, wi, i) => a + wi * ys[i], 0) / sws;
  const se = Math.sqrt(1 / sws);
  const back = log ? Math.exp : (x) => x;
  return { model, k, est: back(est), lo: back(est - 1.959964 * se), hi: back(est + 1.959964 * se),
    Q, I2, tau2, weights: ws.map((x) => x / sws) };
}

const fmtNum = (v) => {
  if (!Number.isFinite(v)) return "";
  const a = Math.abs(v);
  const s = a !== 0 && (a < 0.001 || a >= 1e6) ? v.toExponential(2) : String(Number(v.toPrecision(3)));
  return s.replace("-", "\u2212");
};
const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const approxWidth = (s, size = 12) => String(s).length * size * 0.56;

// Tick values for an axis from lo to hi: 1, 2 or 5 times a power of ten.
function niceTicks(lo, hi, n = 5) {
  if (!(hi > lo)) { hi = lo + 1; lo -= 1; }
  const raw = (hi - lo) / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) || p * 10;
  const out = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + step * 1e-9; t += step) out.push(Number(t.toPrecision(12)));
  return out;
}

function logTicks(lo, hi) {
  const out = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
    for (const m of [1, 2, 5]) {
      const t = m * 10 ** e;
      if (t >= lo * 0.999 && t <= hi * 1.001) out.push(Number(t.toPrecision(6)));
    }
  }
  if (out.length >= 4) return out;
  // A narrow range (0.8 to 3.3, say): evenly spaced values read better.
  const lin = niceTicks(lo, hi).filter((t) => t > 0);
  return lin.length >= 2 ? lin : [lo, hi].map((v) => Number(v.toPrecision(2)));
}

// Under a chart with digitized values: what the hollow or faded marks are.
const estimateNote = (points, x, y) => (points.some((p) => p.estimate)
  ? `<text x="${x}" y="${y}" font-size="11" fill="${CHART_COLORS.muted}">${xmlEsc("Hollow or faded marks (≈): digitized estimates read off a figure, not the authors' data.")}</text>` : "");

function svgDoc(w, h, body, title) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" `
    + `font-family="${xmlEsc(CHART_FONT)}" font-size="12" role="img" aria-label="${xmlEsc(title)}">`
    + `<title>${xmlEsc(title)}</title><rect width="${w}" height="${h}" fill="${CHART_COLORS.bg}"/>${body}</svg>`;
}
const f1 = (v) => Math.round(v * 10) / 10;
const txt = (x, y, s, attrs = "") => `<text x="${f1(x)}" y="${f1(y)}"`
  + `${/\bfill=/.test(attrs) ? "" : ` fill="${CHART_COLORS.ink}"`} ${attrs}>${xmlEsc(s)}</text>`;
const line = (x1, y1, x2, y2, color, w = 1, extra = "") =>
  `<line x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}" stroke="${color}" stroke-width="${w}" ${extra}/>`;

// Bars or dots, one row per paper.
function barChartSVG(points, { title, kind = "bar", unit = "" }) {
  const rowH = 24, top = 44, labelW = Math.min(240, Math.max(...points.map((p) => approxWidth(p.label)), 40) + 16);
  const est = points.some((p) => p.estimate);
  const W = 720, plotL = labelW, plotR = W - 70, H = top + points.length * rowH + 40 + (est ? 18 : 0);
  const vals = points.map((p) => p.value);
  const lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  const ticks = niceTicks(lo, hi);
  const t0 = Math.min(ticks[0], lo), t1 = Math.max(ticks[ticks.length - 1], hi);
  const X = (v) => plotL + ((v - t0) / (t1 - t0 || 1)) * (plotR - plotL);
  let b = txt(16, 24, title, `font-size="14" font-weight="600"`);
  for (const t of ticks) {
    b += line(X(t), top - 6, X(t), H - 34 - (est ? 18 : 0), CHART_COLORS.grid);
    b += txt(X(t), H - 18 - (est ? 18 : 0), fmtNum(t) + unit, `text-anchor="middle" fill="${CHART_COLORS.muted}"`);
  }
  b += line(X(0), top - 6, X(0), H - 34 - (est ? 18 : 0), CHART_COLORS.muted);
  points.forEach((p, i) => {
    const y = top + i * rowH + rowH / 2;
    b += txt(plotL - 10, y + 4, p.label, `text-anchor="end"`);
    if (kind === "dot") {
      b += line(plotL, y, plotR, y, CHART_COLORS.grid, 1, `stroke-dasharray="2 3"`);
      b += p.estimate
        ? `<circle cx="${f1(X(p.value))}" cy="${f1(y)}" r="5" fill="${CHART_COLORS.bg}" stroke="${CHART_COLORS.main}" stroke-width="2"/>`
        : `<circle cx="${f1(X(p.value))}" cy="${f1(y)}" r="5" fill="${CHART_COLORS.main}"/>`;
    } else {
      const x0 = X(Math.min(0, p.value)), x1 = X(Math.max(0, p.value));
      b += `<rect x="${f1(x0)}" y="${f1(y - 8)}" width="${f1(Math.max(x1 - x0, 1))}" height="16" fill="${CHART_COLORS.main}"`
        + (p.estimate ? ` fill-opacity="0.35" stroke="${CHART_COLORS.main}" stroke-dasharray="3 2"` : "") + "/>";
    }
    b += txt(X(p.value) + (p.value < 0 ? -6 : 6), y + 4, (p.estimate ? "≈" : "") + fmtNum(p.value) + unit,
      `text-anchor="${p.value < 0 ? "end" : "start"}" fill="${CHART_COLORS.muted}"`);
  });
  b += estimateNote(points, 16, H - 10);
  return svgDoc(W, H, b, title);
}

// Two columns against each other, a point per paper that has both.
function scatterSVG(points, { title, xName, yName }) {
  const est = points.some((p) => p.estimate);
  const W = 640, H = 440 + (est ? 18 : 0), L = 70, R = W - 24, T = 44, B = H - 56 - (est ? 18 : 0);
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const pad = (a, b) => (b - a || Math.abs(a) || 1) * 0.08;
  const [x0, x1] = [Math.min(...xs) - pad(Math.min(...xs), Math.max(...xs)), Math.max(...xs) + pad(Math.min(...xs), Math.max(...xs))];
  const [y0, y1] = [Math.min(...ys) - pad(Math.min(...ys), Math.max(...ys)), Math.max(...ys) + pad(Math.min(...ys), Math.max(...ys))];
  const X = (v) => L + ((v - x0) / (x1 - x0)) * (R - L), Y = (v) => B - ((v - y0) / (y1 - y0)) * (B - T);
  let b = txt(16, 24, title, `font-size="14" font-weight="600"`);
  for (const t of niceTicks(x0, x1)) {
    if (t < x0 || t > x1) continue;
    b += line(X(t), T, X(t), B, CHART_COLORS.grid) + txt(X(t), B + 18, fmtNum(t), `text-anchor="middle" fill="${CHART_COLORS.muted}"`);
  }
  for (const t of niceTicks(y0, y1)) {
    if (t < y0 || t > y1) continue;
    b += line(L, Y(t), R, Y(t), CHART_COLORS.grid) + txt(L - 8, Y(t) + 4, fmtNum(t), `text-anchor="end" fill="${CHART_COLORS.muted}"`);
  }
  b += line(L, B, R, B, CHART_COLORS.muted) + line(L, T, L, B, CHART_COLORS.muted);
  b += txt((L + R) / 2, B + 42, xName, `text-anchor="middle" font-weight="600"`);
  b += txt(18, (T + B) / 2, yName, `text-anchor="middle" font-weight="600" transform="rotate(-90 18 ${f1((T + B) / 2)})"`);
  const labelled = points.length <= 15;
  for (const p of points) {
    b += `<circle cx="${f1(X(p.x))}" cy="${f1(Y(p.y))}" r="5" `
      + (p.estimate ? `fill="${CHART_COLORS.bg}" stroke="${CHART_COLORS.main}" stroke-width="2"` : `fill="${CHART_COLORS.main}" fill-opacity="0.85"`)
      + `><title>${xmlEsc(`${p.label}: ${fmtNum(p.x)}, ${fmtNum(p.y)}`)}</title></circle>`;
    if (labelled) {
      const right = X(p.x) + 8 + approxWidth(p.label, 11) <= W - 4;
      b += txt(right ? X(p.x) + 8 : X(p.x) - 8, Y(p.y) + 4, (p.estimate ? "≈ " : "") + p.label,
        `font-size="11" fill="${CHART_COLORS.muted}"${right ? "" : ` text-anchor="end"`}`);
    }
  }
  b += estimateNote(points, 16, H - 8);
  return svgDoc(W, H, b, title);
}

// Estimates and CIs, a row per paper, with the pooled estimate as a diamond.
function forestSVG(points, { title, log = false, pooled = null }) {
  const rowH = 24, top = 62;
  const pooledName = pooled ? `${pooled.model === "random" ? "Random effects" : "Fixed effect"} (pooled)` : "";
  const labelW = Math.min(240, Math.max(...points.map((p) => approxWidth(p.label)),
    approxWidth(pooledName) * 1.08, 60) + 16);
  const textW = 150, W = 760, plotL = labelW, plotR = W - textW - 16;
  const n = points.length + (pooled ? 2 : 0);
  const estH = points.some((p) => p.estimate) ? 18 : 0;
  const H = top + n * rowH + (pooled ? 66 : 36) + estH;
  const all = points.flatMap((p) => [p.value.lo, p.value.hi]).concat(pooled ? [pooled.lo, pooled.hi] : []);
  const nul = log ? 1 : 0;
  let lo = Math.min(nul, ...all), hi = Math.max(nul, ...all);
  const tr = log ? Math.log : (x) => x;
  const ticks = log ? logTicks(lo, hi) : niceTicks(lo, hi);
  lo = Math.min(lo, ticks[0]); hi = Math.max(hi, ticks[ticks.length - 1]);
  const X = (v) => plotL + ((tr(v) - tr(lo)) / (tr(hi) - tr(lo) || 1)) * (plotR - plotL);
  const bottom = top + n * rowH;
  let b = txt(16, 24, title, `font-size="14" font-weight="600"`);
  b += txt(plotR + 16, top - 14, "Estimate [95% CI]", `font-weight="600"`);
  for (const t of ticks) {
    b += line(X(t), top - 6, X(t), bottom, CHART_COLORS.grid);
    b += txt(X(t), bottom + 18, fmtNum(t), `text-anchor="middle" fill="${CHART_COLORS.muted}"`);
  }
  b += line(X(nul), top - 6, X(nul), bottom, CHART_COLORS.muted, 1, `stroke-dasharray="4 3"`);
  const wmax = pooled ? Math.max(...pooled.weights) : 1;
  points.forEach((p, i) => {
    const y = top + i * rowH + rowH / 2, v = p.value;
    b += txt(plotL - 10, y + 4, p.label, `text-anchor="end"`);
    b += line(X(v.lo), y, X(v.hi), y, CHART_COLORS.ink, 1.4);
    const s = pooled ? 5 + 6 * Math.sqrt(pooled.weights[i] / wmax) : 8;
    b += `<rect x="${f1(X(v.est) - s / 2)}" y="${f1(y - s / 2)}" width="${f1(s)}" height="${f1(s)}" `
      + (p.estimate ? `fill="${CHART_COLORS.bg}" stroke="${CHART_COLORS.main}" stroke-width="2"/>` : `fill="${CHART_COLORS.main}"/>`);
    b += txt(plotR + 16, y + 4, `${p.estimate ? "≈" : ""}${fmtNum(v.est)} [${fmtNum(v.lo)}, ${fmtNum(v.hi)}]`);
  });
  if (pooled) {
    const y = top + (points.length + 1) * rowH + rowH / 2;
    b += line(plotL - 4, y - rowH, plotR, y - rowH, CHART_COLORS.grid);
    b += txt(plotL - 10, y + 4, pooledName, `text-anchor="end" font-weight="600"`);
    b += `<polygon points="${[[X(pooled.lo), y], [X(pooled.est), y - 7], [X(pooled.hi), y], [X(pooled.est), y + 7]]
      .map(([px, py]) => `${f1(px)},${f1(py)}`).join(" ")}" fill="${CHART_COLORS.accent}"/>`;
    b += txt(plotR + 16, y + 4, `${fmtNum(pooled.est)} [${fmtNum(pooled.lo)}, ${fmtNum(pooled.hi)}]`, `font-weight="600"`);
    const het = `k = ${pooled.k}, I² = ${Math.round(pooled.I2 * 100)}%`
      + (pooled.model === "random" ? `, τ² = ${fmtNum(pooled.tau2)}` : "") + (log ? ", pooled on the log scale" : "");
    const how = pooled.model === "random" ? "DerSimonian–Laird random effects" : "Inverse-variance fixed effect";
    b += txt(16, H - 28 - estH, `Exploratory: ${how} pooling of the values in this table, not a systematic review.`,
      `font-size="11" fill="${CHART_COLORS.muted}"`);
    b += txt(16, H - 12 - estH, `${het}.`, `font-size="11" fill="${CHART_COLORS.muted}"`);
  }
  b += estimateNote(points, 16, H - 8);
  return svgDoc(W, H, b, title);
}

// --- the chart panel above the table ---

function chartableColumns(rows, columns) {
  return columns.filter((c) => chartValues(rows, c, parseNumber).points.length >= 2
    || chartValues(rows, c, parseEstimate).points.length >= 2);
}

function openMatrixChart(col) {
  const { rows } = mxView.data;
  const est = chartValues(rows, col, parseEstimate).points.length;
  const num = chartValues(rows, col, parseNumber).points.length;
  mxView.chart = { col: col.id, kind: est >= 2 && est >= num ? "forest" : "bar", against: "",
    pooled: "none", log: /\b(OR|RR|HR|odds|risk ratio|hazard)\b/i.test(col.name) };
  renderMatrixChart();
  const panel = $("#mx-chart");
  if (panel.scrollIntoView) panel.scrollIntoView({ block: "nearest" });
}

function closeMatrixChart() {
  mxView.chart = null;
  renderMatrixChart();
}

// What to draw for the panel's settings: {svg, title, csv, note} or {note} alone.
function matrixChart(ch, rows, columns) {
  const col = columns.find((c) => c.id === ch.col);
  if (!col) return null;
  const leftNote = (left) => {
    if (!left.length) return "";
    const empty = left.filter((l) => l.empty).length, other = left.length - empty;
    const bits = [];
    if (empty) bits.push(`${empty} empty`);
    if (other) bits.push(`${other} not ${ch.kind === "forest" ? "an estimate with a CI" : "a number"} (${left.filter((l) => !l.empty).map((l) => l.label).slice(0, 4).join(", ")}${other > 4 ? ", …" : ""})`);
    return `Left out: ${bits.join("; ")}.`;
  };
  const csvRow = (cells) => cells.map((c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(",");
  if (ch.kind === "forest") {
    const { points, left } = chartValues(rows, col, parseEstimate);
    if (points.length < 1) return { note: `No cell in “${col.name}” reads as an estimate with a CI, such as 0.45 [0.30, 0.60] or 0.45 ± 0.07.` };
    const usable = ch.log ? points.filter((p) => p.value.lo > 0) : points;
    const pooled = ch.pooled !== "none" && usable.length >= 2
      ? poolEstimates(usable.map((p) => p.value), { model: ch.pooled, log: ch.log }) : null;
    const title = `${col.name}: estimates with 95% CIs`;
    let note = leftNote(left);
    if (ch.log && usable.length < points.length) note += ` ${points.length - usable.length} not above zero, so not on a log scale.`;
    if (ch.pooled !== "none" && !pooled) note += " Pooling needs at least two estimates with a CI.";
    return { title, svg: forestSVG(usable, { title, log: ch.log, pooled }), note: note.trim(),
      csv: [csvRow(["paper_id", "paper", "estimate", "ci_low", "ci_high"]),
        ...usable.map((p) => csvRow([p.paper_id, p.label, p.value.est, p.value.lo, p.value.hi])),
        ...(pooled ? [csvRow(["", `pooled (${pooled.model})`, pooled.est, pooled.lo, pooled.hi])] : [])].join("\n") };
  }
  if (ch.kind === "scatter") {
    const other = columns.find((c) => c.id === ch.against);
    if (!other) return { note: "Pick a second column to plot against." };
    const xs = new Map(chartValues(rows, other, parseNumber).points.map((p) => [p.paper_id, p.value]));
    const { points: ys } = chartValues(rows, col, parseNumber);
    const points = ys.filter((p) => xs.has(p.paper_id)).map((p) => ({ ...p, x: xs.get(p.paper_id), y: p.value }));
    if (points.length < 2) return { note: `Fewer than two papers have a number in both “${other.name}” and “${col.name}”.` };
    const title = `${col.name} against ${other.name}`;
    const left = rows.length - points.length;
    return { title, svg: scatterSVG(points, { title, xName: other.name, yName: col.name }),
      note: left ? `Left out: ${plural(left, "paper")} without a number in both columns.` : "",
      csv: [csvRow(["paper_id", "paper", other.name, col.name]), ...points.map((p) => csvRow([p.paper_id, p.label, p.x, p.y]))].join("\n") };
  }
  const { points, left } = chartValues(rows, col, parseNumber);
  if (points.length < 1) return { note: `No cell in “${col.name}” is a single number.` };
  const unit = points.every((p) => /%\s*$/.test(p.raw)) ? "%" : "";
  const title = col.name;
  return { title, svg: barChartSVG(points, { title, kind: ch.kind === "dot" ? "dot" : "bar", unit }), note: leftNote(left),
    csv: [csvRow(["paper_id", "paper", col.name]), ...points.map((p) => csvRow([p.paper_id, p.label, p.value]))].join("\n") };
}

function chartFileName(title) {
  return "monallab-" + (title || "chart").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
}

function svgToPng(svg, filename) {
  const img = new Image();
  img.onload = () => {
    const scale = 2; // sharp in a document
    const canvas = document.createElement("canvas");
    canvas.width = img.width * scale; canvas.height = img.height * scale;
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0);
    canvas.toBlob((blob) => { if (blob) downloadBlob(blob, filename); }, "image/png");
  };
  img.onerror = () => setStatus("Couldn't draw the chart as PNG; the SVG works in any editor.", "error");
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

function renderMatrixChart() {
  const panel = $("#mx-chart");
  if (!panel) return;
  const ch = mxView.chart;
  const data = mxView.data;
  panel.innerHTML = "";
  if (!ch || !data) { panel.hidden = true; return; }
  const { columns, rows } = data;
  const col = columns.find((c) => c.id === ch.col);
  if (!col) { mxView.chart = null; panel.hidden = true; return; }
  panel.hidden = false;

  const head = el("div", "mx-chart-head");
  head.append(el("h2", null, `Chart: ${col.name}`));
  const controls = el("div", "mx-chart-controls");
  const pick = (label, options, value, onChange) => {
    const l = el("label", "mx-chart-pick");
    const s = el("select");
    for (const [v, t] of options) {
      const o = el("option", null, t);
      o.value = v;
      if (v === value) o.selected = true;
      s.append(o);
    }
    s.value = value;
    s.addEventListener("change", () => { onChange(s.value); renderMatrixChart(); });
    l.append(el("span", null, label), s);
    controls.append(l);
    return s;
  };
  pick("Chart", [["bar", "Bars"], ["dot", "Dots"], ["scatter", "Scatter against…"], ["forest", "Forest plot"]],
    ch.kind, (v) => { ch.kind = v; });
  if (ch.kind === "scatter") {
    const others = columns.filter((c) => c.id !== col.id);
    if (!ch.against && others.length) ch.against = (chartableColumns(rows, others)[0] || others[0]).id;
    pick("against", others.map((c) => [c.id, c.name]), ch.against, (v) => { ch.against = v; });
  }
  if (ch.kind === "forest") {
    pick("Pooled", [["none", "None"], ["fixed", "Fixed effect"], ["random", "Random effects (DerSimonian–Laird)"]],
      ch.pooled, (v) => { ch.pooled = v; });
    const l = el("label", "mx-chart-pick");
    const box = el("input");
    box.type = "checkbox";
    box.checked = !!ch.log;
    box.addEventListener("change", () => { ch.log = box.checked; renderMatrixChart(); });
    l.title = "For odds, risk and hazard ratios: drawn and pooled on the log scale, with 1 as no effect";
    l.append(box, el("span", null, "Ratios (log scale)"));
    controls.append(l);
  }
  head.append(controls);
  const out = matrixChart(ch, rows, columns);
  const actions = el("div", "mx-chart-actions");
  const act = (label, fn, disabled) => {
    const b = el("button", null, label);
    b.type = "button";
    b.disabled = !!disabled;
    b.addEventListener("click", fn);
    actions.append(b);
  };
  const has = out && out.svg;
  act("SVG", () => downloadBlob(new Blob([out.svg], { type: "image/svg+xml" }), chartFileName(out.title) + ".svg"), !has);
  act("PNG", () => svgToPng(out.svg, chartFileName(out.title) + ".png"), !has);
  act("CSV", () => downloadBlob(new Blob([out.csv + "\n"], { type: "text/csv" }), chartFileName(out.title) + ".csv"), !has);
  act("Close", closeMatrixChart);
  head.append(actions);
  panel.append(head);
  if (has) {
    const img = el("img", "mx-chart-img");
    img.alt = out.title;
    img.setAttribute("src", "data:image/svg+xml;charset=utf-8," + encodeURIComponent(out.svg));
    panel.append(img);
  }
  if (out && out.note) panel.append(el("p", "mx-chart-note", out.note));
}

// ---- Papers ---------------------------------------------------------------------

// `show` is a reading status, `has` a second, independent filter; `flip`
// reverses the sort's natural direction.
const papersView = { tab: "library", q: "", show: "all", has: "any", sort: "opened", flip: false, detail: null, full: new Map() };
// Reading status (#62). "" is unset; the order is the triage order, which is
// also the sort order below.
const STATUSES = ["to-read", "skimmed", "read", "cited"];
const STATUS_LABEL = { "": "—", "to-read": "To read", skimmed: "Skimmed", read: "Read", cited: "Cited" };

const PAPER_FILTERS = [
  ["all", "All", () => true],
  ["to-read", "To read", (p) => p.status === "to-read"],
  ["skimmed", "Skimmed", (p) => p.status === "skimmed"],
  ["read", "Read", (p) => p.status === "read" || p.status === "cited"],
  ["unset", "No status", (p) => !p.status],
];

const PAPER_HAS = [
  ["any", "Any", () => true],
  ["hl", "With highlights", (p) => p.n_highlights > 0],
  ["nohl", "No highlights", (p) => !p.n_highlights],
  ["nopdf", "Missing PDF", (p) => !p.has_pdf],
];

// The direction each sort runs in before it is flipped, for aria-sort.
const PAPER_SORT_DIR = { opened: "descending", title: "ascending", year: "descending",
  highlights: "descending", status: "ascending", progress: "descending" };

const pickOption = (options, id) => options.find((o) => o[0] === id) || options[0];

function readPapersRoute(params, tab = "library") {
  papersView.tab = tab;
  const show = params.get("show");
  // Home's tiles and older bookmarks put either kind of filter in ?show=.
  papersView.show = pickOption(PAPER_FILTERS, show)[0];
  papersView.has = pickOption(PAPER_HAS, params.get("has") || show)[0];
}

function syncPapersHash() {
  if (papersView.tab === "suggested") { history.replaceState(null, "", "#/papers/suggested"); return; }
  const qs = new URLSearchParams();
  if (papersView.show !== "all") qs.set("show", papersView.show);
  if (papersView.has !== "any") qs.set("has", papersView.has);
  const q = qs.toString();
  history.replaceState(null, "", "#/papers" + (q ? "?" + q : ""));
}

// Persist a paper's status and keep the cached library row in step, so the
// list, the counts and the reader all agree without a refetch.
async function setPaperStatus(paperId, status) {
  const updated = await api(`/api/papers/${encodeURIComponent(paperId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
  const row = lib.byId.get(paperId);
  if (row) row.status = updated.status;
  if (state.paper && state.paper.paper_id === paperId) state.paper.status = updated.status;
  return updated;
}

// A <select> rather than a cycling button: four states are too many to cycle
// through, and a select announces the options to a screen reader.
function statusSelect(paper, onChange) {
  const sel = el("select", "status-select");
  sel.setAttribute("aria-label", `Reading status for ${paper.title || paper.paper_id}`);
  for (const value of ["", ...STATUSES]) {
    const opt = el("option", null, STATUS_LABEL[value]);
    opt.value = value;
    if ((paper.status || "") === value) opt.selected = true;
    sel.append(opt);
  }
  sel.dataset.status = paper.status || "";
  sel.addEventListener("click", (e) => e.stopPropagation());
  sel.addEventListener("change", async () => {
    const wanted = sel.value;
    sel.disabled = true;
    try {
      await setPaperStatus(paper.paper_id, wanted);
      sel.dataset.status = wanted;
      if (onChange) onChange(wanted);
    } catch (e) {
      sel.value = sel.dataset.status || ""; // put it back; nothing was saved
      setStatus("could not set status: " + e.message, "error");
    } finally {
      sel.disabled = false;
    }
  });
  return sel;
}

// ---- Papers: Library / Suggested tabs ---------------------------------------
// Suggested reading lives beside the library it comes from: a tab of Papers,
// each tab with its own toolbar. The tabs follow the ARIA tabs pattern (arrow
// keys move between them, only the selected one is in the tab order).

const PAPER_TABS = ["library", "suggested"];

function setPapersTab(tab, { focus = false } = {}) {
  if (!PAPER_TABS.includes(tab) || tab === papersView.tab) {
    if (focus) $(`#ptab-${tab}`).focus();
    return;
  }
  papersView.tab = tab;
  if (tab !== "library") { closeRowMenu(); if (papersView.detail) closePaperDetail(); }
  syncPapersHash();
  renderPapersTabs();
  if (tab === "suggested") renderSuggestedView();
  else renderPapers();
  if (focus) $(`#ptab-${tab}`).focus();
}

function renderPapersTabs() {
  const lib_ = papersView.tab === "library";
  for (const sel of ["#papers-chips", ".ph-has", "#papers-count"]) {
    const n = document.querySelector(sel);
    if (n) { if (lib_) n.removeAttribute("hidden"); else n.setAttribute("hidden", ""); }
  }
  for (const tab of PAPER_TABS) {
    const on = papersView.tab === tab;
    const b = $(`#ptab-${tab}`);
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    $(`#ppanel-${tab}`).hidden = !on;
  }
  document.querySelectorAll("#view-papers .ptab-acts").forEach((box) => {
    box.hidden = box.dataset.tab !== papersView.tab;
  });
  $("#ptab-library-n").textContent = String(lib.papers.length);
  $("#ptab-suggested-n").textContent = sgView.items ? String(sgView.items.length) : "";
  // The Suggested count comes from the cache-only /api/suggested; fetch it
  // once so the tab shows a number before you open it.
  if (sgView.items === null && !sgView.loading) renderSuggestedView();
}

function renderPapers() {
  renderPapersTabs();
  if (papersView.tab !== "library") { renderSuggestedView(); return; }
  const mem = readingMemory();
  const q = papersView.q.toLowerCase();
  const [, , keepStatus] = pickOption(PAPER_FILTERS, papersView.show);
  const [, , keepHas] = pickOption(PAPER_HAS, papersView.has);
  closeRowMenu();
  const chips = $("#papers-chips");
  chips.innerHTML = "";
  for (const [id, label, fn] of PAPER_FILTERS) {
    const b = el("button", "chip");
    b.type = "button";
    b.setAttribute("aria-pressed", String(papersView.show === id));
    b.append(label + " ", el("span", "chip-n", String(lib.papers.filter((p) => fn(p) && keepHas(p)).length)));
    b.addEventListener("click", () => {
      papersView.show = id;
      syncPapersHash();
      renderPapers();
    });
    chips.append(b);
  }
  const has = $("#papers-has");
  has.innerHTML = "";
  for (const [id, label, fn] of PAPER_HAS) {
    const n = lib.papers.filter((p) => fn(p) && keepStatus(p)).length;
    const opt = el("option", null, id === "any" ? label : `${label} (${n})`);
    opt.value = id;
    if (papersView.has === id) opt.selected = true;
    has.append(opt);
  }
  document.querySelectorAll(".ptable th[data-sort]").forEach((th) => {
    if (th.dataset.sort !== papersView.sort) { th.removeAttribute("aria-sort"); return; }
    const down = (PAPER_SORT_DIR[papersView.sort] === "descending") !== papersView.flip;
    th.setAttribute("aria-sort", down ? "descending" : "ascending");
  });
  let rows = lib.papers.filter((p) => keepStatus(p) && keepHas(p)).filter((p) => !q || [p.title, (p.authors || []).join(" "), p.venue, String(p.year || "")]
    .join(" ").toLowerCase().includes(q));
  const opened = (p) => (mem[p.paper_id] && mem[p.paper_id].t) || 0;
  const cmp = {
    opened: (a, b) => opened(b) - opened(a) || (a.title || "").localeCompare(b.title || ""),
    title: (a, b) => (a.title || a.paper_id).localeCompare(b.title || b.paper_id),
    year: (a, b) => (b.year || 0) - (a.year || 0),
    highlights: (a, b) => (b.n_highlights || 0) - (a.n_highlights || 0),
    // How far through: the share of pages reached; unopened last.
    progress: (a, b) => {
      const f = (p) => { const m = mem[p.paper_id]; return m && m.page ? (m.pages ? m.page / m.pages : 0.001) : -1; };
      return f(b) - f(a) || opened(b) - opened(a);
    },
    // Triage order, with unset last so it reads as a queue.
    status: (a, b) => {
      const rank = (p) => (p.status ? STATUSES.indexOf(p.status) : STATUSES.length);
      return rank(a) - rank(b) || (a.title || "").localeCompare(b.title || "");
    },
  }[papersView.sort];
  rows = rows.slice().sort(cmp);
  if (papersView.flip) rows.reverse();
  papersView.rows = rows; // what Copy bibliography formats (#156)
  // The default order has no column: say it, with a way back to it.
  const countBox = $("#papers-count");
  countBox.textContent = `${rows.length} of ${lib.papers.length}`;
  if (papersView.sort === "opened") countBox.append(" · last opened first");
  else {
    const back = el("button", "ph-sort-reset", "Last opened first");
    back.type = "button";
    back.title = "Sort by when you last opened each paper";
    back.addEventListener("click", () => { papersView.sort = "opened"; papersView.flip = false; renderPapers(); });
    countBox.append(" · ", back);
  }

  const body = $("#papers-rows");
  body.innerHTML = "";
  if (!rows.length) {
    const tr = el("tr");
    const td = el("td", "empty", lib.papers.length ? "No papers match."
      : projOthers().length ? `No papers in ${projName()} yet: Add paper, or Import from project.`
        : "No papers yet. Add paper, or run `monal fetch \"your topic\"` or `monal seed`.");
    td.colSpan = 5;
    tr.append(td);
    body.append(tr);
    renderTimeline();
    renderPaperDetail();
    return;
  }
  // The pane shows a paper unless you closed it: the one picked, else the one read last.
  if (!papersView.detail && !pdClosed()) {
    const last = Object.entries(mem).filter(([id]) => lib.byId.has(id)).sort((a, b) => b[1].t - a[1].t)[0];
    papersView.detail = last ? last[0] : rows[0].paper_id;
  }
  for (const p of rows) {
    const tr = el("tr", (p.has_pdf ? "" : "nopdf") + (papersView.detail === p.paper_id ? " selected" : ""));
    tr.dataset.pid = p.paper_id;
    // A click on the row (not on its link, select or buttons) shows its details.
    tr.addEventListener("click", (e) => {
      if (e.target.closest && e.target.closest("a, button, select, input, label")) return;
      showPaperDetail(p.paper_id);
    });
    const t = el("td");
    const a = el("a", "ptitle", p.title || p.paper_id);
    a.href = `#/paper/${encodeURIComponent(p.paper_id)}`;
    t.append(a);
    const sub = el("div", "pauthors", (p.authors || []).length > 4
      ? p.authors.slice(0, 3).join(", ") + ", … " + p.authors[p.authors.length - 1]
      : (p.authors || []).join(", ") || "Unknown authors");
    // Set like a reference: authors (year). Venue, in italics.
    if (p.year) sub.append(` (${p.year})`);
    if (p.venue) sub.append(". ", el("em", "pvenue", displayVenue(p.venue)));
    if (!p.has_pdf) sub.append(" ", el("span", "pill warn", "No PDF"));
    if (p.tier === "private") sub.append(" ", el("span", "pill private", "private"));
    const badge = arxivBadge(p.paper_id);
    if (badge) sub.append(" ", badge);
    t.append(sub);
    const hl = el("td", "hl-cell");
    if (p.n_highlights) {
      const ha = el("a", "hl-n", String(p.n_highlights));
      ha.href = "#/highlights?paper=" + encodeURIComponent(p.paper_id);
      ha.setAttribute("aria-label", `${p.n_highlights} highlights in ${p.title || p.paper_id}`);
      hl.append(ha, hlTicks(p.n_highlights));
    } else hl.append(el("span", "muted hl-n", "0"));
    const st = el("td", "status-cell");
    st.append(statusSelect(p, () => renderPapers()));
    tr.append(t, st, pageCell(mem[p.paper_id]), hl, rowMenuCell(p));
    body.append(tr);
  }
  renderTimeline();
  renderPaperDetail();
}

// "3 of 39" and a bar: how far you've read, from where the reader left you.
function pageCell(m) {
  const td = el("td", "page-cell");
  if (!m || !m.page) { td.append(el("span", "muted", "—")); td.title = "Not opened yet"; return td; }
  td.append(el("span", "page-n", m.pages ? `${m.page} of ${m.pages}` : `p. ${m.page}`));
  const bar = el("span", "page-bar");
  const fill = el("span", "page-fill");
  fill.setAttribute("style", `width: ${m.pages ? Math.max(4, Math.round((100 * m.page) / m.pages)) : 4}%`);
  bar.append(fill);
  td.append(bar);
  td.title = `Last opened ${timeAgo(m.t).toLowerCase()}`;
  return td;
}

// One tick per highlight, up to 12, so a column of them reads as a bar chart.
function hlTicks(n) {
  const box = el("span", "hl-ticks");
  box.setAttribute("aria-hidden", "true");
  for (let i = 0; i < Math.min(n, 12); i++) box.append(el("span", "hl-tick"));
  if (n > 12) box.append(el("span", "hl-more", "+"));
  return box;
}

// ---- the timeline: topics by year -----------------------------------------------
// Each paper a circle in its topic's row (from the topic map) and its year's
// column: hollow to read, half to skimmed, solid read; its size how many
// highlights it has. Suggested papers dashed, in the row of the papers citing
// them. Names only where they fit: the paper picked and the biggest in a row.
const tlView = { map: null, loading: false, failed: false, key: "" };
const TL_LEFT = 170, TL_ROW = 84, TL_TOP = 12;

async function loadTimelineMap() {
  const key = lib.papers.map((p) => p.paper_id).join(",");
  if (tlView.loading || (tlView.key === key && (tlView.map || tlView.failed))) return;
  tlView.loading = true;
  tlView.key = key;
  try { tlView.map = await api("/api/map"); tlView.failed = false; }
  catch (e) { tlView.map = null; tlView.failed = true; }
  tlView.loading = false;
  if (currentView === "papers") renderTimeline();
}

const tlTopic = (label) => {
  const s = String(label || "").split(/,\s*/).slice(0, 2).join(", ");
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "Other";
};

function renderTimeline() {
  const box = $("#papers-tl-chart");
  if (!box) return;
  const sec = $("#papers-timeline");
  const papers = lib.papers;
  if (!papers.length || papersView.tab !== "library") { sec.setAttribute("hidden", ""); return; }
  sec.removeAttribute("hidden");
  loadTimelineMap();
  const map = tlView.map;
  // Rows: the topic map's clusters, biggest first; without a map, one row.
  const clusterOf = new Map((map && map.papers || []).map((x) => [x.paper_id, x.cluster]));
  const clusters = map && map.clusters && map.clusters.length
    ? map.clusters.slice().sort((a, b) => b.size - a.size) : [{ id: -1, label: "Your papers" }];
  const rowOf = (pid) => {
    const c = clusterOf.get(pid);
    const i = clusters.findIndex((x) => x.id === c);
    return i < 0 ? 0 : i;
  };
  const years = papers.map((p) => p.year).filter((y) => Number.isFinite(y));
  const undated = papers.some((p) => !Number.isFinite(p.year));
  const y0 = years.length ? Math.min(...years) : new Date().getFullYear();
  const y1 = years.length ? Math.max(...years) : y0;
  const cols = [];
  for (let y = y0; y <= y1; y++) cols.push(y);
  if (undated) cols.push("n.d.");
  $("#papers-h").textContent = years.length ? (y0 === y1 ? `Your literature, ${y0}` : `Your literature, ${y0} to ${y1}`) : "Your literature";
  // Drawn at the width it is shown, so its text is the size of the page's.
  const TL_W = Math.max(520, Math.round(box.clientWidth || 1000));
  const colW = (TL_W - TL_LEFT - 10) / Math.max(cols.length, 1);
  const xOf = (y) => TL_LEFT + colW * (cols.indexOf(Number.isFinite(y) ? y : "n.d.") + 0.5);
  const H = TL_TOP + clusters.length * TL_ROW + 34;
  box.textContent = "";
  const svg = inkPadSvgEl("svg", { viewBox: `0 0 ${TL_W} ${H}`, class: "tl-svg", role: "group",
    "aria-label": `Your papers by topic and year, ${papers.length} of them` });
  box.append(svg);
  // The grid: a band per topic, a line per year.
  clusters.forEach((c, i) => {
    const y = TL_TOP + i * TL_ROW;
    inkPadSvgEl("rect", { x: TL_LEFT, y, width: TL_W - TL_LEFT - 10, height: TL_ROW, class: "tl-band" + (i % 2 ? " alt" : "") }, svg);
    const t = inkPadSvgEl("text", { x: 0, y: y + TL_ROW / 2 + 5, class: "tl-topic" }, svg);
    t.textContent = tlTopic(c.label).slice(0, 22);
  });
  cols.forEach((c, i) => {
    const x = TL_LEFT + colW * (i + 0.5);
    inkPadSvgEl("line", { x1: x, x2: x, y1: TL_TOP, y2: TL_TOP + clusters.length * TL_ROW, class: "tl-grid" }, svg);
    const t = inkPadSvgEl("text", { x, y: H - 10, class: "tl-year", "text-anchor": "middle" }, svg);
    t.textContent = String(c);
  });
  // Papers in a row and year stack around the row's middle.
  const groups = new Map();
  const put = (key, item) => { if (!groups.has(key)) groups.set(key, []); groups.get(key).push(item); };
  for (const p of papers) put(`${rowOf(p.paper_id)}|${Number.isFinite(p.year) ? p.year : "nd"}`, { p });
  let sgShown = 0;
  const sgAll = ((map && map.suggested) || []).length;
  for (const sgt of (map && map.suggested) || []) {
    if (!Number.isFinite(sgt.year) || sgt.year < y0 || sgt.year > y1) continue;
    const via = (sgt.via || []).find((pid) => clusterOf.has(pid));
    if (via == null) continue;
    put(`${rowOf(via)}|${sgt.year}`, { sgt });
    sgShown += 1;
  }
  const rOf = (p) => Math.min(17, 7 + Math.sqrt(p.n_highlights || 0) * 2.6);
  const dots = []; // every circle drawn, for placing the names after
  const surname = (p) => nbSurname((p.authors || [])[0] || p.title || p.paper_id).slice(0, 14);
  for (const [key, items] of groups) {
    const [row, yr] = key.split("|");
    const cx = xOf(yr === "nd" ? NaN : Number(yr));
    const mid = TL_TOP + Number(row) * TL_ROW + TL_ROW / 2 - 6;
    const step = Math.min(24, (TL_ROW - 26) / Math.max(items.length - 1, 1));
    items.sort((a, b) => (a.sgt ? 1 : 0) - (b.sgt ? 1 : 0));
    items.forEach((it, k) => {
      const cy = mid + (k - (items.length - 1) / 2) * step;
      if (it.sgt) {
        const by = it.sgt.cited_by_library || 1;
        const what = `Suggested: ${it.sgt.title} (${it.sgt.year}), cited by ${by === 1 ? "one of your papers" : `${by} of your papers`}`;
        const c = inkPadSvgEl("circle", { cx, cy, r: 6, class: "tl-dot suggested", tabindex: "0", role: "button",
          "aria-label": what + ". Opens Suggested" }, svg);
        const t = inkPadSvgEl("title", {}, c);
        t.textContent = what + " (click for Suggested)";
        c.addEventListener("click", () => setPapersTab("suggested"));
        c.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setPapersTab("suggested"); } });
        dots.push({ cx, cy, r: 6 });
        return;
      }
      const p = it.p;
      const st = p.status === "cited" ? "read" : p.status || "none";
      const g = inkPadSvgEl("g", { class: "tl-paper" + (papersView.detail === p.paper_id ? " picked" : ""),
        tabindex: "0", role: "button", "data-pid": p.paper_id,
        "aria-label": `${p.title || p.paper_id}, ${p.year || "no year"}, ${STATUS_LABEL[p.status || ""] === "—" ? "no status" : STATUS_LABEL[p.status]}, ${plural(p.n_highlights || 0, "highlight")}` }, svg);
      const r = rOf(p);
      if (papersView.detail === p.paper_id) inkPadSvgEl("circle", { cx, cy, r: r + 4, class: "tl-ring" }, g);
      inkPadSvgEl("circle", { cx, cy, r, class: `tl-dot ${st}` }, g);
      if (st === "skimmed") inkPadSvgEl("path", { d: `M${cx - r} ${cy}a${r} ${r} 0 0 0 ${2 * r} 0z`, class: "tl-half" }, g);
      const tt = inkPadSvgEl("title", {}, g);
      tt.textContent = `${p.title || p.paper_id} (${byline(p)})`;
      dots.push({ cx, cy, r: papersView.detail === p.paper_id ? r + 4 : r, p, g });
      const pick = () => {
        showPaperDetail(p.paper_id);
        const tr = $("#papers-rows").querySelector(`tr[data-pid="${CSS.escape ? CSS.escape(p.paper_id) : p.paper_id}"]`);
        if (tr && tr.scrollIntoView) tr.scrollIntoView({ block: "nearest" });
      };
      g.addEventListener("click", pick);
      g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } });
    });
  }
  // Names wherever they fit: the picked paper first, then by highlights; to
  // the right of the circle, else to its left, never over a circle or a name.
  const taken = dots.map((d) => [d.cx - d.r, d.cy - d.r, d.cx + d.r, d.cy + d.r]);
  const hit = (b) => taken.some((t) => b[0] < t[2] && b[2] > t[0] && b[1] < t[3] && b[3] > t[1]);
  const order = dots.filter((d) => d.p).sort((a, b) => (b.p.paper_id === papersView.detail) - (a.p.paper_id === papersView.detail)
    || (b.p.n_highlights || 0) - (a.p.n_highlights || 0));
  for (const d of order) {
    const text = surname(d.p);
    const w = text.length * 7.2 + 4;
    for (const [x, anchor] of [[d.cx + d.r + 5, "start"], [d.cx - d.r - 5, "end"]]) {
      const b = anchor === "start" ? [x, d.cy - 8, x + w, d.cy + 8] : [x - w, d.cy - 8, x, d.cy + 8];
      if (b[0] < TL_LEFT + 2 || b[2] > TL_W - 2 || hit(b)) continue;
      taken.push(b);
      const lab = inkPadSvgEl("text", { x, y: d.cy + 4, "text-anchor": anchor,
        class: "tl-name" + (papersView.detail === d.p.paper_id ? " picked" : "") }, d.g);
      lab.textContent = text;
      break;
    }
  }
  const note = $("#papers-tl-note");
  const off = sgAll - sgShown;
  const sgNote = off > 0 ? ` ${off === 1 ? "One suggestion isn't" : `${off} suggestions aren't`} on the timeline: no year, or one outside ${y0}–${y1}.` : "";
  note.textContent = (tlView.failed ? "Topics come from the topic map, which couldn't be made just now."
    : map && map.mode === "tfidf" ? "Topics are grouped by shared words until search by meaning is set up in Settings." : "") + sgNote;
  note.textContent = note.textContent.trim();
}


// ---- what the review uses, and what to do next ------------------------------------
// Claims and the Synthesis table, read once per visit, to say how a paper's
// highlights are used and what the review could do next.
const reviewData = { claims: null, matrix: null, loading: false, key: "" };

function reviewUse() {
  const key = projView.active + "|" + lib.papers.length;
  if (reviewData.key !== key && !reviewData.loading) {
    reviewData.loading = true;
    reviewData.key = key;
    // After what asked for it (the paper's own highlights first).
    setTimeout(() => Promise.all([api("/api/claims").catch(() => null), api("/api/matrix").catch(() => null),
      ensureHighlights().catch(() => null)]).then(([c, m]) => {
      reviewData.claims = c;
      reviewData.matrix = m;
      reviewData.loading = false;
      if (currentView === "papers") renderPaperDetail();
    }), 0);
    return null;
  }
  if (!reviewData.claims && !reviewData.matrix) return null;
  const claimsByPaper = new Map(), hlUsed = new Map(), tableRows = new Set(), usedHlIds = new Set();
  for (const c of (reviewData.claims && reviewData.claims.claims) || []) {
    const seen = new Set();
    for (const l of c.links || c.evidence || []) {
      if (!l.paper_id) continue;
      if (!seen.has(l.paper_id)) { claimsByPaper.set(l.paper_id, (claimsByPaper.get(l.paper_id) || 0) + 1); seen.add(l.paper_id); }
      if (l.highlight_id) { hlUsed.set(l.paper_id, (hlUsed.get(l.paper_id) || 0) + 1); usedHlIds.add(l.paper_id + "|" + l.highlight_id); }
    }
  }
  for (const r of (reviewData.matrix && reviewData.matrix.rows) || []) {
    if (Object.values(r.cells || {}).some((c) => c && String(c.value || "").trim())) tableRows.add(r.paper_id);
  }
  const columnTags = new Set(((reviewData.matrix && reviewData.matrix.columns) || []).map((c) => c.tag).filter(Boolean));
  return { claimsByPaper, hlUsed, tableRows, usedHlIds, columnTags,
    nClaims: ((reviewData.claims && reviewData.claims.claims) || []).length };
}

// Up to three next steps, from the project's own data, each a link that does it.
function nextSteps() {
  const out = [];
  const use = reviewUse();
  const hls = lib.highlights || [];
  const byTag = new Map();
  for (const h of hls) for (const t of h.tags || []) {
    if (!byTag.has(t)) byTag.set(t, []);
    byTag.get(t).push(h);
  }
  if (use) {
    const claimHls = (byTag.get("claim") || []).filter((h) => !use.usedHlIds.has(h.paper_id + "|" + h.id));
    if (claimHls.length) {
      const first = lib.byId.get(claimHls[0].paper_id);
      out.push({ title: use.nClaims ? "Turn tagged highlights into claims" : "Make your first claim",
        text: claimHls.length === 1 && first ? `One highlight in ${byline(first)} is tagged “claim”`
          : `${plural(claimHls.length, "highlight")} are tagged “claim” and in no claim yet`, href: "#/claims" });
    } else if (!use.nClaims && hls.length >= 3) {
      out.push({ title: "Make your first claim", text: "Gather the papers that support or challenge an idea", href: "#/claims" });
    }
    const spread = [...byTag.entries()].filter(([t, list]) => t !== "claim" && !use.columnTags.has(t)
      && new Set(list.map((h) => h.paper_id)).size >= 2).sort((a, b) => b[1].length - a[1].length).slice(0, 2);
    if (spread.length) {
      out.push({ title: "Fill the synthesis table", href: "#/matrix",
        text: spread.length === 1 ? `“${spread[0][0]}” can become a column` : `“${spread[0][0]}” and “${spread[1][0]}” can each become a column` });
    }
  }
  const n = sgView.items ? sgView.items.length : 0;
  if (n) out.push({ title: `Review ${plural(n, "suggested paper")}`, text: "Your papers cite them and you don't have them yet", tab: "suggested" });
  const bare = lib.papers.filter((p) => !(p.authors || []).length || !p.year);
  if (bare.length) out.push({ title: `Complete ${plural(bare.length, "paper")}' details`, text: "Author or year missing, so citations come out wrong", pick: bare[0].paper_id });
  const nopdf = lib.papers.filter((p) => !p.has_pdf).length;
  if (nopdf) out.push({ title: `Find ${plural(nopdf, "missing PDF")}`, text: "Papers you can't open in the reader yet", href: "#/papers?has=nopdf" });
  return out.slice(0, 3);
}

function renderNextSteps(box) {
  const steps = nextSteps();
  if (!steps.length) return;
  const sec = el("section", "pd-next");
  sec.append(el("h3", "pd-next-h", "Next in your review"));
  for (const st of steps) {
    const a = el("a", "pd-step");
    a.href = st.href || (st.tab ? "#/papers/suggested" : "#/papers");
    a.append(el("span", "pd-step-t", st.title), el("span", "pd-step-p", st.text));
    if (st.tab) a.addEventListener("click", (e) => { e.preventDefault(); setPapersTab(st.tab); });
    if (st.pick) a.addEventListener("click", (e) => { e.preventDefault(); showPaperDetail(st.pick); });
    sec.append(a);
  }
  box.append(sec);
}

// Venues from metadata are often all lower case ("neural information processing
// systems"); shown like a journal name, in title case. Anything with capitals
// of its own (NeurIPS, ACM SIGKDD) is left as it is.
const VENUE_SMALL = new Set(["a", "an", "and", "at", "for", "in", "of", "on", "the", "to"]);
function displayVenue(v) {
  if (v !== v.toLowerCase()) return v;
  return v.split(" ").map((w, i) => (i && VENUE_SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
}

// "Liu et al. (2019). Neural Information Processing Systems": a reference's
// short form, for any record with authors, a year and a venue (a paper, an
// OpenAlex result, a cited work).
function citeLine(who, year, venue) {
  let s = who || "";
  if (year) s += (s ? " " : "") + `(${year})`;
  if (venue) s += (s ? ". " : "") + displayVenue(String(venue));
  return s;
}
const firstAuthor = (authors) => ((authors || []).length
  ? authors[0] + (authors.length > 1 ? " et al." : "") : "");

// ---- Papers: row menu and detail panel ------------------------------------------
// Delete and the other per-paper actions sit behind one ⋯ button per row (shown
// on hover or focus), so a list of papers doesn't read as a list of red buttons.

function paperCitation(p) {
  const a = p.authors || [];
  const who = !a.length ? "Unknown authors" : a.length > 3 ? `${a[0]} et al.` : a.join(", ");
  return `${who} (${p.year || "n.d."}). ${p.title || p.paper_id}.${p.venue ? " " + p.venue + "." : ""}${p.doi ? " https://doi.org/" + p.doi : ""}`;
}

// ---- Citation styles (#156) -------------------------------------------------
// The server formats in a CSL style (APA by default; chosen in Settings and
// remembered here), as plain text and as HTML, and both go on the clipboard
// so a paste into Word or Docs keeps the italics.

const CITE_STYLE_KEY = "monal-cite-style";
const citeStyles = { list: null, folder: "" };

function citeStyle() {
  try { return localStorage.getItem(CITE_STYLE_KEY) || "apa"; } catch (e) { return "apa"; }
}
function setCiteStyle(id) {
  try { localStorage.setItem(CITE_STYLE_KEY, id); } catch (e) { /* not kept: fine */ }
}
async function loadCiteStyles() {
  if (!citeStyles.list) {
    const r = await api("/api/cite-styles");
    citeStyles.list = r.styles || [];
    citeStyles.folder = r.folder || "";
  }
  return citeStyles.list;
}
// "APA Style 7th edition" -> "APA"; a project style keeps its title.
function citeStyleName(id) {
  const s = (citeStyles.list || []).find((x) => x.id === id);
  const short = { apa: "APA", vancouver: "Vancouver", ieee: "IEEE", "chicago-author-date": "Chicago",
    "harvard-cite-them-right": "Harvard", nature: "Nature" };
  return short[id] || (s && s.title) || id;
}

async function formatCitations(body, style = citeStyle()) {
  const ask = (style) => api("/api/cite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, style }),
  });
  try {
    return await ask(style);
  } catch (e) {
    // A project style that was removed: fall back to APA, once.
    if (style !== "apa" && /no citation style/.test(e.message)) { if (style === citeStyle()) setCiteStyle("apa"); return ask("apa"); }
    throw e;
  }
}

// Plain text and HTML, where the browser allows both.
async function copyRich(text, html) {
  if (html && typeof ClipboardItem !== "undefined" && navigator.clipboard && navigator.clipboard.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      })]);
      return;
    } catch (e) { /* fall back to plain text */ }
  }
  await navigator.clipboard.writeText(text);
}

async function copyFormatted(body, what) {
  try {
    const out = await formatCitations(body);
    if (!out || typeof out.text !== "string" || !out.text) return false;
    await copyRich(out.text, out.html);
    if (!citeStyles.list) { try { await loadCiteStyles(); } catch (e) { /* the name is a nicety */ } }
    setStatus(`${what} copied in ${citeStyleName(out.style)} style (change the style in Settings)`);
    return true;
  } catch (e) {
    return false;
  }
}

async function copyPaperCitation(p) {
  if (await copyFormatted({ paper_ids: [p.paper_id] }, "Citation")) return;
  // The server couldn't format it (no citeproc-py): the simple form, as before.
  try {
    await navigator.clipboard.writeText(paperCitation(p));
    setStatus("citation copied");
  } catch (e) {
    setStatus("could not copy: " + e.message, "error");
  }
}

async function copyBibliography() {
  const rows = papersView.rows || [];
  if (!rows.length) { setStatus("No papers shown to copy."); return; }
  const ok = await copyFormatted({ paper_ids: rows.map((p) => p.paper_id), bibliography: true },
    `Bibliography of ${plural(rows.length, "paper")}`);
  if (!ok) setStatus("could not format the bibliography", "error");
}

const PD_CLOSED = "monal-pd-closed";
function pdClosed() { try { return localStorage.getItem(PD_CLOSED) === "1"; } catch (e) { return false; } }
function setPdClosed(v) { try { if (v) localStorage.setItem(PD_CLOSED, "1"); else localStorage.removeItem(PD_CLOSED); } catch (e) { /* not kept */ } }

function showPaperDetail(paperId) {
  papersView.detail = paperId;
  setPdClosed(false);
  document.querySelectorAll("#papers-rows tr[data-pid]").forEach((tr) =>
    tr.classList.toggle("selected", tr.dataset.pid === paperId));
  renderPaperDetail();
  renderTimeline();
}

function closePaperDetail() {
  papersView.detail = null;
  setPdClosed(true);
  document.querySelectorAll("#papers-rows tr.selected").forEach((tr) => tr.classList.remove("selected"));
  renderPaperDetail();
  renderTimeline();
}

async function renderPaperDetail() {
  const box = $("#paper-detail");
  if (!box) return;
  const layout = box.parentElement;
  const p = papersView.detail && lib.byId.get(papersView.detail);
  if (!p) {
    papersView.detail = null;
    box.innerHTML = "";
    // Closed, the pane keeps the next steps when there are any.
    if (papersView.tab === "library" && lib.papers.length && !pdClosed()) {
      box.hidden = false;
      layout.classList.add("has-detail");
      renderNextSteps(box);
    } else {
      box.hidden = true;
      layout.classList.remove("has-detail");
    }
    return;
  }
  box.hidden = false;
  layout.classList.add("has-detail");
  box.innerHTML = "";
  const title = p.title || p.paper_id;

  // A first page in miniature: the paper as you'd find it on your desk.
  const cover = el("a", "pd-cover");
  cover.href = paperHref(p);
  cover.setAttribute("aria-label", `Open ${title}`);
  const sheet = el("span", "pd-sheet");
  sheet.append(el("span", "pd-sheet-title", title), el("span", "pd-sheet-by", byline(p)));
  for (let i = 0; i < 7; i++) sheet.append(el("span", "pd-sheet-line" + (i < Math.min(3, p.n_highlights || 0) ? " marked" : "")));
  cover.append(sheet);
  box.append(cover);

  const head = el("div", "pd-head");
  const hd = el("div");
  // Set like a reference, as in the list: title, then authors (year). Venue.
  hd.append(el("h2", "pd-title", title));
  const by = el("div", "pd-authors", (p.authors || []).join(", ") || "Unknown authors");
  if (p.year) by.append(` (${p.year})`);
  if (p.venue) by.append(". ", el("em", "pvenue", displayVenue(p.venue)));
  hd.append(by);
  const close = el("button", "pd-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", "Close details");
  close.addEventListener("click", closePaperDetail);
  head.append(hd, close);
  box.append(head);

  const mem = readingMemory()[p.paper_id];
  const acts = el("div", "pd-acts");
  if (p.has_pdf) {
    const open = el("a", "pd-open", mem && mem.page > 1 ? `Continue on page ${mem.page}` : "Open in Reader");
    open.href = paperHref(p) + (mem && mem.page > 1 ? `?page=${mem.page}` : "");
    acts.append(open);
  } else {
    if (canFetchPdf(p)) {
      const get = el("button", "pd-open", "Download PDF");
      get.type = "button";
      get.title = p.arxiv_id || /arxiv/i.test(p.doi || "") ? "From arXiv" : "Its open-access copy, via OpenAlex";
      get.addEventListener("click", () => downloadPdfFor(p, get));
      acts.append(get);
    }
    const find = el("a", canFetchPdf(p) ? null : "pd-open", "Find the PDF");
    find.href = "https://scholar.google.com/scholar?q=" + encodeURIComponent(title);
    find.target = "_blank";
    find.rel = "noopener noreferrer";
    acts.append(find);
  }
  const cite = el("button", null, "Copy citation");
  cite.type = "button";
  cite.addEventListener("click", () => copyPaperCitation(p));
  acts.append(cite);
  box.append(acts);

  // Where you are with it: venue, topic, reading, claims.
  const dl = el("dl", "pd-dl");
  const row = (k, v) => { dl.append(el("dt", null, k), el("dd", null, v)); };
  if (p.venue) row("Venue", displayVenue(p.venue));
  const mp = tlView.map && (tlView.map.papers || []).find((x) => x.paper_id === p.paper_id);
  const cl = mp && (tlView.map.clusters || []).find((c) => c.id === mp.cluster);
  if (cl) row("Topic", tlTopic(cl.label));
  const reading = [STATUS_LABEL[p.status || ""] === "—" ? "No status" : STATUS_LABEL[p.status]];
  if (mem && mem.page) reading.push(mem.pages ? `page ${mem.page} of ${mem.pages}` : `page ${mem.page}`);
  row("Reading", reading.join(", ") + (mem && mem.t ? `; opened ${timeAgo(mem.t).toLowerCase()}` : "; not opened yet"));
  const use = reviewUse();
  const inClaims = use ? use.claimsByPaper.get(p.paper_id) || 0 : null;
  if (use) row("In claims", inClaims ? plural(inClaims, "claim") : "None");
  box.append(dl);
  // A nudge when its highlights aren't working for the review yet.
  if (use && p.n_highlights) {
    const usedHl = use.hlUsed.get(p.paper_id) || 0;
    const inTable = use.tableRows.has(p.paper_id);
    const nudge = el("div", "pd-nudge");
    nudge.append(el("strong", null, plural(p.n_highlights, "highlight")));
    nudge.append(el("p", null, usedHl || inTable
      ? `${usedHl ? `${plural(usedHl, "highlight")} in a claim` : "None in a claim yet"}${inTable ? "; it has a row in the Synthesis table" : ""}.`
      : `You have ${plural(p.n_highlights, "highlight")} here and haven't used any of them in a claim or a table yet.`));
    box.append(nudge);
  }

  const st = el("div", "pd-sec");
  const stl = el("label", "pd-label", "Reading status");
  const sel = statusSelect(p, () => renderPapers());
  sel.id = "pd-status";
  stl.htmlFor = "pd-status";
  st.append(stl, sel);
  box.append(st);

  // Highlights and tags need the full sidecar; fetched once per paper per visit.
  const hlSec = el("div", "pd-sec");
  const lab = el("div", "pd-label", "Latest highlights");
  if (p.n_highlights) {
    const all = el("a", null, `See all ${p.n_highlights}`);
    all.href = "#/highlights?paper=" + encodeURIComponent(p.paper_id);
    lab.append(all);
  }
  hlSec.append(lab);
  box.append(hlSec);
  const tagSec = el("div", "pd-tags");
  box.append(tagSec);

  const links = el("div", "pd-links");
  if (p.doi) {
    const a = el("a", null, "DOI");
    a.href = "https://doi.org/" + p.doi; a.target = "_blank"; a.rel = "noopener noreferrer";
    links.append(a);
  }
  const mapLink = el("a", null, "Show on the map");
  mapLink.href = "#/map";
  links.append(mapLink, el("span", "muted", `Cite key ${p.paper_id}`));
  box.append(links);
  renderNextSteps(box);

  if (!p.n_highlights) { hlSec.append(el("p", "muted small", "No highlights yet.")); return; }
  let full = papersView.full.get(p.paper_id);
  if (!full) {
    const loading = el("p", "muted small", "Loading…");
    hlSec.append(loading);
    try {
      full = await api(`/api/papers/${encodeURIComponent(p.paper_id)}`);
      papersView.full.set(p.paper_id, full);
    } catch (e) {
      loading.textContent = "Could not load highlights.";
      return;
    }
    if (papersView.detail !== p.paper_id) return; // another row was picked meanwhile
    loading.remove();
  }
  const hls = (full.highlights || []).filter(hlListed)
    .sort((a, b) => (b.created_at || "").localeCompare(a.created_at || "")).slice(0, 3);
  for (const h of hls) {
    const a = el("a", "pd-hl", ((isInkMark(h) ? "✎ " : "") + hlShownText(h)).slice(0, 180));
    a.href = paperHref(p) + `?page=${h.page || 1}&hl=${encodeURIComponent(h.id)}`;
    // A margin note in miniature: the passage in the paper serif, a rule in
    // its colour, then the page and its tags.
    a.style.setProperty("--hl-c", hlSolid(h.color));
    if (isInkMark(h)) a.classList.add("ink");
    a.append(el("small", null, [h.page ? `p. ${h.page}` : "", ...(h.tags || [])].filter(Boolean).join(", ")));
    hlSec.append(a);
  }
  const tags = [...new Set((full.highlights || []).flatMap((h) => h.tags || []))].sort();
  for (const t of tags) tagSec.append(el("span", "hl-tag", t));
}

// ---- Highlights ---------------------------------------------------------------

const hlsView = {
  q: "", mode: "semantic", group: "paper", color: "all", kind: "all", paper: null, tag: null,
  results: null, resultsKey: "", error: "", info: null, // info: what the last search could do (fallback, index)
  // Evidence view (#58): year range narrows client-side, and `selected` holds
  // highlight keys picked for "copy as cited quotes".
  from: null, to: null, selected: new Set(),
};

// Year of the paper a highlight belongs to (the highlight itself has none).
function hlYear(h) {
  const p = lib.byId.get(h.paper_id);
  const y = (p && p.year) || h.year;
  return Number.isFinite(y) ? y : null;
}

function inYearRange(h) {
  if (hlsView.from == null && hlsView.to == null) return true;
  const y = hlYear(h);
  if (y == null) return false; // an undated paper can't satisfy a year filter
  if (hlsView.from != null && y < hlsView.from) return false;
  if (hlsView.to != null && y > hlsView.to) return false;
  return true;
}

// One Markdown blockquote per hit, with a citation key, ready to paste into a
// related-work draft. paper_id is already the stable citation key (see #59).
function citedQuote(h) {
  const p = lib.byId.get(h.paper_id) || {};
  const bits = [byline(p), p.title || h.title, h.page ? `p. ${h.page}` : ""].filter(Boolean);
  const body = hlQuoteText(h).replace(/\n/g, " ");
  let out = `> ${body}\n>\n> — ${bits.join(", ")} [@${h.paper_id}]`;
  if (h.note && h.text) out += `\n>\n> Note: ${h.note}`;
  return out + "\n";
}
const HL_ORDER = ["yellow", "green", "blue", "pink", "orange"];

// A highlight's identity across re-renders and search results: its id (search
// rows carry it since #123), else where it is and how it starts.
const hlKey = (h) => (h.id
  ? `${h.paper_id}|${h.id}`
  : `${h.paper_id}|${h.page || ""}|${cleanHighlightText(h.text || h.note).slice(0, 80)}`);

// What the search could and couldn't do, said once above the results: an
// index not built yet, or search by meaning standing in as keyword search.
function searchNotice(info) {
  if (!info) return null;
  const box = el("p", "notice search-notice");
  const toSettings = () => { const a = el("a", null, "Settings"); a.href = "#/settings"; return a; };
  const reindexBtn = () => {
    const b = el("button", null, "Reindex now");
    b.type = "button";
    b.addEventListener("click", () => reindex());
    return b;
  };
  if (info.indexed === 0) {
    box.dataset.empty = "1";
    box.append("Your highlights aren't indexed for search yet. ", reindexBtn());
    return box;
  }
  if (info.fallback === "ollama") {
    box.append("Search by meaning needs Ollama, which isn't running, so these are keyword matches. ", toSettings(), ".");
    return box;
  }
  if (info.fallback === "no-vectors") {
    box.append("Your highlights aren't indexed by meaning yet, so these are keyword matches. ", toSettings(), ".");
    return box;
  }
  return null;
}

async function runHighlightSearch() {
  const key = hlsView.mode + ":" + hlsView.q;
  if (!hlsView.q) { hlsView.results = null; hlsView.resultsKey = ""; hlsView.error = ""; hlsView.info = null; return; }
  if (key === hlsView.resultsKey) return;
  const all = await ensureHighlights();
  const byKey = new Map(all.map((h) => [hlKey(h), h]));
  try {
    const res = await api(`/api/search?q=${encodeURIComponent(hlsView.q)}&mode=${hlsView.mode}&k=100`);
    // { results, mode, fallback, indexed }; an older server answers the list.
    const out = Array.isArray(res) ? { results: res, mode: hlsView.mode, fallback: null, indexed: -1 } : res;
    hlsView.info = out;
    if (out.fallback === "ollama") markDegraded(true);
    const rows = out.results;
    // Search returns index rows; map them back to full highlights (colour, id,
    // tags) so results render and filter like the rest of the page.
    const seen = new Set();
    hlsView.results = [];
    for (const r of rows) {
      const h = byKey.get(hlKey(r));
      const item = h ? { ...h, score: r.score } : { ...r, color: "yellow", score: r.score };
      const k = hlKey(item);
      if (seen.has(k)) continue;
      seen.add(k);
      item.rank = hlsView.results.length;
      hlsView.results.push(item);
    }
    labelMatches(hlsView.results, out.mode);
    hlsView.error = "";
  } catch (e) {
    hlsView.results = [];
    hlsView.info = null;
    hlsView.error = "Search failed: " + e.message;
  }
  hlsView.resultsKey = key;
}

// How good each search hit is, in words (#174). The server sends results best
// first, with a score where lower is better in both modes (a distance for search
// by meaning, a negative bm25 for keywords), and the raw numbers mean little
// to a reader. So: where each hit falls between the best and the worst score of
// this search, as Strong, Good or Weak, with the number in the tooltip.
function labelMatches(items, mode) {
  const scores = items.map((x) => x.score).filter((s) => typeof s === "number" && isFinite(s));
  if (!scores.length) return;
  const best = Math.min(...scores), worst = Math.max(...scores), span = worst - best;
  const what = mode === "keyword" ? "keyword score" : "distance";
  for (const x of items) {
    if (typeof x.score !== "number" || !isFinite(x.score)) continue;
    const f = span > 1e-9 ? (x.score - best) / span : 0;
    const strength = f <= 1 / 3 ? "strong" : f <= 2 / 3 ? "good" : "weak";
    x.match = {
      strength,
      label: { strong: "Strong match", good: "Good match", weak: "Weak match" }[strength],
      tip: `Compared with the other results of this search. The ${what} is ${x.score.toFixed(2)} (lower is better).`,
    };
  }
}

// Selection bar for "copy as cited quotes". Counts only what is currently
// shown, so a hidden pick can't silently inflate the number.
function updateSelectionBar() {
  const bar = $("#hls-selbar");
  if (!bar) return;
  const n = selectedShown().length;
  bar.hidden = n === 0;
  $("#hls-selcount").textContent = `${n} selected`;
}

function selectedShown() {
  return (hlsView.shown || []).filter((h) => hlsView.selected.has(hlKey(h)));
}

async function copySelectedQuotes() {
  const picked = selectedShown();
  if (!picked.length) return;
  // Group by paper so the pasted block reads as evidence per source.
  const groups = new Map();
  for (const h of picked) {
    if (!groups.has(h.paper_id)) groups.set(h.paper_id, []);
    groups.get(h.paper_id).push(h);
  }
  const blocks = [];
  for (const [pid, items] of groups) {
    const p = lib.byId.get(pid) || {};
    items.sort((a, b) => (a.page || 0) - (b.page || 0));
    const heading = [p.title || items[0].title || pid, (p.year || items[0].year) || ""]
      .filter(Boolean).join(", ");
    blocks.push(`### ${heading}\n\n` + items.map(citedQuote).join("\n"));
  }
  const out = blocks.join("\n");
  try {
    await navigator.clipboard.writeText(out);
    setStatus(`copied ${picked.length} quote${picked.length === 1 ? "" : "s"}`);
  } catch (e) {
    setStatus("clipboard blocked", "error");
  }
}

async function renderHighlightsView() {
  const list = $("#hls-list");
  let all;
  try {
    all = await ensureHighlights();
    await runHighlightSearch();
  } catch (e) {
    list.innerHTML = "";
    list.append(el("p", "muted", "Could not load highlights: " + e.message));
    return;
  }
  if (currentView !== "highlights") return;
  const searching = !!hlsView.q;
  const base = searching ? hlsView.results : all;
  // Narrowing is all client-side on the cached result set, so changing a filter
  // never re-queries the embedding model.
  const kindOf = (h) => (isInkMark(h) ? "ink" : "text");
  const byColorTag = base.filter((h) => (hlsView.color === "all" || hlColorIs(h, hlsView.color))
    && (hlsView.kind === "all" || kindOf(h) === hlsView.kind)
    && (!hlsView.tag || (h.tags || []).includes(hlsView.tag))
    && inYearRange(h));
  const shown = byColorTag.filter((h) => !hlsView.paper || h.paper_id === hlsView.paper);
  hlsView.shown = shown;

  $("#hls-count").textContent = searching
    ? `${shown.length} match${shown.length === 1 ? "" : "es"}`
    : `${shown.length} of ${all.length}`;
  document.querySelectorAll("#hls-group button").forEach((b) =>
    b.setAttribute("aria-pressed", String(b.dataset.group === hlsView.group)));

  // Colour chips (counts reflect the other active filters).
  const colors = $("#hls-colors");
  colors.innerHTML = "";
  const pool = base.filter((h) => (!hlsView.tag || (h.tags || []).includes(hlsView.tag))
    && (!hlsView.paper || h.paper_id === hlsView.paper) && inYearRange(h));
  renderKindChips(pool.filter((h) => hlsView.color === "all" || hlColorIs(h, hlsView.color)), all, kindOf);
  const colorPool = pool.filter((h) => hlsView.kind === "all" || kindOf(h) === hlsView.kind);
  for (const c of ["all", ...HL_ORDER, "custom"]) {
    const n = c === "all" ? colorPool.length : colorPool.filter((h) => hlColorIs(h, c)).length;
    if (c !== "all" && !n && hlsView.color !== c) continue;
    const b = el("button", "chip");
    b.type = "button";
    b.setAttribute("aria-pressed", String(hlsView.color === c));
    if (c !== "all") {
      const d = el("span", c === "custom" ? "dot dot-custom" : "dot");
      if (c !== "custom") d.style.background = HL_SOLID[c];
      b.append(d);
    }
    b.append((c === "all" ? "All colours" : c[0].toUpperCase() + c.slice(1)) + " ", el("span", "chip-n", String(n)));
    b.addEventListener("click", () => { hlsView.color = c; renderHighlightsView(); });
    colors.append(b);
  }

  // Active paper/tag filters, removable.
  const active = $("#hls-active");
  active.innerHTML = "";
  const addActive = (label, clear) => {
    const b = el("button", "chip removable");
    b.type = "button";
    b.append(label + " ", el("span", null, "×"));
    b.setAttribute("aria-label", `Remove filter: ${label}`);
    b.addEventListener("click", clear);
    active.append(b);
  };
  if (hlsView.paper) {
    const p = lib.byId.get(hlsView.paper);
    addActive("Paper: " + ((p && p.title) || hlsView.paper), () => { hlsView.paper = null; syncHlsHash(); renderHighlightsView(); });
  }
  if (hlsView.tag) addActive("Tag: " + hlsView.tag, () => { hlsView.tag = null; syncHlsHash(); renderHighlightsView(); });

  list.innerHTML = "";
  if (hlsView.error) list.append(el("p", "notice", hlsView.error));
  const info = searching && !hlsView.error ? searchNotice(hlsView.info) : null;
  if (info) list.append(info);
  if (!shown.length && !hlsView.error && !(info && info.dataset.empty)) {
    list.append(el("p", "muted", all.length
      ? (searching ? `No highlights match “${hlsView.q}”.` : "No highlights match these filters.")
      : "No highlights yet. Open a paper, select text and click “+ Highlight”."));
  }
  const cards = [];
  if (hlsView.group === "paper") {
    const groups = new Map();
    for (const h of shown) {
      if (!groups.has(h.paper_id)) groups.set(h.paper_id, []);
      groups.get(h.paper_id).push(h);
    }
    // Best paper first when searching: a group is as relevant as its best hit,
    // and results arrive best first, so the group whose best hit came earliest
    // leads (#174; scores are lower-is-better, so never sort by the largest).
    // Otherwise keep the incoming newest-first order.
    const firstRank = (hs) => Math.min(...hs.map((h) => (h.rank == null ? Infinity : h.rank)));
    const ordered = searching
      ? [...groups].sort((a, b) => firstRank(a[1]) - firstRank(b[1]))
      : [...groups];
    for (const [pid, items] of ordered) {
      const sec = el("section", "hl-group");
      const head = el("h2", "hl-group-h");
      const p = lib.byId.get(pid);
      const year = (p && p.year) || items[0].year;
      const a = el("a", null, (p && p.title) || items[0].title || pid);
      a.href = `#/paper/${encodeURIComponent(pid)}`;
      head.append(a);
      if (year) head.append(el("span", "muted", String(year)));
      head.append(el("span", "muted", `${items.length} highlight${items.length === 1 ? "" : "s"}`));
      sec.append(head);
      if (!searching) items.sort((x, y) => (x.page || 0) - (y.page || 0));
      for (const h of items) { const c = highlightCard(h, { showPaper: false, match: searching ? h.match : null, selectable: true }); sec.append(c); cards.push(c); }
      list.append(sec);
    }
  } else {
    for (const h of shown) { const c = highlightCard(h, { match: searching ? h.match : null, selectable: true }); list.append(c); cards.push(c); }
  }
  for (const c of cards) addMoreToggle(c, c.querySelector(".hlc-text"), ".hlc-meta");

  updateSelectionBar();

  // Side panel: counts per paper and the tag cloud.
  const side = $("#hls-bypaper");
  side.innerHTML = "";
  const counts = new Map();
  for (const h of byColorTag) counts.set(h.paper_id, (counts.get(h.paper_id) || 0) + 1);
  for (const [pid, n] of [...counts].sort((a, b) => b[1] - a[1])) {
    const p = lib.byId.get(pid);
    const b = el("button", "bp");
    b.type = "button";
    b.setAttribute("aria-pressed", String(hlsView.paper === pid));
    b.append(el("span", "bp-title", (p && p.title) || pid), el("span", "chip-n", String(n)));
    b.addEventListener("click", () => {
      hlsView.paper = hlsView.paper === pid ? null : pid;
      syncHlsHash();
      renderHighlightsView();
    });
    side.append(b);
  }
  if (!counts.size) side.append(el("p", "muted small", "—"));
  const tags = [...new Set(all.flatMap((h) => h.tags || []))].sort();
  $("#hls-tags-wrap").hidden = !tags.length;
  const tbox = $("#hls-tags");
  tbox.innerHTML = "";
  for (const t of tags) {
    const b = el("button", "chip");
    b.type = "button";
    b.setAttribute("aria-pressed", String(hlsView.tag === t));
    b.textContent = t;
    b.addEventListener("click", () => { hlsView.tag = hlsView.tag === t ? null : t; syncHlsHash(); renderHighlightsView(); });
    tbox.append(b);
  }
}

// Text / ink (#123). Shown once the library has an ink mark; the counts follow
// the other filters, as the colour chips' do.
function renderKindChips(pool, all, kindOf) {
  const box = $("#hls-kinds");
  box.innerHTML = "";
  box.hidden = !all.some(isInkMark) && hlsView.kind === "all";
  if (box.hidden) return;
  for (const [k, label] of [["all", "All kinds"], ["text", "Text"], ["ink", "Ink"]]) {
    const n = k === "all" ? pool.length : pool.filter((h) => kindOf(h) === k).length;
    const b = el("button", "chip");
    b.type = "button";
    b.dataset.kind = k;
    b.setAttribute("aria-pressed", String(hlsView.kind === k));
    b.append(label + " ", el("span", "chip-n", String(n)));
    b.addEventListener("click", () => { hlsView.kind = k; syncHlsHash(); renderHighlightsView(); });
    box.append(b);
  }
}

function syncHlsHash() {
  const p = new URLSearchParams();
  if (hlsView.q) p.set("q", hlsView.q);
  if (hlsView.paper) p.set("paper", hlsView.paper);
  if (hlsView.tag) p.set("tag", hlsView.tag);
  if (hlsView.kind !== "all") p.set("kind", hlsView.kind);
  const qs = p.toString();
  history.replaceState(null, "", "#/highlights" + (qs ? "?" + qs : ""));
}

function exportHighlightsMarkdown() {
  const shown = hlsView.shown || [];
  if (!shown.length) { setStatus("nothing to export"); return; }
  const groups = new Map();
  for (const h of shown) {
    if (!groups.has(h.paper_id)) groups.set(h.paper_id, []);
    groups.get(h.paper_id).push(h);
  }
  let md = `# Highlights\n\n_Exported from MonalLab, ${new Date().toISOString().slice(0, 10)}_\n`;
  for (const [pid, items] of groups) {
    const p = lib.byId.get(pid) || {};
    md += `\n## ${p.title || pid}\n\n${byline(p)}${p.venue ? ". " + p.venue : ""}\n\n`;
    for (const h of items) {
      md += `> ${hlQuoteText(h)}\n\np. ${h.page || "?"}${(h.tags || []).length ? " · " + h.tags.map((t) => "#" + t).join(" ") : ""}\n`;
      if (h.note && h.text) md += `\nNote: ${h.note}\n`;
      md += "\n";
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([md], { type: "text/markdown" }));
  a.download = "monallab-highlights.md";
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

// ---- Reader: Info tab -----------------------------------------------------------

function renderPaperInfo() {
  const dl = $("#paper-info");
  dl.innerHTML = "";
  const p = state.paper;
  if (!p) return;
  const row = (k, v) => { dl.append(el("dt", null, k)); const dd = el("dd"); if (v instanceof Node) dd.append(v); else dd.textContent = v; dl.append(dd); };
  row("Title", p.title || p.paper_id);
  row("Authors", (p.authors || []).join(", ") || "—");
  row("Year", p.year ? String(p.year) : "—");
  row("Venue", p.venue || "—");
  if (p.doi) {
    const a = el("a", null, p.doi);
    a.href = "https://doi.org/" + p.doi;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    row("DOI", a);
  }
  // Settable here as well as from the paper list, per #62.
  row("Status", statusSelect(p, () => {
    if (currentView === "papers") renderPapers();
  }));
  row("arXiv", arxivControls(p));
  row("Library", p.tier === "private" ? "Private" : "Open access");
  row("PDF", p.has_pdf ? "On disk" : "Missing");
  row("Highlights", String((p.highlights || []).filter(hlListed).length));
  const inClaims = [...new Map(claimsFor(p.paper_id).map((x) => [x.claim.id, x.claim])).values()];
  if (inClaims.length) {
    const box = el("span", "info-claims");
    for (const cl of inClaims) {
      const a = el("a", "hl-claim", clShort(cl.text, 48));
      a.setAttribute("href", `#/claims?c=${encodeURIComponent(cl.id)}`);
      box.append(a);
    }
    row("Claims", box);
  }
  if (p.uses && (p.uses.experiments.length || p.uses.datasets.length)) row("Experiments", usesLinks(p.uses));
  const c = state.cites;
  // Two sources count references (#176): this one is the PDF's own list; the
  // Cites tab shows what OpenAlex knows. Say which is which.
  row("References", c && c.byKey.size
    ? `${c.byKey.size} in the PDF's reference list (${c.style === "numeric" ? "numbered" : "author–year"})`
    : "None found in the PDF");
  // How it cites, if known: the list above is read with that style first.
  const fmt = citeFormatSelect(p.cite_format || "", async (v) => {
    fmt.disabled = true;
    try {
      await setCiteFormat(p.paper_id, v);
      setStatus(v ? `References read as ${v === "numeric" ? "numbered" : "author–year"}.` : "References detected again.");
    } catch (e) {
      fmt.value = p.cite_format || "";
      setStatus("Couldn't save how it cites: " + e.message, "error");
    } finally {
      fmt.disabled = false;
    }
  }, true);
  fmt.setAttribute("aria-label", "How this paper cites its references");
  row("Cites as", fmt);
  row("Paper ID", p.paper_id);
  // Under a "Delete" label, the buttons say what goes: the PDF only, or the
  // paper and its highlights. (The paper list's ⋯ menu keeps the full names.)
  row("Delete", removeButtons(p, { short: true }));
}

// ---- Deleting a PDF or a paper, into the trash (#81) --------------------------
// Two separate actions: the sidecar (highlights, notes) is the asset and the
// PDF is replaceable. Both confirm first with the exact files and what is
// lost, move files to .monal/trash rather than unlinking them, and offer Undo.

const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB`
  : `${(n / 1048576).toFixed(1)} MB`);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The two deletes. `short`: for a row already labelled "Delete" (the Info tab),
// the buttons name only what goes.
function removeButtons(p, { short = false } = {}) {
  const wrap = el("span", "remove-acts");
  const title = p.title || p.paper_id;
  if (p.has_pdf) {
    const b = el("button", "remove-act", short ? "PDF only" : "Delete PDF");
    b.type = "button";
    // The visible text is in the name (WCAG 2.5.3); the name says which paper.
    b.setAttribute("aria-label", short ? `Delete the PDF only, of ${title}` : `Delete PDF of ${title}`);
    b.title = "Move this paper's PDF to the trash; its highlights stay";
    b.addEventListener("click", (e) => { e.stopPropagation(); deleteFromLibrary(p.paper_id, true); });
    wrap.append(b);
  }
  const d = el("button", "remove-act danger", short ? "Paper and highlights" : "Delete");
  d.type = "button";
  d.setAttribute("aria-label", short ? `Delete the paper and highlights of ${title}` : `Delete ${title}`);
  d.title = "Move this paper, its PDF and its highlights to the trash";
  d.addEventListener("click", (e) => { e.stopPropagation(); deleteFromLibrary(p.paper_id, false); });
  wrap.append(d);
  return wrap;
}

// In the paper list the same actions sit behind a "⋯" button, so that deleting
// isn't the loudest thing in every row. One menu is open at a time.
let rowMenu = null; // { button, box }

function closeRowMenu(refocus) {
  if (!rowMenu) return;
  const { button, box } = rowMenu;
  rowMenu = null;
  box.remove();
  button.setAttribute("aria-expanded", "false");
  if (refocus) button.focus();
}

function openRowMenu(button, p) {
  closeRowMenu();
  const box = el("div", "row-menu");
  box.setAttribute("role", "menu");
  box.setAttribute("aria-label", `Actions for ${p.title || p.paper_id}`);
  const item = (label, fn) => {
    const b = el("button", null, label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", fn);
    box.append(b);
  };
  item("Open in Reader", () => { location.hash = paperHref(p); });
  item("Show details", () => showPaperDetail(p.paper_id));
  item("Copy citation", () => copyPaperCitation(p));
  if (p.n_highlights) {
    item("Show its highlights", () => { location.hash = "#/highlights?paper=" + encodeURIComponent(p.paper_id); });
  }
  if (p.has_pdf) item("Export annotated PDF", () => exportAnnotatedPdf(p.paper_id));
  if (canFetchPdf(p)) item("Download the PDF", () => downloadPdfFor(p));
  if (!p.has_pdf) {
    item("Find the PDF (Google Scholar)", () => {
      window.open("https://scholar.google.com/scholar?q=" + encodeURIComponent(p.title || p.paper_id), "_blank", "noopener");
    });
  }
  if (projView.projects.length > 1) {
    item("Copy to project…", () => copyToProject({ papers: [p.paper_id] }, `“${p.title || p.paper_id}”`));
  }
  if (projView.active) item(`Remove from ${projName()}`, () => removeFromProject(p));
  const removes = removeButtons(p);
  for (const b of removes.querySelectorAll("button")) b.setAttribute("role", "menuitem");
  box.append(removes);
  // Closed first: the confirmation blocks, and the row may be gone after it.
  box.addEventListener("click", () => closeRowMenu(), true);
  box.addEventListener("click", (e) => e.stopPropagation()); // not a row click
  box.addEventListener("keydown", (e) => {
    const items = [...box.querySelectorAll("button")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });
  button.parentNode.append(box);
  button.setAttribute("aria-expanded", "true");
  rowMenu = { button, box };
  // Fixed, because the table's wrapper scrolls and would clip it; above the
  // button when there is no room below.
  const r = button.getBoundingClientRect();
  const h = box.offsetHeight || 0;
  const below = r.bottom + 4 + h <= window.innerHeight;
  box.style.top = `${below ? r.bottom + 4 : r.top - 4 - h}px`;
  box.style.left = `${Math.max(8, r.right - (box.offsetWidth || 0))}px`;
  box.querySelector("button").focus();
}

function rowMenuCell(p) {
  const td = el("td", "row-menu-cell");
  const b = el("button", "row-menu-btn", "⋯");
  b.type = "button";
  b.setAttribute("aria-label", `Actions for ${p.title || p.paper_id}`);
  b.setAttribute("aria-expanded", "false");
  b.title = "More actions";
  b.addEventListener("click", () => {
    if (rowMenu && rowMenu.button === b) closeRowMenu(); else openRowMenu(b, p);
  });
  td.append(b);
  return td;
}

// The confirmation, built from the server's plan of what would move.
function deleteMessage(plan, pdfOnly) {
  const files = plan.files.map((f) => `  ${f.path.split("/").pop()}  (${fmtSize(f.bytes)})`).join("\n");
  const head = pdfOnly ? `Move the PDF of “${plan.title}” to the trash?` : `Move “${plan.title}” to the trash?`;
  let fate;
  if (pdfOnly) fate = `The paper and its ${plural(plan.n_highlights, "highlight")} stay.`;
  else if (plan.highlights_lost) {
    fate = `Its ${plural(plan.highlights_lost, "highlight")} and their notes go with it, and leave search.`;
  } else fate = "It has no highlights.";
  const priv = plan.tier === "private" ? "\nThis is a private paper." : "";
  return `${head}\n\n${files}\n\n${fate}${priv}\n\n`
    + "You can undo this straight after, or later with `monal trash restore`.";
}

async function deleteFromLibrary(paperId, pdfOnly) {
  const id = encodeURIComponent(paperId);
  let plan;
  try {
    plan = await api(`/api/papers/${id}/delete-plan?pdf_only=${pdfOnly}`);
  } catch (e) {
    setStatus(featureError(e, "Deleting"), "error");
    return;
  }
  if (!plan.files.length) { setStatus("This paper has no PDF on disk."); return; }
  const [head, ...rest] = deleteMessage(plan, pdfOnly).split("\n");
  if (!await appConfirm({ title: head, message: rest.join("\n").trim(), ok: "Move to trash", danger: true })) return;
  let out;
  try {
    out = await api(pdfOnly ? `/api/papers/${id}/pdf` : `/api/papers/${id}`, { method: "DELETE" });
  } catch (e) {
    setStatus("delete failed: " + e.message, "error");
    return;
  }
  await afterRemoval(paperId, pdfOnly);
  showUndo(pdfOnly ? `PDF of “${plan.title}” moved to the trash.` : `“${plan.title}” moved to the trash.`,
    out.entry, paperId);
}

// Bring every view in line without a reload.
async function afterRemoval(paperId, pdfOnly) {
  const open = state.paperId === paperId;
  if (open && !pdfOnly) {
    // The paper is gone: leave the reader rather than show a dead page.
    teardownPdf();
    state.paperId = null;
    state.paper = null;
    if (currentView === "reader") location.hash = "#/papers";
  }
  try { await refreshLibrary(); } catch (e) { setStatus(e.message, "error"); }
  if (open && pdfOnly) await openPaper(paperId); // shows "no PDF on disk", with the highlights
}

// ---- Trash ------------------------------------------------------------------------
// Deleted papers, PDFs and highlights wait here for the project's retention
// (Settings; 30 days by default), then the server deletes them for good.
// Restore puts one back; "Delete now" and "Empty trash" delete for good, after
// asking.

function setChildren(node, ...kids) {
  node.innerHTML = "";
  node.append(...kids);
}

const TRASH_KIND = { highlight: "Highlight", paper: "Paper", pdf: "PDF only", experiment: "Experiment", dataset: "Dataset", note: "Note", project: "Project", writing: "Writing" };
const trashView = { days: null, count: 0 };

function daysLeft(m, now = Date.now()) {
  if (!m.expires_at) return null;
  return Math.max(0, Math.ceil((Date.parse(m.expires_at) - now) / 86400000));
}

async function renderTrashView() {
  const list = $("#tr-list");
  let entries;
  try {
    if (trashView.days == null) trashView.days = (await api("/api/trash/settings")).days;
    entries = await api("/api/trash");
  } catch (e) {
    setChildren(list, el("p", "tr-empty", featureError(e, "The trash")));
    return;
  }
  const days = trashView.days;
  const settings = el("a", null, "Settings");
  settings.href = "#/settings";
  setChildren($("#tr-intro"), ...(days > 0
    ? [`Deleted papers, PDFs and highlights stay here for ${plural(days, "day")}, then they are deleted for good. `
      + "Restore puts one back where it was. Change how long in ", settings, "."]
    : ["Deleted papers, PDFs and highlights stay here until you empty the trash. "
      + "Restore puts one back where it was. Change this in ", settings, "."]));
  $("#tr-count").textContent = entries.length ? plural(entries.length, "item") : "";
  trashView.count = entries.length;
  $("#tr-empty").hidden = !entries.length;
  if (!entries.length) {
    setChildren(list, el("p", "tr-empty", "Nothing in the trash."));
    return;
  }
  setChildren(list, ...entries.map(trashRow));
}

function trashRow(m) {
  const row = el("div", "tr-row");
  row.dataset.entry = m.entry;
  row.append(el("span", "tr-kind", TRASH_KIND[m.kind] || m.kind));
  const body = el("div", "tr-body");
  if (m.kind === "highlight") {
    const h = m.highlight || {};
    const ink = h.kind === "ink";
    body.append(el("p", "tr-quote" + (ink ? " ink" : ""), ink ? "✎ " + (h.note || "A mark on the page") : h.text || h.note || ""));
    body.append(el("div", "tr-from", `${m.title || m.paper_id}${h.page ? `, p. ${h.page}` : ""}`));
  } else {
    body.append(el("div", "tr-title", m.title || m.paper_id));
    if (m.kind === "paper" && m.n_highlights) body.append(el("div", "tr-from", `with ${plural(m.n_highlights, "highlight")}`));
    if (m.kind === "dataset" && (m.used_by || []).length) {
      body.append(el("div", "tr-from", `used by ${plural(m.used_by.length, "experiment")}; Restore links it to them again`));
    }
  }
  const when = el("div", "tr-when", `Deleted ${timeAgo(Date.parse(m.deleted_at)).toLowerCase()}`);
  const left = daysLeft(m);
  if (left != null) {
    when.append(". ");
    when.append(el("span", left <= 3 ? "tr-soon" : null,
      left === 0 ? "Deleted for good today" : `Deleted for good in ${plural(left, "day")}`));
  }
  body.append(when);
  const restore = el("button", "tr-act", "Restore");
  restore.type = "button";
  restore.setAttribute("aria-label", `Restore ${m.kind === "highlight" ? "highlight from " : ""}${m.title || m.paper_id}`);
  restore.addEventListener("click", async () => {
    restore.disabled = true;
    try {
      await restoreEntry(m.entry, m.paper_id);
    } catch (e) {
      restore.disabled = false;
      setStatus("could not restore: " + e.message, "error");
    }
  });
  const forGood = el("button", "tr-act danger", "Delete now");
  forGood.type = "button";
  forGood.setAttribute("aria-label", `Delete ${m.kind === "highlight" ? "highlight from " : ""}${m.title || m.paper_id} for good`);
  forGood.addEventListener("click", () => confirmStrip(row,
    "Delete this for good? This can't be undone.", "Delete for good", async () => {
      try {
        await api(`/api/trash/${encodeURIComponent(m.entry)}`, { method: "DELETE" });
        setStatus("Deleted for good.");
      } catch (e) {
        setStatus("could not delete: " + e.message, "error");
      }
      await renderTrashView();
    }, forGood));
  const acts = el("div", "tr-acts");
  acts.append(restore, forGood);
  row.append(body, acts);
  return row;
}

$("#tr-empty").addEventListener("click", () => confirmStrip($("#tr-empty").closest(".page-head"),
  `Delete ${plural(trashView.count, "item")} for good? This can't be undone.`, "Delete for good", emptyTrash,
  $("#tr-empty")));

// Put a trash entry back (Undo, or Restore on the Trash page) and bring every
// view that shows it up to date. Says when search needs a Reindex.
async function restoreEntry(entry, paperId) {
  const r = await api(`/api/trash/${encodeURIComponent(entry)}/restore`, { method: "POST" });
  if (r.kind === "experiment" || r.kind === "dataset") {
    // Back in its list (and a dataset on the experiments that used it).
    if (currentView === "experiments") await renderExperimentsView();
    else if (currentView === "datasets") await renderDatasetsView();
    if (currentView === "trash") await renderTrashView();
    setStatus(`Restored “${r.title}”.`);
    return r;
  }
  if (r.kind === "highlight") {
    if (state.paperId === paperId && state.paper) await refreshCurrentPaperMeta(); // also the library
    else await refreshLibrary();
    if (currentView === "highlights") await renderHighlightsView();
  } else {
    await refreshLibrary();
    if (state.paperId === paperId) await openPaper(paperId); // the PDF is back
  }
  if (currentView === "trash") await renderTrashView();
  const reindex = (r.kind === "paper" && r.n_highlights) || (r.index && r.index.note);
  setStatus(reindex
    ? "Restored. Reindex (Ctrl K, then “Rebuild the search index”) to make it searchable again." : "Restored.");
  return r;
}

function showUndo(msg, entry, paperId) {
  setStatus(msg);
  if (!entry) return; // nothing kept to put back
  const b = el("button", "status-undo", "Undo");
  b.type = "button";
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      await restoreEntry(entry, paperId);
    } catch (e) {
      b.disabled = false;
      setStatus("undo failed: " + e.message, "error");
    }
  });
  $("#status").append(" ", b);
}

const PANEL_TABS = [
  ["#tab-notes", "#tabpanel-notes"],
  ["#tab-outline", "#tabpanel-outline"],
  ["#tab-figs", "#tabpanel-figs"],
  ["#tab-cites", "#tabpanel-cites"],
  ["#tab-hl", "#tabpanel-hl"],
  ["#tab-info", "#tabpanel-info"],
];

// The tab you last chose opens the next paper too; Notes to begin with.
const RD_TAB_KEY = "monal-reader-tab";
function rememberReaderTab(which) { try { localStorage.setItem(RD_TAB_KEY, which); } catch (e) { /* not kept */ } }
function rememberedReaderTab() {
  let t = null;
  try { t = localStorage.getItem(RD_TAB_KEY); } catch (e) { /* storage blocked */ }
  return PANEL_TABS.some(([tab]) => tab === t) ? t : "#tab-notes";
}

function selectTab(which, quiet = false) {
  if (panelFolded() && !quiet) unfoldPanel(); // showing a tab shows its content
  for (const [tab, panel] of PANEL_TABS) {
    const on = tab === which;
    $(tab).setAttribute("aria-selected", String(on));
    $(tab).tabIndex = on ? 0 : -1;
    $(panel).hidden = !on;
  }
  syncLayoutControls();
}

// ---- Open a paper ----------------------------------------------------------

async function openPaper(paperId, jumpPage) {
  state.paperId = paperId;
  state.paper = null;
  let paper;
  try {
    paper = await api(`/api/papers/${encodeURIComponent(paperId)}`);
  } catch (e) {
    teardownPdf();
    resetToolbar();
    $("#paper-title").textContent = "Paper not found";
    $("#pages").innerHTML = "";
    $("#pages").appendChild(el("div", "empty", `Could not open “${paperId}”: ${e.message}`));
    $("#highlights").innerHTML = "";
    $("#paper-info").innerHTML = "";
    return;
  }
  if (state.paperId !== paperId) return; // another paper was opened meanwhile
  state.paper = paper;
  $("#paper-title").textContent = paper.title || paper.paper_id;
  if (currentView === "reader") document.title = `${paper.title || paper.paper_id} · MonalLab`;
  // Resume where you stopped unless the link names a page.
  const mem = readingMemory()[paperId];
  if (!jumpPage && mem && mem.page > 1) jumpPage = mem.page;
  rememberReading(paperId, jumpPage || 1);
  renderHighlights();
  renderPaperInfo();
  rnLoad();
  hideCiteCard();
  // Parsed in the background: the first call pays the PDF parse, and markers
  // appear once it lands. Never block opening the paper on it.
  loadCitations(paperId);
  loadOutline(paperId);
  loadFigures(paperId);
  loadCitegraph(paperId);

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
  clearThumbCache(); // these canvases were rasterised from the outgoing document
  // Ink previews of this paper may still be rendering from the outgoing document.
  if (state.paperId) forgetInkPages(state.paperId);
  resetEquations();  // text items and any open dialog belong to the outgoing PDF
  if (state.pdfDoc) { try { state.pdfDoc.destroy(); } catch (e) { /* ignore */ } }
  state.pdfDoc = null;
  state.pages = [];
  if (ink.tool) setInkTool(null); // a new paper starts in text selection
  closeInkPop();
  syncInkDock();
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
    syncInkDock();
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
      const entry = {
        num, div, base, rendered: false, rendering: false, hlLayer: null, citeLayer: null, inkLayer: null,
      };
      state.pages.push(entry);
      state.io.observe(div);
    }
    updateZoomLabel();
    setStatus("");
    state.pendingPage = null;
    if (jumpPage) {
      // The page the link names stays the target while the reader settles (the
      // menu folding to icons re-fits the pages), until you scroll yourself.
      state.pendingPage = jumpPage;
      gotoPage(jumpPage, true);
      setTimeout(() => { if (state.pendingPage === jumpPage) state.pendingPage = null; }, 2500);
    }
  } catch (e) {
    $("#toolbar").hidden = true;
    if (e && e.name === "MissingPDFException") {
      pagesEl.innerHTML = "";
      const empty = el("div", "empty",
        "No PDF on disk for this paper — highlights can still be viewed.");
      const p = lib.byId.get(state.paperId) || state.paper;
      if (p && canFetchPdf({ ...p, has_pdf: false })) {
        const get = el("button", "empty-act", "Download the PDF");
        get.type = "button";
        get.addEventListener("click", () => downloadPdfFor({ ...p, paper_id: state.paperId }, get));
        empty.append(el("br"), get);
      }
      pagesEl.appendChild(empty);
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
    p.near = e.isIntersecting; // within a viewport: the pages worth measuring
    if (e.isIntersecting) {
      if (!p.rendered) renderPage(p);
    } else if (p.rendered) {
      freePage(p);
    } else if (!p.rendering) {
      // A re-fit left this page its old picture (keepStale) and it is now far
      // away: nothing will draw it soon, so let that picture's memory go too.
      dropStale(p);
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
  // Measure only the pages the observer says are near (a few, not hundreds);
  // until it has reported, all of them.
  const near = state.pages.filter((p) => p.near);
  let best = null;
  for (const p of near.length ? near : state.pages) {
    const r = p.div.getBoundingClientRect();
    if (r.top <= line) best = p;
    if (r.top <= line && r.bottom >= line) return p;
  }
  return best;
}

function updateCurrentPageFromScroll() {
  // A hidden reader reports every page at 0,0, which reads as "page 1" and
  // would overwrite where you actually stopped.
  if (currentView !== "reader") return;
  const p = pageAtReadingLine();
  if (p) setCurrentPage(p.num);
}

// Release a far-off-screen page's memory. The div keeps its explicit
// width/height (set at render time), so scroll position stays put; the page
// re-renders from scratch when it scrolls back into view.
function freePage(p) {
  // Drop the backing store of every canvas, a stale one (keepStale) included.
  for (const canvas of p.div.querySelectorAll("canvas")) { canvas.width = 0; canvas.height = 0; }
  p.div.innerHTML = "";
  p.hlLayer = null;
  p.citeLayer = null;
  p.inkLayer = null;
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

    // Citation markers sit *above* the text layer so they can be hovered,
    // clicked and tab-focused (like PDF.js's own annotation layer). The layer
    // itself is pointer-transparent; only the small markers take events.
    const citeLayer = el("div", "cite-layer");
    p.citeLayer = citeLayer;

    // Ink marks (#121) sit above the text: visible over it, but pointer-
    // transparent until a markup tool is on (then above the citation markers).
    const inkLayer = makeInkLayer(p);

    p.div.appendChild(canvas);
    p.div.appendChild(hlLayer);
    p.div.appendChild(textLayer);
    p.div.appendChild(inkLayer);
    p.div.appendChild(citeLayer);

    await page.render({
      canvasContext: canvas.getContext("2d"),
      viewport,
      transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null,
    }).promise;
    // The sharp picture is drawn: the stretched one can go. Unless a newer
    // re-fit has since put this canvas in its own stale layer: then the page's
    // stretched picture stays until that re-fit's render is drawn.
    if (canvas.parentNode === p.div) dropStale(p);

    const textContent = await page.getTextContent();
    // Await the text layer: the citation scan reads its spans, so it has to
    // exist first (highlights don't depend on it).
    const textTask = pdfjsLib.renderTextLayer({
      // textContentSource, not textContent: the latter is deprecated in
      // PDF.js 3 and logs a warning on every page render.
      textContentSource: textContent, container: textLayer, viewport, textDivs: [],
    });
    drawPageHighlights(p);
    drawPageInk(p);
    try {
      await textTask.promise;
    } catch (e) {
      // A cancelled text layer (page freed mid-render) is not a render failure.
    }
    if (p.citeLayer === citeLayer) {
      drawPageCitations(p);
      placeUnplacedHighlights(p);
    }
    p.rendered = true;
    // An equation/figure capture in progress covers pages as they (re)render.
    if (activeCapture) activeCapture.addPage(p);
  } catch (e) {
    // A render failure on the raw file is the real broken-xref signal (metadata
    // reads fine, content doesn't) — repair the whole document and reload once.
    dropStale(p);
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
  markCurrentSection();
  markHereCards();
  rememberReading(state.paperId, num, state.pages.length);
  const input = $("#pg-num");
  if (document.activeElement !== input) input.value = num;
}

function gotoPage(num, instant = false) {
  num = Math.max(1, Math.min(state.pages.length, num | 0));
  const p = state.pages[num - 1];
  if (p) p.div.scrollIntoView({ behavior: instant ? "auto" : "smooth", block: "start" });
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
  // A page a link asked for wins over wherever the scroll happens to be.
  const pending = state.pendingPage && state.pages[state.pendingPage - 1];
  const anchor = pending || pageAtReadingLine() || state.pages[state.currentPage - 1];
  const prevTop = anchor && !pending ? anchor.div.getBoundingClientRect().top - refTop : 0;

  state.scale = clampScale(newScale);
  if (!keepFit) { state.fitMode = null; saveZoom(); }
  for (const p of state.pages) {
    // Re-render crisply at the new scale, but keep the old picture, stretched,
    // until the new one is drawn: emptying the page first showed blank paper
    // for a moment, a flash on every zoom and every panel fold or unfold.
    const stale = keepStale(p, prevScale);
    sizePage(p.div, p.base);
    p.div.innerHTML = "";
    if (stale) p.div.append(stale);
    p.rendered = false;
    p.rendering = false;
    p.hlLayer = null;
    p.citeLayer = null;
    p.inkLayer = null;
  }
  hideCiteCard(); // its marker is gone; the card would dangle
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

// The page's current picture as one layer, scaled from the zoom it was drawn at
// to the new one, shown under nothing and taking no pointer events; renderPage
// removes it once the new canvas is drawn. A page rescaled again before that
// keeps its first stale layer (rescaled), not a picture of a stretched picture.
function keepStale(p, prevScale) {
  let stale = p.div.querySelector(".page-stale");
  if (!stale) {
    if (!p.div.querySelector("canvas")) return null; // not drawn: nothing to keep
    stale = el("div", "page-stale");
    stale.setAttribute("aria-hidden", "true");
    stale.dataset.scale = String(prevScale);
    // The size it was drawn at; the transform scales it to the new one.
    stale.style.width = p.div.style.width;
    stale.style.height = p.div.style.height;
    // Only the picture and the marks on it; text and markers are rebuilt.
    for (const n of [...p.div.children]) {
      if (n.tagName === "CANVAS" || n.classList.contains("hl-layer") || n.classList.contains("ink-layer")) stale.append(n);
    }
  }
  const drawnAt = Number(stale.dataset.scale) || prevScale;
  stale.style.transform = `scale(${state.scale / drawnAt})`;
  return stale;
}
function dropStale(p) {
  const stale = p.div.querySelector(".page-stale");
  if (!stale) return;
  for (const c of stale.querySelectorAll("canvas")) { c.width = 0; c.height = 0; }
  stale.remove();
}

function updateZoomLabel() {
  $("#zoom-pct").textContent = Math.round(state.scale * 100) + "%";
}

function zoomBy(factor) { applyScale(state.scale * factor); }

function fitToWidth() {
  state.fitMode = "width";
  saveZoom();
  if (state.pages.length) applyScale(fitScale(state.pages[0].base), true);
}

function fitToPage() {
  state.fitMode = "page";
  saveZoom();
  if (state.pages.length) applyScale(fitPageScale(state.pages[0].base), true);
}

// ---- Saved-highlight overlays ----------------------------------------------

// A figure or table saved as an area highlight (detected or added by hand): its
// tag, and its text as the gallery writes it, "Figure 2: caption". A passage you
// merely tagged "figure" keeps its fill.
const isFigureBox = (h) => (h.tags || []).some((t) => t === "figure" || t === "table")
  && /^(?:fig(?:ure)?\.?|table)\s*S?\d{1,3}[A-Za-z]?\s*:/i.test(h.text || "");

// Paint every saved highlight that belongs to page `p`. Rects are fractions of
// the page, so percentage positioning tracks any zoom level for free.
function drawPageHighlights(p) {
  if (!p || !p.hlLayer) return;
  p.hlLayer.innerHTML = "";
  const hls = (state.paper && state.paper.highlights) || [];
  for (const h of hls) {
    if (h.page !== p.num || !Array.isArray(h.rects)) continue;
    if (h.kind === "ink") continue; // drawn by drawPageInk; its rects is only a box
    for (const r of h.rects) {
      const d = el("div", "hl-rect");
      d.style.left = (r.x * 100) + "%";
      d.style.top = (r.y * 100) + "%";
      d.style.width = (r.w * 100) + "%";
      d.style.height = (r.h * 100) + "%";
      if (isFigureBox(h)) {
        // A saved figure or table: a thin frame, not a wash of colour over
        // the whole artwork (which also got in the way of annotating it).
        d.classList.add("hl-area");
        d.style.borderColor = hlSolid(h.color);
      } else {
        d.style.background = hlFill(h.color, h.opacity);
      }
      d.title = h.text || h.note || "";
      p.hlLayer.appendChild(d);
    }
  }
}

// Briefly outline one saved highlight after jumping to it, so you can see
// which passage the evidence view sent you to (#58). Waits for the page to
// render, since the rect overlay only exists once it has.
async function flashHighlight(hid, tries = 24) {
  const hls = (state.paper && state.paper.highlights) || [];
  const h = hls.find((x) => x.id === hid);
  if (!h || !h.page) return;
  gotoPage(h.page);
  const p = state.pages[h.page - 1];
  for (let i = 0; i < tries && (!p || !p.hlLayer); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!p || !p.hlLayer) return;
  for (const r of h.rects || []) {
    const d = el("div", "hl-flash");
    d.style.left = (r.x * 100) + "%";
    d.style.top = (r.y * 100) + "%";
    d.style.width = (r.w * 100) + "%";
    d.style.height = (r.h * 100) + "%";
    p.hlLayer.appendChild(d);
    // Remove after the animation so a re-render isn't left with stale nodes.
    setTimeout(() => d.remove(), 2200);
  }
  const first = (h.rects || [])[0];
  if (first) {
    p.div.scrollIntoView({ block: "center" });
  }
}

function redrawAllHighlights() {
  for (const p of state.pages) if (p.rendered) { drawPageHighlights(p); drawPageInk(p); }
}

// ---- Freehand markup (#121) ---------------------------------------------------
// Ink marks are highlights of kind "ink" (#120): vector strokes in page
// fractions. Each rendered page gets an SVG ink layer whose viewBox is the
// page's own size at scale 1, so marks stay sharp and aligned at every zoom
// without redrawing. The layer only takes the pointer while a markup tool is
// on; otherwise text selection and citation cards work as before.

const SVG_NS = "http://www.w3.org/2000/svg";
const INK_TOOLS = [
  // [id, label, key while marking up]
  ["text", "Text", ""],
  ["pen", "Pen", "P"],
  ["highlighter", "Highlighter", "H"],
  ["underline", "Underline", ""],
  ["box", "Box", ""],
  ["ellipse", "Ellipse", ""],
  ["arrow", "Arrow", ""],
  ["eraser", "Eraser", "E"],
];
// Two tools draw on the page. Highlight saves what you draw to Highlights, in
// the highlight colours; Annotate PDF only marks the page (a mark stays out of
// the lists), with all the shapes and pen colours.
const INK_MODES = {
  highlight: { label: "Highlight", tools: ["pen", "highlighter", "underline", "eraser"] },
  annotate: { label: "Annotate PDF", tools: ["pen", "highlighter", "underline", "box", "ellipse", "arrow", "eraser"] },
};
// [id, stroke colour, the highlight colour name it files under]
const INK_COLORS = [
  ["red", "#c0392b", "pink"],
  ["orange", "#d35400", "orange"],
  ["green", "#1e8449", "green"],
  ["blue", "#2c5fb8", "blue"],
  ["yellow", "#f4c430", "yellow"],
];
// The width slider runs 1..10; each family maps it onto its own range of
// widths, as fractions of the page width.
const INK_SIZE_MAX = 10;
const INK_WIDTH_RANGE = {
  line: [0.001, 0.008],
  highlighter: [0.005, 0.03],
};
const INK_PREFS_KEY = "monallab.ink.v3"; // colours, palettes and widths per tool, per browser
// The Highlight tool's colours are the highlight colours.
const HL_INK_COLORS = () => HL_ORDER.map((n) => [n, HL_SOLID[n], n]);
const INK_PALETTE_DEFAULT = { annotate: () => INK_COLORS.map((c) => c[0]), highlight: () => [...HL_ORDER] };
// The Highlight tool and the text popover are one highlighter: one colour
// (state.hlColor) from one palette (state.hlPalette), whichever you pick in.
function sharedHlPrefs() {
  const pr = inkPrefsFor("yellow", "yellow", INK_PALETTE_DEFAULT.highlight());
  pr.color = {
    get line() { return state.hlColor; }, set line(c) { setHlColor(c); },
    get highlighter() { return state.hlColor; }, set highlighter(c) { setHlColor(c); },
  };
  Object.defineProperty(pr, "palette", {
    get() { return state.hlPalette; }, set(v) { state.hlPalette = v; }, enumerable: true,
  });
  pr.last = "highlighter";
  return pr;
}
const inkPrefsFor = (line, highlighter, palette = INK_PALETTE_DEFAULT.annotate()) => ({
  color: { line, highlighter },
  palette,                               // five swatches: a preset name or "#rrggbb"
  size: { line: 3, highlighter: 4 },     // the width slider, 1..INK_SIZE_MAX
  last: "pen",                           // what the tool's button turns on
});
const INK_MAX_POINTS = 5000; // the server's limit per mark (#120)
const INK_SHAPES = new Set(["underline", "box", "ellipse", "arrow"]);

const ink = {
  tool: null,        // null = text selection; otherwise a tool id
  mode: "annotate",  // which tool: "highlight" or "annotate" (INK_MODES)
  // Each tool keeps its own colours, widths and last tool; `color`, `size`
  // and `last` below are the current tool's (see setInkMode).
  prefs: { annotate: inkPrefsFor("red", "yellow"), highlight: sharedHlPrefs() },
  last: "pen",
  // A palette entry: a preset's name, or "#rrggbb" from the colour picker.
  color: null,
  size: null,
  drawing: null,     // the stroke being drawn: { page, tool, color, width, points, el }
  undo: [],          // ids of marks made in this session, newest last
  erasing: null,     // the eraser drag under way: { id } of its pointer
  erased: new Set(), // marks being erased by the current eraser drag
  pen: false,        // a stylus has drawn here: from now on touch scrolls (#122)
  touches: new Map(), // touch pointers on the pages: id -> { x, y }
  pinch: null,       // a two-finger zoom under way: { dist, ratio }
  lastPointer: "",   // pointerType of the last press on a page
};

ink.color = ink.prefs.annotate.color;
ink.size = ink.prefs.annotate.size;

// Switch between the Highlight and Annotate PDF tools (each with its settings).
function setInkMode(mode) {
  if (!INK_MODES[mode] || mode === ink.mode) return;
  ink.prefs[ink.mode].last = ink.last;
  ink.mode = mode;
  const pr = ink.prefs[mode];
  ink.color = pr.color;
  ink.size = pr.size;
  ink.last = pr.last;
  $("#ink-colors").dataset.built = ""; // its swatches differ per tool
}

// Open a tool with the drawing tool it had last.
function startInk(mode) {
  setInkMode(mode);
  setInkTool(ink.last);
}

// The current tool's five swatches, as [value, stroke colour, highlight colour].
const inkPalette = () => ink.prefs[ink.mode].palette.map(inkEntry);
// A palette value: a preset name, or a picked "#rrggbb". A highlight keeps the
// colour itself; a page mark files under the nearest preset's name.
function inkEntry(v) {
  if (isInkHex(v)) {
    const hex = v.toLowerCase();
    return [hex, hex, ink.mode === "highlight" ? hex : nearestInkColor(hex)[2]];
  }
  const base = ink.mode === "highlight" ? HL_INK_COLORS() : INK_COLORS;
  return base.find((x) => x[0] === v) || base[0];
}
const inkFamily = (tool) => (tool === "highlighter" ? "highlighter" : "line");
const isInkHex = (c) => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c);

// The preset nearest a picked colour: a custom mark files under its colour name.
function nearestInkColor(hex) {
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [r, g, b] = rgb(hex);
  const base = ink.mode === "highlight" ? HL_INK_COLORS() : INK_COLORS;
  let best = base[0], bestD = Infinity;
  for (const c of base) {
    const [r2, g2, b2] = rgb(c[1]);
    const d = (r - r2) ** 2 + (g - g2) ** 2 + (b - b2) ** 2;
    if (d < bestD) { best = c; bestD = d; }
  }
  return best;
}

// [value, stroke colour, highlight colour] of the colour a tool draws with.
const inkColor = (tool) => inkEntry(ink.color[inkFamily(tool)]);
const colourName = (v) => (isInkHex(v) ? `colour ${v.toLowerCase()}` : v[0].toUpperCase() + v.slice(1));
const inkColorName = (tool) => colourName(inkColor(tool)[0]);
// "3", "3.5": the width as a number beside its slider.
const inkSizeText = (v) => String(Math.round(v * 10) / 10);

function inkWidth(tool) {
  const f = inkFamily(tool);
  const [lo, hi] = INK_WIDTH_RANGE[f];
  const t = (ink.size[f] - 1) / (INK_SIZE_MAX - 1);
  return Math.round((lo + (hi - lo) * t) * 1e5) / 1e5;
}

// Colour and width are remembered in this browser (a convenience only).
function loadInkPrefs() {
  try {
    const all = JSON.parse(localStorage.getItem(INK_PREFS_KEY) || "null");
    if (!all) return;
    for (const mode of Object.keys(INK_MODES)) {
      const v = all[mode];
      const pr = ink.prefs[mode];
      if (!v) continue;
      const names = (mode === "highlight" ? HL_INK_COLORS() : INK_COLORS).map((x) => x[0]);
      const ok = (c) => isInkHex(c) || names.includes(c);
      if (Array.isArray(v.palette) && v.palette.length === 5 && v.palette.every(ok)) pr.palette = v.palette.slice();
      for (const f of ["line", "highlighter"]) {
        const c = v.color && v.color[f];
        if (ok(c)) pr.color[f] = c;
        const n = v.size && Number(v.size[f]);
        if (n >= 1 && n <= INK_SIZE_MAX) pr.size[f] = Math.round(n * 10) / 10;
      }
      if (INK_MODES[mode].tools.includes(v.last) && v.last !== "eraser") pr.last = v.last;
    }
    ink.last = ink.prefs[ink.mode].last;
    const a = Number(all.hlAlpha);
    if (a >= 0.1 && a <= 0.8) state.hlAlpha = a;
  } catch (e) { /* no storage here */ }
  renderHlSwatches();
}
function saveInkPrefs() {
  try {
    ink.prefs[ink.mode].last = ink.last;
    localStorage.setItem(INK_PREFS_KEY, JSON.stringify({ ...ink.prefs, hlAlpha: state.hlAlpha }));
  } catch (e) { /* no storage here */ }
}

// The points that draw a stroke, in page units (scale 1). Shapes keep only the
// points that define them, so they are expanded here.
function inkShapePath(stroke, W, H) {
  const pts = stroke.points.map(([x, y]) => [x * W, y * H]);
  const [a, b] = [pts[0], pts[pts.length - 1]];
  const f = (n) => Math.round(n * 100) / 100;
  if (stroke.tool === "box") {
    const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]);
    const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
    return `M${f(x0)} ${f(y0)}H${f(x1)}V${f(y1)}H${f(x0)}Z`;
  }
  if (stroke.tool === "ellipse") {
    const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
    const rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2;
    return `M${f(cx - rx)} ${f(cy)}A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)}A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)}Z`;
  }
  if (stroke.tool === "arrow") {
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const head = Math.max(stroke.width * W * 5, 6);
    const h1 = [b[0] - head * Math.cos(ang - 0.45), b[1] - head * Math.sin(ang - 0.45)];
    const h2 = [b[0] - head * Math.cos(ang + 0.45), b[1] - head * Math.sin(ang + 0.45)];
    return `M${f(a[0])} ${f(a[1])}L${f(b[0])} ${f(b[1])}M${f(h1[0])} ${f(h1[1])}L${f(b[0])} ${f(b[1])}L${f(h2[0])} ${f(h2[1])}`;
  }
  if (stroke.tool === "underline") return `M${f(a[0])} ${f(a[1])}L${f(b[0])} ${f(b[1])}`;
  // pen and highlighter: the polyline through every point; a single point is a dot.
  if (pts.length === 1) return `M${f(a[0])} ${f(a[1])}l0.01 0`;
  return "M" + pts.map(([x, y]) => `${f(x)} ${f(y)}`).join("L");
}

function inkPathEl(d, stroke, widthPx) {
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", stroke.color);
  path.setAttribute("stroke-width", String(Math.max(widthPx, 0.5)));
  path.setAttribute("stroke-linecap", stroke.tool === "highlighter" ? "butt" : "round");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute("class", "ink-stroke " + stroke.tool);
  return path;
}

function inkStrokeEl(stroke, W, H, live = false) {
  const pts = stroke.points;
  if (!INK_SHAPES.has(stroke.tool)) {
    const d = inkFreehandPath(stroke, W, H, live);
    if (d) return inkFillEl(d, stroke);
  }
  if (stroke.tool === "pen" && pts.length > 1 && pts[0].length > 2) return inkPressureEl(stroke, W, H);
  return inkPathEl(inkShapePath(stroke, W, H), stroke, stroke.width * W);
}

// Pen and highlighter strokes as ink (#152): perfect-freehand turns the points
// into the outline of a smooth stroke, which is filled, the same way live
// while drawing and when redrawn, so a stroke doesn't change when the pen lifts.
// Saved strokes are simplified to their corners (core/ink.py), so the points
// are first filled in along each straight stretch: smoothing then works on a
// dense line, as it does live, and keeps the corners where they were drawn.
// The pen follows the stylus's recorded pressure (#122); a mouse or finger
// stroke is the chosen width throughout, narrowing to its end as a pen lifts
// (speed can't be recovered from saved points, so it doesn't set the width).
// The highlighter is a flat, even band with square ends. Nothing stored
// changes. "" without the library.
function inkFreehandPath(stroke, W, H, live = false) {
  const pf = window.PerfectFreehand;
  if (!pf || typeof pf.getStroke !== "function" || !stroke.points.length) return "";
  const size = Math.max(stroke.width * W, 0.5);
  const real = stroke.tool === "pen" && stroke.points[0].length > 2;
  const pts = inkDensify(stroke.points.map((p) => [p[0] * W, p[1] * H, real ? p[2] : 0.5]), Math.max(1, size / 3));
  const opts = stroke.tool === "highlighter"
    ? { size, thinning: 0, smoothing: 0.5, streamline: 0.15, simulatePressure: false,
      start: { cap: false }, end: { cap: false }, last: !live }
    : { size, thinning: real ? 0.55 : 0, smoothing: 0.5, streamline: 0.15, simulatePressure: false,
      start: { cap: true, taper: 0 }, end: { cap: true, taper: Math.min(size * 4, 24) }, last: !live };
  let outline;
  try {
    outline = pf.getStroke(pts, opts);
  } catch (e) {
    return "";
  }
  return inkOutlinePath(outline);
}

// Points every `step` px between the given ones (pressure interpolated too),
// so a stroke saved as a few points is a dense line again. A saved curve is
// a run of short straight facets (simplified on save, core/ink.py): where the
// line bends gently through a point, the stretch is a curve through the saved
// points (centripetal Catmull-Rom, which passes through every one); where it
// turns sharply (a zigzag's peak), the corner stays exactly where it was drawn.
const INK_SHARP = Math.cos((55 * Math.PI) / 180); // a turn of more than 55° is a corner

function inkDensify(pts, step) {
  if (pts.length < 2) return pts;
  const turn = (a, b, c) => { // cosine of the turn at b: 1 straight on, below INK_SHARP a corner
    if (!a || !c) return 1; // a stroke's end isn't a corner: its first and last stretch curve too
    const ux = b[0] - a[0], uy = b[1] - a[1], vx = c[0] - b[0], vy = c[1] - b[1];
    const n = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    return n ? (ux * vx + uy * vy) / n : 1;
  };
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const p0 = pts[i - 2], p1 = pts[i - 1], p2 = pts[i], p3 = pts[i + 1];
    const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    const n = Math.min(400, Math.floor(len / step));
    // Curve this stretch only where both its ends bend gently (or end the stroke).
    const smooth = turn(p0, p1, p2) > INK_SHARP && turn(p1, p2, p3) > INK_SHARP && (p0 || p3);
    for (let k = 1; k < n; k++) {
      const t = k / n;
      const pr = p1[2] + (p2[2] - p1[2]) * t;
      if (smooth) {
        // At a stroke's end, a point beyond it that carries on the curve (from
        // the next two; a straight extension when there are no more).
        const a = p0 || (p3 ? [3 * p1[0] - 3 * p2[0] + p3[0], 3 * p1[1] - 3 * p2[1] + p3[1]]
          : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]]);
        const d = p3 || (p0 ? [3 * p2[0] - 3 * p1[0] + p0[0], 3 * p2[1] - 3 * p1[1] + p0[1]]
          : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]]);
        const [x, y] = catmullRom(a, p1, p2, d, t);
        out.push([x, y, pr]);
      } else {
        out.push([p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t, pr]);
      }
    }
    out.push(pts[i]);
  }
  return out;
}

// A point on the centripetal Catmull-Rom curve from p1 to p2 (t in 0..1): it
// passes through every point and, unlike the uniform kind, never loops or
// overshoots on uneven spacing.
function catmullRom(p0, p1, p2, p3, t) {
  const d = (a, b) => Math.max(1e-6, Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1])));
  const t0 = 0, t1 = d(p0, p1), t2 = t1 + d(p1, p2), t3 = t2 + d(p2, p3);
  const u = t1 + (t2 - t1) * t;
  const lerp = (a, b, ta, tb) => [0, 1].map((k) => ((tb - u) * a[k] + (u - ta) * b[k]) / (tb - ta));
  const a1 = lerp(p0, p1, t0, t1), a2 = lerp(p1, p2, t1, t2), a3 = lerp(p2, p3, t2, t3);
  const b1 = lerp(a1, a2, t0, t2), b2 = lerp(a2, a3, t1, t3);
  return lerp(b1, b2, t1, t2);
}

// An outline (a closed polygon) as a smooth SVG path: quadratic curves through
// the midpoints of its edges, as perfect-freehand's own example draws it.
function inkOutlinePath(points) {
  if (!points || points.length < 2) return "";
  const f = (n) => Math.round(n * 100) / 100;
  if (points.length < 4) return "M" + points.map(([x, y]) => `${f(x)} ${f(y)}`).join("L") + "Z";
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  let d = `M${f(points[0][0])} ${f(points[0][1])}`;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length], m = mid(a, b);
    d += `Q${f(a[0])} ${f(a[1])} ${f(m[0])} ${f(m[1])}`;
  }
  return d + "Z";
}

function inkFillEl(d, stroke) {
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", stroke.color);
  path.setAttribute("stroke", "none");
  path.setAttribute("class", "ink-stroke filled " + stroke.tool);
  return path;
}

// Pen pressure (#122) sets the width: 0.6x the chosen width at the lightest
// touch, 1x at 0.5 (what a mouse reports, so a mouse draws the chosen width),
// 1.6x pressed hard.
function inkPressureFactor(p) {
  return p <= 0.5 ? 0.6 + 0.8 * p : 1 + 1.2 * (p - 0.5);
}

// A pressure stroke as runs of segments of one width each (in 0.1x steps), so
// a long stroke is a handful of paths rather than one per segment. Round caps
// hide the joins between runs.
function inkPressureEl(stroke, W, H) {
  const g = document.createElementNS(SVG_NS, "g");
  g.setAttribute("class", "ink-stroke pen pressure");
  const f = (n) => Math.round(n * 100) / 100;
  const pts = stroke.points;
  let run = null;
  for (let i = 1; i < pts.length; i++) {
    const level = Math.round(inkPressureFactor((pts[i - 1][2] + pts[i][2]) / 2) * 10) / 10;
    if (!run || run.level !== level) {
      if (run) g.append(inkPathEl(run.d, stroke, stroke.width * W * run.level));
      run = { level, d: `M${f(pts[i - 1][0] * W)} ${f(pts[i - 1][1] * H)}` };
    }
    run.d += `L${f(pts[i][0] * W)} ${f(pts[i][1] * H)}`;
  }
  g.append(inkPathEl(run.d, stroke, stroke.width * W * run.level));
  return g;
}

function inkMarks(pageNum) {
  return ((state.paper && state.paper.highlights) || [])
    .filter((h) => h.kind === "ink" && h.page === pageNum && Array.isArray(h.strokes));
}

// Draw every ink mark on page `p` (called when the page renders, and after a change).
function drawPageInk(p) {
  if (!p || !p.inkLayer) return;
  const svg = p.inkLayer;
  const { width: W, height: H } = p.base;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  for (const h of inkMarks(p.num)) {
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "ink-mark");
    g.dataset.hid = h.id;
    // The same hover hint as a text highlight: its note, if it has one.
    const title = document.createElementNS(SVG_NS, "title");
    title.textContent = h.note || inkLabel(h);
    g.append(title);
    for (const s of h.strokes) g.append(inkStrokeEl(s, W, H));
    svg.append(g);
  }
  if (ink.drawing && ink.drawing.page === p.num && ink.drawing.el) svg.append(ink.drawing.el);
}

function redrawAllInk() {
  for (const p of state.pages) if (p.rendered) drawPageInk(p);
}

function inkLabel(h) {
  const tool = (h.strokes && h.strokes[0] && h.strokes[0].tool) || "pen";
  const name = (INK_TOOLS.find((t) => t[0] === tool) || [, "Ink"])[1];
  return `${name} mark`;
}

function makeInkLayer(p) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ink-layer");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.dataset.page = String(p.num);
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
    svg.addEventListener(type, (e) => onInkPointer(e, p));
  }
  // A stylus's barrel button erases (#122); it shouldn't also open the
  // browser's menu. A mouse's right button still does.
  svg.addEventListener("contextmenu", (e) => {
    if (ink.tool && ink.lastPointer === "pen") e.preventDefault();
  });
  p.inkLayer = svg;
  return svg;
}

// Pointer position as page fractions, clamped to the page.
function inkPoint(e, p) {
  const r = p.inkLayer.getBoundingClientRect();
  const x = r.width ? (e.clientX - r.left) / r.width : 0;
  const y = r.height ? (e.clientY - r.top) / r.height : 0;
  const c = (v) => Math.round(Math.max(0, Math.min(1, v)) * 1e5) / 1e5;
  return [c(x), c(y)];
}

// The pen tool records pressure from a stylus only: a mouse's is always 0.5
// and a finger's means little, so their strokes keep the chosen width. A pen
// that reports 0 while down (some do) counts as 0.5.
function inkPointOf(e, p, stroke) {
  const pt = inkPoint(e, p);
  if (stroke.tool !== "pen" || !stroke.pressure) return pt;
  const pr = e.pressure > 0 ? Math.min(1, e.pressure) : 0.5;
  return [pt[0], pt[1], Math.round(pr * 100) / 100];
}

// The stylus's eraser end (buttons 32) or its barrel button (2) erases,
// whatever the tool.
const stylusErases = (e) => e.pointerType === "pen" && (e.buttons & 34) !== 0;

function capturePointer(p, e) {
  if (p.inkLayer && p.inkLayer.setPointerCapture && e.pointerId != null) {
    try { p.inkLayer.setPointerCapture(e.pointerId); } catch (_) { /* not capturable */ }
  }
}

function cancelInkStroke() {
  const d = ink.drawing;
  if (!d) return;
  if (d.frame) cancelAnimationFrame(d.frame);
  if (d.el) d.el.remove();
  ink.drawing = null;
}

function onInkPointer(e, p) {
  if (!ink.tool || ink.tool === "text") return;
  // Touch scrolls and zooms instead of drawing once a stylus has been used,
  // and two fingers always do (palm rejection, #122).
  if (e.pointerType === "touch" && onInkTouch(e, p)) return;
  if (e.type === "pointerdown") {
    ink.lastPointer = e.pointerType;
    if (e.pointerType === "pen") {
      ink.pen = true;
      // A palm that landed before the pen is not a stroke.
      if (ink.drawing && ink.drawing.pointerType === "touch") cancelInkStroke();
    }
    if (ink.drawing || ink.erasing) return; // one stroke at a time
    const erase = stylusErases(e);
    if (e.button !== 0 && !erase) return;
    e.preventDefault();
    capturePointer(p, e);
    if (ink.tool === "eraser" || erase) { onEraserPointer(e, p); return; }
    const tool = ink.tool;
    const stroke = { tool, color: inkColor(tool)[1], width: inkWidth(tool), points: [] };
    if (tool === "pen" && e.pointerType === "pen") stroke.pressure = true;
    stroke.points.push(inkPointOf(e, p, stroke));
    ink.drawing = { page: p.num, stroke, el: null, frame: 0, pointerId: e.pointerId, pointerType: e.pointerType };
    renderLiveStroke(p);
    return;
  }
  if (ink.erasing) {
    if (ink.erasing.id === e.pointerId) { e.preventDefault(); onEraserPointer(e, p); }
    return;
  }
  const d = ink.drawing;
  if (!d || d.page !== p.num || d.pointerId !== e.pointerId) return;
  e.preventDefault();
  if (e.type === "pointermove") {
    // Coalesced events keep a fast stroke's detail (#122) where supported.
    const events = (e.getCoalescedEvents && e.getCoalescedEvents().length) ? e.getCoalescedEvents() : [e];
    const s = d.stroke;
    if (INK_SHAPES.has(s.tool)) {
      let end = inkPoint(events[events.length - 1], p);
      if (s.tool === "underline") end = [end[0], s.points[0][1]]; // a level line
      s.points = [s.points[0], end];
    } else {
      for (const ev of events) {
        if (s.points.length >= INK_MAX_POINTS) break;
        const pt = inkPointOf(ev, p, s);
        const prev = s.points[s.points.length - 1];
        if (pt[0] !== prev[0] || pt[1] !== prev[1]) s.points.push(pt);
      }
    }
    if (!d.frame) d.frame = requestAnimationFrame(() => { d.frame = 0; renderLiveStroke(p); });
    return;
  }
  // pointerup / pointercancel
  ink.drawing = null;
  if (d.frame) cancelAnimationFrame(d.frame);
  if (e.type === "pointercancel") { if (d.el) d.el.remove(); return; }
  const s = d.stroke;
  const [a, b] = [s.points[0], s.points[s.points.length - 1]];
  // A shape needs some size; a click with a shape tool draws nothing.
  if (INK_SHAPES.has(s.tool) && Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.004) {
    if (d.el) d.el.remove();
    return;
  }
  delete s.pressure; // a drawing flag; the points carry the pressure
  saveInkMark(p, s, d.el);
}

// ---- touch: scroll and pinch-zoom while marking up (#122) -----------------------
// The ink layer has touch-action: none while a tool is on, or a stylus would
// scroll the page instead of drawing; so touch gestures are done here. Returns
// true when the event was a gesture, false when the touch should draw.
function onInkTouch(e, p) {
  const t = ink.touches;
  const drawing = ink.drawing && ink.drawing.pointerId === e.pointerId;
  if (e.type === "pointerdown") {
    t.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!ink.pen && t.size === 1) return false; // one finger, no stylus yet: it draws
    // A second finger turns a finger stroke into a gesture.
    if (ink.drawing && ink.drawing.pointerType === "touch") cancelInkStroke();
    capturePointer(p, e);
    if (t.size === 2) ink.pinch = { dist: touchSpread(), ratio: 1 };
    return true;
  }
  if (!t.has(e.pointerId)) return drawing ? false : true;
  if (e.type === "pointermove") {
    const before = touchCentre();
    t.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (drawing) return false;
    const after = touchCentre();
    const sc = pagesScroller();
    // Two fingers move half as far between them as the one that moved: scroll by
    // the centre, which follows both.
    sc.scrollLeft = (sc.scrollLeft || 0) - (after.x - before.x);
    sc.scrollTop = (sc.scrollTop || 0) - (after.y - before.y);
    if (ink.pinch && t.size >= 2 && ink.pinch.dist > 0) {
      ink.pinch.ratio = touchSpread() / ink.pinch.dist;
      $("#zoom-pct").textContent = Math.round(clampScale(state.scale * ink.pinch.ratio) * 100) + "%";
    }
    e.preventDefault();
    return true;
  }
  // pointerup / pointercancel
  t.delete(e.pointerId);
  if (drawing) return false;
  if (ink.pinch && t.size < 2) {
    const { ratio } = ink.pinch;
    ink.pinch = null;
    // The zoom applies when the fingers lift: re-rendering every frame of a
    // pinch would stutter.
    if (Math.abs(ratio - 1) > 0.05) applyScale(state.scale * ratio); else updateZoomLabel();
  }
  return true;
}

function touchCentre() {
  const pts = [...ink.touches.values()];
  if (!pts.length) return { x: 0, y: 0 };
  return { x: pts.reduce((a, q) => a + q.x, 0) / pts.length, y: pts.reduce((a, q) => a + q.y, 0) / pts.length };
}

function touchSpread() {
  const [a, b] = [...ink.touches.values()];
  return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
}

function renderLiveStroke(p) {
  const d = ink.drawing;
  if (!d || !p.inkLayer) return;
  const el = inkStrokeEl(d.stroke, p.base.width, p.base.height, true);
  el.classList.add("live");
  if (d.el && d.el.parentNode) d.el.replaceWith(el); else p.inkLayer.append(el);
  d.el = el;
}

async function saveInkMark(p, stroke, liveEl) {
  const color = inkColor(stroke.tool)[2];
  const toList = ink.mode === "highlight";
  try {
    const out = await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The Highlight tool saves to Highlights; Annotate PDF only marks the page.
      body: JSON.stringify({ kind: "ink", page: p.num, note: "", color, tags: [], strokes: [stroke], listed: toList }),
    });
    ink.undo.push(out.id);
    // The server's copy (simplified, rounded, with its box) replaces the drawn one.
    state.paper.highlights.push({
      id: out.id, kind: "ink", text: "", note: "", tags: [], page: p.num, color,
      strokes: out.strokes, rects: out.rects, listed: out.listed !== false,
    });
    drawPageInk(p);
    renderHighlights();
    setStatus(toList
      ? `${inkLabel({ strokes: [stroke] })} saved to Highlights · Ctrl+Z to undo`
      : `${inkLabel({ strokes: [stroke] })} saved on the page (not in Highlights) · Ctrl+Z to undo`);
    refreshCurrentPaperMeta().catch(() => {});
  } catch (e) {
    if (liveEl) liveEl.remove();
    setStatus("could not save the mark: " + e.message, "error");
  }
}

// ---- eraser ------------------------------------------------------------------

function inkSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// The lines a stroke is drawn with, as page fractions, for hit-testing.
function inkSegments(stroke) {
  const pts = stroke.points;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  if (stroke.tool === "box") {
    const c = [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]], [a[0], a[1]]];
    return c.slice(1).map((q, i) => [c[i], q]);
  }
  if (stroke.tool === "ellipse") {
    const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
    const rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2;
    const ring = Array.from({ length: 33 }, (_, i) => {
      const t = (i / 32) * 2 * Math.PI;
      return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)];
    });
    return ring.slice(1).map((q, i) => [ring[i], q]);
  }
  if (pts.length === 1) return [[a, a]];
  if (INK_SHAPES.has(stroke.tool)) return [[a, b]];
  return pts.slice(1).map((q, i) => [pts[i], q]);
}

// The ink mark under a point on page `pageNum`, or null. Distances are in page
// widths, so the reach is the same at every zoom.
function inkMarkAt(pageNum, [x, y], aspect = 1, only = null) {
  let best = null;
  let bestD = Infinity;
  for (const h of inkMarks(pageNum)) {
    if (only && !only(h)) continue;
    for (const s of h.strokes) {
      const reach = Math.max(s.width / 2, 0.006);
      for (const [a, b] of inkSegments(s)) {
        // y is a fraction of the height: scale it so distances are isotropic.
        const d = inkSegDist(x, y * aspect, a[0], a[1] * aspect, b[0], b[1] * aspect);
        if (d <= reach && d < bestD) { best = h; bestD = d; }
      }
    }
  }
  return best;
}

function onEraserPointer(e, p) {
  if (e.type === "pointerdown") {
    ink.erased = new Set();
    ink.erasing = { id: e.pointerId };
  }
  if (e.type === "pointerup" || e.type === "pointercancel") { ink.erasing = null; return; }
  if (!ink.erasing) return;
  // Each tool's eraser takes only its own marks: annotating can't wipe a
  // highlight by accident, and the other way round.
  const mine = (x) => (ink.mode === "highlight") === hlListed(x);
  const pt = inkPoint(e, p);
  const aspect = p.base.height / p.base.width;
  const h = inkMarkAt(p.num, pt, aspect, mine);
  if (!h && ink.mode === "highlight") {
    const t = textHighlightAt(p.num, pt);
    if (t && !ink.erased.has(t.id)) { ink.erased.add(t.id); eraseTextHighlight(t); }
    if (t) return;
  }
  if (!h) {
    const other = inkMarkAt(p.num, pt, aspect);
    if (other && !ink.erased.has(other.id)) {
      ink.erased.add(other.id); // say it once per drag
      setStatus(ink.mode === "highlight"
        ? "that mark is a page annotation — erase it with Annotate PDF"
        : "that mark is a highlight — erase it with the Highlight tool");
    }
    return;
  }
  if (ink.erased.has(h.id)) return;
  ink.erased.add(h.id);
  eraseInkMark(h);
}

async function eraseInkMark(h) {
  // A mark with a note asks first: the note goes with it.
  if (h.note && !await appConfirm({ title: "Delete this mark and its note?", message: `“${h.note}”`, ok: "Delete", danger: true })) {
    ink.erasing = null;
    return;
  }
  try {
    const out = await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights/${encodeURIComponent(h.id)}`,
      { method: "DELETE" });
    state.paper.highlights = state.paper.highlights.filter((x) => x.id !== h.id);
    redrawAllInk();
    renderHighlights();
    showUndo(`${inkLabel(h)} erased, to the trash.`, out.entry, state.paperId);
    refreshCurrentPaperMeta().catch(() => {});
  } catch (err) {
    setStatus("could not erase: " + err.message, "error");
  }
}

// A text highlight under a point (page fractions), for the Highlight tool's
// eraser. Saved figures and tables are left alone: their box is the whole
// figure, too easy to wipe in passing.
function textHighlightAt(pageNum, [x, y]) {
  const pad = 0.004;
  for (const h of (state.paper && state.paper.highlights) || []) {
    if (h.kind === "ink" || h.page !== pageNum) continue;
    if ((h.tags || []).some((t) => t === "figure" || t === "table")) continue;
    for (const r of h.rects || []) {
      if (x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad) return h;
    }
  }
  return null;
}

async function eraseTextHighlight(h) {
  if (h.note && !await appConfirm({ title: "Delete this highlight and its note?", message: `“${h.note}”`, ok: "Delete", danger: true })) {
    ink.erasing = null;
    return;
  }
  try {
    const out = await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights/${encodeURIComponent(h.id)}`,
      { method: "DELETE" });
    state.paper.highlights = state.paper.highlights.filter((x) => x.id !== h.id);
    redrawAllHighlights();
    renderHighlights();
    showUndo("Highlight erased, to the trash.", out.entry, state.paperId);
    refreshCurrentPaperMeta().catch(() => {});
  } catch (err) {
    setStatus("could not erase: " + err.message, "error");
  }
}

// Ctrl+Z: remove the last mark made in this session that still exists.
async function undoInk() {
  const have = new Set(((state.paper && state.paper.highlights) || []).map((h) => h.id));
  while (ink.undo.length && !have.has(ink.undo[ink.undo.length - 1])) ink.undo.pop();
  const id = ink.undo.pop();
  if (!id) { setStatus("nothing to undo"); return false; }
  try {
    // Taking back a mark just made: nobody means to keep it, so not the trash.
    await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights/${encodeURIComponent(id)}?permanent=true`,
      { method: "DELETE" });
    state.paper.highlights = state.paper.highlights.filter((x) => x.id !== id);
    redrawAllInk();
    redrawAllHighlights();
    renderHighlights();
    setStatus("mark undone");
    refreshCurrentPaperMeta().catch(() => {});
    return true;
  } catch (e) {
    ink.undo.push(id);
    setStatus("could not undo: " + e.message, "error");
    return false;
  }
}

// ---- the tool menu ------------------------------------------------------------

function setInkTool(tool) {
  let next = !tool || tool === "text" ? null : tool;
  if (next && !INK_MODES[ink.mode].tools.includes(next)) next = "pen"; // not in this tool
  if (next && activeCapture) activeCapture.cancel(); // equation mode and markup don't mix
  ink.tool = next;
  if (next) closeInkPop();
  if (next && next !== "eraser") ink.last = next;
  cancelInkStroke();
  ink.erasing = null;
  ink.touches.clear();
  ink.pinch = null;
  const pages = $("#pages");
  pages.classList.toggle("ink-active", !!next);
  pages.dataset.inkTool = next || "";
  $("#ink-btn-label").textContent = next ? (INK_TOOLS.find((t) => t[0] === next) || [, "Markup"])[1] : "Markup";
  // Drawing shows the pill; otherwise the two round buttons.
  $("#ink-bar").hidden = !next;
  $("#ink-bar").dataset.mode = ink.mode;
  pages.dataset.inkMode = next ? ink.mode : "";
  pages.classList.toggle("ink-on-text", inkOnText());
  $("#ink-fab").hidden = !!next;
  $("#ink-fab-hl").hidden = !!next;
  for (const b of document.querySelectorAll("#ink-modes [data-mode]")) {
    b.setAttribute("aria-pressed", String(b.dataset.mode === ink.mode));
  }
  if (!next) toggleInkMenu(false);
  renderInkMenu();
}

// ---- the pointer while drawing: the tool's icon -----------------------------------
// The pill's icons, over a white halo so they show on any page. The pen and
// highlighter tips, and the shapes, take the current colour. The hotspot is
// where the stroke starts: a tip, or a shape's starting corner.
const INK_CURSORS = {
  pen: { d: "M4 20l4-1L19 8l-3-3L5 16z M14 7l3 3", tip: "M4 20l3.6-.9-2.7-2.7z", hot: [4, 20] },
  highlighter: { d: "M9 14l-3 3v3h3l3-3 M9 14l7-9 4 4-9 7z", tip: "M6.6 17.4v2h2l2.4-2.4-2-2z", hot: [6, 20] },
  eraser: { d: "M5 15l9-10 6 6-8 9H9z M9 11l5 5", tip: "", hot: [8, 19] },
  underline: { d: "M7 4v6a5 5 0 0 0 10 0V4", shape: "M4 20h16", hot: [4, 20] },
  box: { d: "", shape: "M4 5h16v14H4z", hot: [4, 5] },
  ellipse: { d: "", shape: "M3 12a9 6.5 0 1 0 18 0a9 6.5 0 1 0 -18 0", hot: [3, 5] },
  arrow: { d: "", shape: "M5 19L19 5M10 5h9v9", hot: [5, 19] },
};

function inkCursor(tool, hex) {
  const c = INK_CURSORS[tool] || INK_CURSORS.pen;
  const path = (d, stroke, w, fill = "none") => (d
    ? `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`
    : "");
  const body = path(c.d, "#fff", 4.5) + path(c.shape, "#fff", 5)
    + path(c.d, "#1b1b1b", 1.7) + path(c.shape, hex, 2.4)
    + (c.tip ? path(c.tip, "#1b1b1b", 0.8, hex) : "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${body}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${c.hot[0]} ${c.hot[1]}, crosshair`;
}

function syncInkCursor() {
  const pages = $("#pages");
  if (!pages || !pages.style.setProperty) return;
  // Off: an empty value falls back to the CSS default.
  pages.style.setProperty("--ink-cursor", ink.tool ? inkCursor(ink.tool, inkColor(ink.tool)[1]) : "");
}

// The dock shows only over a paper's pages (none while a paper has no PDF).
function syncInkDock() {
  const dock = $("#ink-dock");
  if (dock) dock.hidden = !state.pdfDoc;
}

function renderInkMenu() {
  // The tools, as icons in the pill. "Text" is the pill's Done button.
  const tools = $("#ink-tools");
  tools.innerHTML = "";
  const allowed = INK_MODES[ink.mode].tools;
  for (const [id, toolLabel, key] of INK_TOOLS) {
    if (!allowed.includes(id)) continue;
    const label = ink.mode === "highlight" && id === "highlighter" ? "Highlight text" : toolLabel;
    const b = el("button", "ink-tool");
    b.type = "button";
    b.dataset.tool = id;
    b.setAttribute("aria-pressed", String(ink.tool === id));
    b.setAttribute("aria-label", label);
    b.title = label + (key ? ` (${key})` : "");
    const ic = el("span", "ink-ic");
    ic.dataset.tool = id;
    ic.setAttribute("aria-hidden", "true");
    b.append(ic);
    b.addEventListener("click", () => setInkTool(id));
    tools.append(b);
  }
  // The colour dot, the swatches and the slider show what the next stroke gets.
  buildInkMenu();
  syncInkMenu();
}

const inkFab = (mode) => $(mode === "highlight" ? "#ink-fab-hl" : "#ink-fab");
const inkMenuTool = () => (ink.tool && ink.tool !== "eraser" ? ink.tool : ink.last);

// Pick a colour for the current tool's family; a stopped tool starts again.
function pickInkColor(c) {
  const tool = inkMenuTool();
  ink.color[inkFamily(tool)] = c;
  saveInkPrefs();
  if (!ink.tool || ink.tool === "eraser") setInkTool(tool); else renderInkMenu();
}

// The colour picker replaces the selected swatch with the colour you pick; the
// tool draws with it at once. `final` is the picker closing (save, rebuild).
function replaceInkSwatch(hex, final) {
  hex = hex.toLowerCase();
  if (!isInkHex(hex)) return;
  const pr = ink.prefs[ink.mode];
  const f = inkFamily(inkMenuTool());
  let i = pr.palette.indexOf(ink.color[f]);
  if (i < 0) i = Math.max(0, pr.palette.indexOf(ink.replacing));
  const pal = pr.palette.slice();
  pal[i] = hex;
  pr.palette = pal;
  ink.replacing = hex;
  ink.color[f] = hex;
  const b = document.querySelectorAll("#ink-colors .ink-swatch")[i];
  if (b) { b.dataset.color = hex; b.style.background = hex; b.setAttribute("aria-label", colourName(hex)); }
  if (ink.mode === "highlight") renderHlSwatches();
  syncInkMenu();
  if (final) {
    saveInkPrefs();
    if (!ink.tool || ink.tool === "eraser") setInkTool(inkMenuTool()); else renderInkMenu();
  }
}

function resetInkPalette() {
  const pr = ink.prefs[ink.mode];
  const was = pr.palette;
  pr.palette = INK_PALETTE_DEFAULT[ink.mode]();
  // A colour that was a replaced swatch goes back to that swatch's preset.
  for (const f of ["line", "highlighter"]) {
    const i = was.indexOf(ink.color[f]);
    if (!pr.palette.includes(ink.color[f])) ink.color[f] = pr.palette[Math.max(0, i)];
  }
  if (ink.mode === "highlight") renderHlSwatches();
  saveInkPrefs();
  renderInkMenu();
}

const inkPaletteChanged = () =>
  ink.prefs[ink.mode].palette.join() !== INK_PALETTE_DEFAULT[ink.mode]().join();

// The swatches are rebuilt only when the palette changes: rebuilding while the
// system colour picker is open would cut it off from its input.
function buildInkMenu() {
  const colors = $("#ink-colors");
  const key = ink.mode + ":" + ink.prefs[ink.mode].palette.join();
  if (colors.dataset.built !== key) {
    colors.dataset.built = key;
    colors.innerHTML = "";
    for (const [v, hex] of inkPalette()) {
      const b = el("button", "ink-color ink-swatch");
      b.type = "button";
      b.dataset.color = v;
      b.style.background = hex;
      b.setAttribute("aria-label", colourName(v));
      b.addEventListener("click", () => pickInkColor(b.dataset.color));
      colors.append(b);
    }
    // The colour wheel: change the selected swatch to any colour.
    const edit = el("button", "ink-color ink-custom");
    edit.type = "button";
    edit.setAttribute("aria-label", "Change the selected colour");
    edit.setAttribute("title", "Change the selected colour");
    const plus = el("span", "ink-custom-dot");
    plus.setAttribute("aria-hidden", "true");
    edit.append(plus);
    const input = el("input", "ink-color-input");
    input.type = "color";
    input.id = "ink-color-input";
    input.tabIndex = -1;
    input.setAttribute("aria-hidden", "true");
    edit.addEventListener("click", () => {
      ink.replacing = ink.color[inkFamily(inkMenuTool())];
      input.value = inkColor(inkMenuTool())[1];
      if (typeof input.showPicker === "function") {
        try { input.showPicker(); return; } catch (e) { /* fall back to click */ }
      }
      input.click();
    });
    input.addEventListener("input", () => replaceInkSwatch(input.value, false));
    input.addEventListener("change", () => replaceInkSwatch(input.value, true));
    colors.append(edit, input);
  }
  const reset = $("#ink-reset");
  if (!reset.dataset.wired) {
    reset.dataset.wired = "1";
    reset.addEventListener("click", resetInkPalette);
  }

  const range = $("#ink-size");
  if (!range.dataset.wired) {
    range.dataset.wired = "1";
    range.max = String(INK_SIZE_MAX);
    range.addEventListener("input", () => {
      // Continuous, in tenths: whole steps from 1 to 10 made the slider jump.
      ink.size[inkFamily(inkMenuTool())] = Math.max(1, Math.min(INK_SIZE_MAX, Math.round(Number(range.value) * 10) / 10 || 1));
      saveInkPrefs();
      syncInkMenu(inkMenuTool());
    });
  }
  const alpha = $("#ink-alpha");
  if (!alpha.dataset.wired) {
    alpha.dataset.wired = "1";
    alpha.addEventListener("input", () => {
      const v = Math.round(Number(alpha.value)) || 40;
      state.hlAlpha = Math.max(10, Math.min(80, v)) / 100;
      saveInkPrefs();
      syncInkMenu(inkMenuTool());
    });
  }
}

// Bring the swatches, slider, preview and the pill's colour dot up to date.
function syncInkMenu(tool = inkMenuTool()) {
  syncInkCursor();
  const [cid, chex] = inkColor(tool);
  const f = inkFamily(tool);
  const dot = $("#ink-dot");
  if (dot) {
    dot.style.background = chex;
    dot.style.boxShadow = `0 0 0 2px var(--panel), 0 0 0 3.5px ${chex}`;
  }
  $("#ink-btn").setAttribute("aria-label", ink.mode === "highlight" && f === "highlighter"
    ? `Colour and opacity: ${inkColorName(tool)}, ${Math.round(state.hlAlpha * 100)}%`
    : `Colour and width: ${inkColorName(tool)}, width ${inkSizeText(ink.size[f])} of ${INK_SIZE_MAX}`);
  for (const b of document.querySelectorAll("#ink-colors .ink-swatch")) b.setAttribute("aria-pressed", String(b.dataset.color === cid));
  $("#ink-reset").hidden = !inkPaletteChanged();
  // Highlighting text: an opacity instead of a width.
  const onText = ink.mode === "highlight" && f === "highlighter";
  $("#ink-alpha-row").hidden = !onText;
  const alpha = $("#ink-alpha");
  if (alpha) {
    alpha.value = String(Math.round(state.hlAlpha * 100));
    alpha.setAttribute("aria-valuetext", `${Math.round(state.hlAlpha * 100)}%`);
  }
  const sample = $("#ink-alpha-row .ink-alpha-preview");
  // Over white, as it will look on the page.
  if (sample) sample.style.background = `linear-gradient(${hlFill(cid, state.hlAlpha)}, ${hlFill(cid, state.hlAlpha)}), #fff`;
  // Highlighting text has no width to set.
  $("#ink-widths").hidden = ink.mode === "highlight" && f === "highlighter";
  const range = $("#ink-size");
  if (range) {
    range.value = String(ink.size[f]);
    range.setAttribute("aria-valuetext", `${inkSizeText(ink.size[f])} of ${INK_SIZE_MAX}`);
  }
  const num = $("#ink-size-num");
  if (num) num.textContent = inkSizeText(ink.size[f]);
  const line = $("#ink-widths .ink-size-line");
  if (line) {
    // About as thick as the stroke on a page at 100%.
    line.style.height = Math.max(1, Math.round(inkWidth(tool) * 700)) + "px";
    line.style.background = chex;
    line.style.opacity = f === "highlighter" ? "0.45" : "1";
  }
}

// The button's aria-expanded is the menu's state of record.
function inkMenuOpen() {
  return $("#ink-btn").getAttribute("aria-expanded") === "true";
}

function toggleInkMenu(open) {
  const menu = $("#ink-menu");
  const show = open == null ? !inkMenuOpen() : open;
  menu.hidden = !show;
  $("#ink-btn").setAttribute("aria-expanded", String(show));
  if (show) renderInkMenu();
}

// ---- a mark's menu ---------------------------------------------------------------
// A new ink mark is page markup only. In text selection, clicking it opens a
// small menu under it: add it to Highlights (or take it off), or delete it.

let inkPop = null; // { h, pop, sel }

function closeInkPop() {
  if (!inkPop) return false;
  inkPop.pop.remove();
  inkPop.sel.remove();
  inkPop = null;
  return true;
}

function openInkPop(h, p) {
  closeInkPop();
  const r = (h.rects && h.rects[0]) || { x: 0, y: 0, w: 0, h: 0 };
  const pct = (v) => (v * 100).toFixed(3) + "%";
  const sel = el("div", "ink-sel");
  sel.style.left = pct(r.x);
  sel.style.top = pct(r.y);
  sel.style.width = pct(r.w);
  sel.style.height = pct(r.h);
  const pop = el("div", "ink-pop");
  pop.setAttribute("role", "group");
  pop.setAttribute("aria-label", `${inkLabel(h)} on page ${p.num}`);
  pop.style.left = pct(Math.min(r.x, 0.7));
  // Under the mark, or above it near the foot of the page.
  if (r.y + r.h > 0.85) { pop.style.top = pct(r.y); pop.classList.add("above"); }
  else pop.style.top = pct(r.y + r.h);
  pop.append(el("span", "ink-pop-label", inkLabel(h)));
  const listed = hlListed(h);
  const main = el("button", "ink-pop-main", listed ? "Remove from Highlights" : "＋ Add to Highlights");
  main.type = "button";
  main.title = listed ? "It stays on the page" : "List it with your highlights, where you can add a note and tags";
  main.addEventListener("click", (e) => { e.stopPropagation(); setInkListed(h, !listed); });
  const del = el("button", "ink-pop-del", "Delete");
  del.type = "button";
  del.title = "Delete this mark (Ctrl Z right after drawing undoes it too)";
  del.addEventListener("click", (e) => { e.stopPropagation(); closeInkPop(); eraseInkMark(h); });
  pop.append(main, del);
  pop.addEventListener("click", (e) => e.stopPropagation());
  p.div.append(sel, pop);
  inkPop = { h, pop, sel };
  main.focus();
}

async function setInkListed(h, listed) {
  try {
    const out = await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights/${encodeURIComponent(h.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ listed }),
    });
    h.listed = out.listed !== false;
    closeInkPop();
    renderHighlights();
    setStatus(h.listed ? `${inkLabel(h)} added to Highlights` : `${inkLabel(h)} kept on the page only`);
    refreshCurrentPaperMeta().catch(() => {});
  } catch (err) {
    setStatus("could not update the mark: " + err.message, "error");
  }
}

// The ink mark under a pointer in text selection (none while drawing, while
// picking an equation, or while text is selected).
function inkMarkUnder(e) {
  if (ink.tool || activeCapture) return null;
  const pageEl = e.target && e.target.closest ? e.target.closest(".page") : null;
  if (!pageEl) return null;
  const p = state.pages[Number(pageEl.dataset.page) - 1];
  if (!p || !p.inkLayer || !p.base) return null;
  const h = inkMarkAt(p.num, inkPoint(e, p), p.base.height / p.base.width);
  return h ? { h, p } : null;
}

function onPagesClickForInk(e) {
  const selText = window.getSelection ? String(window.getSelection() || "").trim() : "";
  const hit = selText ? null : inkMarkUnder(e);
  if (hit) { openInkPop(hit.h, hit.p); return; }
  closeInkPop();
}

let inkHoverFrame = 0;
function onPagesHoverForInk(e) {
  if (e.pointerType && e.pointerType !== "mouse") return;
  if (inkHoverFrame) return;
  inkHoverFrame = requestAnimationFrame(() => {
    inkHoverFrame = 0;
    $("#pages").classList.toggle("over-ink", !!inkMarkUnder(e));
  });
}

// ---- ink marks in lists (#123) --------------------------------------------------
// The Highlights page, the reader's panel, Home and the paper drawer show ink
// marks beside text highlights: what kind of mark it is, its note, and a small
// picture of the page around it with the strokes drawn over.

const INK_VERBS = {
  pen: "drawn", highlighter: "highlighted", underline: "underlined",
  box: "boxed", ellipse: "circled", arrow: "arrow",
};
const isInkMark = (h) => !!h && h.kind === "ink";
// Whether a highlight shows in the lists: an ink mark only once it is added
// (a page-only mark is markup); a text highlight always.
const hlListed = (h) => !!h && !(h.kind === "ink" && h.listed === false);
const inkTool = (h) => (h.strokes && h.strokes[0] && h.strokes[0].tool) || "pen";
const inkVerb = (h) => INK_VERBS[inkTool(h)] || "marked";
// "p.4 · ink · circled"
const inkMeta = (h) => `${h.page ? "p." + h.page : "p.?"} · ink · ${inkVerb(h)}`;

// What a list shows as a highlight's text: the passage, or an ink mark's note
// (else what kind of mark it is).
function hlShownText(h) {
  if (isInkMark(h)) return h.note || inkLabel(h);
  if (h.latex) return h.latex; // the equation, not its garbled text layer
  return cleanHighlightText(h.text || h.note);
}

// The words a quote or an export uses: an ink mark has no passage, so its note
// and where it is ("[figure mark, p.4]").
function hlQuoteText(h) {
  // An equation is quoted as its LaTeX, in the $…$ Markdown and Pandoc read:
  // its text layer loses fractions and brackets ("F1 = 2 TP + FP + FN ,").
  if (h.latex) return `$${h.latex.trim()}$`;
  if (!isInkMark(h)) return cleanHighlightText(h.text || h.note);
  const where = `[figure mark${h.page ? ", p." + h.page : ""}]`;
  return h.note ? `${h.note} ${where}` : where;
}

// The part of the page a preview shows, as page fractions: the mark's box with
// room around it, at least a fifth of the page wide so there is context.
function inkCrop(h) {
  let r = h.rects && h.rects[0];
  if (!r) {
    const pts = (h.strokes || []).flatMap((s) => s.points);
    if (!pts.length) return { x: 0, y: 0, w: 1, h: 1 };
    const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
    r = { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }
  const w = Math.min(1, Math.max(r.w * 1.5, 0.2));
  const hh = Math.min(1, Math.max(r.h * 1.5, 0.12));
  const clamp = (v, size) => Math.max(0, Math.min(1 - size, v));
  return { x: clamp(r.x + r.w / 2 - w / 2, w), y: clamp(r.y + r.h / 2 - hh / 2, hh), w, h: hh };
}

const INK_PREVIEW_MAX = { w: 260, h: 150 }; // CSS px
const INK_PAGE_WIDTH = 640; // pages are rendered this wide for previews
const INK_PAGE_CACHE_MAX = 16;
const INK_PDF_CACHE_MAX = 3;
const inkPageCache = new Map(); // "paper|page" -> Promise<canvas | null>
const inkPdfCache = new Map(); // paper -> Promise<pdf | null>, outside the reader

function evictOldest(cache, max, free) {
  while (cache.size > max) {
    const oldest = cache.keys().next().value;
    const task = cache.get(oldest);
    cache.delete(oldest);
    Promise.resolve(task).then((v) => { if (v) free(v); }, () => {});
  }
}

// The paper's PDF: the reader's when it is open, else loaded for the previews
// (a few at a time, freed oldest first). Null when there is no PDF.
function inkPdf(paperId) {
  if (state.pdfDoc && state.paperId === paperId) return Promise.resolve(state.pdfDoc);
  const p = lib.byId.get(paperId);
  if (p && p.has_pdf === false) return Promise.resolve(null);
  let task = inkPdfCache.get(paperId);
  if (!task) {
    task = pdfjsLib.getDocument(`/api/papers/${encodeURIComponent(paperId)}/pdf`).promise.catch(() => null);
    inkPdfCache.set(paperId, task);
    evictOldest(inkPdfCache, INK_PDF_CACHE_MAX, (doc) => { if (doc !== state.pdfDoc && doc.destroy) doc.destroy(); });
  }
  return task;
}

function inkPageCanvas(paperId, pageNo) {
  const key = `${paperId}|${pageNo}`;
  let task = inkPageCache.get(key);
  if (!task) {
    task = inkPdf(paperId).then((doc) => (doc ? renderPageCanvas(pageNo, INK_PAGE_WIDTH, doc) : null))
      .catch(() => null);
    inkPageCache.set(key, task);
    evictOldest(inkPageCache, INK_PAGE_CACHE_MAX, (c) => { c.width = 0; c.height = 0; });
  }
  return task;
}

// Drop the cached pages of a paper (its marks changed, or the reader moved on).
function forgetInkPages(paperId) {
  for (const key of [...inkPageCache.keys()]) if (key.startsWith(paperId + "|")) inkPageCache.delete(key);
}

// Previews are drawn when they scroll into view: a long list shouldn't load
// every paper's PDF at once.
let inkPreviewObserver = null;
function whenVisible(node, fn) {
  if (typeof IntersectionObserver === "undefined") { fn(); return; }
  if (!inkPreviewObserver) {
    inkPreviewObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        inkPreviewObserver.unobserve(e.target);
        const go = e.target.inkFill;
        e.target.inkFill = null;
        if (go) go();
      }
    }, { rootMargin: "200px" });
  }
  node.inkFill = fn;
  inkPreviewObserver.observe(node);
}

// A small picture of an ink mark: the page around it, with its strokes on top.
// Without the page (no PDF, or it failed) the strokes are drawn on blank paper.
function inkPreview(h, paperId) {
  const wrap = el("div", "ink-preview loading");
  wrap.setAttribute("aria-hidden", "true");
  whenVisible(wrap, () => {
    inkPageCanvas(paperId, h.page).then((page) => drawInkPreview(wrap, h, page));
  });
  return wrap;
}

function drawInkPreview(wrap, h, page) {
  wrap.classList.remove("loading");
  wrap.innerHTML = "";
  const c = inkCrop(h);
  const aspect = page && page.width ? page.height / page.width : 792 / 612; // US Letter when unknown
  const W = 1000, H = 1000 * aspect; // page units for the strokes
  const cropAspect = (c.w * W) / (c.h * H);
  const w = Math.round(Math.min(INK_PREVIEW_MAX.w, INK_PREVIEW_MAX.h * cropAspect));
  const hgt = Math.round(w / cropAspect);
  wrap.style.width = w + "px";
  wrap.style.height = hgt + "px";
  if (page) {
    const dpr = window.devicePixelRatio || 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(hgt * dpr));
    canvas.getContext("2d").drawImage(page,
      c.x * page.width, c.y * page.height, c.w * page.width, c.h * page.height,
      0, 0, canvas.width, canvas.height);
    wrap.append(canvas);
  } else {
    wrap.classList.add("no-page");
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ink-preview-strokes");
  svg.setAttribute("viewBox", `${c.x * W} ${c.y * H} ${c.w * W} ${c.h * H}`);
  svg.setAttribute("preserveAspectRatio", "none");
  for (const s of h.strokes || []) svg.append(inkStrokeEl(s, W, H));
  wrap.append(svg);
}

// ---- Citation markers → hover cards (#56) ----------------------------------

// Numeric in-text markers: [12], [1, 2], [1-3], [4–6].
// Whitespace is allowed inside the brackets: PDF.js often emits "[ 26 , 51 ]".
const CITE_NUMERIC = /\[\s*(\d{1,3}(?:\s*[,;]\s*\d{1,3}|\s*[-–—]\s*\d{1,3})*)\s*\]/g;
// Author–year, narrative: "Abbe (2017)", "Kipf and Welling (2017)",
// "Achanta et al. (2012)", "Maron et al. (2019c)".
const CITE_NARRATIVE =
  /([A-Z][A-Za-zÀ-ÿ’'-]{2,})(?:\s+(?:et\s*al\.?|and\s+[A-Z][A-Za-zÀ-ÿ’'-]{2,}|&\s*[A-Z][A-Za-zÀ-ÿ’'-]{2,}))?[,\s]*\((\d{4})([a-z]?)\)/g;
// Author–year, parenthetical: any "( … )" group is split on ";" and each part
// checked on its own, so "(Cranmer et al., 2019; Sanchez-Gonzalez et al., 2020)"
// gives one marker per work. A single regex for the whole group missed these.
const CITE_GROUP = /\(([^()]{4,400})\)/g;
const CITE_NAME = "[A-Z][A-Za-zÀ-ÿ’'-]+";
const CITE_PART = new RegExp(
  "^(?:(?:e\\.g\\.|i\\.e\\.|see|cf\\.)\\s*,?\\s*)?" + // "e.g., Kipf …"
  "(" + CITE_NAME + ")" + // first author's surname
  "(?:\\s+(?:et\\s*al\\.?|and\\s+" + CITE_NAME + "|&\\s*" + CITE_NAME + "))?" +
  "\\s*,?\\s*((?:19|20)\\d\\d)([a-z]?)$"
);

// The bibliography key an in-text "surname + year (+ letter)" refers to.
// Exact first; then the same work without the letter (the bibliography may not
// print it); then a key that ends with it, for PDFs whose extraction lost the
// spaces in author names ("AhmedAAElhag" -> "ahmedaaelhag2022").
function resolveAuthorYearKey(surname, year, letter) {
  const byKey = state.cites && state.cites.byKey;
  if (!byKey) return null;
  const base = surname.toLowerCase() + year;
  if (letter && byKey.has(base + letter)) return base + letter;
  if (byKey.has(base)) return base;
  for (const k of byKey.keys()) if (k.startsWith(base) && /^[a-z]?$/.test(k.slice(base.length))) return k;
  for (const k of byKey.keys()) if (k.endsWith(base) || (letter && k.endsWith(base + letter))) return k;
  return null;
}

// Expand "1-3" / "1,2" into the individual entry keys it refers to.
function expandNumericKeys(body) {
  const keys = [];
  for (const part of body.split(/\s*[,;]\s*/)) {
    const span = part.match(/^(\d{1,3})\s*[-–—]\s*(\d{1,3})$/);
    if (span) {
      const from = Number(span[1]), to = Number(span[2]);
      // Guard against a reversed or absurd range (e.g. a page range).
      if (to >= from && to - from <= 40) {
        for (let n = from; n <= to; n++) keys.push(String(n));
      }
    } else if (/^\d{1,3}$/.test(part.trim())) {
      keys.push(part.trim());
    }
  }
  return keys;
}

// Every citation marker in one text run, as {start, end, keys}. The style comes
// from the parsed bibliography, so we only look for markers we could resolve.
function citationMatches(text, style) {
  const out = [];
  const push = (m, keys) => {
    if (keys.length) out.push({ start: m.index, end: m.index + m[0].length, keys });
  };
  if (style === "numeric") {
    for (const m of text.matchAll(CITE_NUMERIC)) push(m, expandNumericKeys(m[1]));
  } else if (style === "author-year") {
    const add = (start, end, surname, year, letter) => {
      const key = resolveAuthorYearKey(surname, year, letter);
      if (key) out.push({ start, end, keys: [key] });
    };
    for (const m of text.matchAll(CITE_NARRATIVE)) {
      add(m.index, m.index + m[0].length, m[1], m[2], m[3]);
    }
    for (const g of text.matchAll(CITE_GROUP)) {
      let offset = g.index + 1; // just past "("
      for (const part of g[1].split(";")) {
        const lead = part.length - part.trimStart().length;
        const trimmed = part.trim();
        const m = trimmed.match(CITE_PART);
        if (m) {
          const start = offset + lead;
          add(start, start + trimmed.length, m[1], m[2], m[3]);
        }
        offset += part.length + 1; // the part and its ";"
      }
    }
    // Two patterns can cover the same span; keep one marker per region.
    out.sort((a, b) => a.start - b.start || b.end - a.end);
    let last = -1;
    return out.filter((m) => (m.start >= last ? ((last = m.end), true) : false));
  }
  return out;
}

// The text layer as one string, with a map back to its text nodes. Citations
// are matched on this joined string, not per node: in PDFs with hyperlinked
// citations (most LaTeX/hyperref papers) PDF.js puts "[", "26", "," and "]"
// in separate spans, so a per-node scan finds only the few markers that happen
// to sit in a single span.
function textLayerIndex(textLayer) {
  const nodes = [];
  let text = "";
  const walker = document.createTreeWalker(
    textLayer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT
  );
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // PDF.js ends each line with a <br>: count it as a space, or "Monti" at the
    // end of one line and "et al., 2019" on the next would read "Montiet al.".
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.nodeName === "BR" && text && !/\s$/.test(text)) text += " ";
      continue;
    }
    const value = node.nodeValue || "";
    if (!value) continue;
    nodes.push({ node, start: text.length });
    text += value;
  }
  return { text, nodes };
}

// Map an offset in the joined string to {node, offset}. `end` resolves to the
// end of the previous node rather than the start of the next one.
function locate(index, pos, end) {
  const { nodes } = index;
  let lo = 0, hi = nodes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (nodes[mid].start < pos || (!end && nodes[mid].start === pos)) lo = mid;
    else hi = mid - 1;
  }
  const n = nodes[lo];
  // A position on an inserted line-break space maps to the end of that node.
  return { node: n.node, offset: Math.min(pos - n.start, n.node.nodeValue.length) };
}

// One box (as fractions of the page) around text[start:end] on its first line.
// A marker split across spans yields one client rect per span; merge them.
function matchBox(index, start, end, box) {
  const a = locate(index, start, false);
  const b = locate(index, end, true);
  const range = document.createRange();
  try {
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
  } catch (e) {
    return null;
  }
  const rects = [...range.getClientRects()].filter((r) => r.width >= 1 && r.height >= 1);
  if (!rects.length) return null;
  const first = rects[0];
  const line = rects.filter((r) => Math.abs(r.top - first.top) < first.height / 2);
  const left = Math.min(...line.map((r) => r.left));
  const right = Math.max(...line.map((r) => r.right));
  const top = Math.min(...line.map((r) => r.top));
  const bottom = Math.max(...line.map((r) => r.bottom));
  return {
    x: (left - box.left) / box.width,
    y: (top - box.top) / box.height,
    w: (right - left) / box.width,
    h: (bottom - top) / box.height,
  };
}

// ---- Highlights saved without a position on the page --------------------------

// A highlight added with `monal add`, imported from another tool, or made
// before highlights kept their geometry has its text and page but no rects, so
// it can't be drawn, exported into a PDF (#124) or jumped to. When its page's
// text layer is ready, find the text there and keep where it is.
const placeTried = new Set(); // "<paper>/<highlight>": looked for once per visit

// Letters and digits only, lower case, ligatures unfolded ("ﬁ" -> "fi"), with
// a map back to the original string: the PDF's text layer and a highlight's
// saved text differ in spaces, line-end hyphens, quotes and dashes.
function foldedText(text) {
  let s = "";
  const map = [];
  for (let i = 0; i < text.length; i++) {
    const f = text[i].normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
    for (const c of f) { s += c; map.push(i); }
  }
  return { s, map };
}

// [start, end) of `needle` in the text layer's joined text, or null. A long
// highlight whose middle differs (maths, a footnote mark) is found by its
// first and last words.
function findHighlightText(index, needle) {
  const hay = foldedText(index.text);
  const n = foldedText(needle).s;
  if (n.length < 12) return null; // too short to be sure it's this one
  let a = hay.s.indexOf(n), b = a + n.length;
  if (a < 0 && n.length >= 80) {
    const head = n.slice(0, 40), tail = n.slice(-40);
    a = hay.s.indexOf(head);
    const t = a < 0 ? -1 : hay.s.indexOf(tail, a + head.length);
    if (t < 0 || t + tail.length - a > n.length * 1.5) return null;
    b = t + tail.length;
  }
  if (a < 0) return null;
  return { start: hay.map[a], end: hay.map[b - 1] + 1 };
}

// The text between two joined-text offsets as one rect per line, as fractions
// of the page, the way a selection is saved.
function lineRects(index, start, end, box) {
  const a = locate(index, start, false);
  const b = locate(index, end, true);
  const range = document.createRange();
  try {
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
  } catch (e) {
    return [];
  }
  const lines = [];
  for (const r of range.getClientRects()) {
    if (r.width < 1 || r.height < 1) continue;
    const mid = r.top + r.height / 2;
    const line = lines.find((l) => mid > l.top && mid < l.bottom);
    if (line) {
      line.left = Math.min(line.left, r.left); line.right = Math.max(line.right, r.right);
      line.top = Math.min(line.top, r.top); line.bottom = Math.max(line.bottom, r.bottom);
    } else {
      lines.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
  }
  const round = (v) => Math.round(v * 1e5) / 1e5;
  return lines.map((l) => ({
    x: round((l.left - box.left) / box.width), y: round((l.top - box.top) / box.height),
    w: round((l.right - l.left) / box.width), h: round((l.bottom - l.top) / box.height),
  })).filter((r) => r.w > 0 && r.h > 0 && r.x >= 0 && r.y >= 0 && r.x + r.w <= 1.001 && r.y + r.h <= 1.001)
    .map((r) => ({ ...r, w: Math.min(r.w, 1 - r.x), h: Math.min(r.h, 1 - r.y) }));
}

async function placeUnplacedHighlights(p) {
  const paper = state.paper;
  if (!paper || !p) return;
  const todo = (paper.highlights || []).filter((h) => h.kind !== "ink" && h.page === p.num
    && !(h.rects && h.rects.length) && (h.text || "").trim()
    && !placeTried.has(`${paper.paper_id}/${h.id}`));
  if (!todo.length) return;
  const textLayer = p.div.querySelector(".textLayer");
  const box = p.div.getBoundingClientRect();
  if (!textLayer || !box.width || !box.height) return;
  const index = textLayerIndex(textLayer);
  if (!index.nodes.length) return;
  let placed = 0;
  for (const h of todo) {
    placeTried.add(`${paper.paper_id}/${h.id}`);
    const at = findHighlightText(index, h.text);
    const rects = at ? lineRects(index, at.start, at.end, box) : [];
    if (!rects.length) continue;
    try {
      await patchHighlight(paper.paper_id, h.id, { rects });
      h.rects = rects;
      placed++;
    } catch (e) {
      // Not saved (an older server, say): it simply stays unplaced.
    }
  }
  if (placed && state.paper === paper) {
    drawPageHighlights(p);
    renderHighlights(); // sorted by place on the page now
  }
}

// Place a focusable button over each in-text citation. This is an overlay, not
// a rewrite of the PDF.js text layer: touching that layer's DOM would disturb
// text selection (and therefore highlighting), and plain hover targets could
// not be reached by keyboard.
function drawPageCitations(p) {
  if (!p || !p.citeLayer) return;
  p.citeLayer.innerHTML = "";
  drawLinkedCitations(p);
  const cites = state.cites;
  if (!cites || !cites.byKey.size) return;
  const textLayer = p.div.querySelector(".textLayer");
  if (!textLayer) return;
  const box = p.div.getBoundingClientRect();
  if (!box.width || !box.height) return;

  const index = textLayerIndex(textLayer);
  if (!index.nodes.length) return;
  for (const m of citationMatches(index.text, cites.style)) {
    // Only mark it if it resolves to a real bibliography entry — that filter
    // is what keeps "[5]" in a table or a bare "(2017)" from becoming a card.
    const keys = m.keys.filter((k) => cites.byKey.has(k));
    if (!keys.length) continue;
    const r = matchBox(index, m.start, m.end, box);
    if (!r) continue;
    const b = el("button", "cite-marker");
    b.type = "button";
    b.style.left = (r.x * 100) + "%";
    b.style.top = (r.y * 100) + "%";
    b.style.width = (r.w * 100) + "%";
    b.style.height = (r.h * 100) + "%";
    b.dataset.keys = keys.join("|");
    // "[ 26 , 51 ]" -> "[26, 51]" for screen readers.
    const label = index.text.slice(m.start, m.end)
      .replace(/\s+/g, " ").replace(/\[\s*/, "[").replace(/\s*\]/, "]").replace(/\s*([,;])\s*/g, "$1 ");
    b.setAttribute("aria-label", `Citation ${label} — show reference`);
    p.citeLayer.appendChild(b);
  }
}

// Citations linked by hand (Cite → Link here): one marker per line of the
// selection, all opening the same card. Drawn whatever detection found.
function drawLinkedCitations(p) {
  for (const link of (state.paper && state.paper.cite_links) || []) {
    if (link.page !== p.num) continue;
    const label = (link.refs || []).map((r) => r.label).join("; ") || link.text;
    for (const r of link.rects || []) {
      const b = el("button", "cite-marker linked");
      b.type = "button";
      b.style.left = (r.x * 100) + "%";
      b.style.top = (r.y * 100) + "%";
      b.style.width = (r.w * 100) + "%";
      b.style.height = (r.h * 100) + "%";
      b.dataset.link = link.id;
      b.setAttribute("aria-label", `Citation ${label}, linked by you — show reference`);
      p.citeLayer.appendChild(b);
    }
  }
}

function redrawAllCitations() {
  for (const p of state.pages) if (p.rendered) drawPageCitations(p);
}

async function loadCitations(paperId) {
  state.cites = null;
  try {
    const data = await api(`/api/papers/${encodeURIComponent(paperId)}/citations`);
    if (state.paperId !== paperId) return; // user moved on while we parsed
    const byKey = new Map();
    for (const e of data.entries || []) byKey.set(e.key, e);
    state.cites = { style: data.style, byKey };
    redrawAllCitations();
    renderPaperInfo();
    renderCitegraph(); // the References list follows the PDF's order once it is known
  } catch (e) {
    // Citations are an enhancement; reading must work without them.
  }
}

// ---- Citation card ---------------------------------------------------------

const citeResolved = new Map(); // query -> resolved record (per session)
let citeHideTimer = null;
let citeShowToken = 0;

function hideCiteCard() {
  clearTimeout(citeHideTimer);
  const card = $("#cite-card");
  card.hidden = true;
  delete card.dataset.pinned;
  card.removeAttribute("data-pinned");
}

function scheduleHideCiteCard() {
  // A card opened from a selection (Cite) stays until Esc, × or a click away.
  if ($("#cite-card").dataset.pinned) return;
  clearTimeout(citeHideTimer);
  // A grace period so the pointer can travel from the marker into the card.
  citeHideTimer = setTimeout(hideCiteCard, 220);
}

async function resolveCite(entry, force) {
  const query = entry.raw;
  if (!force && citeResolved.has(query)) return citeResolved.get(query);
  const rec = await api("/api/citations/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  // Remember answers, not network failures, so hovering again retries once
  // the machine is back online (the server caches the same way).
  if (rec.found || !rec.error) citeResolved.set(query, rec);
  return rec;
}

// The always-available part of a card: the raw bibliography string. Shown
// immediately (it needs no network) and kept as the fallback if lookup fails.
function citeBlock(entry) {
  const box = el("div", "cite-entry");
  box.dataset.key = entry.key;
  box.append(el("div", "cite-key", entry.key));
  box.append(el("div", "cite-raw", entry.raw));
  box.append(el("div", "cite-state", "looking up…"));
  return box;
}

function citeActions(box, rec, entry) {
  const row = el("div", "cite-actions");

  if (rec.in_library) {
    row.append(el("span", "cite-inlib", "✓ In library"));
  } else {
    const add = el("button", "cite-act", "+ Add to library");
    add.type = "button";
    add.addEventListener("click", async () => {
      add.disabled = true;
      add.textContent = "adding…";
      try {
        const out = await api("/api/citations/add", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: entry.raw }),
        });
        citeResolved.set(entry.raw, { ...rec, in_library: true });
        add.replaceWith(el("span", "cite-inlib", "✓ In library"));
        await refreshLibrary(); // appears in Papers without a reload
        setStatus(`added ${out.paper_id}`);
      } catch (e) {
        add.disabled = false;
        add.textContent = "+ Add to library";
        setStatus("add failed: " + e.message, "error");
      }
    });
    row.append(add);
  }

  const url = rec.oa_url || (rec.doi ? `https://doi.org/${rec.doi}` : "");
  if (url) {
    const open = el("a", "cite-act", "Open ↗");
    open.href = url;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    row.append(open);
  }

  const asCite = el("button", "cite-act", "Copy citation");
  asCite.type = "button";
  asCite.addEventListener("click", async () => {
    const work = { title: rec.title || "", authors: rec.authors || [], year: rec.year || null,
      venue: rec.venue || "", doi: rec.doi || "" };
    if (!(await copyFormatted({ works: [work] }, "Citation"))) setStatus("could not format the citation", "error");
  });
  row.append(asCite);

  if (rec.bibtex) {
    const cp = el("button", "cite-act", "Copy BibTeX");
    cp.type = "button";
    cp.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(rec.bibtex);
        cp.textContent = "copied ✓";
        setTimeout(() => { cp.textContent = "Copy BibTeX"; }, 1200);
      } catch (e) {
        setStatus("clipboard blocked", "error");
      }
    });
    row.append(cp);
  }
  box.append(row);
}

// Best-effort title from "Authors. Title. Venue, year." — the same heuristic as
// the server's extract_title, used only to make the search links sharper.
function referenceTitle(raw) {
  const s = (raw || "").normalize("NFKC");
  const m = s.match(/(?:(?<=[a-z\u00df-\u00ff]{2})|(?<=\)))\.\s+(?=[A-Z0-9"“‘'])/);
  if (!m) return null;
  const rest = s.slice(m.index + m[0].length);
  const e = rest.match(/[.?!](?=\s+[A-Z(]|\s*$)/);
  const title = (e ? rest.slice(0, e.index + (/[?!]/.test(e[0]) ? 1 : 0)) : rest)
    .replace(/([’”'"])(?=\w)/g, "$1 ").replace(/[“”‘’"]/g, "").trim();
  return title.length >= 12 ? title : null;
}

// When OpenAlex has no (verified) match, the card still helps: say why, and
// offer the searches a researcher would run next, plus any DOI/arXiv id that
// the reference itself carries.
function citeFallback(box, rec, entry) {
  const stateEl = box.querySelector(".cite-state");
  const offline = rec && rec.error && rec.error !== "not cached";
  if (stateEl) {
    stateEl.textContent = offline
      ? "Couldn’t reach OpenAlex — showing the reference as printed."
      : "No confident match on OpenAlex. Try:";
  }
  const title = referenceTitle(entry.raw);
  const q = encodeURIComponent(title || entry.raw.slice(0, 200));
  const row = el("div", "cite-actions");
  const link = (label, href, hint) => {
    const a = el("a", "cite-act", label);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    if (hint) a.title = hint;
    row.append(a);
  };
  const doi = entry.raw.match(/\b(10\.\d{4,9}\/[^\s"<>,;]+[^\s"<>,;.)])/);
  const arxiv = entry.raw.match(/arXiv:?\s*(\d{4}\.\d{4,5})(v\d+)?/i);
  if (doi) link("DOI ↗", "https://doi.org/" + doi[1], doi[1]);
  if (arxiv) link("arXiv ↗", "https://arxiv.org/abs/" + arxiv[1], "arXiv:" + arxiv[1]);
  link("Google Scholar ↗", "https://scholar.google.com/scholar?q=" + q, "Search Google Scholar");
  link("Semantic Scholar ↗", "https://www.semanticscholar.org/search?q=" + q, "Search Semantic Scholar");
  if (title && !arxiv) link("arXiv search ↗", "https://arxiv.org/search/?searchtype=title&query=" + q, "Search arXiv titles");
  link("Google ↗", "https://www.google.com/search?q=" + q, "Search the web");

  const copy = el("button", "cite-act", "Copy reference");
  copy.type = "button";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(entry.raw);
      copy.textContent = "copied ✓";
      setTimeout(() => { copy.textContent = "Copy reference"; }, 1200);
    } catch (e) { setStatus("clipboard blocked", "error"); }
  });
  row.append(copy);
  if (offline) {
    const retry = el("button", "cite-act", "Retry");
    retry.type = "button";
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      retry.textContent = "retrying…";
      let again;
      try { again = await resolveCite(entry, true); } catch (e) { again = { found: false, error: e.message }; }
      const fresh = citeBlock(entry);
      box.replaceWith(fresh);
      fillCiteBlock(fresh, again, entry, true);
    });
    row.append(retry);
  }
  box.append(row);
}

function fillCiteBlock(box, rec, entry, single) {
  const state_el = box.querySelector(".cite-state");
  if (!rec || !rec.found) {
    // Degrade to the raw reference, plus ways to find the work elsewhere.
    citeFallback(box, rec, entry);
    return;
  }
  if (state_el) state_el.remove();
  box.querySelector(".cite-raw").classList.add("cite-raw-dim");

  const head = el("div", "cite-title", rec.title || entry.raw);
  box.insertBefore(head, box.querySelector(".cite-raw"));

  const line = citeLine(firstAuthor(rec.authors), rec.year, rec.venue);
  if (line) box.insertBefore(el("div", "cite-meta", line), box.querySelector(".cite-raw"));

  // Abstracts are long; only worth the space when the marker is a single cite.
  if (single && rec.abstract) {
    box.append(el("div", "cite-abstract", rec.abstract));
  }
  citeActions(box, rec, entry);
}

function positionCiteCard(card, marker) {
  card.style.left = "0px";
  card.style.top = "0px";
  const m = marker.getBoundingClientRect();
  const c = card.getBoundingClientRect();
  const pad = 8;
  let left = m.left + m.width / 2 - c.width / 2;
  left = Math.max(pad, Math.min(left, window.innerWidth - c.width - pad));
  // Prefer below the marker; flip above when there isn't room.
  let top = m.bottom + 6;
  if (top + c.height > window.innerHeight - pad) {
    top = Math.max(pad, m.top - c.height - 6);
  }
  card.style.left = left + "px";
  card.style.top = top + "px";
}

async function showCiteCard(marker) {
  // A card opened with Cite stays put until ×, Esc or a click away: passing
  // over a citation marker on the way doesn't replace it (nor inherit its pin).
  const open = $("#cite-card");
  if (open.dataset.pinned && !open.hidden) return;
  if (marker.dataset.link) return showLinkedCiteCard(marker);
  clearTimeout(citeHideTimer);
  const cites = state.cites;
  if (!cites) return;
  const entries = (marker.dataset.keys || "")
    .split("|")
    .map((k) => cites.byKey.get(k))
    .filter(Boolean);
  if (!entries.length) return;

  const card = $("#cite-card");
  const token = ++citeShowToken;
  card.innerHTML = "";
  for (const e of entries) card.append(citeBlock(e));
  card.hidden = false;
  positionCiteCard(card, marker);

  const single = entries.length === 1;
  await Promise.all(entries.map(async (entry) => {
    let rec = null;
    try {
      rec = await resolveCite(entry);
    } catch (e) {
      rec = { found: false, error: e.message };
    }
    if (token !== citeShowToken) return; // a different marker took over
    const box = card.querySelector(`.cite-entry[data-key="${CSS.escape(entry.key)}"]`);
    if (box) fillCiteBlock(box, rec, entry, single);
  }));
  if (token === citeShowToken && !card.hidden) positionCiteCard(card, marker);
}

// ---- Cite: a citation or reference you select ------------------------------
// Detection draws markers only where an in-text citation resolves to a parsed
// reference; when the reference list couldn't be read (#189), or the style
// isn't recognised, nothing is clickable. Selecting the citation ("Yeh et al.
// 2016", "[12]") or the reference itself and pressing Cite finds the work:
//   1. numbers and surname + year, against the PDF's reference list;
//   2. else surname + year against this paper's references in OpenAlex,
//      which name every cited work with its authors and year;
//   3. else the selected text as a reference string, looked up in OpenAlex.

// The citations in a selection: [{ key? , surname?, year?, letter? }, …].
function citationsIn(text) {
  const out = [];
  const t = text.replace(/\s+/g, " ").trim();
  for (const m of t.matchAll(CITE_NUMERIC)) for (const k of expandNumericKeys(m[1])) out.push({ key: k, label: `[${k}]` });
  if (out.length) return out;
  // "(A et al., 2019; B, 2020)", "A et al. (2019)", or bare "A et al. 2019".
  const bare = t.replace(/^[([]+|[)\].,;]+$/g, "");
  const parts = bare.split(/\s*;\s*/);
  for (const part of parts) {
    const m = CITE_PART.exec(part.trim()) || CITE_PART.exec(part.trim().replace(/\((\d{4}[a-z]?)\)$/, "$1"));
    if (m) out.push({ surname: m[1], year: Number(m[2]), letter: m[3] || "", label: part.trim() });
  }
  if (out.length) return out;
  for (const m of t.matchAll(CITE_NARRATIVE)) out.push({ surname: m[1], year: Number(m[2]), letter: m[3] || "", label: m[0] });
  return out;
}

const surnameOf = (name) => refFold(String(name || "").split(/\s+/).pop()).replace(/[^a-z-]/g, "");

// This paper's OpenAlex reference whose first author and year match.
function openAlexRefFor(surname, year) {
  const refs = (state.citegraph && state.citegraph.references) || [];
  const want = refFold(surname).replace(/[^a-z-]/g, "");
  const hits = refs.filter((r) => r.year && Math.abs(r.year - year) <= 1 && (r.authors || []).length
    && surnameOf(r.authors[0]) === want);
  hits.sort((a, b) => Math.abs(a.year - year) - Math.abs(b.year - year));
  return hits[0] || null;
}

// An OpenAlex reference written as a reference string the server can read back:
// "Authors (2016). Title." The lookup (citations.extract_title) finds the
// title after "). "; without that stop it found none, and a full-text search
// on a dozen author names missed the work (test_citations checks the format).
function openAlexRefString(rec) {
  const head = [(rec.authors || []).join(", "), rec.year ? `(${rec.year})` : ""].filter(Boolean).join(" ");
  return [head, rec.title].filter(Boolean).join(". ") + ".";
}

// What a Cite on `text` will show: entries for the card, each with a raw
// string to look up (as hovering a detected marker does).
function citeEntriesFor(text) {
  const cites = state.cites && state.cites.byKey;
  const found = citationsIn(text);
  const entries = [];
  for (const c of found) {
    if (c.key && cites && cites.has(c.key)) { entries.push(cites.get(c.key)); continue; }
    if (c.surname) {
      const key = resolveAuthorYearKey(c.surname, c.year, c.letter);
      if (key && cites.get(key)) { entries.push(cites.get(key)); continue; }
      const rec = openAlexRefFor(c.surname, c.year);
      if (rec) {
        entries.push({ key: c.label, raw: openAlexRefString(rec) });
        continue;
      }
    }
    entries.push({ key: c.label, raw: "", missing: true });
  }
  if (!found.length && text.trim().length >= 25) entries.push({ key: "Selected reference", raw: text.replace(/\s+/g, " ").trim() });
  return entries;
}

async function citeFromSelection() {
  const sel = window.getSelection();
  const text = sel ? sel.toString() : "";
  if (!text.trim()) return;
  const range = sel.getRangeAt(0).getBoundingClientRect();
  const anchor = { getBoundingClientRect: () => range };
  const page = selectionPage(sel);
  const rects = page ? selectionRects(page) : [];
  $("#floating").hidden = true;
  const entries = citeEntriesFor(text);
  const card = $("#cite-card");
  const token = ++citeShowToken;
  clearTimeout(citeHideTimer);
  card.innerHTML = "";
  card.dataset.pinned = "1";
  const close = el("button", "cite-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", hideCiteCard);
  card.append(close);
  if (!entries.length) {
    card.append(el("p", "cite-none", "Select a citation such as “Yeh et al. 2016” or “[12]”, or a whole reference from the list, then press Cite."));
  }
  for (const e of entries) {
    if (e.missing) {
      const box = el("div", "cite-entry");
      box.append(el("div", "cite-key", e.key),
        el("p", "cite-none", "Not found in this paper's references. Select its entry in the reference list and press Cite to look it up."));
      card.append(box);
    } else card.append(citeBlock(e));
  }
  card.hidden = false;
  positionCiteCard(card, anchor);
  close.focus();
  const single = entries.length === 1;
  await Promise.all(entries.filter((e) => !e.missing).map(async (entry) => {
    let rec = null;
    try { rec = await resolveCite(entry); } catch (err) { rec = { found: false, error: err.message }; }
    if (token !== citeShowToken) return;
    entry.found = !!(rec && rec.found);
    if (rec && rec.title) entry.title = rec.title;
    // Keys here are labels like "Yeh et al. 2016": compared, not put in a selector.
    const box = [...card.querySelectorAll(".cite-entry")].find((x) => x.dataset.key === entry.key);
    if (box) fillCiteBlock(box, rec, entry, single);
  }));
  if (token !== citeShowToken || card.hidden) return;
  // Link here: keep this citation as a marker on the page from now on. Not
  // for a selection detection already marks (all of it in the reference list).
  const found = entries.filter((e) => e.found);
  const detected = citationsIn(text).every((c) => (c.key && state.cites && state.cites.byKey.has(c.key))
    || (c.surname && resolveAuthorYearKey(c.surname, c.year, c.letter)));
  if (found.length && page && rects.length && !(detected && citationsIn(text).length)) {
    const row = el("div", "cite-actions cite-link-row");
    const link = el("button", "cite-act", "Link here");
    link.type = "button";
    link.title = "Keep this citation as a marker on the page, as if it had been detected";
    link.addEventListener("click", async () => {
      link.disabled = true;
      try {
        await saveCiteLink(page, rects, text.replace(/\s+/g, " ").trim().slice(0, 500),
          found.map((e) => ({ label: e.key.slice(0, 200), query: e.raw.slice(0, 2000), title: (e.title || "").slice(0, 500) })));
        row.textContent = "";
        row.append(el("span", "cite-linked-note", "✓ Linked: it is a marker on the page from now on"));
        const s = window.getSelection();
        if (s && s.removeAllRanges) s.removeAllRanges();
      } catch (e) {
        link.disabled = false;
        setStatus("could not link it: " + e.message, "error");
      }
    });
    row.append(link);
    card.append(row);
  }
  positionCiteCard(card, anchor);
}

// The card of a citation you linked: the same lookups Cite made (cached, so
// offline too), and Remove link.
async function showLinkedCiteCard(marker) {
  clearTimeout(citeHideTimer);
  const link = ((state.paper && state.paper.cite_links) || []).find((c) => c.id === marker.dataset.link);
  if (!link) return;
  const card = $("#cite-card");
  const token = ++citeShowToken;
  card.innerHTML = "";
  const entries = (link.refs || []).map((r) => ({ key: r.label, raw: r.query }));
  for (const e of entries) card.append(citeBlock(e));
  const row = el("div", "cite-actions cite-link-row");
  const unlink = el("button", "cite-act", "Remove link");
  unlink.type = "button";
  unlink.title = "Take this marker off the page (the paper and your library are untouched)";
  unlink.addEventListener("click", () => removeCiteLink(link.id));
  row.append(el("span", "cite-linked-note", "Linked by you"), unlink);
  card.append(row);
  card.hidden = false;
  positionCiteCard(card, marker);
  await Promise.all(entries.map(async (entry) => {
    let rec = null;
    try { rec = await resolveCite(entry); } catch (err) { rec = { found: false, error: err.message }; }
    if (token !== citeShowToken) return;
    const box = [...card.querySelectorAll(".cite-entry")].find((x) => x.dataset.key === entry.key);
    if (box) fillCiteBlock(box, rec, entry, entries.length === 1);
  }));
  if (token === citeShowToken && !card.hidden) positionCiteCard(card, marker);
}

async function saveCiteLink(page, rects, text, refs) {
  const link = await api(`/api/papers/${encodeURIComponent(state.paperId)}/cite-links`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ page, rects, text, refs }),
  });
  state.paper.cite_links = [...(state.paper.cite_links || []), link];
  const p = state.pages[page - 1];
  if (p && p.rendered) drawPageCitations(p);
  return link;
}

async function removeCiteLink(id) {
  try {
    await api(`/api/papers/${encodeURIComponent(state.paperId)}/cite-links/${encodeURIComponent(id)}`, { method: "DELETE" });
  } catch (e) {
    setStatus("could not remove the link: " + e.message, "error");
    return;
  }
  const link = (state.paper.cite_links || []).find((c) => c.id === id);
  state.paper.cite_links = (state.paper.cite_links || []).filter((c) => c.id !== id);
  hideCiteCard();
  const p = link && state.pages[link.page - 1];
  if (p && p.rendered) drawPageCitations(p);
  setStatus("Link removed");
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
  // With the Highlight tool's highlighter, letting go highlights: no popover.
  if (!text || !state.paperId || !sel.rangeCount || !selectionPage(sel) || inkOnText()) {
    floating.hidden = true;
    return;
  }
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) { floating.hidden = true; return; }
  floating.style.top = Math.max(8, rect.top - 40) + "px";
  floating.style.left = rect.left + "px";
  floating.hidden = false;
  updateSelectionMaths(selectionPage(sel));
}

function setHlColor(color) {
  if (color && (HL_COLORS[color] || isHexColor(color))) state.hlColor = isHexColor(color) ? color.toLowerCase() : color;
  document.querySelectorAll("#swatches .swatch").forEach((b) => {
    b.classList.toggle("active", !!b.dataset.color && b.dataset.color === state.hlColor);
  });
}

// The popover's five swatches show the shared highlight palette.
function renderHlSwatches() {
  const pal = state.hlPalette;
  document.querySelectorAll("#swatches .swatch").forEach((b, i) => {
    if (b.classList.contains("swatch-custom") || i >= pal.length) return;
    b.dataset.color = pal[i];
    b.style.background = hlSolid(pal[i]);
    b.setAttribute("aria-label", colourName(pal[i]));
    b.setAttribute("title", colourName(pal[i]));
  });
  setHlColor(state.hlColor);
}

// The popover's colour wheel changes the selected swatch to the colour you
// pick (as in the Highlight tool), then highlights the selection in it.
function wireHlPicker() {
  const input = $("#hl-color-input");
  let kept = null; // the selection, kept while the system picker has focus
  $("#hl-custom").addEventListener("click", () => {
    const sel = window.getSelection && window.getSelection();
    kept = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    input.value = hlSolid(state.hlColor);
    if (typeof input.showPicker === "function") {
      try { input.showPicker(); return; } catch (e) { /* fall back to click */ }
    }
    input.click();
  });
  input.addEventListener("change", () => {
    const hex = input.value.toLowerCase();
    if (!isHexColor(hex)) return;
    const pal = state.hlPalette.slice();
    pal[Math.max(0, pal.indexOf(state.hlColor))] = hex;
    state.hlPalette = pal;
    setHlColor(hex);
    renderHlSwatches();
    const was = ink.mode;
    if (was !== "highlight") setInkMode("highlight");
    saveInkPrefs();
    if (was !== "highlight") setInkMode(was);
    const sel = window.getSelection && window.getSelection();
    if (kept && sel && sel.removeAllRanges) { sel.removeAllRanges(); sel.addRange(kept); }
    kept = null;
    makeHighlight(hex);
  });
}

// `withNote` saves the highlight and then opens its note editor, focused.
// A note field *inside* the selection popover can't work: focusing it would
// clear window.getSelection(), which is what the highlight is built from.
async function makeHighlight(color, withNote) {
  if (color) setHlColor(color);
  const sel = window.getSelection();
  const text = sel ? sel.toString().trim() : "";
  if (!text) return; // a swatch with nothing selected only sets the colour
  const page = selectionPage(sel);
  const rects = page ? selectionRects(page) : [];
  try {
    const out = await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // An opacity only when it isn't the default, so files stay as they were.
      body: JSON.stringify({ text, page, rects, color: state.hlColor,
        ...(Math.abs(state.hlAlpha - HL_ALPHA_DEFAULT) > 0.001 ? { opacity: state.hlAlpha } : {}) }),
    });
    $("#floating").hidden = true;
    sel.removeAllRanges();
    await refreshCurrentPaperMeta();
    setStatus("highlight saved");
    if (withNote && out && out.id) openNoteEditorFor(out.id);
    return out && out.id;
  } catch (e) {
    setStatus("save failed: " + e.message, "error");
  }
}

// The Highlight tool's highlighter works on text: the pointer goes through to
// the text, and whatever you select becomes a highlight as you let go, with no
// popover in between.
const inkOnText = () => ink.tool === "highlighter" && ink.mode === "highlight";

async function highlightSelectionNow() {
  if (!inkOnText()) return;
  const sel = window.getSelection && window.getSelection();
  if (!sel || !String(sel).trim() || !selectionPage(sel)) return;
  const id = await makeHighlight(null);
  if (id) {
    ink.undo.push(id);
    setStatus("highlight saved · Ctrl+Z to undo");
  }
}

// Open (and focus) the note editor for one highlight in the reader panel.
function openNoteEditorFor(hid) {
  const card = $(`#highlights .hl[data-hid="${CSS.escape(hid)}"]`);
  const h = ((state.paper && state.paper.highlights) || []).find((x) => x.id === hid);
  if (!card || !h) return;
  card.scrollIntoView({ block: "nearest" });
  if (!card.querySelector(".hl-edit")) {
    toggleHighlightEditor(card, h, state.paperId, () => refreshCurrentPaperMeta());
  }
}

// ---- Highlights panel ------------------------------------------------------

// Clean PDF line-break artifacts for display. New highlights are already
// cleaned server-side; this also tidies ones saved before that (and is
// idempotent). Real hyphens are kept — only hyphen-before-newline is joined.
function cleanHighlightText(s) {
  return (s || "")
    // Control characters some PDFs map maths brackets to (U+0002, U+0003):
    // they draw as boxes and mean nothing in a quote.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/-[ \t]*\n[ \t]*/g, "")   // "bench-\nmark" -> "benchmark"
    .replace(/[ \t]*\n[ \t]*/g, " ")    // other newlines -> single space
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

// ---- arXiv versions (#66) -----------------------------------------------------

// Check results, keyed by paper_id. Populated only by an explicit check — the
// backend never polls, and neither does this.
const arxivChecks = new Map();

function arxivCheck(paperId) {
  return api(`/api/papers/${encodeURIComponent(paperId)}/arxiv`).then((out) => {
    arxivChecks.set(paperId, out);
    return out;
  });
}

// The badge the paper list shows once a check has run.
function arxivBadge(paperId) {
  const info = arxivChecks.get(paperId);
  if (!info || !info.known) return null;
  if (info.error) return el("span", "pill", "check failed");
  if (!info.update_available) return el("span", "pill", `arXiv v${info.latest}`);
  const b = el("span", "pill update", `v${info.latest} available`);
  b.title = `You have ${info.have ? "v" + info.have : "an unknown version"}; `
    + `arXiv is at v${info.latest}${info.updated ? " (" + info.updated.slice(0, 10) + ")" : ""}`;
  return b;
}

// After an update: what moved, and what needs a human. Unmatched highlights
// are the point of this panel — they are never deleted, only listed.
function migrationReport(paperId, report) {
  const box = el("div", "mig");
  const { total = 0, kept = [], moved = [], unmatched = [] } = report || {};
  box.append(el("div", "mig-h",
    `${total} highlight${total === 1 ? "" : "s"}: ${kept.length} unchanged, `
    + `${moved.length} moved, ${unmatched.length} need review`));
  for (const m of moved) {
    const row = el("div", "mig-row");
    row.append(el("span", "mig-tag", `p.${m.from} → p.${m.to}`));
    row.append(el("span", "mig-text", m.text || ""));
    box.append(row);
  }
  if (unmatched.length) {
    box.append(el("div", "mig-h", "Not found in the new version — kept as they were:"));
    for (const u of unmatched) {
      const row = el("div", "mig-row warn");
      const link = el("a", "mig-tag", `p.${u.page}`);
      link.href = paperHref({ paper_id: paperId, page: u.page, id: u.id });
      row.append(link, el("span", "mig-text", u.text || ""));
      box.append(row);
    }
  }
  return box;
}

async function runArxivUpdate(paperId, host, button) {
  button.disabled = true;
  button.textContent = "updating…";
  try {
    const out = await api(`/api/papers/${encodeURIComponent(paperId)}/arxiv/update`, {
      method: "POST",
    });
    arxivChecks.delete(paperId);
    host.innerHTML = "";
    host.append(el("div", "mig-h",
      `Updated to v${out.version}`
      + (out.archived_pdf ? ` — previous PDF kept as ${out.archived_pdf}` : "")));
    host.append(migrationReport(paperId, out.migration));
    // Reload the paper so the panel, counts and overlays reflect the new PDF.
    if (state.paperId === paperId) await openPaper(paperId);
    await refreshLibrary();
  } catch (e) {
    button.disabled = false;
    button.textContent = "Update";
    setStatus("update failed: " + e.message, "error");
  }
}

// The arXiv row for the reader's Info panel: id, version, and the manual
// check/update actions.
function arxivControls(paper) {
  const wrap = el("div", "arx");
  const host = el("div", "arx-out");
  const line = el("div", "arx-line");

  const check = el("button", "nbr-act", "Check for updates");
  check.type = "button";
  check.addEventListener("click", async () => {
    check.disabled = true;
    check.textContent = "checking…";
    try {
      const info = await arxivCheck(paper.paper_id);
      host.innerHTML = "";
      if (!info.known) {
        host.append(el("div", "muted", "Not an arXiv paper."));
      } else if (info.error) {
        host.append(el("div", "muted", "Could not reach arXiv: " + info.error));
      } else if (!info.update_available) {
        host.append(el("div", "muted", `Up to date (arXiv v${info.latest}).`));
      } else {
        host.append(el("div", null,
          `arXiv is at v${info.latest}${info.updated ? ", revised " + info.updated.slice(0, 10) : ""}.`));
        const go = el("button", "nbr-act", "Update");
        go.type = "button";
        go.title = "Download the new version, keep the old PDF, and move highlights";
        go.addEventListener("click", () => runArxivUpdate(paper.paper_id, host, go));
        host.append(go);
      }
      if (currentView === "papers") renderPapers();
    } catch (e) {
      host.innerHTML = "";
      host.append(el("div", "muted", featureError(e, "The arXiv check")));
    } finally {
      check.disabled = false;
      check.textContent = "Check for updates";
    }
  });

  const label = paper.arxiv_id
    ? `arXiv:${paper.arxiv_id}${paper.arxiv_version ? "v" + paper.arxiv_version : ""}`
    : "";
  if (label) line.append(el("span", null, label));
  line.append(check);
  wrap.append(line, host);
  return wrap;
}

// Papers view: check every arXiv paper, one at a time so we stay polite.
async function checkAllArxiv(button) {
  const candidates = lib.papers.filter((p) => p.arxiv_id || /arxiv/i.test(p.doi || ""));
  if (!candidates.length) {
    setStatus("no arXiv papers in the library");
    return;
  }
  button.disabled = true;
  let found = 0;
  for (let i = 0; i < candidates.length; i++) {
    button.textContent = `checking ${i + 1}/${candidates.length}…`;
    try {
      const info = await arxivCheck(candidates[i].paper_id);
      if (info.update_available) found += 1;
    } catch (e) {
      // One failure shouldn't stop the sweep.
    }
    renderPapers();
  }
  button.disabled = false;
  button.textContent = "Check arXiv";
  setStatus(found ? `${found} paper(s) have a newer version` : "all arXiv papers are current");
}

// ---- Missing PDFs (#113) ---------------------------------------------------------
// A paper without its PDF can often get it with one click: from arXiv when it
// has an arXiv id (also inside a 10.48550/arXiv.… DOI), else OpenAlex's
// open-access copy for its DOI. Nothing is fetched until you ask.

const canFetchPdf = (p) => !!p && !p.has_pdf && !!(p.arxiv_id || (p.doi || "").trim());

async function fetchPaperPdf(paperId) {
  return api(`/api/papers/${encodeURIComponent(paperId)}/pdf/fetch`, { method: "POST" });
}

// One paper, from a button: says how it went, and refreshes what shows it.
async function downloadPdfFor(p, button) {
  const label = button ? button.textContent : "";
  if (button) { button.disabled = true; button.textContent = "downloading…"; }
  try {
    const out = await fetchPaperPdf(p.paper_id);
    setStatus(`PDF downloaded from ${out.source}`);
    await refreshLibrary();
    if (currentView === "reader" && state.paperId === p.paper_id) openPaper(p.paper_id);
    if (papersView.detail === p.paper_id) renderPaperDetail();
    return true;
  } catch (e) {
    setStatus("could not get the PDF: " + e.message, "error");
    if (button) { button.disabled = false; button.textContent = label; }
    return false;
  }
}

// "Get missing PDFs": every paper that can be fetched, one at a time.
async function downloadMissingPdfs(button) {
  const todo = lib.papers.filter(canFetchPdf);
  if (!todo.length) { setStatus("no missing PDFs can be fetched"); return; }
  button.disabled = true;
  let got = 0;
  const failed = [];
  for (let i = 0; i < todo.length; i++) {
    button.textContent = `downloading ${i + 1}/${todo.length}…`;
    try {
      await fetchPaperPdf(todo[i].paper_id);
      got += 1;
    } catch (e) {
      failed.push(todo[i].title || todo[i].paper_id); // one failure doesn't stop the rest
    }
  }
  button.disabled = false;
  await refreshLibrary(); // also brings the button's count up to date
  setStatus(failed.length
    ? `${got} PDF${got === 1 ? "" : "s"} downloaded; not found: ${failed.join("; ")}`
    : `${got} PDF${got === 1 ? "" : "s"} downloaded`, failed.length && !got ? "error" : undefined);
}

// The toolbar button shows only while some paper can be fetched.
function syncFetchButton() {
  const b = $("#papers-fetchpdfs");
  if (!b || b.disabled) return;
  const n = lib.papers.filter(canFetchPdf).length;
  b.hidden = !n;
  b.textContent = `Get ${n} missing PDF${n === 1 ? "" : "s"}`;
}

// ---- Citation graph (#61) ----------------------------------------------------

const cgView = {
  mode: "list",
  missingOnly: false, // the References list shows only those not found in OpenAlex
};

// What "+ Add" sends: the work's OpenAlex id, which these cards always have,
// so the server adds that very work (#113). Searching OpenAlex again by title,
// author and year failed for half the suggestions and matched wrong papers for
// others. The query stays as a fallback for a record without an id.
function addBodyFor(rec) {
  return {
    openalex_id: rec.openalex_id || "",
    query: [rec.title, (rec.authors || [])[0] || "", rec.year || ""]
      .filter(Boolean).join(" ").slice(0, 300),
  };
}

// One neighbour (reference, citing paper or suggestion). `extra` is a line of
// provenance, e.g. how many of your papers cite it.
function neighbourCard(rec, extra) {
  const card = el("article", "nbr" + (rec.in_library ? " owned" : ""));
  const head = el("div", "nbr-title", rec.title || rec.openalex_id || "Untitled");
  card.append(head);
  let line = citeLine(firstAuthor(rec.authors), rec.year);
  if (rec.cited_by_count) line += `${line ? ", " : ""}cited ${rec.cited_by_count.toLocaleString()} times`;
  const meta = el("div", "nbr-meta", line);
  card.append(meta);
  if (extra) card.append(el("div", "nbr-extra", extra));

  const actions = el("div", "nbr-actions");
  if (rec.in_library) {
    const open = el("a", "nbr-act", "In library ↗");
    open.href = `#/paper/${encodeURIComponent(rec.paper_id)}`;
    actions.append(open);
  } else {
    const add = el("button", "nbr-act", "+ Add");
    add.type = "button";
    add.addEventListener("click", async () => {
      add.disabled = true;
      add.textContent = "adding…";
      try {
        const out = await api("/api/citations/add", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(addBodyFor(rec)),
        });
        rec.in_library = true;
        add.replaceWith(el("span", "nbr-act owned-tag", "✓ Added"));
        card.classList.add("owned");
        await refreshLibrary();
        setStatus(`added ${out.paper_id}${out.has_pdf ? " with its PDF" : " (no free PDF found)"} — run Reindex to search it`);
      } catch (e) {
        add.disabled = false;
        add.textContent = "+ Add";
        setStatus("add failed: " + e.message, "error");
      }
    });
    actions.append(add);
  }
  const url = rec.oa_url || (rec.doi ? "https://doi.org/" + rec.doi : "");
  if (url) {
    const ext = el("a", "nbr-act", "Open ↗");
    ext.href = url;
    ext.target = "_blank";
    ext.rel = "noopener noreferrer";
    actions.append(ext);
  }
  card.append(actions);
  return card;
}

async function loadCitegraph(paperId) {
  state.citegraph = null;
  renderCitegraph();
  try {
    const data = await api(`/api/papers/${encodeURIComponent(paperId)}/citegraph`);
    if (state.paperId !== paperId) return;
    state.citegraph = data;
  } catch (e) {
    if (state.paperId !== paperId) return;
    state.citegraph = { error: featureError(e, "The citation graph"), references: [], cited_by: [] };
  }
  renderCitegraph();
}

// Couldn't reach OpenAlex: say so in a sentence, offer Retry, and keep the
// technical detail one click away. Other errors ("no DOI on this paper") are
// already sentences.
function citegraphError(data) {
  const box = el("div", "cg-error");
  if (data.error_kind !== "offline") {
    box.append(el("p", "muted", data.error.charAt(0).toUpperCase() + data.error.slice(1) + "."));
    return box;
  }
  box.append(el("p", null, "Couldn't reach OpenAlex, so this paper's references and citing papers can't be shown."),
    el("p", "muted", "Check your internet connection, then try again."));
  const retry = el("button", null, "Retry");
  retry.type = "button";
  retry.addEventListener("click", () => loadCitegraph(state.paperId));
  const more = el("details", "cg-detail");
  more.append(el("summary", null, "Details"), el("code", null, data.error));
  box.append(retry, more);
  return box;
}

function renderCitegraph() {
  const box = $("#citegraph");
  if (!box) return;
  box.innerHTML = "";
  const data = state.citegraph;
  const entries = state.cites && state.cites.byKey ? [...state.cites.byKey.values()] : [];
  const cc = $("#cites-count");
  const nRefs = entries.length || (data && !data.error ? (data.references || []).length : 0);
  if (cc) cc.textContent = nRefs ? String(nRefs) : "";
  if (!data) { box.append(el("p", "muted", "Loading…")); return; }
  if (data.error) {
    box.append(citegraphError(data));
    // OpenAlex couldn't be asked; the PDF's own list still can be shown.
    if (entries.length && cgView.mode === "list") box.append(...referencesAsInPdf(entries, [], false));
    return;
  }

  const refs = data.references || [];
  const cites = data.cited_by || [];
  if (!refs.length && !cites.length && !entries.length) {
    box.append(el("p", "muted", "No references or citing papers found for this paper."));
    return;
  }
  document.querySelectorAll("#cg-mode button").forEach((b) =>
    b.setAttribute("aria-pressed", String(b.dataset.cg === cgView.mode)));

  if (cgView.mode === "graph") {
    box.append(citegraphSvg(refs, cites));
    // The graph is a picture; the list is the accessible path to the same data,
    // so it stays reachable rather than being replaced.
    box.append(el("p", "muted", "Switch to List to add papers or use the keyboard."));
    return;
  }
  const section = (title, items) => {
    if (!items.length) return;
    box.append(el("h3", "nbr-h", `${title} (${items.length})`));
    const list = el("div", "nbr-list");
    for (const rec of items) list.append(neighbourCard(rec));
    box.append(list);
  };
  if (entries.length) box.append(...referencesAsInPdf(entries, refs));
  else {
    section("References", refs);
    if (refs.length) box.querySelector(".nbr-h").after
      ? box.querySelector(".nbr-h").after(refsSourceNote(refs.length))
      : box.insertBefore(refsSourceNote(refs.length), box.querySelector(".nbr-list"));
  }
  section("Cited by", cites);
}

// ---- The PDF's references, matched to OpenAlex (#176) ------------------------
// The PDF's own reference list is the paper as you read it: its order, its
// numbers, every entry. OpenAlex knows most of them as works (cited counts,
// + Add, In library) but not all (books, reports, web pages), and lists them
// in its own order. Matching the two shows each [n] with what OpenAlex knows,
// says which it couldn't find, and keeps any OpenAlex-only entries.

const REF_STOP = new Set(("the and for with from into via using its are was were that this these "
  + "their our over under between towards toward based new").split(" "));
const refFold = (s) => (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const refWords = (s) => refFold(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !REF_STOP.has(w));
const refDoi = (s) => {
  const m = /10\.\d{4,9}\/[^\s"<>]+/i.exec(s || "");
  return m ? m[0].replace(/[.,;:)\]]+$/, "").toLowerCase() : "";
};

// How well an OpenAlex record fits a PDF entry: 1 for the same DOI, else the
// share of the title's words found in the entry's text; 0 when the years
// disagree by more than one or a short title isn't there whole. A word also
// counts when it is in the text with spaces and dashes taken out: PDF text
// loses dashes ("encoderdecoder") and splits words at line ends ("dynam- ics").
// Measured on a real library (#176): looser rules (60% of the words) matched
// different papers with similar titles, so the bar stays at 80% and the year.
function refFit(entry, rec) {
  const doi = refDoi(entry.raw);
  if (doi && rec.doi && doi === rec.doi.toLowerCase()) return 1;
  const title = [...new Set(refWords(rec.title))];
  if (title.length < 2) return 0;
  if (entry.year && rec.year && Math.abs(entry.year - rec.year) > 1) return 0;
  const raw = new Set(refWords(entry.raw)), compact = refFold(entry.raw).replace(/[^a-z0-9]+/g, "");
  const share = title.filter((w) => raw.has(w) || (w.length >= 4 && compact.includes(w))).length / title.length;
  if (title.length <= 3) return share === 1 && (!entry.year || !rec.year || entry.year === rec.year) ? 0.95 : 0;
  return share >= 0.8 ? share * 0.99 : 0;
}

// One OpenAlex record per PDF entry at most, best fits first.
// Returns { rows: [{ entry, rec|null }] in the PDF's order, extra: [rec] }.
function matchReferences(entries, refs) {
  const pairs = [];
  entries.forEach((e, i) => refs.forEach((r, j) => {
    const fit = refFit(e, r);
    if (fit) pairs.push([fit, i, j]);
  }));
  pairs.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  const byEntry = new Map(), used = new Set();
  for (const [, i, j] of pairs) {
    if (byEntry.has(i) || used.has(j)) continue;
    byEntry.set(i, refs[j]);
    used.add(j);
  }
  return {
    rows: entries.map((entry, i) => ({ entry, rec: byEntry.get(i) || null })),
    extra: refs.filter((_r, j) => !used.has(j)),
  };
}

// `asked`: OpenAlex answered; false when it couldn't be asked (no DOI, offline),
// so nothing is "not found", only not looked up.
function referencesAsInPdf(entries, refs, asked = true) {
  const { rows, extra } = matchReferences(entries, refs);
  const found = rows.filter((r) => r.rec).length, missing = rows.length - found;
  const numbered = state.cites.style === "numeric";
  const out = [el("h3", "nbr-h", `References (${rows.length})`)];
  let say = `${rows.length} in the PDF's reference list, in its order.`;
  if (asked) {
    say += ` ${found} found in OpenAlex`;
    say += missing ? `; ${missing} not found there (often books, reports and web pages).` : ".";
    if (rows.length > CITEGRAPH_MAX_REFS && refs.length >= CITEGRAPH_MAX_REFS) {
      say += ` OpenAlex's list here stops at ${CITEGRAPH_MAX_REFS}, so some may not have been looked up.`;
    }
  }
  out.push(el("p", "muted nbr-note", say));
  if (missing && asked) {
    const only = el("button", "nbr-filter", cgView.missingOnly ? "Show all references" : `Show only the ${missing} not found`);
    only.type = "button";
    only.setAttribute("aria-pressed", String(cgView.missingOnly));
    only.addEventListener("click", () => {
      cgView.missingOnly = !cgView.missingOnly;
      renderCitegraph();
      $("#citegraph .nbr-filter").focus();
    });
    out.push(only);
  }
  const list = el("ol", "nbr-list nbr-pdf");
  for (const [i, { entry, rec }] of rows.entries()) {
    if (cgView.missingOnly && rec) continue;
    const li = el("li", "nbr-ref" + (rec ? "" : " missing"));
    li.append(el("span", "nbr-n", numbered ? `[${entry.key}]` : `${i + 1}.`));
    if (rec) li.append(neighbourCard(rec));
    else {
      const card = el("article", "nbr");
      card.append(el("div", "nbr-raw", entry.raw));
      if (asked) card.append(el("div", "nbr-meta", "Not found in OpenAlex"));
      li.append(card);
    }
    list.append(li);
  }
  out.push(list);
  if (extra.length && !cgView.missingOnly) {
    out.push(el("h3", "nbr-h", `Only in OpenAlex (${extra.length})`),
      el("p", "muted nbr-note", "OpenAlex lists these as references, but none matched an entry in the PDF's list."));
    const more = el("div", "nbr-list");
    for (const rec of extra) more.append(neighbourCard(rec));
    out.push(more);
  }
  return out;
}

// The Cites list comes from OpenAlex, and its count often differs from the
// PDF's reference list (#176): OpenAlex misses references it can't match to a
// work (books, reports, web pages), keeps at most CITEGRAPH_MAX_REFS of them,
// and the server orders them by how often each is cited, not by [n].
const CITEGRAPH_MAX_REFS = 200; // MAX_REFERENCES in ingest/citegraph.py
function refsSourceNote(n) {
  const parsed = state.cites && state.cites.byKey ? state.cites.byKey.size : 0;
  let say = `${plural(n, "reference")} found in OpenAlex, most cited first.`;
  if (parsed && parsed !== n) {
    say += ` The PDF's own list has ${parsed}. They are counted differently: OpenAlex leaves out`
      + " references it can't match to a known work, such as books, reports and web pages, and"
      + " reading the PDF can miss or split one.";
    if (parsed > CITEGRAPH_MAX_REFS) say += ` OpenAlex's list here stops at ${CITEGRAPH_MAX_REFS}.`;
  }
  return el("p", "muted nbr-note", say);
}

// A deliberately deterministic radial layout, not a force simulation: this
// graph is a star — one paper, one hop — where a simulation adds motion and
// nondeterminism without revealing anything. References fan left, citing
// papers right, in-library nodes filled.
function citegraphSvg(refs, cites) {
  const W = 300, H = 320, cx = W / 2, cy = H / 2;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "cg-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label",
    `Citation graph: ${refs.length} references and ${cites.length} citing papers`);
  const mk = (tag, attrs) => {
    const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  };
  const place = (items, sign) => items.slice(0, 12).map((rec, i, arr) => {
    const spread = Math.min(arr.length, 12);
    const frac = spread === 1 ? 0.5 : i / (spread - 1);
    const angle = (-0.8 + frac * 1.6) * Math.PI / 2; // a fan, not a full circle
    return {
      rec,
      x: cx + sign * Math.cos(angle) * 108,
      y: cy + Math.sin(angle) * 130,
    };
  });
  const nodes = [...place(refs, -1), ...place(cites, 1)];
  for (const n of nodes) {
    svg.append(mk("line", { x1: cx, y1: cy, x2: n.x, y2: n.y, class: "cg-edge" }));
  }
  for (const n of nodes) {
    const g = mk("g", { class: "cg-node" + (n.rec.in_library ? " owned" : "") });
    const c = mk("circle", { cx: n.x, cy: n.y, r: 6 });
    const t = document.createElementNS("http://www.w3.org/2000/svg", "title");
    t.textContent = `${n.rec.title || ""}${n.rec.year ? " (" + n.rec.year + ")" : ""}`
      + (n.rec.in_library ? " — in library" : "");
    g.append(c, t);
    svg.append(g);
  }
  svg.append(mk("circle", { cx, cy, r: 9, class: "cg-self" }));
  return svg;
}

// ---- Suggested reading (co-citation) -----------------------------------------

const sgView = { items: null, error: "", loading: null };

async function renderSuggestedView(refresh) {
  const list = $("#sg-list");
  if (!list) return;
  const shown = () => currentView === "papers" && papersView.tab === "suggested";
  if (refresh || sgView.items === null) {
    if (shown()) {
      list.innerHTML = "";
      list.append(el("p", "muted", refresh ? "Fetching from OpenAlex…" : "Loading…"));
    }
    // One request at a time: the tab's count and the tab itself both ask.
    if (refresh || !sgView.loading) {
      sgView.loading = api("/api/suggested" + (refresh ? "?refresh=true" : "")).then(
        (items) => { sgView.items = items; sgView.error = ""; },
        (e) => { sgView.items = []; sgView.error = featureError(e, "Suggested reading"); },
      ).finally(() => { sgView.loading = null; });
    }
    await sgView.loading;
  }
  const items = sgView.items || [];
  $("#sg-count").textContent = items.length ? `${items.length} suggestions` : "";
  $("#ptab-suggested-n").textContent = String(items.length);
  if (!shown()) return;

  list.innerHTML = "";
  if (sgView.error) { list.append(el("p", "muted", sgView.error)); return; }
  if (!items.length) {
    list.append(el("p", "muted",
      "Nothing yet. Open Refresh to fetch reference lists for your papers — "
      + "suggestions are works that several of them cite."));
    return;
  }
  for (const rec of items) {
    const via = (rec.via || []).map((id) => {
      const p = lib.byId.get(id);
      return (p && p.title) || id;
    });
    list.append(neighbourCard(rec,
      `Cited by ${rec.cited_by_library} of your papers: ${via.join("; ")}`));
  }
}

// ---- Topic map (#104) ---------------------------------------------------------

// Papers as dots, placed by the server (core/topicmap.py) from what they are
// about; clusters carry labels, and suggested papers (#61) are rings among the
// papers that cite them. Hover names a dot, a click opens it, and a drag across
// empty space lassoes a group whose reading status can be set in one go. The
// cluster list beside the canvas holds the same papers as links, so nothing on
// the map is reachable only with a mouse.
const mapView = {
  data: null,       // /api/map response
  error: "",
  color: "cluster", // "cluster" | "status" | "year" | "tag"
  tag: "",
  showSuggested: true,
  selected: new Set(), // paper ids
  focus: null,      // { kind: "suggested", rec } shown in the side panel
  hover: null,      // hit under the pointer
  lasso: null,      // [[x, y], ...] in CSS px while dragging
  size: { w: 0, h: 0 },
  wired: false,
};

const MAP_PAD = 28;
const MAP_PAD_X = 130; // px either side: room for the papers' name labels
const MAP_HIT = 10; // px: how close the pointer must be to a dot
const MAP_LABELS_MAX = 60; // above this many papers, names show on hover only
const MAP_SUGGESTED_MAX = 12; // rings drawn by default; the rest stay in the list
const CLUSTER_COLORS = [
  "#5b9cf2", "#f2a65b", "#6fcf8f", "#e07a9a", "#b48cf2",
  "#4fc6c6", "#d9c15a", "#f07f6a", "#9fb0c8", "#8fd16a",
];
// Colours with a meaning come from the theme's tokens, so the map's status
// dots match the status pills and its greys suit light and dark alike. Each
// has a fallback for when the CSS isn't there (tests, a stripped page).
const MAP_TOKENS = {
  muted: ["--map-muted", "#4a505c"], mark: ["--mark", "#ffd54a"],
  suggested: ["--notice", "#d6a466"], sel: ["--sel", "#3fc29c"],
};
const STATUS_TOKENS = {
  "": ["--muted", "#9ea3bb"], "to-read": ["--info", "#7aa7f5"], skimmed: ["--notice", "#d6a466"],
  read: ["--ok", "#5cc88a"], cited: ["--link", "#8f98ff"],
};
// Read once per draw (mapView.theme), not once per dot.
const mapColor = (key) => (mapView.theme || mapTheme())[key];
const mapStatusColor = (status) => mapColor("status")[status || ""] || mapColor("status")[""];

// Server coordinates are in [-1, 1]. The points' own bounding box is fitted to
// the canvas, one scale for both axes so distances mean the same either way;
// fitting the box (not the [-1, 1] square) uses a wide canvas's width.
function mapFit(pts, w, h) {
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x0 = xs.length ? Math.min(...xs) : -1, x1 = xs.length ? Math.max(...xs) : 1;
  const y0 = ys.length ? Math.min(...ys) : -1, y1 = ys.length ? Math.max(...ys) : 1;
  const bw = Math.max(x1 - x0, 0.5), bh = Math.max(y1 - y0, 0.5);
  const padX = Math.min(MAP_PAD_X, w / 4);
  const s = Math.max(1, Math.min((w - 2 * padX) / bw, (h - 2 * MAP_PAD - 24) / bh));
  return { s, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w, h };
}

function mapToScreen(x, y, fit) {
  return [fit.w / 2 + (x - fit.cx) * fit.s, fit.h / 2 + 12 - (y - fit.cy) * fit.s];
}

function mapPointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function mapYearColor(year, lo, hi) {
  if (!year) return mapColor("muted");
  const t = hi > lo ? (year - lo) / (hi - lo) : 1;
  // Old papers cool and faded, recent ones warm and bright.
  const hue = 220 - 190 * t;
  return `hsl(${Math.round(hue)}, 70%, ${Math.round(48 + 14 * t)}%)`;
}

function mapYears(papers) {
  const ys = papers.map((p) => p.year).filter(Boolean);
  return ys.length ? [Math.min(...ys), Math.max(...ys)] : [0, 0];
}

function mapPaperColor(p, years) {
  if (mapView.color === "status") return mapStatusColor(p.status);
  if (mapView.color === "year") return mapYearColor(p.year, years[0], years[1]);
  if (mapView.color === "tag") {
    return mapView.tag && (p.tags || []).includes(mapView.tag) ? mapColor("mark") : mapColor("muted");
  }
  return CLUSTER_COLORS[p.cluster % CLUSTER_COLORS.length];
}

function mapRadius(p) {
  return 6 + Math.min(4, Math.sqrt(p.highlights || 0));
}

// The suggestions worth drawing: those cited by two or more of your papers
// first, then by count; the rest stay one click away in the cluster list.
function mapShownSuggested(d) {
  const all = (d.suggested || []).slice()
    .sort((a, b) => (b.cited_by_library || 0) - (a.cited_by_library || 0) || (a.title || "").localeCompare(b.title || ""));
  return all.slice(0, MAP_SUGGESTED_MAX);
}

// Each suggestion belongs to the cluster most of its citing papers are in, so
// it is listed (and coloured) once, not under every cluster that cites it.
function mapSuggestedCluster(s, papers) {
  const votes = new Map();
  for (const id of s.via || []) {
    const p = papers.find((x) => x.paper_id === id);
    if (p) votes.set(p.cluster, (votes.get(p.cluster) || 0) + 1);
  }
  let best = null;
  for (const [c, n] of votes) if (best === null || n > votes.get(best) || (n === votes.get(best) && c < best)) best = c;
  return best;
}

// Everything drawable, in screen coordinates: one list for drawing and for
// hit-testing, so what you see is what you click.
function mapScene() {
  const d = mapView.data;
  const { w, h } = mapView.size;
  if (!d || !w || !h) return { papers: [], suggested: [], clusters: [], hiddenSuggested: 0 };
  const shownSug = mapView.showSuggested ? mapShownSuggested(d) : [];
  const fit = mapFit([...d.papers, ...shownSug], w, h);
  const at = (o) => mapToScreen(o.x, o.y, fit);
  const papers = d.papers.map((p) => { const [sx, sy] = at(p); return { kind: "paper", p, sx, sy }; });

  // Suggestions cited by the same papers land on the same spot; fan them out
  // on a small spiral around it so each ring can be seen and hovered.
  const buckets = new Map();
  const suggested = shownSug.map((sg) => {
    const [x, y] = at(sg);
    const key = `${Math.round(x / 14)}:${Math.round(y / 14)}`;
    const n = buckets.get(key) || 0;
    buckets.set(key, n + 1);
    const r = n ? 9 * Math.sqrt(n) : 0;
    const a = n * 2.399963;
    return { kind: "suggested", p: sg, sx: x + r * Math.cos(a), sy: y + r * Math.sin(a), cluster: mapSuggestedCluster(sg, d.papers) };
  });
  // Keep rings off the papers' own dots.
  for (const it of suggested) {
    for (const pp of papers) {
      const dx = it.sx - pp.sx, dy = it.sy - pp.sy;
      const dist = Math.hypot(dx, dy), need = mapRadius(pp.p) + 8;
      if (dist < need) {
        const ux = dist ? dx / dist : 0.7, uy = dist ? dy / dist : -0.7;
        it.sx = pp.sx + ux * need; it.sy = pp.sy + uy * need;
      }
    }
  }

  // A soft disc behind each cluster, from its papers' spread, so a group reads
  // as a group without relying on colour alone; its label sits above it.
  const clusters = (d.clusters || []).map((c) => {
    const mine = papers.filter((it) => it.p.cluster === c.id);
    if (!mine.length) { const [cx, cy] = at(c); return { c, sx: cx, sy: cy, r: 0, lx: cx, ly: cy - 14 }; }
    const cx = mine.reduce((a, it) => a + it.sx, 0) / mine.length;
    const cy = mine.reduce((a, it) => a + it.sy, 0) / mine.length;
    const r = Math.max(26, ...mine.map((it) => Math.hypot(it.sx - cx, it.sy - cy) + mapRadius(it.p) + 14));
    return { c, sx: cx, sy: cy, r, lx: cx, ly: Math.max(16, cy - r - 8) };
  });
  const hiddenSuggested = mapView.showSuggested ? Math.max(0, (d.suggested || []).length - shownSug.length) : 0;
  return { papers, suggested, clusters, hiddenSuggested, fit };
}

// Short names next to the dots, placed right, left, above or below, and left
// out where they would cover another name: the list beside the map has them all.
function mapPaperLabels(ctx, scene) {
  if (scene.papers.length > MAP_LABELS_MAX) return [];
  const placed = scene.clusters.map(({ c, lx, ly }) => {
    const tw = ctx.measureText(c.label).width;
    return [lx - tw / 2 - 6, ly - 16, lx + tw / 2 + 6, ly + 2];
  });
  const out = [];
  const short = (t) => (t.length > 34 ? t.slice(0, 34).replace(/\s+\S*$/, "") + "…" : t);
  const hits = (r) => placed.some((q) => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1]);
  const { w, h } = mapView.size;
  for (const it of scene.papers.slice().sort((a, b) => (b.p.highlights || 0) - (a.p.highlights || 0))) {
    const text = short(it.p.title || it.p.paper_id);
    const tw = ctx.measureText(text).width;
    const rad = mapRadius(it.p) + 4;
    const tries = [
      [it.sx + rad, it.sy - 7, "left"],
      [it.sx - rad - tw, it.sy - 7, "left"],
      [it.sx - tw / 2, it.sy - rad - 15, "left"],
      [it.sx - tw / 2, it.sy + rad + 1, "left"],
    ];
    for (const [x, y] of tries) {
      const r = [x - 2, y - 1, x + tw + 2, y + 15];
      if (r[0] < 2 || r[2] > w - 2 || r[1] < 2 || r[3] > h - 2 || hits(r)) continue;
      placed.push(r);
      out.push({ text, x, y: y + 7 });
      break;
    }
  }
  return out;
}

// Scene objects are rebuilt on every call, so hits compare by what they point at.
function mapHitKey(hit) {
  return hit ? `${hit.kind}:${hit.p.paper_id || hit.p.openalex_id || hit.p.title}` : "";
}

function mapHit(scene, x, y) {
  let best = null;
  let bestD = MAP_HIT * MAP_HIT;
  for (const it of [...scene.suggested, ...scene.papers]) {
    const dx = it.sx - x;
    const dy = it.sy - y;
    const d2 = dx * dx + dy * dy;
    if (d2 <= bestD) { best = it; bestD = d2; }
  }
  return best;
}

// The canvas can't use CSS variables directly; read them per draw so a theme
// switch (dark, light, sepia) is picked up on the next frame.
function mapTheme() {
  const css = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement) : null;
  const v = (name, fallback) => ((css && css.getPropertyValue(name)) || "").trim() || fallback;
  const out = { panel: v("--panel", "#191c29"), text: v("--text", "#e9eaf2"), status: {} };
  for (const [key, [name, fallback]] of Object.entries(MAP_TOKENS)) out[key] = v(name, fallback);
  for (const [st, [name, fallback]] of Object.entries(STATUS_TOKENS)) out.status[st] = v(name, fallback);
  out.labelMuted = v("--muted", "#9ea3bb");
  return out;
}

function drawMap() {
  const canvas = $("#map-canvas");
  if (!canvas || !mapView.data) return;
  const { w, h } = mapView.size;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const theme = mapTheme();
  mapView.theme = theme; // mapColor() reads it while this frame draws
  const scene = mapScene();
  const years = mapYears(mapView.data.papers);
  const anySelected = mapView.selected.size > 0;

  const byCluster = mapView.color === "cluster";
  const clusterColor = (id) => CLUSTER_COLORS[id % CLUSTER_COLORS.length];

  // Cluster discs, under everything.
  if (byCluster) {
    for (const { c, sx, sy, r } of scene.clusters) {
      if (!r) continue;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.globalAlpha = 0.08;
      ctx.fillStyle = clusterColor(c.id);
      ctx.fill();
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 1;
      ctx.strokeStyle = clusterColor(c.id);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // Suggested: hollow rings, under your papers, so a gap reads as "not yours yet".
  for (const it of scene.suggested) {
    const hot = mapHitKey(mapView.hover) === mapHitKey(it);
    ctx.beginPath();
    ctx.arc(it.sx, it.sy, hot ? 5.5 : 4.5, 0, Math.PI * 2);
    ctx.globalAlpha = hot ? 1 : 0.8;
    ctx.lineWidth = hot ? 2.5 : 1.6;
    ctx.strokeStyle = byCluster && it.cluster !== null ? clusterColor(it.cluster) : mapColor("suggested");
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  for (const it of scene.papers) {
    const sel = mapView.selected.has(it.p.paper_id);
    ctx.globalAlpha = anySelected && !sel ? 0.35 : 1;
    ctx.beginPath();
    ctx.arc(it.sx, it.sy, mapRadius(it.p), 0, Math.PI * 2);
    ctx.fillStyle = mapPaperColor(it.p, years);
    ctx.fill();
    // A ring in the background colour keeps touching dots apart.
    ctx.lineWidth = 2;
    ctx.strokeStyle = theme.panel;
    ctx.stroke();
    if (sel || mapHitKey(mapView.hover) === mapHitKey(it)) {
      ctx.beginPath();
      ctx.arc(it.sx, it.sy, mapRadius(it.p) + 3, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      ctx.strokeStyle = theme.text;
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;

  ctx.font = "600 12px \"IBM Plex Sans\", system-ui, sans-serif";
  ctx.textBaseline = "middle";
  if (byCluster) {
    ctx.textAlign = "center";
    // In the text colour, keyed by a dot in the cluster's: pale colours as
    // text don't read on white.
    for (const { c, lx, ly } of scene.clusters) {
      const tw = ctx.measureText(c.label).width;
      ctx.fillStyle = theme.text;
      ctx.fillText(c.label, lx, ly - 7);
      ctx.fillStyle = clusterColor(c.id);
      ctx.beginPath();
      ctx.arc(lx - tw / 2 - 8, ly - 7, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  // Paper names, in the text colour, muted.
  ctx.font = "12px \"IBM Plex Sans\", system-ui, sans-serif";
  ctx.textAlign = "left";
  ctx.fillStyle = theme.labelMuted;
  for (const lab of mapPaperLabels(ctx, scene)) ctx.fillText(lab.text, lab.x, lab.y);

  if (mapView.lasso && mapView.lasso.length > 1) {
    ctx.beginPath();
    ctx.moveTo(...mapView.lasso[0]);
    for (const pt of mapView.lasso.slice(1)) ctx.lineTo(...pt);
    ctx.closePath();
    ctx.fillStyle = mapColor("sel");
    ctx.globalAlpha = 0.12;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1;
    ctx.strokeStyle = mapColor("sel");
    ctx.stroke();
  }
}

let mapDrawQueued = false;
function queueMapDraw() {
  if (mapDrawQueued) return;
  mapDrawQueued = true;
  requestAnimationFrame(() => { mapDrawQueued = false; drawMap(); });
}

function mapMeasure() {
  const wrap = $("#map-wrap");
  if (!wrap) return;
  const r = wrap.getBoundingClientRect();
  mapView.size = { w: Math.max(0, r.width), h: Math.max(0, r.height) };
}

function mapPos(e) {
  const r = $("#map-canvas").getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}

function showMapTip(hit) {
  const tip = $("#map-tip");
  if (!hit) { tip.hidden = true; return; }
  const p = hit.p;
  const where = hit.kind === "suggested"
    ? `Suggested: cited by ${p.cited_by_library} of your papers`
    : (mapView.data.clusters[p.cluster] || {}).label;
  const bits = [p.year, where ? (hit.kind === "suggested" ? where : `Topic: ${where}`) : ""].filter(Boolean);
  tip.textContent = "";
  tip.append(el("strong", null, p.title || p.paper_id || p.openalex_id));
  if (bits.length) tip.append(el("span", "muted", bits.join(". ")));
  tip.hidden = false;
  const { w, h } = mapView.size;
  const tw = tip.offsetWidth || 260, th = tip.offsetHeight || 48;
  const left = hit.sx + 14 + tw > w - 6 ? hit.sx - 14 - tw : hit.sx + 14;
  const top = hit.sy + 14 + th > h - 6 ? hit.sy - 14 - th : hit.sy + 14;
  tip.style.left = `${Math.round(Math.max(6, left))}px`;
  tip.style.top = `${Math.round(Math.max(6, top))}px`;
}

function wireMap() {
  if (mapView.wired) return;
  mapView.wired = true;
  const canvas = $("#map-canvas");
  let downAt = null;

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const pos = mapPos(e);
    downAt = { pos, hit: mapHit(mapScene(), ...pos) };
    if (!downAt.hit) {
      mapView.lasso = [pos];
      if (canvas.setPointerCapture) canvas.setPointerCapture(e.pointerId);
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    const pos = mapPos(e);
    if (mapView.lasso) {
      mapView.lasso.push(pos);
      queueMapDraw();
      return;
    }
    const hit = mapHit(mapScene(), ...pos);
    if (mapHitKey(hit) !== mapHitKey(mapView.hover)) {
      mapView.hover = hit;
      canvas.style.cursor = hit ? "pointer" : "crosshair";
      showMapTip(hit);
      queueMapDraw();
    }
  });
  canvas.addEventListener("pointerleave", () => {
    if (mapView.lasso) return;
    mapView.hover = null;
    showMapTip(null);
    queueMapDraw();
  });
  canvas.addEventListener("pointerup", (e) => {
    const start = downAt;
    downAt = null;
    if (mapView.lasso) {
      const poly = mapView.lasso;
      mapView.lasso = null;
      if (poly.length >= 3) mapSelectPolygon(poly);
      else mapClearSelection();
      return;
    }
    if (!start || !start.hit) return;
    const hit = mapHit(mapScene(), ...mapPos(e));
    if (mapHitKey(hit) !== mapHitKey(start.hit)) return; // pressed on one dot, released elsewhere
    if (hit.kind === "paper") location.hash = "#/paper/" + encodeURIComponent(hit.p.paper_id);
    else { mapView.focus = { kind: "suggested", rec: hit.p }; renderMapSide(); }
  });

  $("#map-color").addEventListener("change", (e) => {
    mapView.color = e.target.value;
    $("#map-tag").hidden = mapView.color !== "tag";
    renderMapSide();
    queueMapDraw();
  });
  $("#map-tag").addEventListener("change", (e) => {
    mapView.tag = e.target.value;
    renderMapSide();
    queueMapDraw();
  });
  $("#map-suggested").addEventListener("change", (e) => {
    mapView.showSuggested = e.target.checked;
    queueMapDraw();
  });
  $("#map-refresh").addEventListener("click", () => renderMapView(true));

  document.addEventListener("keydown", (e) => {
    if (currentView !== "map" || e.key !== "Escape") return;
    if (mapView.selected.size || mapView.focus) mapClearSelection();
  });
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (currentView !== "map") return;
      mapMeasure();
      queueMapDraw();
    }).observe($("#map-wrap"));
  }
}

function mapSelectPolygon(poly) {
  mapView.selected = new Set(
    mapScene().papers.filter((it) => mapPointInPolygon(it.sx, it.sy, poly)).map((it) => it.p.paper_id),
  );
  mapView.focus = null;
  renderMapSide();
  queueMapDraw();
}

function mapClearSelection() {
  mapView.selected = new Set();
  mapView.focus = null;
  renderMapSide();
  queueMapDraw();
}

function mapPaperLink(p) {
  const a = el("a", "map-paper", p.title || p.paper_id);
  a.href = "#/paper/" + encodeURIComponent(p.paper_id);
  if (p.year) a.append(el("span", "muted", ` ${p.year}`));
  return a;
}

// The side panel: the lasso selection (with its status action), or a clicked
// suggestion, above the legend and the cluster list.
function renderMapSide() {
  const d = mapView.data;
  const detail = $("#map-detail");
  if (!detail) return;
  detail.innerHTML = "";

  if (d && mapView.selected.size) {
    const papers = d.papers.filter((p) => mapView.selected.has(p.paper_id));
    const box = el("section", "map-sel");
    const head = el("div", "map-sel-head");
    head.append(el("strong", null, `${papers.length} selected`));
    const clear = el("button", "map-clear", "Clear");
    clear.type = "button";
    clear.addEventListener("click", mapClearSelection);
    head.append(clear);
    box.append(head);

    const row = el("div", "map-sel-act");
    const sel = el("select", "status-select");
    sel.id = "map-sel-status";
    sel.setAttribute("aria-label", "Reading status for the selected papers");
    for (const value of ["", ...STATUSES]) {
      const opt = el("option", null, value ? STATUS_LABEL[value] : "No status");
      opt.value = value;
      sel.append(opt);
    }
    const apply = el("button", null, "Set status");
    apply.type = "button";
    apply.id = "map-sel-apply";
    apply.addEventListener("click", () => mapSetStatus(papers, sel.value, apply));
    row.append(sel, apply);
    box.append(row);

    const list = el("div", "map-sel-list");
    for (const p of papers) list.append(mapPaperLink(p));
    box.append(list);
    detail.append(box);
  } else if (mapView.focus && mapView.focus.kind === "suggested") {
    const rec = mapView.focus.rec;
    const via = (rec.via || []).map((id) => (lib.byId.get(id) || {}).title || id);
    detail.append(neighbourCard(rec, `Cited by ${rec.cited_by_library} of your papers: ${via.join("; ")}`));
  }
  renderMapLegend();
  renderMapClusters();
}

async function mapSetStatus(papers, status, button) {
  button.disabled = true;
  let failed = 0;
  for (const p of papers) {
    try {
      await setPaperStatus(p.paper_id, status);
      p.status = status;
    } catch (e) {
      failed += 1;
    }
  }
  button.disabled = false;
  const label = status ? STATUS_LABEL[status] : "no status";
  if (failed) setStatus(`set ${papers.length - failed} of ${papers.length} to ${label}; ${failed} failed`, "error");
  else setStatus(`${papers.length} paper${papers.length === 1 ? "" : "s"} set to ${label}`);
  queueMapDraw();
}

function renderMapLegend() {
  mapView.theme = mapTheme(); // the current theme's colours, also after a switch
  const box = $("#map-legend");
  if (!box) return;
  box.innerHTML = "";
  const d = mapView.data;
  if (!d || !d.papers.length) return;
  const item = (color, label, ring) => {
    const row = el("div", "map-key");
    const sw = el("span", "map-swatch" + (ring ? " ring" : ""));
    sw.style[ring ? "borderColor" : "background"] = color;
    row.append(sw, el("span", null, label));
    return row;
  };
  if (mapView.color === "status") {
    for (const s of ["", ...STATUSES]) box.append(item(mapStatusColor(s), s ? STATUS_LABEL[s] : "No status"));
  } else if (mapView.color === "year") {
    const [lo, hi] = mapYears(d.papers);
    if (lo) {
      box.append(item(mapYearColor(lo, lo, hi), String(lo)));
      if (hi !== lo) box.append(item(mapYearColor(hi, lo, hi), String(hi)));
    }
    box.append(item(mapColor("muted"), "No year"));
  } else if (mapView.color === "tag") {
    box.append(item(mapColor("mark"), mapView.tag ? `Has a "${mapView.tag}" highlight` : "Pick a tag"));
    box.append(item(mapColor("muted"), "Other papers"));
  }
  const nSug = (d.suggested || []).length;
  if (nSug) {
    const shown = Math.min(nSug, MAP_SUGGESTED_MAX);
    box.append(item(mapColor("suggested"), shown < nSug
      ? `Suggested: the ${shown} most cited by your papers (all ${nSug} are in the list)`
      : "Suggested (not in your library)", true));
  }
}

function renderMapClusters() {
  const box = $("#map-clusters");
  if (!box) return;
  box.innerHTML = "";
  const d = mapView.data;
  if (!d) return;
  for (const c of d.clusters) {
    const sec = el("details", "map-cluster");
    if (d.clusters.length <= 3) sec.open = true;
    const sum = el("summary");
    const dot = el("span", "map-swatch");
    dot.style.background = CLUSTER_COLORS[c.id % CLUSTER_COLORS.length];
    sum.append(dot, el("span", null, c.label), el("span", "muted", ` ${c.size}`));
    sec.append(sum);
    for (const p of d.papers.filter((x) => x.cluster === c.id)) sec.append(mapPaperLink(p));
    const gaps = (d.suggested || []).filter((s) => mapSuggestedCluster(s, d.papers) === c.id)
      .sort((a, b) => (b.cited_by_library || 0) - (a.cited_by_library || 0));
    for (const s of gaps.slice(0, 5)) {
      const g = el("button", "map-gap", `+ ${s.title}`);
      g.type = "button";
      g.title = `Suggested: cited by ${s.cited_by_library} of your papers`;
      g.addEventListener("click", () => { mapView.focus = { kind: "suggested", rec: s }; mapView.selected = new Set(); renderMapSide(); queueMapDraw(); });
      sec.append(g);
    }
    box.append(sec);
  }
}

function renderMapTagOptions() {
  const sel = $("#map-tag");
  const tags = [...new Set((mapView.data ? mapView.data.papers : []).flatMap((p) => p.tags || []))].sort();
  sel.innerHTML = "";
  for (const t of tags) {
    const opt = el("option", null, t);
    opt.value = t;
    sel.append(opt);
  }
  if (!tags.includes(mapView.tag)) mapView.tag = tags[0] || "";
  sel.value = mapView.tag;
}

async function renderMapView(refresh) {
  wireMap();
  const note = $("#map-note");
  const count = $("#map-count");
  if (refresh || mapView.data === null) {
    count.textContent = refresh ? "recomputing…" : "loading…";
    try {
      mapView.data = await api("/api/map" + (refresh ? "?refresh=true" : ""));
      // Maps computed before cluster labels became comma lists ("graph · node").
      for (const c of mapView.data.clusters || []) c.label = String(c.label || "").split(" · ").join(", ");
      mapView.error = "";
    } catch (e) {
      mapView.data = null;
      mapView.error = featureError(e, "The topic map");
    }
  }
  if (currentView !== "map") return;
  const d = mapView.data;
  // Selections from an earlier visit may name papers that left the library.
  if (d) mapView.selected = new Set([...mapView.selected].filter((id) => d.papers.some((p) => p.paper_id === id)));

  note.hidden = true;
  if (mapView.error) {
    count.textContent = "";
    note.textContent = mapView.error;
    note.hidden = false;
  } else if (!d.papers.length) {
    count.textContent = "";
    note.textContent = "No papers yet. Add some (or run `monal seed`) and they will appear here.";
    note.hidden = false;
  } else {
    count.textContent = `${plural(d.papers.length, "paper")} in ${plural(d.clusters.length, "cluster")}`
      + ((d.suggested || []).length ? `, ${d.suggested.length} suggested` : "");
    if (d.message) { note.textContent = d.message; note.hidden = false; }
  }
  renderMapTagOptions();
  renderMapSide();
  mapMeasure();
  drawMap();
}

// ---- Figure and table gallery (#63) -----------------------------------------

// Extraction is caption-driven (see ingest/figures.py): every caption is found,
// but a region only resolves when the artwork leaves a text-free band on the
// page, which is roughly a quarter of them. So the gallery is built around the
// caption, and the region is an extra: present it when we have it, and let you
// draw it when we don't, rather than cropping a guess.
const figView = {
  kind: "all", // "all" | "figure" | "table"
  showRemoved: false, // the "Show N removed" list is open (#182)
};

// Page canvases rendered for thumbnails, keyed by page number. Several figures
// usually share a page, so the render is paid once. Capped and evicted oldest
// first: a full-page canvas is ~0.7 MB and a long paper has many pages.
const THUMB_WIDTH = 320;
const THUMB_CACHE_MAX = 12;
const thumbCache = new Map(); // page -> Promise<canvas>

function clearThumbCache() {
  for (const task of thumbCache.values()) {
    Promise.resolve(task).then((c) => { if (c) { c.width = 0; c.height = 0; } }, () => {});
  }
  thumbCache.clear();
}

// Render one page to its own canvas at `width` CSS px. Not the viewer's canvas:
// that one is sized for reading and is evicted as you scroll.
async function renderPageCanvas(pageNo, width, doc = state.pdfDoc) {
  const page = await doc.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: Math.max(0.05, width / base.width) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));
  await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
  return canvas;
}

function thumbPage(pageNo) {
  let task = thumbCache.get(pageNo);
  if (!task) {
    task = renderPageCanvas(pageNo, THUMB_WIDTH);
    thumbCache.set(pageNo, task);
    task.catch(() => thumbCache.delete(pageNo)); // let a failed render retry
    while (thumbCache.size > THUMB_CACHE_MAX) {
      const oldest = thumbCache.keys().next().value;
      const dropped = thumbCache.get(oldest);
      thumbCache.delete(oldest);
      Promise.resolve(dropped).then((c) => { if (c) { c.width = 0; c.height = 0; } }, () => {});
    }
  }
  return task;
}

// The PDF is loaded after the figure list arrives, and the panel may be opened
// before either. Wait rather than drawing an empty tile.
async function waitForPdf(tries = 40) {
  for (let i = 0; i < tries && !state.pdfDoc; i++) {
    await new Promise((r) => setTimeout(r, 150));
  }
  return state.pdfDoc;
}

// --- figure identity and saved regions ---------------------------------------

// A figure is identified by its label and page, which is what a saved highlight
// can carry back: the highlight's text starts with "Figure 3:", so the region
// you drew is found again after a reload without a second place to store it.
// ("Figure 3:" does not match "Figure 30: …" — the colon is part of the test.)
const figHeading = (fig) => `${fig.label}:`;
const figText = (fig) => `${fig.label}: ${fig.caption}`.trim();

function savedFigureHighlight(fig) {
  const hls = (state.paper && state.paper.highlights) || [];
  return hls.find((h) => h.page === fig.page && (h.text || "").startsWith(figHeading(fig))) || null;
}

// The detected region, or the one you drew (stored as the highlight's rect).
function figRegion(fig) {
  if (fig.region) return fig.region;
  const saved = savedFigureHighlight(fig);
  const rect = saved && (saved.rects || [])[0];
  return rect || null;
}

// --- loading and rendering ----------------------------------------------------

async function loadFigures(paperId) {
  state.figures = null;
  figView.draft = null; // a half-added figure belongs to the previous paper
  $("#figs-count").textContent = "";
  try {
    const data = await api(`/api/papers/${encodeURIComponent(paperId)}/figures`);
    if (state.paperId !== paperId) return; // moved on while it was extracting
    state.figures = data;
  } catch (e) {
    if (state.paperId !== paperId) return;
    state.figures = { figures: [], error: featureError(e, "The figure gallery") };
  }
  renderFigures();
  if ((state.figures.figures || []).length) loadLicence(paperId);
}

// Figures and tables you added by hand: saved area highlights tagged figure or
// table that no detected caption accounts for. They list like the others.
function handFigures() {
  const found = (state.figures && state.figures.figures) || [];
  const taken = new Set(found.map((f) => `${f.page}|${f.label}`));
  const out = [];
  for (const h of (state.paper && state.paper.highlights) || []) {
    const kind = (h.tags || []).find((t) => t === "figure" || t === "table");
    if (!kind || h.kind === "ink" || !(h.rects || []).length) continue;
    const m = /^([^:]{1,40}):\s*([\s\S]*)$/.exec(h.text || "");
    if (!m || taken.has(`${h.page}|${m[1]}`)) continue;
    out.push({ kind, label: m[1], caption: m[2], page: h.page, region: null, byHand: h.id });
  }
  return out;
}

// A detected figure taken off the list (#182) is remembered by page and label,
// in the paper's sidecar (hidden_figures): those survive re-detection.
const figKey = (f) => `${f.page}|${f.label}`;
const figNum = (f) => parseInt(String(f.label).replace(/^\D+/, ""), 10) || 0;
const byPage = (a, b) => a.page - b.page || figNum(a) - figNum(b);
function hiddenFigureKeys() { return new Set((state.paper && state.paper.hidden_figures) || []); }
function detectedFigures() { return (state.figures && state.figures.figures) || []; }

// Detected (less the removed) and hand-added, in page order (then by number).
function allFigures() {
  const hidden = hiddenFigureKeys();
  return [...detectedFigures().filter((f) => !hidden.has(figKey(f))), ...handFigures()].sort(byPage);
}

// The detected figures you removed, for "Show N removed".
function removedFigures() {
  const hidden = hiddenFigureKeys();
  return detectedFigures().filter((f) => hidden.has(figKey(f))).sort(byPage);
}

function visibleFigures() {
  const all = allFigures();
  return figView.kind === "all" ? all : all.filter((f) => f.kind === figView.kind);
}

function renderFigures() {
  const box = $("#figures");
  if (!box) return;
  box.innerHTML = "";
  renderFigLicence();
  const data = state.figures;
  const all = data ? allFigures() : [];
  const removed = data ? removedFigures() : [];
  $("#figs-count").textContent = all.length ? String(all.length) : "";
  renderFigDraft();
  document.querySelectorAll("#fig-kind button").forEach((b) =>
    b.setAttribute("aria-pressed", String(b.dataset.kind === figView.kind)));

  if (!all.length) {
    let msg = "Loading…";
    if (data && data.error) msg = data.error;
    else if (data && removed.length) msg = "You removed every figure and table found in this PDF.";
    else if (data) msg = "No figure or table captions found in this PDF. Use ＋ Figure or ＋ Table to draw a box around one.";
    box.append(el("p", "muted", msg));
    if (removed.length) box.append(removedFiguresBox(removed));
    return;
  }
  const shown = visibleFigures();
  if (!shown.length) box.append(el("p", "muted", `No ${figView.kind}s in this paper.`));
  for (const fig of shown) box.append(figureCard(fig));
  if (removed.length) box.append(removedFiguresBox(removed));
  observeThumbs(box);
}

// "Show N removed": the detected figures you took off the list, each with
// Restore. Spans the gallery's grid so it sits under the cards.
function removedFiguresBox(removed) {
  const wrap = el("div", "fig-removed");
  const toggle = el("button", "fig-removed-toggle",
    `${figView.showRemoved ? "Hide" : "Show"} ${removed.length} removed`);
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", String(figView.showRemoved));
  toggle.addEventListener("click", () => {
    figView.showRemoved = !figView.showRemoved;
    renderFigures();
    $("#figures .fig-removed-toggle").focus();
  });
  wrap.append(toggle);
  if (figView.showRemoved) {
    const list = el("ul", "fig-removed-list");
    for (const fig of removed) {
      const li = el("li");
      li.append(el("span", null, `${fig.label}, page ${fig.page}`),
        action("Restore", `Put ${fig.label} back in the list`, () => setFigureHidden(fig, false)));
      list.append(li);
    }
    wrap.append(list);
  }
  return wrap;
}

// Take a detected figure off this paper's list, or put it back (#182). Only
// the list changes: the PDF, other papers and any saved highlight stay.
async function setFigureHidden(fig, hide) {
  const key = figKey(fig);
  const before = (state.paper && state.paper.hidden_figures) || [];
  const next = hide ? [...before.filter((k) => k !== key), key] : before.filter((k) => k !== key);
  const paperId = state.paperId;
  // Where focus goes once the card is gone: the next card, else the toggle.
  const cards = [...document.querySelectorAll("#figures .fig-card")];
  const at = cards.findIndex((c) => c.dataset.key === key);
  try {
    await api(`/api/papers/${encodeURIComponent(paperId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hidden_figures: next }),
    });
  } catch (e) {
    setStatus(`could not ${hide ? "remove" : "restore"} ${fig.label}: ${e.message}`, "error");
    return;
  }
  if (state.paperId !== paperId) return;
  state.paper.hidden_figures = next;
  if (!removedFigures().length) figView.showRemoved = false;
  renderFigures();
  if (!hide) {
    setStatus(`${fig.label} is back in the list`);
    const card = [...document.querySelectorAll("#figures .fig-card")].find((c) => c.dataset.key === key);
    const go = card && card.querySelector(".fig-act");
    if (go) go.focus();
    return;
  }
  const left = [...document.querySelectorAll("#figures .fig-card")];
  const after = left.length ? left[Math.min(Math.max(at, 0), left.length - 1)] : null;
  const focus = after ? after.querySelector(".fig-thumb") : document.querySelector("#figures .fig-removed-toggle");
  if (focus) focus.focus();
  setStatus(`${fig.label} removed from the list`);
  const undo = el("button", "status-undo", "Undo");
  undo.type = "button";
  undo.addEventListener("click", () => { undo.disabled = true; setFigureHidden(fig, false); });
  $("#status").append(" ", undo);
}

function figureCard(fig) {
  const card = el("div", "fig-card");
  card.dataset.key = figKey(fig);
  const region = figRegion(fig);
  const saved = savedFigureHighlight(fig);

  const thumb = el("button", "fig-thumb");
  thumb.type = "button";
  thumb.dataset.page = String(fig.page);
  if (region) thumb.dataset.region = JSON.stringify(region);
  thumb.setAttribute("aria-label", `${fig.label}, page ${fig.page} — go to it`);
  thumb.title = `Go to ${fig.label} (page ${fig.page})`;
  thumb.append(el("span", "fig-thumb-wait", "…"));
  thumb.append(el("span", "fig-badge", fig.label));
  thumb.addEventListener("click", () => jumpToFigure(fig));
  card.append(thumb);

  const cap = el("p", "fig-cap clamped", fig.caption || "(no caption text)");
  card.append(cap);

  const acts = el("div", "fig-acts");
  if (region && !saved) {
    acts.append(action("Save", `Save ${fig.label} as an area highlight`,
      () => saveFigureHighlight(fig)));
  } else if (saved) {
    const mark = action("Saved ✓", "Show the saved highlight for this figure",
      () => { selectTab("#tab-hl"); flashHighlight(saved.id); });
    mark.classList.add("fig-saved");
    acts.append(mark);
  }
  if (fig.byHand) {
    acts.append(action("Remove", `Remove ${fig.label} from the list (the page is untouched)`,
      () => removeHandFigure(fig)));
  }
  if (!fig.region) {
    acts.append(action(saved ? "Redraw" : "Mark region",
      "Draw this figure's box on the page, then save it",
      () => markFigureRegion(fig)));
  }
  if (region) {
    const dgd = dgEntryFor(fig);
    const n = dgd ? dgd.series.reduce((a, sr) => a + sr.points.length, 0) : 0;
    acts.append(action(n ? "Digitized ✓" : "Digitize",
      n ? `${plural(n, "point")} read off ${fig.label} (digitized estimates): open to edit or export`
        : "Read data points off this plot, as digitized estimates",
      () => openDigitizer(fig)));
    acts.append(action("PNG",
      "Download this region as a PNG, its credit and licence inside the file",
      () => exportFigurePng(fig)));
    acts.append(action("Copy", "Copy the figure with a credit line, to paste into slides or a document",
      () => copyFigureWithCredit(fig)));
    acts.append(action("To notes", "Add the figure to the note in use, with its citation and a link back",
      () => figureToNotes(fig)));
  }
  acts.append(action("Caption", "Copy the caption with its citation key",
    () => copyFigureCaption(fig)));
  if (!fig.byHand) {
    // Detection can be wrong (#182): a body sentence read as a caption.
    acts.append(action("Remove", `Remove ${fig.label} from this list (the PDF and your highlights stay)`,
      () => setFigureHidden(fig, true)));
  }
  card.append(acts);

  if (!region) {
    card.append(el("p", "fig-note",
      "Region not detected — this figure has text packed around it. Mark it to crop and export."));
  }
  // The clamp needs the node measured, so defer until it is in the document.
  setTimeout(() => addMoreToggle(card, cap, ".fig-acts"), 0);
  return card;
}

function action(label, title, onClick) {
  const b = el("button", "fig-act", label);
  b.type = "button";
  b.title = title;
  b.addEventListener("click", onClick);
  return b;
}

// Thumbnails render only once their card is actually on screen: a 30-figure
// paper would otherwise rasterise 20 pages the moment the tab opens.
let thumbObserver = null;

function observeThumbs(box) {
  if (thumbObserver) thumbObserver.disconnect();
  thumbObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      thumbObserver.unobserve(e.target);
      drawThumb(e.target);
    }
  }, { root: box.closest(".panel"), rootMargin: "200px" });
  box.querySelectorAll(".fig-thumb").forEach((t) => thumbObserver.observe(t));
}

async function drawThumb(thumb) {
  const pageNo = Number(thumb.dataset.page);
  const region = thumb.dataset.region ? JSON.parse(thumb.dataset.region) : null;
  const paperId = state.paperId;
  if (!(await waitForPdf())) return;
  let src;
  try {
    src = await thumbPage(pageNo);
  } catch (e) {
    thumb.querySelector(".fig-thumb-wait").textContent = "p. " + pageNo;
    return;
  }
  // The panel may have moved to another paper while the page rasterised.
  if (state.paperId !== paperId || !thumb.isConnected) return;
  const out = el("canvas", "fig-img");
  const r = region || { x: 0, y: 0, w: 1, h: 1 };
  const sx = Math.round(r.x * src.width), sy = Math.round(r.y * src.height);
  const sw = Math.max(1, Math.round(r.w * src.width));
  const sh = Math.max(1, Math.round(r.h * src.height));
  out.width = sw;
  out.height = sh;
  out.getContext("2d").drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
  if (!region) out.classList.add("fig-img-page"); // the whole page, not a crop
  const wait = thumb.querySelector(".fig-thumb-wait");
  if (wait) wait.replaceWith(out); else thumb.prepend(out);
}

// --- actions ------------------------------------------------------------------

// Go to the figure, and outline the region when we know it — the same flash the
// evidence view uses, so "where did it send me" reads the same everywhere.
async function jumpToFigure(fig) {
  gotoPage(fig.page);
  const region = figRegion(fig);
  if (!region) return;
  const p = await waitForRenderedPage(fig.page);
  if (!p || !p.hlLayer) return;
  const d = el("div", "hl-flash");
  d.style.left = (region.x * 100) + "%";
  d.style.top = (region.y * 100) + "%";
  d.style.width = (region.w * 100) + "%";
  d.style.height = (region.h * 100) + "%";
  p.hlLayer.appendChild(d);
  setTimeout(() => d.remove(), 2200);
}

async function waitForRenderedPage(pageNo, tries = 24) {
  for (let i = 0; i < tries; i++) {
    const p = state.pages[pageNo - 1];
    if (p && p.rendered && p.hlLayer) return p;
    await new Promise((r) => setTimeout(r, 100));
  }
  return state.pages[pageNo - 1] || null;
}

// Store the figure as an area highlight: one rect plus the caption as its text,
// so it is searchable by caption and shows up in the highlights panel like any
// other piece of evidence.
async function saveFigureHighlight(fig, rect) {
  const region = rect || figRegion(fig);
  if (!region) return;
  try {
    await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: figText(fig),
        page: fig.page,
        rects: [region],
        color: state.hlColor,
        tags: [fig.kind],
      }),
    });
    await refreshCurrentPaperMeta();
    setStatus(`${fig.label} saved as a highlight`);
  } catch (e) {
    setStatus("save failed: " + e.message, "error");
  }
}

// Draw the region yourself when extraction could not find it. The same capture
// is what equation clipping (#64) needs, so it is kept separate from the figure.
async function markFigureRegion(fig) {
  gotoPage(fig.page);
  setStatus(`drag a box around ${fig.label} (Esc to cancel)`);
  const rect = await captureArea(fig.page);
  if (!rect) { setStatus(""); return; }
  const saved = savedFigureHighlight(fig);
  if (saved) {
    // Redrawing replaces the old box rather than leaving two for one figure.
    try {
      await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights/${encodeURIComponent(saved.id)}`,
        { method: "DELETE" });
    } catch (e) { /* fall through: a duplicate is better than losing the box */ }
  }
  await saveFigureHighlight(fig, rect);
}

// --- adding a figure or table by hand ---------------------------------------------
// For one whose caption wasn't found: draw a box around it on its page, check
// the label and caption (guessed from the text in and just under the box), and
// it is saved as an area highlight like any other figure.

figView.draft = null; // { kind, page, rect, label, caption } while the form is open

async function addFigureByHand(kind) {
  if (!state.pdfDoc) return;
  const pages = state.pages.filter((p) => p.rendered && p.hlLayer).map((p) => p.num);
  if (!pages.length) return;
  setStatus(`drag a box around the ${kind} on its page (Esc to cancel)`);
  const got = await captureRegion(pages, { anyPage: true });
  setStatus("");
  if (!got) return;
  const guess = guessFigureLabel(got.page, got.rect, kind);
  figView.draft = { kind, page: got.page, rect: got.rect, ...guess };
  if (figView.kind !== "all" && figView.kind !== kind) figView.kind = "all";
  selectTab("#tab-figs");
  renderFigures();
  const input = document.querySelector("#fig-draft input");
  if (input) { input.focus(); if (input.select) input.select(); }
}

// The page's text inside a region of it (page fractions), as lines in reading
// order: [{ y, text }], y being the line's middle as a fraction of the page.
function linesInRegion(pageNo, r) {
  const p = state.pages[pageNo - 1];
  if (!p || !p.div || !p.div.getBoundingClientRect) return [];
  const box = p.div.getBoundingClientRect();
  if (!box.width || !box.height) return [];
  const parts = [];
  for (const span of p.div.querySelectorAll(".textLayer span")) {
    const b = span.getBoundingClientRect();
    const cx = (b.left + b.width / 2 - box.left) / box.width;
    const cy = (b.top + b.height / 2 - box.top) / box.height;
    if (cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h) parts.push([cy, cx, span.textContent || ""]);
  }
  parts.sort((a, b) => (Math.abs(a[0] - b[0]) < 0.004 ? a[1] - b[1] : a[0] - b[0]));
  const lines = [];
  for (const [y, , text] of parts) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - y) < 0.004) last.text += " " + text;
    else lines.push({ y, text });
  }
  for (const l of lines) l.text = l.text.replace(/\s+/g, " ").trim();
  return lines.filter((l) => l.text);
}

// A caption's label starts its line: "Fig. 2 Summary…", "Table 1: …", or is
// the whole line ("Figure 1"). As in ingest/figures.py, without punctuation
// the caption must start with a capital, so "Table 2 shows…" in the body is not
// a label; nor is a mention mid-line ("… (see Figure 1)."). Case is spelled out:
// the capital test can't be case-insensitive.
const FIG_LABEL_RE = /^((?:[Ff]ig(?:ure)?|FIG(?:URE)?)\.?|[Tt]able|TABLE)\s*(S?\d{1,3})(?:\s*[:.|\u2013-]\s*|\s+(?=[A-Z(])|(?=[A-Z][a-z]{2})|\s*$)/;
// The caption runs on from the label while lines follow at line spacing; a
// bigger gap (about two lines at body size) is the paragraph after the figure.
const CAPTION_GAP = 0.025;

// The label and caption in or just around the box → { label, caption };
// otherwise the next free number of that kind and an empty caption.
function guessFigureLabel(pageNo, rect, kind) {
  // Figure captions sit under the artwork, table captions over the table.
  const pad = 0.18;
  const area = kind === "table"
    ? { x: rect.x, w: rect.w, y: Math.max(0, rect.y - pad), h: rect.h + pad }
    : { x: rect.x, w: rect.w, y: rect.y, h: Math.min(1 - rect.y, rect.h + pad) };
  const lines = linesInRegion(pageNo, area);
  for (let i = 0; i < lines.length; i++) {
    const m = FIG_LABEL_RE.exec(lines[i].text);
    if (!m || _kindOf(m[1]) !== kind) continue;
    const words = [lines[i].text.slice(m[0].length)];
    for (let j = i + 1; j < lines.length && lines[j].y - lines[j - 1].y <= CAPTION_GAP; j++) words.push(lines[j].text);
    const caption = words.join(" ").replace(/\s+/g, " ").trim().slice(0, 400);
    return { label: `${kind === "table" ? "Table" : "Figure"} ${m[2].toUpperCase()}`, caption };
  }
  const used = allFigures().filter((f) => f.kind === kind)
    .map((f) => parseInt(String(f.label).replace(/^\D+/, ""), 10) || 0);
  return { label: `${kind === "table" ? "Table" : "Figure"} ${Math.max(0, ...used) + 1}`, caption: "" };
}
const _kindOf = (word) => (/^table/i.test(word) ? "table" : "figure");

function renderFigDraft() {
  const box = $("#fig-draft");
  if (!box) return;
  const d = figView.draft;
  box.innerHTML = "";
  box.hidden = !d;
  if (!d) return;
  box.append(el("p", "fig-draft-head", `New ${d.kind} on page ${d.page}`));
  const lab = el("label", "fig-draft-field", "Label");
  const label = el("input");
  label.id = "fig-draft-label";
  label.value = d.label;
  label.addEventListener("input", () => { d.label = label.value; });
  label.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveFigDraft(); } });
  lab.append(label);
  const cap = el("label", "fig-draft-field", "Caption");
  const caption = el("textarea");
  caption.id = "fig-draft-caption";
  caption.rows = 3;
  caption.value = d.caption;
  caption.placeholder = "Optional — searchable with your highlights";
  caption.addEventListener("input", () => { d.caption = caption.value; });
  cap.append(caption);
  const acts = el("div", "fig-acts");
  const save = action("Save", `Save this ${d.kind}`, () => saveFigDraft());
  save.id = "fig-draft-save";
  const cancel = action("Cancel", "Don't add it", () => { figView.draft = null; renderFigures(); });
  cancel.id = "fig-draft-cancel";
  acts.append(save, cancel);
  box.append(lab, cap, acts);
}

async function saveFigDraft() {
  const d = figView.draft;
  if (!d) return;
  const label = (d.label || "").replace(/:/g, " ").replace(/\s+/g, " ").trim();
  if (!label) { setStatus("give it a label, e.g. Figure 2", "error"); return; }
  const fig = { kind: d.kind, label, caption: (d.caption || "").trim(), page: d.page };
  figView.draft = null;
  await saveFigureHighlight(fig, d.rect);
}

async function removeHandFigure(fig) {
  try {
    await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights/${encodeURIComponent(fig.byHand)}`,
      { method: "DELETE" });
    await refreshCurrentPaperMeta();
    setStatus(`${fig.label} removed`);
  } catch (e) {
    setStatus("could not remove it: " + e.message, "error");
  }
}

// --- area capture (shared with #64) -------------------------------------------

// Rubber-band one rectangle over a page and return it in fractional page
// coordinates, or null if cancelled.
function captureArea(pageNo) {
  return captureRegion([pageNo]).then((r) => (r ? r.rect : null));
}

// The capture in progress, if any: { cancel(), addPage(p) }. Only one runs at
// a time; starting another, opening another paper or leaving the reader
// cancels it.
let activeCapture = null;

// Rubber-band one rectangle over any of `pageNos` (those rendered), and
// resolve { page, rect } in fractional page coordinates, or null if cancelled
// (Escape, a click rather than a drag, the toolbar button again, or
// activeCapture.cancel()). With `anyPage`, pages that render later (scrolled
// to, or redrawn after a zoom) get an overlay too, so the mode survives
// scrolling and zooming. `suggestions(pageNo)` returns (a promise of) regions
// offered as one-click targets ({ rect, ... }); picking one resolves
// { page, rect, picked }. Resolves once; every overlay is always removed.
function captureRegion(pageNos, { suggestions = null, anyPage = false } = {}) {
  if (activeCapture) activeCapture.cancel();
  return new Promise((resolve) => {
    const overlays = new Map(); // page number -> overlay
    let box = null;
    let start = null;
    let active = null; // the page the drag started on
    let done = false;

    const finish = (result) => {
      if (done) return;
      done = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("keydown", onKey, true);
      for (const o of overlays.values()) o.remove();
      overlays.clear();
      if (activeCapture === handle) activeCapture = null;
      resolve(result);
    };
    const frac = (p, ev) => {
      const b = p.div.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (ev.clientX - b.left) / b.width)),
        y: Math.max(0, Math.min(1, (ev.clientY - b.top) / b.height)),
      };
    };
    const onDown = (p, overlay) => (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const pick = ev.target && ev.target.closest ? ev.target.closest(".eq-suggest") : null;
      if (pick && pick.region) {
        finish({ page: p.num, rect: pick.region.rect, picked: pick.region });
        return;
      }
      active = p;
      start = frac(p, ev);
      box = el("div", "area-box");
      overlay.append(box);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };
    const onMove = (ev) => {
      if (!start) return;
      const r = rectBetween(start, frac(active, ev));
      box.style.left = (r.x * 100) + "%";
      box.style.top = (r.y * 100) + "%";
      box.style.width = (r.w * 100) + "%";
      box.style.height = (r.h * 100) + "%";
    };
    const onUp = (ev) => {
      if (!start) { finish(null); return; }
      const r = rectBetween(start, frac(active, ev));
      // A click rather than a drag is a cancel, not a zero-sized region.
      finish(r.w < 0.02 || r.h < 0.01 ? null : { page: active.num, rect: r });
    };
    const onKey = (ev) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(null);
    };
    // Put an overlay on a rendered page (again, if a re-render wiped it).
    const addPage = (p) => {
      if (done || !p || !p.rendered || !p.hlLayer) return;
      if (!anyPage && !pageNos.includes(p.num)) return;
      const old = overlays.get(p.num);
      if (old && old.parentNode === p.div) return;
      const overlay = el("div", "area-capture");
      overlay.addEventListener("pointerdown", onDown(p, overlay));
      p.div.appendChild(overlay);
      overlays.set(p.num, overlay);
      if (!suggestions) return;
      Promise.resolve(suggestions(p.num)).then((regions) => {
        if (done || overlays.get(p.num) !== overlay) return;
        for (const region of regions || []) {
          const s = el("button", "eq-suggest");
          s.type = "button";
          s.region = region;
          s.title = region.number ? `Equation (${region.number})` : "Detected equation";
          s.setAttribute("aria-label", s.title);
          s.style.left = (region.rect.x * 100) + "%";
          s.style.top = (region.rect.y * 100) + "%";
          s.style.width = (region.rect.w * 100) + "%";
          s.style.height = (region.rect.h * 100) + "%";
          overlay.append(s);
        }
      }, () => {});
    };
    const handle = { cancel: () => finish(null), addPage };
    activeCapture = handle;
    window.addEventListener("keydown", onKey, true);
    Promise.all(pageNos.map((n) => waitForRenderedPage(n))).then((found) => {
      found.forEach(addPage);
      if (!anyPage && !overlays.size) finish(null);
    });
  });
}

function rectBetween(a, b) {
  const round = (v) => Math.round(v * 1e5) / 1e5;
  return {
    x: round(Math.min(a.x, b.x)),
    y: round(Math.min(a.y, b.y)),
    w: round(Math.abs(a.x - b.x)),
    h: round(Math.abs(a.y - b.y)),
  };
}

// --- equations as LaTeX (#64) ---------------------------------------------------
//
// A region of a page (drawn, picked from the detected equations, or taken from
// a text selection) becomes LaTeX by the cheapest route that works:
//   1. the paper's own arXiv source, matched by the printed "(n)" or the text;
//   2. the optional local OCR, on a crop rendered at the size it reads best;
//   3. typing it, when neither is available.
// The result opens in a dialog to check, correct and save; what is saved
// records which route it came by.

const eqView = {
  items: new Map(),      // page -> Promise<text items> (see frontend/mathdetect.js)
  status: null,          // Promise</api/latex/status>, asked once per session
  macros: new Map(),     // paperId -> Promise<author macros> for KaTeX
  dialog: null,          // the open dialog's state, if any
  capturing: false,      // equation mode is waiting for a region
};

// Glyph size, in pixels per em, at which the OCR model reads best. Measured:
// below ~16 px and above ~30 px accuracy fell off sharply.
const OCR_EM_PX = 24;
const OCR_MAX_PX = 2400; // the widest crop sent, after scaling
// White space around the crop, as a fraction of an em: the model reads better
// with a margin, and adding it as paper rather than widening the region keeps
// the line above and the text beside out of the image.
const OCR_MARGIN_EM = 0.5;

const LATEX_SOURCE_LABEL = {
  arxiv: "from source",
  ocr: "recognised",
  manual: "typed",
};

function resetEquations() {
  if (activeCapture) activeCapture.cancel(); // its overlays belong to the outgoing PDF
  eqView.items.clear();
  closeEquationDialog();
}

// Text items for one page, with the embedded font of each. Loading the
// operator list is what makes PDF.js resolve the page's fonts, so this also
// works for a page that has not been drawn yet.
function pageItems(pageNo) {
  let task = eqView.items.get(pageNo);
  if (!task) {
    const doc = state.pdfDoc;
    task = (async () => {
      const page = await doc.getPage(pageNo);
      if (page.getOperatorList) await page.getOperatorList();
      const tc = await page.getTextContent();
      const fontOf = (name) => {
        try {
          return page.commonObjs && page.commonObjs.has(name)
            ? (page.commonObjs.get(name) || {}).name || "" : "";
        } catch (e) { return ""; }
      };
      return MathDetect.fromPdfjs(tc, page.getViewport({ scale: 1 }), fontOf);
    })();
    eqView.items.set(pageNo, task);
    task.catch(() => eqView.items.delete(pageNo));
  }
  return task;
}

async function detectedEquations(pageNo) {
  try {
    return MathDetect.detect(await pageItems(pageNo));
  } catch (e) {
    return [];
  }
}

// Does any maths font fall inside one of these rects on `pageNo`?
async function regionHasMaths(pageNo, rects) {
  try {
    const items = await pageItems(pageNo);
    return rects.some((r) => MathDetect.describe(items, r).maths);
  } catch (e) {
    return false;
  }
}

function unionRect(rects) {
  const x0 = Math.min(...rects.map((r) => r.x)), y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.w)), y1 = Math.max(...rects.map((r) => r.y + r.h));
  const round = (v) => Math.round(v * 1e5) / 1e5;
  return { x: round(x0), y: round(y0), w: round(x1 - x0), h: round(y1 - y0) };
}

function latexStatus() {
  if (!eqView.status) {
    eqView.status = api("/api/latex/status").catch((e) => ({
      available: false, detail: featureError(e, "Equation OCR"),
    }));
  }
  return eqView.status;
}

// Author macros (\R, \dmodel, ...) so source equations render as in the paper.
// Only asked for once a source equation is on screen; served from the cache
// the match already filled, so it costs no second download.
function paperMacros(paperId) {
  let task = eqView.macros.get(paperId);
  if (!task) {
    task = api(`/api/papers/${encodeURIComponent(paperId)}/equations`)
      .then((r) => (r && r.macros) || {}, () => ({}));
    eqView.macros.set(paperId, task);
  }
  return task;
}

// Render LaTeX into `target` with KaTeX, or show the source when KaTeX is
// unavailable. Never throws: bad LaTeX renders as KaTeX's red error text.
function renderTex(target, latex, macros) {
  target.textContent = "";
  const tex = typeof katex !== "undefined" ? katex : null;
  if (!tex || !latex) {
    target.textContent = latex || "";
    target.classList.add("eq-raw");
    return;
  }
  target.classList.remove("eq-raw");
  try {
    tex.render(latex, target, {
      displayMode: true,
      throwOnError: false,
      strict: "ignore",
      trust: false,        // no \href, \includegraphics or raw HTML from a paper
      maxExpand: 500,
      macros: { ...(macros || {}) }, // KaTeX writes into this; never share it
    });
  } catch (e) {
    target.textContent = latex;
    target.classList.add("eq-raw");
  }
}

// Render the region to a PNG data URL at the size the OCR model reads best:
// `size` is the region's font size as a fraction of the page height.
async function cropForOcr(pageNo, rect, size) {
  const page = await state.pdfDoc.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const emPt = (size > 0 ? size : 0.0125) * base.height;
  let scale = OCR_EM_PX / Math.max(4, emPt);
  scale = Math.min(scale, OCR_MAX_PX / Math.max(1, rect.w * base.width));
  const src = await renderPageCanvas(pageNo, base.width * scale);
  const out = document.createElement("canvas");
  try {
    const sx = Math.round(rect.x * src.width), sy = Math.round(rect.y * src.height);
    const sw = Math.max(1, Math.round(rect.w * src.width));
    const sh = Math.max(1, Math.round(rect.h * src.height));
    const m = Math.round(OCR_EM_PX * OCR_MARGIN_EM);
    out.width = sw + 2 * m;
    out.height = sh + 2 * m;
    const ctx = out.getContext("2d");
    ctx.fillStyle = "#ffffff"; // the model was trained on black on white
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(src, sx, sy, sw, sh, m, m, sw, sh);
    return out.toDataURL("image/png");
  } finally {
    src.width = 0; src.height = 0;
    out.width = 0; out.height = 0;
  }
}

// What the model is shown: the region, stopping short of an equation number at
// its right edge ("(3)" read as part of the maths comes out as "\quad(3)").
function ocrRect(rect, info) {
  const x = info && info.numberX;
  if (x == null || x <= rect.x + rect.w * 0.5 || x >= rect.x + rect.w) return rect;
  const w = Math.max(0.01, x - rect.x - 0.004);
  return { ...rect, w: Math.round(w * 1e5) / 1e5 };
}

// Region -> LaTeX. `opts`: { rects, text, highlightId, picked }.
async function convertRegion(pageNo, rect, opts = {}) {
  const paperId = state.paperId;
  const dlg = openEquationDialog({ page: pageNo, rect, ...opts, paperId });
  let info = { text: "", number: "", numberX: null, maths: false, size: 0 };
  try {
    info = MathDetect.describe(await pageItems(pageNo), rect);
  } catch (e) { /* no text layer: OCR can still read the pixels */ }
  if (opts.picked && opts.picked.number && !info.number) info.number = opts.picked.number;
  dlg.text = opts.text || info.text;
  dlg.number = info.number;
  dlg.info = info;

  dlg.working("Looking for this equation in the paper's source…");
  let match = null;
  try {
    match = await api(`/api/papers/${encodeURIComponent(paperId)}/equations/match`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ page: pageNo, number: info.number, text: dlg.text }),
    });
  } catch (e) { /* an older server, or offline: fall through to OCR */ }
  if (!dlg.isOpen()) return;
  if (match && match.source === "arxiv") {
    dlg.number = match.number || dlg.number;
    dlg.show({ latex: match.latex, source: "arxiv", macros: match.macros,
      detail: match.number ? `arXiv source, equation (${match.number})` : "arXiv source" });
    return;
  }

  const st = await latexStatus();
  if (!dlg.isOpen()) return;
  if (!st.available) {
    dlg.show({ latex: "", source: "manual",
      detail: (match && match.reason ? `Not in the paper's source (${match.reason}). ` : "")
        + (st.detail || "Equation OCR is off.") + " You can type the LaTeX instead." });
    return;
  }
  // Recognised from pixels: the box decides what is read, so it stays on the
  // page to be adjusted, and the dialog shows the crop the model was given.
  showEqAdjuster(dlg);
  await readRegion(dlg, { focus: true });
}

// Read the dialog's region (as it now stands) with the OCR model.
async function readRegion(d, { focus = false } = {}) {
  const { page, paperId } = d.ctx;
  const rect = d.ctx.rect;
  d.working("Recognising the equation on this machine…");
  try {
    const crop = ocrRect(rect, d.info);
    const image = await cropForOcr(page, crop, d.info ? d.info.size : 0);
    if (!d.isOpen() || d.ctx.rect !== rect) return; // the box moved: a newer read follows
    d.showCrop(image);
    const out = await api(`/api/papers/${encodeURIComponent(paperId)}/equations/ocr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image, page, bbox: crop }),
    });
    if (!d.isOpen() || d.ctx.rect !== rect) return;
    d.show({ latex: out.latex, source: "ocr", warning: out.warning, focus, canReread: true,
      detail: "Recognised from the page image. Check it against the page; drag the box or its "
        + "handles to change what is read." });
  } catch (e) {
    if (!d.isOpen()) return;
    d.show({ latex: "", source: "manual", focus, canReread: true,
      detail: `Could not recognise this region (${e.message}). Adjust the box, or type the LaTeX.` });
  }
}

// --- the adjustable box -----------------------------------------------------------
// Edges, corners or the whole box can be dragged; arrow keys move it, and
// Shift + arrows move its right and bottom edges. A changed box is read again
// a moment after you stop (unless you have edited the LaTeX: then "Read
// again" does it). Each box is cached by the server, so going back is instant.

const EQ_HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const EQ_MIN = 0.01;     // the smallest box, as a fraction of the page
const EQ_STEP = 0.002;   // one arrow-key nudge
const EQ_REREAD_MS = 450;

// The box after dragging `mode` (a handle, or "move") by (dx, dy), in page
// fractions: kept on the page and at least EQ_MIN across.
function adjustRect(r, mode, dx, dy) {
  const r5 = (v) => Math.round(v * 1e5) / 1e5;
  let l = r.x, t = r.y, rt = r.x + r.w, b = r.y + r.h;
  if (mode === "move") {
    const mx = Math.min(Math.max(dx, -l), 1 - rt);
    const my = Math.min(Math.max(dy, -t), 1 - b);
    return { x: r5(l + mx), y: r5(t + my), w: r5(r.w), h: r5(r.h) };
  }
  if (mode.includes("w")) l = Math.min(Math.max(0, l + dx), rt - EQ_MIN);
  if (mode.includes("e")) rt = Math.max(Math.min(1, rt + dx), l + EQ_MIN);
  if (mode.includes("n")) t = Math.min(Math.max(0, t + dy), b - EQ_MIN);
  if (mode.includes("s")) b = Math.max(Math.min(1, b + dy), t + EQ_MIN);
  return { x: r5(l), y: r5(t), w: r5(rt - l), h: r5(b - t) };
}

function removeEqAdjuster(d) {
  if (d && d.adjuster) { d.adjuster.remove(); d.adjuster = null; }
  const dlg = $("#eq-dialog");
  if (dlg) { dlg.style.top = ""; dlg.style.bottom = ""; dlg.style.maxHeight = ""; }
}

// Keep the dialog off the box: above it or below it, wherever there is more
// room, and no taller than that room, so the box and its handles stay in reach.
function placeEqDialog(d) {
  const dlg = $("#eq-dialog");
  if (!d || !d.adjuster || !dlg || !d.adjuster.getBoundingClientRect) return;
  const r = d.adjuster.getBoundingClientRect();
  const vh = window.innerHeight || 0;
  if (!vh || (!r.width && !r.height)) return;
  const gap = 14, top = 64, bottom = 18;
  const above = r.top - gap - top;
  const below = vh - r.bottom - gap - bottom;
  if (above > below) {
    dlg.style.top = top + "px";
    dlg.style.bottom = "auto";
    dlg.style.maxHeight = Math.max(200, above) + "px";
  } else {
    dlg.style.top = "auto";
    dlg.style.bottom = bottom + "px";
    dlg.style.maxHeight = Math.max(200, below) + "px";
  }
}

function showEqAdjuster(d) {
  removeEqAdjuster(d);
  const p = state.pages[d.ctx.page - 1];
  if (!p || !p.div) return;
  const box = el("div", "eq-adjust");
  box.tabIndex = 0;
  box.setAttribute("role", "group");
  box.setAttribute("aria-label",
    "Equation box. Drag it or its handles to change what is read; arrow keys move it, Shift + arrows resize it");
  for (const hd of EQ_HANDLES) {
    const k = el("span", "eq-handle");
    k.dataset.h = hd;
    k.setAttribute("aria-hidden", "true");
    box.append(k);
  }
  const place = () => {
    const r = d.ctx.rect;
    box.style.left = r.x * 100 + "%";
    box.style.top = r.y * 100 + "%";
    box.style.width = r.w * 100 + "%";
    box.style.height = r.h * 100 + "%";
  };
  const changed = (rect) => {
    d.ctx.rect = rect;
    d.ctx.rects = null; // saved as the box you settled on
    place();
  };
  let drag = null;
  box.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    drag = { mode: (e.target && e.target.dataset && e.target.dataset.h) || "move",
      x: e.clientX, y: e.clientY, rect: { ...d.ctx.rect } };
    clearTimeout(d.readTimer);
    if (box.setPointerCapture && e.pointerId !== undefined) box.setPointerCapture(e.pointerId);
  });
  box.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const b = p.div.getBoundingClientRect();
    if (!b.width || !b.height) return;
    changed(adjustRect(drag.rect, drag.mode, (e.clientX - drag.x) / b.width, (e.clientY - drag.y) / b.height));
  });
  const end = () => {
    if (!drag) return;
    const moved = JSON.stringify(drag.rect) !== JSON.stringify(d.ctx.rect);
    drag = null;
    if (moved) d.boxChanged();
  };
  box.addEventListener("pointerup", end);
  box.addEventListener("pointercancel", end);
  box.addEventListener("keydown", (e) => {
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!dir) return;
    e.preventDefault();
    e.stopPropagation(); // the page doesn't scroll, the app's keys stay off
    const [sx, sy] = dir;
    changed(adjustRect(d.ctx.rect, e.shiftKey ? "se" : "move", sx * EQ_STEP, sy * EQ_STEP));
    d.boxChanged();
  });
  place();
  p.div.append(box);
  d.adjuster = box;
  placeEqDialog(d);
}

// --- the dialog ---

function closeEquationDialog() {
  const d = eqView.dialog;
  if (!d) return;
  eqView.dialog = null;
  clearTimeout(d.timer);
  clearTimeout(d.readTimer);
  removeEqAdjuster(d);
  document.removeEventListener("keydown", d.onKey, true);
  const box = $("#eq-dialog");
  box.hidden = true;
  box.innerHTML = "";
  if (d.returnFocus && d.returnFocus.focus) d.returnFocus.focus();
}

// The dialog shows the LaTeX, a live KaTeX preview and where the result came
// from; editing it turns it into the user's own ("typed"), which is what is
// then saved. Returns a small handle for convertRegion to drive.
function openEquationDialog(ctx) {
  closeEquationDialog();
  const box = $("#eq-dialog");
  box.innerHTML = "";
  const d = {
    ctx, text: ctx.text || "", number: "", source: "manual", original: "", macros: null,
    timer: null, returnFocus: document.activeElement,
  };
  eqView.dialog = d;

  const head = el("div", "eq-head");
  const title = el("h2", "eq-title", "Equation as LaTeX");
  title.id = "eq-dialog-title";
  const badge = el("span", "eq-src");
  const close = el("button", "eq-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", closeEquationDialog);
  head.append(title, badge, close);

  const detail = el("p", "eq-detail");
  detail.setAttribute("role", "status");
  const warn = el("p", "eq-warn");
  warn.hidden = true;
  const preview = el("div", "eq-preview");
  preview.setAttribute("aria-label", "Rendered equation");
  // The crop the model was given, beside what it made of it.
  const seen = el("figure", "eq-seen");
  seen.hidden = true;
  const seenImg = el("img", "eq-crop");
  seenImg.alt = "The part of the page that was read";
  seen.append(el("figcaption", "eq-seen-cap", "What was read"), seenImg);
  const label = el("label", "hl-edit-label", "LaTeX");
  label.htmlFor = "eq-latex";
  const input = el("textarea", "eq-input");
  input.id = "eq-latex";
  input.rows = 3;
  input.spellcheck = false;
  input.placeholder = "\\frac{a}{b}";
  input.value = "";
  input.disabled = true;

  const reread = el("button", "eq-reread", "Read again");
  reread.type = "button";
  reread.hidden = true;
  reread.title = "Read the box as it is now on the page";
  reread.addEventListener("click", () => { clearTimeout(d.readTimer); readRegion(d, { focus: true }); });
  const copy = el("button", "eq-copy", "Copy LaTeX");
  copy.type = "button";
  const save = el("button", "eq-save", ctx.highlightId ? "Save to highlight" : "Save as highlight");
  save.type = "button";
  const actions = el("div", "eq-actions");
  actions.append(reread, copy, save);

  const setSource = (src) => {
    d.source = src;
    badge.textContent = LATEX_SOURCE_LABEL[src] || "";
    badge.dataset.source = src;
  };
  const draw = () => renderTex(preview, input.value.trim(), d.macros);
  const sync = () => {
    copy.disabled = save.disabled = !input.value.trim();
  };

  input.addEventListener("input", () => {
    // Any edit makes it the user's own: it no longer claims to be exact
    // source or an unchecked recognition.
    if (d.source !== "manual" && input.value !== d.original) setSource("manual");
    d.edited = input.value !== d.original;
    clearTimeout(d.timer);
    d.timer = setTimeout(draw, 150);
    sync();
  });
  input.addEventListener("keydown", (e) => e.stopPropagation()); // shortcuts stay off
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(input.value.trim());
      setStatus("LaTeX copied");
    } catch (e) {
      setStatus("copy failed — the browser blocked clipboard access", "error");
    }
  });
  save.addEventListener("click", () => saveEquation(d, input.value.trim()));

  d.onKey = (e) => {
    if (eqView.dialog !== d) return; // a stale listener from an earlier dialog
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeEquationDialog(); }
  };
  document.addEventListener("keydown", d.onKey, true);

  box.append(head, detail, warn, seen, preview, label, input, actions);
  box.setAttribute("aria-labelledby", title.id);
  box.hidden = false;
  setSource("manual");
  sync();

  d.isOpen = () => eqView.dialog === d;
  d.working = (msg) => {
    detail.textContent = msg;
    box.setAttribute("aria-busy", "true");
  };
  d.showCrop = (src) => {
    seenImg.src = src;
    seen.hidden = false;
  };
  // The box on the page moved: read it again shortly, unless that would throw
  // away LaTeX you typed (then say so; "Read again" does it).
  d.boxChanged = () => {
    clearTimeout(d.readTimer);
    if (d.edited) {
      detail.textContent = "The box changed. Read again to replace your edits with a new reading.";
      return;
    }
    d.readTimer = setTimeout(() => readRegion(d), EQ_REREAD_MS);
  };
  d.show = ({ latex, source, detail: msg, warning, macros, focus = true, canReread = false }) => {
    box.removeAttribute("aria-busy");
    reread.hidden = !canReread;
    d.edited = false;
    d.original = latex || "";
    d.macros = macros || null;
    title.textContent = d.number ? `Equation (${d.number})` : "Equation as LaTeX";
    detail.textContent = msg || "";
    warn.textContent = warning || "";
    warn.hidden = !warning;
    input.disabled = false;
    input.value = latex || "";
    setSource(source);
    draw();
    sync();
    if (focus) input.focus();
  };
  return d;
}

async function saveEquation(d, latex) {
  const { ctx } = d;
  if (!latex) return;
  const source = d.source;
  try {
    if (ctx.highlightId) {
      await patchHighlight(ctx.paperId, ctx.highlightId, { latex, latex_source: source });
    } else {
      const fallback = d.number ? `Equation (${d.number})` : "Equation";
      await api(`/api/papers/${encodeURIComponent(ctx.paperId)}/highlights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: d.text || fallback,
          page: ctx.page,
          rects: ctx.rects && ctx.rects.length ? ctx.rects : [ctx.rect],
          color: state.hlColor,
          tags: ["equation"],
          latex,
          latex_source: source,
        }),
      });
    }
    closeEquationDialog();
    if (state.paperId === ctx.paperId) await refreshCurrentPaperMeta();
    setStatus("equation saved");
  } catch (e) {
    setStatus("save failed: " + e.message, "error");
  }
}

// --- entry points ---

// The toolbar's equation mode: detected equations on the visible pages are
// outlined and can be picked with one click; or drag a box around any region.
async function startEquationCapture() {
  if (ink.tool) setInkTool(null); // markup and equation mode don't mix
  // The toolbar button (and "e") toggle: pressing it again turns the mode off.
  if (eqView.capturing) {
    if (activeCapture) activeCapture.cancel();
    return;
  }
  if (!state.pdfDoc) return;
  const pages = state.pages.filter((p) => p.rendered && p.hlLayer).map((p) => p.num);
  if (!pages.length) return;
  const button = $("#eq-mode");
  eqView.capturing = true;
  button.setAttribute("aria-pressed", "true");
  setStatus("click a detected equation, or drag a box around one (Esc or ∑ again to cancel)");
  let got = null;
  try {
    // Suggestions load per page as it appears, so the mode is live at once.
    got = await captureRegion(pages, { suggestions: detectedEquations, anyPage: true });
  } finally {
    eqView.capturing = false;
    button.setAttribute("aria-pressed", "false");
    setStatus("");
  }
  // Off before converting, so the button is free while OCR runs.
  if (got) await convertRegion(got.page, got.rect, { picked: got.picked });
}

// From the selection popup: the selected text's lines, as one region.
function latexFromSelection() {
  const sel = window.getSelection();
  const page = sel ? selectionPage(sel) : null;
  const rects = page ? selectionRects(page) : [];
  if (!rects.length) return;
  const text = sel.toString().trim();
  $("#floating").hidden = true;
  sel.removeAllRanges();
  convertRegion(page, unionRect(rects), { rects, text });
}

// "∑ LaTeX" is offered for any selection: the maths-font check misses
// equations set in ordinary fonts, and then there was no way to ask. When the
// check does see maths, the button says so (and stands out a little).
let selectionMathsToken = 0;
async function updateSelectionMaths(page) {
  const button = $("#make-latex");
  const token = ++selectionMathsToken;
  button.hidden = false;
  button.classList.remove("likely");
  button.title = "Read this selection as LaTeX";
  if (!page || !state.pdfDoc) return;
  const rects = selectionRects(page);
  if (!rects.length) return;
  const maths = await regionHasMaths(page, rects);
  if (token !== selectionMathsToken || !maths) return;
  button.classList.add("likely");
  button.title = "This selection contains maths: get it as LaTeX";
}

// The LaTeX block on a highlight card: rendered equation, where it came from,
// and copy / edit actions.
function highlightEquation(h, paperId) {
  const wrap = el("div", "hl-eq");
  const preview = el("div", "eq-preview");
  renderTex(preview, h.latex, null);
  if (h.latex_source === "arxiv") {
    paperMacros(paperId).then((m) => { if (Object.keys(m).length) renderTex(preview, h.latex, m); });
  }
  const row = el("div", "hl-eq-meta");
  const badge = el("span", "eq-src", LATEX_SOURCE_LABEL[h.latex_source] || "typed");
  badge.dataset.source = h.latex_source || "manual";
  const copy = el("button", "hl-eq-btn", "Copy LaTeX");
  copy.type = "button";
  copy.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    try {
      await navigator.clipboard.writeText(h.latex);
      setStatus("LaTeX copied");
    } catch (e) {
      setStatus("copy failed — the browser blocked clipboard access", "error");
    }
  });
  const edit = el("button", "hl-eq-btn", "edit");
  edit.type = "button";
  edit.title = "Correct the LaTeX";
  edit.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const dlg = openEquationDialog({
      page: h.page, rect: (h.rects || [])[0], rects: h.rects, highlightId: h.id, paperId,
    });
    dlg.text = h.text;
    const macros = h.latex_source === "arxiv" ? await paperMacros(paperId) : null;
    if (!dlg.isOpen()) return;
    dlg.show({ latex: h.latex, source: h.latex_source || "manual", macros,
      detail: "Edit the LaTeX and save it back to this highlight." });
  });
  row.append(badge, copy, edit);
  wrap.append(preview, row);
  wrap.addEventListener("click", (e) => e.stopPropagation());
  return wrap;
}

// "∑ LaTeX" on a highlight with no LaTeX yet, shown once maths is found
// under it (the page's fonts are checked in the background).
async function offerLatexFor(h, meta) {
  if (h.latex || !h.page || !(h.rects || []).length || !state.pdfDoc) return;
  if (h.page > state.pdfDoc.numPages) return;
  if (!(await regionHasMaths(h.page, h.rects))) return;
  if (!meta.parentNode) return; // the panel was redrawn meanwhile
  const b = el("button", "hl-eq-btn", "∑ LaTeX");
  b.type = "button";
  b.title = "Get this highlight's maths as LaTeX";
  b.addEventListener("click", (ev) => {
    ev.stopPropagation();
    convertRegion(h.page, unionRect(h.rects), { rects: h.rects, text: h.text, highlightId: h.id });
  });
  meta.insertBefore(b, meta.querySelector(".del"));
}

// --- export -------------------------------------------------------------------

// The citation key is the paper id (#59) — the same key the .bib export emits,
// so the caption pastes into a document that \input's that file.
function figureCaptionText(fig) {
  const p = state.paper || {};
  const who = [byline(p), p.venue].filter(Boolean).join(", ");
  return `${fig.label}: ${fig.caption}\n— ${p.title || p.paper_id}${who ? ", " + who : ""}`
    + `, p. ${fig.page}. \\cite{${p.paper_id}}`;
}

async function copyFigureCaption(fig) {
  const text = figureCaptionText(fig);
  try {
    await navigator.clipboard.writeText(text);
    setStatus(`${fig.label} caption copied, with \\cite{${(state.paper || {}).paper_id}}`);
  } catch (e) {
    setStatus("copy failed — the browser blocked clipboard access", "error");
  }
}

const PNG_WIDTH = 1600; // render the page this wide before cropping

function figureFileName(fig) {
  const pid = (state.paper || {}).paper_id || "paper";
  return `${pid}-${fig.label.toLowerCase().replace(/\s+/g, "-")}-p${fig.page}`;
}

// A PNG of the region, rendered from the PDF at export resolution rather than
// scaled up from the thumbnail or lifted off the viewer's canvas (whose zoom
// level is whatever you happened to be reading at). Its credit and the
// paper's licence go inside the file (#105), and beside it as a .txt unless
// that is turned off in Settings.
async function exportFigurePng(fig) {
  if (!figRegion(fig) || !(await waitForPdf())) return;
  setStatus(`rendering ${fig.label}…`);
  try {
    const lic = await loadLicence(state.paperId);
    const png = await withCredit(await figurePngBlob(fig), fig, lic);
    if (!png) return;
    downloadBlob(png, figureFileName(fig) + ".png");
    if (figTxtOn()) {
      downloadBlob(new Blob([figureCaptionText(fig) + "\n\n" + figureCreditText(fig, lic) + "\n"], { type: "text/plain" }),
        figureFileName(fig) + ".txt");
    }
    recordCredit(fig, "png", lic);
    const warn = lic.level === "open" ? "" : ` Licence: ${lic.label}, check before reuse.`;
    setStatus(`${fig.label} exported as PNG, with its credit inside the file${figTxtOn() ? " and in a .txt beside it" : ""}.${warn}`,
      lic.level === "open" ? "" : "warn");
  } catch (e) {
    setStatus("export failed: " + e.message, "error");
  }
}

// ---- Digitize a figure (#101) ------------------------------------------------------

// Read data off a plot: calibrate the axes with two known ticks each (linear or
// log), then click points (they snap to the nearest ink) or let a curve of one
// colour be sampled. Points are grouped in named series and saved on the
// figure, so they reopen; positions are kept as fractions of the crop and the
// values worked out from the calibration, so fixing a tick fixes every point.
// Every value is labelled as a digitized estimate, here and in every export.

const DG_ESTIMATE = "digitized estimate, not the authors' data";
const DG_SERIES_COLORS = ["#d55e00", "#0072b2", "#009e73", "#cc79a7", "#e69f00", "#56b4e9"];
const DG_MARKS = [["x", 0, "x₁"], ["x", 1, "x₂"], ["y", 0, "y₁"], ["y", 1, "y₂"]];
const dg = { open: false, back: null, fig: null, entry: null, img: null, data: null, mode: "axes",
  target: 0, series: 0, selected: -1, drag: null, pickColor: null, samples: 20, timer: null, columns: [] };

function dgEntryFor(fig) {
  return ((state.paper && state.paper.digitized) || []).find((e) => e.figure === figKey(fig)) || null;
}

function dgNewEntry(fig, region) {
  return { figure: figKey(fig), page: fig.page, label: fig.label, region,
    axes: { x: [null, null], y: [null, null], xlog: false, ylog: false },
    series: [{ name: "Series 1", color: DG_SERIES_COLORS[0], points: [] }] };
}

// Crop position (fractions) -> data value along one axis, or null until both
// of its ticks are placed with values.
function dgAxisValue(axes, ax, f) {
  const [a, b] = axes[ax] || [];
  if (!a || !b || a.v == null || b.v == null) return null;
  const pa = ax === "x" ? a.x : a.y, pb = ax === "x" ? b.x : b.y;
  if (Math.abs(pb - pa) < 1e-6 || a.v === b.v) return null;
  const t = (f - pa) / (pb - pa);
  if (axes[`${ax}log`]) {
    if (!(a.v > 0 && b.v > 0)) return null;
    return 10 ** (Math.log10(a.v) + t * (Math.log10(b.v) - Math.log10(a.v)));
  }
  return a.v + t * (b.v - a.v);
}

function dgCalibrated(entry) {
  return dgAxisValue(entry.axes, "x", 0.5) != null && dgAxisValue(entry.axes, "y", 0.5) != null;
}

function dgPointValues(entry, p) {
  return { x: dgAxisValue(entry.axes, "x", p[0]), y: dgAxisValue(entry.axes, "y", p[1]) };
}

const dgFmt = (v) => (v == null || !Number.isFinite(v) ? "" : String(Number(v.toPrecision(4))));

// Where a click on a marker means: the nearest ink (a dark or coloured pixel)
// within reach, then the centre of the blob of that colour it belongs to, so
// a click near a dot lands on its middle, and a line of another colour close
// by doesn't pull it off. Unchanged when there is nothing but paper around.
function dgSnap(data, fx, fy) {
  if (!data) return [fx, fy];
  const { width: W, height: H, data: px } = data;
  const cx = Math.round(fx * W - 0.5), cy = Math.round(fy * H - 0.5);
  const reach = Math.max(5, Math.round(Math.min(W, H) * 0.02));
  const rgb = (x, y) => { const i = (y * W + x) * 4; return [px[i], px[i + 1], px[i + 2]]; };
  // Solid ink, not the pale anti-aliased rim around a mark: seeding on the rim
  // would gather only rim-coloured pixels and land on a dot's edge.
  const ink = ([R, G, B]) => 0.299 * R + 0.587 * G + 0.114 * B < 110 || Math.max(R, G, B) - Math.min(R, G, B) > 110;
  let seed = null, best = Infinity;
  for (let y = Math.max(0, cy - reach); y <= Math.min(H - 1, cy + reach); y++) {
    for (let x = Math.max(0, cx - reach); x <= Math.min(W - 1, cx + reach); x++) {
      const d = (x - cx) ** 2 + (y - cy) ** 2;
      if (d < best && d <= reach * reach && ink(rgb(x, y))) { best = d; seed = [x, y]; }
    }
  }
  if (!seed) return [fx, fy];
  // From the edge to the mark's own colour: the strongest pixel close by (an
  // edge pixel is a blend of the mark and the paper, and grows no blob).
  const strength = ([R, G, B]) => Math.max(255 - (0.299 * R + 0.587 * G + 0.114 * B), Math.max(R, G, B) - Math.min(R, G, B));
  let core = seed, top = strength(rgb(seed[0], seed[1]));
  for (let y = Math.max(0, seed[1] - 4); y <= Math.min(H - 1, seed[1] + 4); y++) {
    for (let x = Math.max(0, seed[0] - 4); x <= Math.min(W - 1, seed[0] + 4); x++) {
      const v = strength(rgb(x, y));
      if (v > top + 8) { top = v; core = [x, y]; }
    }
  }
  seed = core;
  // The blob: neighbouring pixels of about the seed's colour, kept near the
  // click so a long line contributes only its stretch under the pointer.
  const c0 = rgb(seed[0], seed[1]);
  const near = (c) => (c[0] - c0[0]) ** 2 + (c[1] - c0[1]) ** 2 + (c[2] - c0[2]) ** 2 <= 90 * 90;
  const limit = reach * 2;
  const seen = new Set([seed[1] * W + seed[0]]);
  const queue = [seed];
  let sx = 0, sy = 0, n = 0;
  while (queue.length && n < 20000) {
    const [x, y] = queue.pop();
    sx += x; sy += y; n++;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (Math.abs(nx - seed[0]) > limit || Math.abs(ny - seed[1]) > limit) continue;
      const k = ny * W + nx;
      if (seen.has(k)) continue;
      seen.add(k);
      if (near(rgb(nx, ny))) queue.push([nx, ny]);
    }
  }
  return [(sx / n + 0.5) / W, (sy / n + 0.5) / H];
}

function dgColorAt(data, fx, fy) {
  const x = Math.min(data.width - 1, Math.max(0, Math.round(fx * data.width - 0.5)));
  const y = Math.min(data.height - 1, Math.max(0, Math.round(fy * data.height - 0.5)));
  const i = (y * data.width + x) * 4;
  return [data.data[i], data.data[i + 1], data.data[i + 2]];
}

// A curve of one colour, sampled at `n` evenly spaced x positions between the
// x ticks (or across the crop): the middle of the matching pixels in each
// column. Columns with none of the colour are skipped.
function dgSampleCurve(data, color, n, x0 = 0.02, x1 = 0.98) {
  const { width: W, height: H, data: px } = data;
  const out = [];
  const tol = 60 * 60;
  for (let k = 0; k < n; k++) {
    const fx = n === 1 ? (x0 + x1) / 2 : x0 + (k / (n - 1)) * (x1 - x0);
    const x = Math.min(W - 1, Math.max(0, Math.round(fx * W)));
    const ys = [];
    for (let y = 0; y < H; y++) {
      const i = (y * W + x) * 4;
      const d = (px[i] - color[0]) ** 2 + (px[i + 1] - color[1]) ** 2 + (px[i + 2] - color[2]) ** 2;
      if (d <= tol) ys.push(y);
    }
    if (ys.length) out.push([Math.round(((x + 0.5) / W) * 1e5) / 1e5, Math.round(((ys[ys.length >> 1] + 0.5) / H) * 1e5) / 1e5]);
  }
  return out;
}

function dgCsv(entry, paperId) {
  const head = "paper_id,figure,page,series,x,y,estimate,note";
  const q = (s) => (/[",\n]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
  const rows = [];
  for (const s of entry.series) {
    for (const p of s.points) {
      const v = dgPointValues(entry, p);
      rows.push([paperId, entry.label, entry.page, s.name, dgFmt(v.x), dgFmt(v.y), "TRUE", DG_ESTIMATE].map(q).join(","));
    }
  }
  return [head, ...rows].join("\n") + "\n";
}

async function openDigitizer(fig) {
  const region = figRegion(fig);
  if (!region || dg.open) return;
  if (!(await waitForPdf())) return;
  dg.open = true;
  dg.back = document.activeElement;
  dg.fig = fig;
  const saved = dgEntryFor(fig);
  dg.entry = saved ? JSON.parse(JSON.stringify(saved)) : dgNewEntry(fig, region);
  for (const ax of ["x", "y"]) while (dg.entry.axes[ax].length < 2) dg.entry.axes[ax].push(null);
  if (!dg.entry.series.length) dg.entry.series.push({ name: "Series 1", color: DG_SERIES_COLORS[0], points: [] });
  dg.mode = dgCalibrated(dg.entry) ? "points" : "axes";
  dg.target = Math.max(0, DG_MARKS.findIndex(([ax, i]) => !dg.entry.axes[ax][i]));
  dg.series = 0;
  dg.selected = -1;
  dg.pickColor = null;
  $("#dg-title").textContent = `Digitize ${fig.label}`;
  $("#dg").hidden = false;
  $("#dg-close").focus();
  $("#dg-status").textContent = "Rendering the figure…";
  try {
    const r = dg.entry.region;
    const src = await renderPageCanvas(fig.page, 2000);
    const sx = Math.round(r.x * src.width), sy = Math.round(r.y * src.height);
    const sw = Math.max(1, Math.round(r.w * src.width)), sh = Math.max(1, Math.round(r.h * src.height));
    const img = document.createElement("canvas");
    img.width = sw;
    img.height = sh;
    const ctx = img.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
    src.width = 0; src.height = 0;
    dg.img = img;
    dg.data = ctx.getImageData ? ctx.getImageData(0, 0, sw, sh) : null;
    $("#dg-status").textContent = "";
  } catch (e) {
    $("#dg-status").textContent = "Couldn't render the figure: " + e.message;
  }
  try { dg.columns = ((await api("/api/matrix")).columns) || []; } catch (e) { dg.columns = []; }
  renderDigitizer();
}

function closeDigitizer(restoreFocus = true) {
  if (!dg.open) return;
  if (dg.timer) { clearTimeout(dg.timer); dg.timer = null; saveDigitizer(); }
  dg.open = false;
  $("#dg").hidden = true;
  if (dg.img) { dg.img.width = 0; dg.img.height = 0; }
  dg.img = null; dg.data = null;
  if (restoreFocus && dg.back && dg.back.focus) dg.back.focus();
  dg.back = null;
  renderFigures();
}

function dgChanged() {
  $("#dg-status").textContent = "…";
  clearTimeout(dg.timer);
  dg.timer = setTimeout(() => { dg.timer = null; saveDigitizer(); }, 500);
}

async function saveDigitizer() {
  const entry = dg.entry;
  const paperId = state.paperId;
  if (!entry || !paperId) return;
  const body = { ...entry, axes: { ...entry.axes,
    x: entry.axes.x.filter(Boolean), y: entry.axes.y.filter(Boolean) } };
  try {
    const out = await api(`/api/papers/${encodeURIComponent(paperId)}/digitized`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (state.paper && state.paperId === paperId) {
      state.paper.digitized = [...(state.paper.digitized || []).filter((e) => e.figure !== out.figure), out];
    }
    if (dg.open) $("#dg-status").textContent = "Saved";
  } catch (e) {
    if (dg.open) $("#dg-status").textContent = "Not saved: " + e.message;
  }
}

// --- drawing the figure and the marks ---

function dgDraw() {
  const canvas = $("#dg-canvas");
  if (!canvas || !dg.img) return;
  const maxW = Math.min(860, (window.innerWidth || 1200) - 420), maxH = Math.min(600, (window.innerHeight || 900) - 200);
  const s = Math.min(maxW / dg.img.width, maxH / dg.img.height, 1.5);
  const W = Math.max(50, Math.round(dg.img.width * s)), H = Math.max(50, Math.round(dg.img.height * s));
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width = W + "px";
  canvas.style.height = H + "px";
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.drawImage(dg.img, 0, 0, W, H);
  // Calibration ticks: a cross on the point, with its name and value.
  DG_MARKS.forEach(([ax, i, name], k) => {
    const m = dg.entry.axes[ax][i];
    if (!m) return;
    const x = m.x * W, y = m.y * H;
    ctx.strokeStyle = k === dg.target && dg.mode === "axes" ? "#d55e00" : "#0072b2";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x - 8, y); ctx.lineTo(x + 8, y); ctx.moveTo(x, y - 8); ctx.lineTo(x, y + 8);
    ctx.stroke();
    ctx.font = "600 12px sans-serif";
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fillText(`${name}${m.v != null ? " = " + m.v : ""}`, x + 6, y - 6);
  });
  dg.entry.series.forEach((sr, si) => {
    sr.points.forEach((p, pi) => {
      const x = p[0] * W, y = p[1] * H;
      const sel = si === dg.series && pi === dg.selected;
      ctx.beginPath();
      ctx.arc(x, y, sel ? 7 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = sr.color;
      ctx.globalAlpha = si === dg.series ? 0.9 : 0.45;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.lineWidth = sel ? 2.5 : 1.2;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
    });
  });
}

function dgEventPoint(e) {
  const r = $("#dg-canvas").getBoundingClientRect();
  return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
}

function dgHit(fx, fy) {
  const r = $("#dg-canvas").getBoundingClientRect();
  const pts = dg.entry.series[dg.series].points;
  let best = -1, bestD = 10 * 10;
  pts.forEach((p, i) => {
    const d = ((p[0] - fx) * r.width) ** 2 + ((p[1] - fy) * r.height) ** 2;
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

function dgPointerDown(e) {
  if (!dg.entry || !dg.img) return;
  const [fx, fy] = dgEventPoint(e);
  if (dg.mode === "axes") {
    const [ax, i] = DG_MARKS[dg.target];
    const prev = dg.entry.axes[ax][i];
    // Exactly where you click: a tick sits where axis lines and labels meet,
    // and snapping to the ink's centre there would pull it off the tick.
    const r5 = (v) => Math.round(v * 1e5) / 1e5;
    dg.entry.axes[ax][i] = { x: r5(fx), y: r5(fy), v: prev ? prev.v : null };
    renderDigitizer();
    const input = $("#dg-side").querySelector(`input[data-mark="${dg.target}"]`);
    if (input) input.focus();
    dgChanged();
    return;
  }
  if (dg.mode === "curve") {
    if (!dg.data) return;
    const [sx, sy] = dgSnap(dg.data, fx, fy);
    dg.pickColor = dgColorAt(dg.data, sx, sy);
    renderDigitizer();
    return;
  }
  const hit = dgHit(fx, fy);
  if (hit >= 0) {
    dg.selected = hit;
    dg.drag = { index: hit };
  } else {
    const pts = dg.entry.series[dg.series].points;
    pts.push(dgSnap(dg.data, fx, fy).map((v) => Math.round(v * 1e5) / 1e5));
    dg.selected = pts.length - 1;
    dgChanged();
  }
  renderDigitizer();
}

function dgPointerMove(e) {
  if (!dg.drag) return;
  const [fx, fy] = dgEventPoint(e);
  dg.entry.series[dg.series].points[dg.drag.index] = [Math.min(1, Math.max(0, fx)), Math.min(1, Math.max(0, fy))];
  dgDraw();
}

function dgPointerUp() {
  if (!dg.drag) return;
  const pts = dg.entry.series[dg.series].points;
  const i = dg.drag.index;
  pts[i] = dgSnap(dg.data, pts[i][0], pts[i][1]).map((v) => Math.round(v * 1e5) / 1e5);
  dg.drag = null;
  dgChanged();
  renderDigitizer();
}

function dgDeleteSelected() {
  const pts = dg.entry.series[dg.series].points;
  if (dg.selected < 0 || dg.selected >= pts.length) return;
  pts.splice(dg.selected, 1);
  dg.selected = Math.min(dg.selected, pts.length - 1);
  dgChanged();
  renderDigitizer();
}

// --- the side panel ---

function renderDigitizer() {
  const side = $("#dg-side");
  if (!side || !dg.entry) return;
  side.innerHTML = "";
  const entry = dg.entry;
  const btn = (label, title, fn, cls = "") => {
    const b = el("button", cls || null, label);
    b.type = "button";
    if (title) b.title = title;
    b.addEventListener("click", fn);
    return b;
  };

  const modes = el("div", "seg dg-modes");
  modes.setAttribute("role", "group");
  modes.setAttribute("aria-label", "Step");
  for (const [m, label] of [["axes", "1 Axes"], ["points", "2 Points"], ["curve", "3 Curve"]]) {
    const b = btn(label, null, () => { dg.mode = m; renderDigitizer(); });
    b.setAttribute("aria-pressed", String(dg.mode === m));
    modes.append(b);
  }
  side.append(modes);

  if (dg.mode === "axes") {
    side.append(el("p", "dg-hint", "Click a tick on the figure whose value you know, then type the value. Two on each axis."));
    const list = el("div", "dg-marks");
    DG_MARKS.forEach(([ax, i, name], k) => {
      const m = entry.axes[ax][i];
      const row = el("div", "dg-mark" + (k === dg.target ? " on" : ""));
      const place = btn(m ? `${name} ✓` : `Place ${name}`, `Then click the ${ax} axis on the figure`, () => { dg.target = k; renderDigitizer(); });
      place.setAttribute("aria-pressed", String(k === dg.target));
      const input = el("input", "dg-value");
      input.type = "number";
      input.step = "any";
      input.dataset.mark = String(k);
      input.setAttribute("aria-label", `Value at ${name}`);
      input.placeholder = "value";
      input.disabled = !m;
      if (m && m.v != null) input.value = String(m.v);
      input.addEventListener("change", () => {
        const v = input.value === "" ? null : Number(input.value);
        if (!m) return;
        m.v = Number.isFinite(v) ? v : null;
        // Next tick still to place, or on to the points once all four are.
        const next = DG_MARKS.findIndex(([a2, j2]) => !entry.axes[a2][j2]);
        if (next >= 0) dg.target = next;
        else if (dgCalibrated(entry) && k === 3) dg.mode = "points";
        dgChanged();
        renderDigitizer();
      });
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
      row.append(place, input);
      list.append(row);
    });
    side.append(list);
    const logs = el("div", "dg-logs");
    for (const ax of ["x", "y"]) {
      const l = el("label", "dg-check");
      const box = el("input");
      box.type = "checkbox";
      box.checked = !!entry.axes[`${ax}log`];
      box.addEventListener("change", () => { entry.axes[`${ax}log`] = box.checked; dgChanged(); renderDigitizer(); });
      l.append(box, el("span", null, `Log ${ax} axis`));
      logs.append(l);
    }
    side.append(logs);
    if (!dgCalibrated(entry)) {
      const missing = DG_MARKS.filter(([ax, i]) => !entry.axes[ax][i] || entry.axes[ax][i].v == null).map(([, , n]) => n);
      side.append(el("p", "dg-hint", missing.length ? `Still to set: ${missing.join(", ")}.`
        : "The two ticks on an axis need different places and values (above zero on a log axis)."));
    }
  }

  // Series: which one the clicks go to.
  const sr = entry.series[dg.series];
  const srow = el("div", "dg-series");
  const pick = el("select", "dg-series-pick");
  pick.setAttribute("aria-label", "Series");
  entry.series.forEach((s, i) => {
    const o = el("option", null, `${s.name} (${s.points.length})`);
    o.value = String(i);
    if (i === dg.series) o.selected = true;
    pick.append(o);
  });
  pick.value = String(dg.series);
  pick.addEventListener("change", () => { dg.series = Number(pick.value); dg.selected = -1; renderDigitizer(); });
  const swatch = el("span", "dg-swatch");
  swatch.style.background = sr.color;
  srow.append(swatch, pick,
    btn("New", "Add a series", () => {
      const n = entry.series.length;
      if (n >= 20) return;
      entry.series.push({ name: `Series ${n + 1}`, color: DG_SERIES_COLORS[n % DG_SERIES_COLORS.length], points: [] });
      dg.series = n; dg.selected = -1;
      dgChanged(); renderDigitizer();
    }),
    btn("Rename", "Rename this series", async () => {
      const name = await appPrompt({ title: "Rename the series", label: "Name", value: sr.name, ok: "Rename" });
      if (name == null) return;
      sr.name = name.slice(0, 80);
      dgChanged(); renderDigitizer();
    }),
    btn("Delete", "Delete this series and its points", async () => {
      if (sr.points.length && !await appConfirm({ title: `Delete “${sr.name}” and its ${plural(sr.points.length, "point")}?`,
        ok: "Delete series", danger: true })) return;
      entry.series.splice(dg.series, 1);
      if (!entry.series.length) entry.series.push({ name: "Series 1", color: DG_SERIES_COLORS[0], points: [] });
      dg.series = Math.min(dg.series, entry.series.length - 1); dg.selected = -1;
      dgChanged(); renderDigitizer();
    }));
  side.append(srow);

  if (dg.mode === "points") {
    side.append(el("p", "dg-hint", "Click a data point to add it: it snaps to the nearest ink. Drag one to move it; select one and press Delete to remove it."));
  }
  if (dg.mode === "curve") {
    side.append(el("p", "dg-hint", "Click the curve to pick its colour, then sample it at evenly spaced x positions. This replaces the series' points."));
    const crow = el("div", "dg-curve");
    const sw = el("span", "dg-swatch");
    if (dg.pickColor) sw.style.background = `rgb(${dg.pickColor.join(",")})`;
    const n = el("input", "dg-value");
    n.type = "number"; n.min = "2"; n.max = "500"; n.value = String(dg.samples);
    n.setAttribute("aria-label", "How many samples");
    n.addEventListener("change", () => { dg.samples = Math.min(500, Math.max(2, Number(n.value) || 20)); });
    const go = btn("Sample", "Sample the curve of the picked colour", () => {
      const xs = entry.axes.x.filter(Boolean).map((m) => m.x).sort((a, b) => a - b);
      const [x0, x1] = xs.length === 2 ? xs : [0.02, 0.98];
      const pts = dgSampleCurve(dg.data, dg.pickColor, dg.samples, x0, x1);
      if (!pts.length) { $("#dg-status").textContent = "No pixels of that colour between the x ticks."; return; }
      sr.points = pts; dg.selected = -1;
      dgChanged(); renderDigitizer();
    });
    go.disabled = !dg.pickColor || !dg.data;
    crow.append(sw, el("span", null, dg.pickColor ? "picked" : "no colour yet"), n, el("span", null, "samples"), go);
    side.append(crow);
  }

  // The points, with their values: the list is also how to select or delete one.
  const ok = dgCalibrated(entry);
  const table = el("table", "dg-points");
  const head = el("tr");
  for (const t of ["#", "x", "y", ""]) head.append(el("th", null, t));
  table.append(head);
  sr.points.forEach((p, i) => {
    const v = dgPointValues(entry, p);
    const tr = el("tr", i === dg.selected ? "on" : null);
    tr.append(el("td", null, String(i + 1)), el("td", null, ok ? "≈" + dgFmt(v.x) : "—"),
      el("td", null, ok ? "≈" + dgFmt(v.y) : "—"));
    const td = el("td");
    const del = btn("×", `Delete point ${i + 1}`, (e) => { e.stopPropagation(); dg.selected = i; dgDeleteSelected(); }, "dg-del");
    del.setAttribute("aria-label", `Delete point ${i + 1}`);
    td.append(del);
    tr.append(td);
    tr.addEventListener("click", () => { dg.selected = i; renderDigitizer(); });
    table.append(tr);
  });
  const wrap = el("div", "dg-table");
  if (sr.points.length) wrap.append(table);
  else wrap.append(el("p", "dg-hint", "No points in this series yet."));
  side.append(wrap);

  // To the synthesis table, as "≈0.82": the charts show it as an estimate.
  const mrow = el("div", "dg-matrix");
  const mpick = el("select");
  mpick.setAttribute("aria-label", "Matrix column");
  for (const c of dg.columns) {
    const o = el("option", null, c.name);
    o.value = c.id;
    mpick.append(o);
  }
  if (dg.columns.length) mpick.value = dg.matrixCol && dg.columns.some((c) => c.id === dg.matrixCol) ? dg.matrixCol : dg.columns[0].id;
  mpick.addEventListener("change", () => { dg.matrixCol = mpick.value; });
  const put = btn("Put y in the table", "The selected point's y, as ≈value, in this paper's row of the synthesis table", async () => {
    const p = sr.points[dg.selected];
    if (!p || !mpick.value) return;
    const y = dgPointValues(entry, p).y;
    try {
      await putCell(state.paperId, mpick.value, "≈" + dgFmt(y));
      mxView.data = null; // reloaded when the table is next opened
      $("#dg-status").textContent = `≈${dgFmt(y)} put in “${(dg.columns.find((c) => c.id === mpick.value) || {}).name}”`;
    } catch (e) {
      $("#dg-status").textContent = "Couldn't put it in the table: " + e.message;
    }
  });
  put.disabled = !ok || dg.selected < 0 || !dg.columns.length;
  if (!dg.columns.length) put.title = "Add a column to the synthesis table first";
  mrow.append(mpick, put);
  side.append(mrow);

  const foot = el("div", "dg-foot");
  const csv = btn("CSV", "Every series' points, with the paper, figure and an estimate flag", () => {
    downloadBlob(new Blob([dgCsv(entry, state.paperId)], { type: "text/csv" }), figureFileName(dg.fig) + "-digitized.csv");
  });
  csv.disabled = !ok || !entry.series.some((s) => s.points.length);
  foot.append(csv, btn("Done", null, () => closeDigitizer()));
  side.append(foot);
  dgDraw();
}

$("#dg-close").addEventListener("click", () => closeDigitizer());
$("#dg").addEventListener("click", (e) => { if (e.target === $("#dg")) closeDigitizer(); });
$("#dg").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeDigitizer(); return; }
  const typing = e.target && (e.target.nodeName === "INPUT" || e.target.nodeName === "SELECT");
  if (!typing && (e.key === "Delete" || e.key === "Backspace") && dg.mode !== "axes") {
    e.preventDefault();
    dgDeleteSelected();
  }
  e.stopPropagation(); // the reader's shortcuts stay out of the dialog
});
$("#dg-canvas").addEventListener("pointerdown", dgPointerDown);
$("#dg-canvas").addEventListener("pointermove", dgPointerMove);
$("#dg-canvas").addEventListener("pointerup", dgPointerUp);
$("#dg-canvas").addEventListener("pointerleave", dgPointerUp);

// ---- Experiments and datasets (#158) -----------------------------------------------

// The Experiments space's own pages: a log of runs (one per study or run, with
// its question, settings, results and notes), side-by-side comparison, and the
// datasets they use, each linked to the papers, highlights and claims it builds
// on, and found again from those. Stored server-side as one JSON file each.

const EX_STATUS = { planned: "Planned", running: "Running", done: "Done", dropped: "Dropped" };
const EX_ROLES = { method: "Method from", tests: "Tests", baseline: "Baseline from", data: "Data from", related: "Related" };
const exView = { list: null, datasets: null, selected: new Set(), status: "all", item: null, kind: null,
  saveTimer: null, claims: null, error: "" };

async function loadExData(force = false) {
  if (exView.list && exView.datasets && !force) return;
  try {
    const [e, d] = await Promise.all([api("/api/experiments"), api("/api/datasets")]);
    exView.list = e.experiments || [];
    exView.datasets = d.datasets || [];
    exView.error = "";
  } catch (err) {
    exView.list = exView.list || [];
    exView.datasets = exView.datasets || [];
    exView.error = looksLikeOldServer(err) ? `The experiment log needs a newer server: ${STALE_SERVER}` : err.message;
  }
  $("#nav-experiments").textContent = exView.list.length ? String(exView.list.length) : "";
  $("#nav-datasets").textContent = exView.datasets.length ? String(exView.datasets.length) : "";
}

const exButton = (label, title, fn, cls) => {
  const b = el("button", cls || null, label);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", fn);
  return b;
};

// Delete an experiment or a dataset: two clicks, as a highlight's Delete (the
// first arms it, the second deletes; it disarms after 4 s). It goes to the
// trash, so the message offers Undo and the Trash page Restore.
function exDeleteButton(kind, items, label, onDone, cls = "ex-del-row") {
  const coll = kind === "experiment" ? "experiments" : "datasets";
  const b = el("button", "danger " + cls, label);
  b.type = "button";
  const name = () => {
    const list = items();
    return list.length === 1 ? `“${list[0].title || list[0].name}”` : plural(list.length, kind);
  };
  const idle = () => { b.classList.remove("confirm"); b.textContent = label; b.title = `Move ${name()} to the trash`; };
  idle();
  b.setAttribute("aria-label", typeof label === "string" && items().length === 1 ? `${label} ${items()[0].title || items()[0].name}` : label);
  let disarm = null;
  b.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const list = items();
    if (!list.length) return;
    if (!b.classList.contains("confirm")) {
      b.classList.add("confirm");
      b.textContent = list.length === 1 ? "Delete?" : `Delete ${plural(list.length, kind)}?`;
      b.title = "Click again to move it to the trash";
      disarm = setTimeout(idle, 4000);
      return;
    }
    clearTimeout(disarm);
    b.disabled = true;
    const done = [];
    for (const it of list) {
      try {
        const r = await api(`/api/${coll}/${encodeURIComponent(it.id)}`, { method: "DELETE" });
        done.push(r);
      } catch (e) {
        setStatus(`could not delete ${it.title || it.name}: ${e.message}`, "error");
      }
    }
    if (exView.item && done.some((r) => r.deleted === exView.item.id)) {
      clearTimeout(exView.saveTimer);
      exView.saveTimer = null;
      exView.item = null;
    }
    for (const r of done) exView.selected.delete(r.deleted);
    await onDone(done);
    if (done.length === 1) showUndo(`Moved “${done[0].title}” to the trash.`, done[0].entry);
    else if (done.length) setStatus(`Moved ${plural(done.length, kind)} to the trash. Restore them from Trash.`);
  });
  return b;
}

function exStatusBadge(status) {
  return el("span", `ex-status ex-${status}`, EX_STATUS[status] || status);
}

// --- the log ---

// The project's code folder (#264), above the log: a card asking for one while
// there is none (Not now hides it for this project), else one quiet line.
const EX_CODE_LATER = () => "monal-code-later:" + (projView.active || "");
async function exCodeCard() {
  const box = el("div", "ex-code");
  let c = null;
  try { c = await api(`/api/projects/${projUrlId(projView.active)}/code`); } catch (e) { return box; }
  if (c.code_dir) {
    // A card as plain as the one that asked for it: the folder every
    // experiment's own folder goes in should not be a footnote.
    box.classList.add("set");
    if (!c.exists) box.classList.add("missing");
    const ic = el("span", "ex-code-icon");
    ic.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    const fp = document.createElementNS(SVG_NS, "path");
    fp.setAttribute("d", "M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z");
    svg.append(fp);
    ic.append(svg);
    const txt = el("div", "ex-code-text");
    const head = el("div", "ex-code-head");
    head.append(el("strong", "ex-code-label", "Code folder"));
    if (!c.exists) head.append(el("span", "ex-code-warn", "Not there any more"));
    else if (c.git) head.append(el("span", "ex-code-git", "Git repo"));
    txt.append(head, el("code", "ex-code-path", c.path),
      el("p", "ex-code-sub", c.exists ? "New experiments get their folder in experiments/ here." : "Pick it again, or another folder."));
    box.append(ic, txt);
    const ch = el("button", c.exists ? null : "primary", "Change…");
    ch.type = "button";
    ch.addEventListener("click", () => openCodeFolder(projView.active, () => renderExperimentsView()));
    box.append(ch);
    return box;
  }
  let later = false;
  try { later = localStorage.getItem(EX_CODE_LATER()) === "1"; } catch (e) { /* not kept */ }
  if (later) {
    const set = el("button", "linkish", "Set a code folder for experiments…");
    set.type = "button";
    set.addEventListener("click", () => openCodeFolder(projView.active, () => renderExperimentsView()));
    box.append(set);
    return box;
  }
  box.classList.add("ask");
  const txt = el("div", "ex-code-text");
  txt.append(el("strong", null, "Where does this project's code live?"),
    el("p", null, "One folder (a Git repo) for all its experiments. Each experiment gets a folder in it for its notes and outputs, and opens in VS Code."));
  const go = el("button", "primary", "Set a code folder…");
  go.type = "button";
  go.addEventListener("click", () => openCodeFolder(projView.active, () => renderExperimentsView()));
  const no = el("button", null, "Not now");
  no.type = "button";
  no.addEventListener("click", () => { try { localStorage.setItem(EX_CODE_LATER(), "1"); } catch (e) { /* not kept */ } renderExperimentsView(); });
  const acts = el("div", "ex-code-acts");
  acts.append(go, no);
  box.append(txt, acts);
  return box;
}

async function renderExperimentsView() {
  const r = parseRoute();
  // An experiment's page has its own header (its name); the log's is for the log.
  $("#view-experiments").classList.toggle("is-record", !!r.id && r.id !== "compare");
  await loadExData(true);
  const body = $("#ex-body");
  body.innerHTML = "";
  $("#ex-count").textContent = exView.list.length ? plural(exView.list.length, "experiment") : "";
  if (exView.error) { body.append(el("p", "muted", exView.error)); return; }
  if (r.id === "compare") return renderExCompare(body, (r.params.get("ids") || "").split(",").filter(Boolean));
  if (r.id === "new") return renderExRecord(body, null, true);
  if (r.id) return renderExEditor(body, "experiment", r.id);
  Object.assign(exRec, { item: null, draft: null, editing: false, isNew: false });

  body.append(await exCodeCard());
  const bar = el("div", "ex-bar");
  bar.append(exButton("New experiment", "Plan a run or study: nothing is made until you create it", () => {
    location.hash = "#/experiments/new";
  }, "primary"));
  const imp = el("label", "fbtn ex-import");
  imp.title = "A run a script wrote: JSON ({\"settings\": {...}, \"results\": {...}}) or CSV (key,value)";
  const file = el("input");
  file.type = "file";
  file.accept = ".json,.csv,application/json,text/csv";
  file.addEventListener("change", async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    try {
      const e = await api("/api/experiments/import", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: f.name, text: await f.text() }) });
      setStatus(`Logged “${e.title}” from ${f.name}.`);
      location.hash = "#/experiments/" + encodeURIComponent(e.id);
    } catch (err) {
      setStatus("Couldn't import " + f.name + ": " + err.message, "error");
    }
    file.value = "";
  });
  imp.append("Import a run…", file);
  bar.append(imp);
  const filter = el("select", "ex-filter");
  filter.setAttribute("aria-label", "Show experiments");
  for (const [v, t] of [["all", "All statuses"], ...Object.entries(EX_STATUS)]) {
    const o = el("option", null, t);
    o.value = v;
    filter.append(o);
  }
  filter.value = exView.status;
  filter.addEventListener("change", () => { exView.status = filter.value; renderExperimentsView(); });
  bar.append(filter);
  const ids = () => [...exView.selected].filter((id) => exView.list.some((e) => e.id === id));
  const cmp = exButton("Compare", "Settings and results of the ticked experiments side by side", () => {
    location.hash = "#/experiments/compare?ids=" + ids().map(encodeURIComponent).join(",");
  });
  cmp.disabled = ids().length < 2;
  cmp.textContent = ids().length ? `Compare ${ids().length}` : "Compare";
  bar.append(cmp);
  const ticked = () => ids().map((id) => exView.list.find((e) => e.id === id)).filter(Boolean);
  const delSel = exDeleteButton("experiment", ticked, "Delete ticked", () => renderExperimentsView(), "ex-del-sel");
  delSel.disabled = !ids().length;
  bar.append(delSel);
  body.append(bar);

  const shown = exView.list.filter((e) => exView.status === "all" || e.status === exView.status);
  if (!exView.list.length) {
    body.append(el("p", "ex-empty muted", "No experiments yet. Log one with New experiment, or import a run a script wrote "
      + "(a JSON object with settings and results, or a key,value CSV)."));
    return;
  }
  const table = el("table", "ex-table");
  const head = el("tr");
  for (const t of ["", "Experiment", "Date", "Status", "Question", "Datasets", "Sources", ""]) head.append(el("th", null, t));
  table.append(el("thead"));
  table.firstChild.append(head);
  const tb = el("tbody");
  const dsName = new Map(exView.datasets.map((d) => [d.id, d.name]));
  for (const e of shown) {
    const tr = el("tr");
    const tick = el("input");
    tick.type = "checkbox";
    tick.checked = exView.selected.has(e.id);
    tick.setAttribute("aria-label", `Select ${e.title}`);
    tick.addEventListener("change", () => {
      if (tick.checked) exView.selected.add(e.id); else exView.selected.delete(e.id);
      const n = ids().length;
      cmp.disabled = n < 2;
      cmp.textContent = n ? `Compare ${n}` : "Compare";
      delSel.disabled = !n;
    });
    const td0 = el("td");
    td0.append(tick);
    const a = el("a", "ex-title", e.title);
    a.setAttribute("href", "#/experiments/" + encodeURIComponent(e.id));
    const td1 = el("td");
    td1.append(a);
    const td3 = el("td");
    td3.append(exStatusBadge(e.status));
    tr.append(td0, td1, el("td", "ex-date", e.date || "—"), td3, el("td", "ex-q", e.question || ""),
      el("td", null, e.datasets.map((d) => dsName.get(d) || d).join(", ")),
      el("td", "ex-n", String(e.links.length || "")));
    const tdDel = el("td", "ex-row-acts");
    // Its code, straight from the list; a row without a folder says how to get one.
    if (e.folder) {
      const vs = exButton("Open in VS Code", `Its folder, ${e.folder}, in VS Code`, () => exOpenVSCode(e), "ex-vs");
      tdDel.append(vs);
    } else {
      const no = el("a", "ex-nofolder", "No folder");
      no.setAttribute("href", "#/experiments/" + encodeURIComponent(e.id));
      no.title = "Give it a folder from its page (Edit)";
      tdDel.append(no);
    }
    tdDel.append(exDeleteButton("experiment", () => [e], "Delete", () => renderExperimentsView()));
    tr.append(tdDel);
    tb.append(tr);
  }
  table.append(tb);
  const wrap = el("div", "ex-wrap");
  wrap.append(table);
  body.append(wrap);
}

// --- comparing runs ---

function renderExCompare(body, ids) {
  const items = ids.map((id) => exView.list.find((e) => e.id === id)).filter(Boolean);
  const back = el("a", "ex-back", "← All experiments");
  back.setAttribute("href", "#/experiments");
  body.append(back);
  if (items.length < 2) { body.append(el("p", "muted", "Tick two or more experiments in the log to compare them.")); return; }
  const dsName = new Map(exView.datasets.map((d) => [d.id, d.name]));
  const rows = [];
  const row = (label, vals, section = false) => rows.push({ label, vals, section });
  row("Status", items.map((e) => EX_STATUS[e.status]));
  row("Date", items.map((e) => e.date || ""));
  row("Question", items.map((e) => e.question || ""));
  row("Datasets", items.map((e) => e.datasets.map((d) => dsName.get(d) || d).join(", ")));
  row("Outputs folder", items.map((e) => e.outputs || ""));
  for (const [name, key] of [["Settings", "settings"], ["Results", "results"]]) {
    const keys = [...new Set(items.flatMap((e) => e[key].map(([k]) => k)))];
    if (!keys.length) continue;
    row(name, [], true);
    for (const k of keys) row(k, items.map((e) => { const p = e[key].find(([kk]) => kk === k); return p ? p[1] : null; }));
  }
  const table = el("table", "ex-table ex-compare");
  const head = el("tr");
  head.append(el("th", null, ""));
  for (const e of items) {
    const th = el("th");
    const a = el("a", null, e.title);
    a.setAttribute("href", "#/experiments/" + encodeURIComponent(e.id));
    th.append(a);
    head.append(th);
  }
  const thead = el("thead");
  thead.append(head);
  table.append(thead);
  const tb = el("tbody");
  let differ = 0;
  for (const r of rows) {
    const tr = el("tr", r.section ? "ex-section" : null);
    tr.append(el("th", null, r.label));
    if (r.section) {
      const td = el("td");
      td.colSpan = items.length;
      tr.append(td);
    } else {
      const shownVals = r.vals.map((v) => (v == null ? "" : String(v)));
      const diff = new Set(shownVals).size > 1;
      if (diff) { tr.className = "ex-diff"; differ++; }
      r.vals.forEach((v) => tr.append(el("td", v == null ? "ex-none" : null, v == null ? "—" : String(v))));
    }
    tb.append(tr);
  }
  table.append(tb);
  const wrap = el("div", "ex-wrap");
  wrap.append(table);
  body.append(el("p", "muted ex-legend", differ ? `${plural(differ, "row")} differ, marked. — means not recorded for that run.`
    : "Every row is the same in these runs."), wrap);
  const exp = el("div", "ex-bar");
  const withOut = items.filter((e) => (e.outputs || "").trim());
  const plots = exButton("Compare their plots", "Each run's plots side by side in Visualization, matched by file name", () => {
    openOutputs(withOut.map((e) => e.id).slice(0, 9), true);
  });
  if (withOut.length < 2) {
    plots.disabled = true;
    plots.title = "Set an outputs folder on at least two of these runs to compare their plots";
  }
  exp.append(plots);
  for (const [fmt, label] of [["csv", "Export these as CSV"], ["md", "Export these as Markdown"]]) {
    exp.append(exButton(label, null, () => {
      window.location.setAttribute("href", `/api/experiments/export?format=${fmt}&ids=${items.map((e) => encodeURIComponent(e.id)).join(",")}`);
    }));
  }
  body.append(exp);
}

// --- an experiment's outputs folder (#74) ---

// Where the run writes its plots: typed as a path, checked on the server (the
// browser can't read a folder by its path), and opened in Visualization.
// The experiment's own folder in the project's code folder (#265): where it is,
// and Open in VS Code (the repo, with the terminal in this folder). Made by
// the server when the title is real; older experiments get Create its folder.
const vscodeUrl = (p) => {
  let q = String(p || "").replace(/\\/g, "/");
  if (!q.startsWith("/")) q = "/" + q;
  return "vscode://file" + encodeURI(q);
};

// ---- The editor's action bar: what is saved, and what to do next ------------
// The record saves itself as you type; the bar says so (and when), and holds the
// next step. A new experiment is a draft until it has a title of its own:
// Create experiment names it (and makes its folder). After that: Open in VS
// Code (or Create its folder), and Done back to the log. Ctrl/Cmd+S saves now.
const EX_DEFAULT_TITLES = new Set(["", "new experiment", "untitled", "untitled experiment"]);
const exTitleIsDefault = (t) => EX_DEFAULT_TITLES.has(String(t || "").toLowerCase().split(/\s+/).filter(Boolean).join(" "));
const exSlug = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");

function exSaveState(kind, msg = "") {
  const s_ = exView.saveEl;
  if (!s_) return;
  s_.textContent = "";
  s_.dataset.state = kind;
  if (kind === "saving") s_.textContent = "Saving…";
  else if (kind === "saved") {
    const t = new Date();
    s_.textContent = `Saved ${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
    s_.title = "Changes save as you type";
  } else if (kind === "error") {
    s_.append(`Not saved: ${msg} `);
    const again = el("button", "linkish", "Try again");
    again.type = "button";
    again.addEventListener("click", () => exSaveNow());
    s_.append(again);
  } else s_.textContent = "Saves as you type";
}

async function exDeleteRecord(item) {
  if (!await appConfirm({ title: `Delete “${item.title || item.id}”?`,
    message: "It goes to the trash, where Restore brings it back. Its folder on disk stays as it is.",
    ok: "Delete experiment", danger: true })) return;
  clearTimeout(exView.saveTimer);
  exView.saveTimer = null;
  try {
    const r = await api(`/api/experiments/${encodeURIComponent(item.id)}`, { method: "DELETE" });
    exView.item = null;
    location.hash = "#/experiments";
    showUndo(`Moved “${r.title || item.title}” to the trash.`, r.entry);
  } catch (e) { setStatus(`Couldn't delete it: ${e.message}`, "error"); }
}

// What the server made for it (its folder, and outputs when none was set).
function exTakeFolder(item, out) {
  if (!out || exView.item !== item) return;
  let changed = false;
  if (out.folder && out.folder !== item.folder) { item.folder = out.folder; changed = true; }
  if (out.outputs && out.outputs !== item.outputs) {
    item.outputs = out.outputs;
    const inp = document.querySelector(".ex-form input[data-key=outputs]");
    if (inp) inp.value = out.outputs;
    changed = true;
  }
  if (out.id && out.id !== item.id) {
    item.id = out.id;
    if (typeof history !== "undefined" && history.replaceState) history.replaceState(null, "", `#/experiments/${encodeURIComponent(out.id)}`);
  }
  if (changed && exView.folderBox) exView.folderBox.redraw();
  if (changed && exView.actBar) exView.actBar.redraw();
}

function exOutputsField(item) {
  const input = exInput(item, "outputs", { placeholder: "e.g. runs/lr-0.01/plots, or a full path" });
  const state_ = el("span", "ex-out-state muted", "");
  state_.setAttribute("aria-live", "polite");
  const open = exButton("Open in Visualization", "Look at, compare and annotate this run's plots", async () => {
    if (exView.saveTimer) await exSaveNow();
    openOutputs([item.id], false);
  });
  let timer = null;
  const check = async () => {
    if (exView.saveTimer) await exSaveNow();
    if (exView.item && exView.item !== item) return; // another page since (an experiment's read page has none)
    if (!(item.outputs || "").trim()) {
      state_.textContent = "";
      open.disabled = true;
      return;
    }
    try {
      const d = await api(`/api/experiments/${encodeURIComponent(item.id)}/outputs`);
      if (exView.item && exView.item !== item) return;
      open.disabled = !d.exists;
      state_.textContent = !d.exists ? `No folder at ${d.path}`
        : d.files.length ? `${plural(d.files.length, "file")}${d.truncated ? " (the first ones)" : ""}: plots, images, videos`
          : "Empty for now: plots appear in Visualization as the run writes them";
    } catch (e) {
      state_.textContent = "Couldn't check the folder: " + e.message;
    }
  };
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(check, 900); });
  check();
  const row = el("div", "ex-out-row");
  row.append(open, state_);
  return [exField("Outputs folder", input,
    "Where this run writes its plots, images or videos: relative to the project folder, or a full path."), row];
}

// --- one experiment or dataset, edited in place ---

function exSaveSoon() {
  // An experiment is saved with Save, not as you type: a change only counts.
  if (exView.kind === "experiment") { exRecChanged(); return; }
  exSaveState("saving");
  clearTimeout(exView.saveTimer);
  exView.saveTimer = setTimeout(exSaveNow, 600);
}

// One save at a time, in order: a save that renames the item (its first real
// title) must land before the next one, which is sent under the new id.
function exSaveNow() {
  clearTimeout(exView.saveTimer);
  exView.saveTimer = null;
  const run = () => exSaveOnce();
  exView.saving = (exView.saving || Promise.resolve()).then(run, run);
  return exView.saving;
}
async function exSaveOnce() {
  const item = exView.item, kind = exView.kind;
  if (!item) return;
  const coll = kind === "experiment" ? "experiments" : "datasets";
  try {
    // While its title is being typed, a new item keeps its first id: the title
    // names it (and its folder) once it is done, not after its first letters.
    const act = document.activeElement;
    const typing = !!(act && act.classList && act.classList.contains("ex-title-input"));
    const out = await api(`/api/${coll}/${encodeURIComponent(item.id)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(typing ? { ...item, _typing: true } : item) });
    item.updated_at = out.updated_at;
    if (out.id && out.id !== item.id) {
      // Named for its first real title (new-experiment -> resnet-18): the
      // address follows, without reloading the page being typed in.
      item.id = out.id;
      if (exView.item === item && typeof history !== "undefined" && history.replaceState) history.replaceState(null, "", `#/${coll}/${encodeURIComponent(out.id)}`);
    }
    if (kind === "experiment") exTakeFolder(item, out);
    if (exView.item === item) exSaveState("saved");
    if (exView.actBar && exView.item === item) exView.actBar.redraw();
  } catch (e) {
    exSaveState("error", e.message);
  }
}

function exField(label, input, hint) {
  const wrap = el("label", "ex-field");
  wrap.append(el("span", "ex-label", label), input);
  if (hint) wrap.append(el("span", "ex-hint muted", hint));
  return wrap;
}

function exInput(item, key, { type = "text", multiline = false, placeholder = "" } = {}) {
  const input = el(multiline ? "textarea" : "input", multiline ? "ex-textarea" : "ex-input");
  if (!multiline) input.type = type;
  input.value = item[key] || "";
  input.dataset.key = key;
  if (placeholder) input.placeholder = placeholder;
  input.addEventListener("input", () => { item[key] = input.value; exSaveSoon(); });
  return input;
}

// Key–value pairs (settings, results): rows of two inputs, add and remove.
function exPairs(item, key, label, hint) {
  const box = el("fieldset", "ex-pairs");
  box.append(el("legend", null, label));
  if (hint) box.append(el("p", "ex-hint muted", hint));
  const list = el("div", "ex-pair-list");
  const draw = () => {
    list.innerHTML = "";
    item[key].forEach((pair, i) => {
      const row = el("div", "ex-pair");
      const k = el("input", "ex-input ex-key");
      k.value = pair[0];
      k.placeholder = "name";
      k.setAttribute("aria-label", `${label} ${i + 1}: name`);
      const v = el("input", "ex-input ex-val");
      v.value = pair[1];
      v.placeholder = "value";
      v.setAttribute("aria-label", `${label} ${i + 1}: value`);
      k.addEventListener("input", () => { pair[0] = k.value; exSaveSoon(); });
      v.addEventListener("input", () => { pair[1] = v.value; exSaveSoon(); });
      const del = exButton("×", `Remove ${pair[0] || "this row"}`, () => { item[key].splice(i, 1); exSaveSoon(); draw(); }, "ex-del");
      del.setAttribute("aria-label", `Remove ${label.toLowerCase()} ${i + 1}`);
      row.append(k, v, del);
      list.append(row);
    });
  };
  draw();
  box.append(list, exButton("+ Add", `Add a ${label.toLowerCase().replace(/s$/, "")}`, () => {
    item[key].push(["", ""]);
    draw();
    const keys = list.querySelectorAll(".ex-key");
    if (keys.length) keys[keys.length - 1].focus();
  }, "ex-add"));
  return box;
}

// Links to the literature: a paper, one of its highlights, or a claim, with
// what it is to this experiment (method from, tests, baseline, data, related).
function exLinks(item) {
  const box = el("fieldset", "ex-links");
  // Optional: many runs build on no paper at all. Empty, it is one line and a
  // button; the pickers open when asked for.
  const legend = el("legend", null, "Builds on ");
  legend.append(el("span", "ex-optional", "optional"));
  box.append(legend);
  const list = el("ul", "ex-link-list");
  const resolved = new Map((item.resolved || []).map((r) => [`${r.kind}|${r.paper_id}|${r.highlight_id}|${r.claim_id}`, r]));
  const key = (l) => `${l.kind}|${l.paper_id}|${l.highlight_id}|${l.claim_id}`;
  const draw = () => {
    list.innerHTML = "";
    if (!item.links.length) list.append(el("li", "muted ex-none", "Nothing linked. If it builds on or tests a paper, a highlight or a claim, link it here."));
    item.links.forEach((l, i) => {
      const r = resolved.get(key(l)) || {};
      const li = el("li", "ex-link" + (r.missing ? " missing" : ""));
      const role = el("select", "ex-role");
      role.setAttribute("aria-label", "What it is to this experiment");
      for (const [v, t] of Object.entries(EX_ROLES)) {
        const o = el("option", null, t);
        o.value = v;
        role.append(o);
      }
      role.value = l.role;
      role.addEventListener("change", () => { l.role = role.value; exSaveSoon(); });
      let what;
      if (l.kind === "claim") {
        what = el("a", "ex-link-what", `Claim: ${r.detail || l.claim_id}`);
        what.setAttribute("href", "#/claims?c=" + encodeURIComponent(l.claim_id));
      } else {
        const p = lib.byId.get(l.paper_id);
        const label = r.label || (p ? byline(p) : l.paper_id);
        what = el("a", "ex-link-what", l.kind === "highlight" ? `“${clShort(r.detail || "", 90)}” — ${label}` : `${label}, ${r.detail || (p && p.title) || ""}`);
        what.setAttribute("href", "#/paper/" + encodeURIComponent(l.paper_id) + (l.highlight_id ? "?hl=" + encodeURIComponent(l.highlight_id) : ""));
      }
      if (r.missing) what.append(" (missing)");
      const del = exButton("×", "Unlink", () => { item.links.splice(i, 1); exSaveSoon(); draw(); }, "ex-del");
      del.setAttribute("aria-label", "Unlink");
      li.append(role, what, del);
      list.append(li);
    });
  };
  draw();
  box.append(list);

  // Adding: pick the kind, then the paper (and highlight) or the claim.
  const add = el("div", "ex-link-add");
  const kindSel = el("select", "ex-kind-pick");
  kindSel.setAttribute("aria-label", "What to link");
  // Nothing chosen to begin with: first what kind of thing, then which one.
  const k0 = el("option", null, "Choose what to link…");
  k0.value = "";
  kindSel.append(k0);
  for (const [v, t] of [["paper", "A paper"], ["highlight", "A highlight in a paper"], ["claim", "A claim"]]) {
    const o = el("option", null, t);
    o.value = v;
    kindSel.append(o);
  }
  kindSel.value = "";
  const paperSel = el("select", "ex-paper-pick");
  paperSel.setAttribute("aria-label", "Paper");
  const papers = [...lib.papers].sort((a, b) => (a.title || a.paper_id).localeCompare(b.title || b.paper_id));
  // Nothing picked to begin with: a paper is chosen, not assumed.
  const none = (label) => { const o = el("option", null, label); o.value = ""; return o; };
  paperSel.append(none("Choose a paper…"));
  for (const p of papers) {
    const o = el("option", null, `${byline(p)} — ${clShort(p.title || p.paper_id, 60)}`);
    o.value = p.paper_id;
    paperSel.append(o);
  }
  paperSel.value = "";
  const hlSel = el("select", "ex-hl-pick");
  hlSel.setAttribute("aria-label", "Highlight");
  const claimSel = el("select", "ex-claim-pick");
  claimSel.setAttribute("aria-label", "Claim");
  const fillHighlights = async () => {
    hlSel.innerHTML = "";
    if (kindSel.value !== "highlight" || !paperSel.value) return;
    try {
      const p = await api(`/api/papers/${encodeURIComponent(paperSel.value)}`);
      hlSel.append(none("Choose a highlight…"));
      for (const h of (p.highlights || []).filter((x) => x.kind !== "ink" && (x.text || x.note))) {
        const o = el("option", null, `p. ${h.page || "?"}: ${clShort(h.text || h.note, 70)}`);
        o.value = h.id;
        hlSel.append(o);
      }
      hlSel.value = "";
    } catch (e) { /* none to pick */ }
  };
  const fillClaims = async () => {
    if (exView.claims == null) {
      try { exView.claims = (await api("/api/claims")).claims || []; } catch (e) { exView.claims = []; }
    }
    claimSel.innerHTML = "";
    claimSel.append(none("Choose a claim…"));
    for (const c of exView.claims) {
      const o = el("option", null, clShort(c.text || "(untitled claim)", 80));
      o.value = c.id;
      claimSel.append(o);
    }
    claimSel.value = "";
  };
  const sync = () => {
    paperSel.hidden = !kindSel.value || kindSel.value === "claim";
    hlSel.hidden = kindSel.value !== "highlight";
    claimSel.hidden = kindSel.value !== "claim";
    go.disabled = !kindSel.value;
    if (kindSel.value === "highlight") fillHighlights();
    if (kindSel.value === "claim") fillClaims();
  };
  kindSel.addEventListener("change", sync);
  paperSel.addEventListener("change", fillHighlights);
  const go = exButton("Link", "Link it to this " + (exView.kind === "experiment" ? "experiment" : "dataset"), () => {
    const kind = kindSel.value;
    if (!kind) { setStatus("Choose what to link first."); return; }
    const link = { kind, paper_id: "", highlight_id: "", claim_id: "", role: kind === "claim" ? "tests" : "related", note: "" };
    if (kind === "claim") { if (!claimSel.value) { setStatus("Choose a claim first."); return; } link.claim_id = claimSel.value; }
    else {
      if (!paperSel.value) { setStatus("Choose a paper first."); return; }
      link.paper_id = paperSel.value;
      if (kind === "highlight") { if (!hlSel.value) { setStatus("Choose a highlight first."); return; } link.highlight_id = hlSel.value; }
      else link.role = exView.kind === "dataset" ? "data" : "method";
    }
    if (item.links.some((l) => key(l) === key(link))) { setStatus("Already linked."); return; }
    item.links.push(link);
    const p = lib.byId.get(link.paper_id);
    const hlText = kind === "highlight" && hlSel.options ? [...hlSel.options].find((o) => o.value === hlSel.value) : null;
    resolved.set(key(link), { label: p ? byline(p) : "", detail: kind === "claim"
      ? ((exView.claims || []).find((c) => c.id === link.claim_id) || {}).text || ""
      : kind === "highlight" ? (hlText ? hlText.textContent.replace(/^p\. \S+: /, "") : "") : (p ? p.title : "") });
    exSaveSoon();
    draw();
  });
  const acts = el("div", "ex-link-acts");
  acts.append(go);
  add.append(kindSel, paperSel, hlSel, claimSel, acts);
  box.append(add);
  if (!item.links.length) {
    add.hidden = true;
    const open = exButton("Link a paper, highlight or claim…", null, () => {
      open.hidden = true;
      add.hidden = false;
      kindSel.focus();
    }, "ex-add ex-link-open");
    const close = exButton("Cancel", "Close, linking nothing", () => {
      add.hidden = true;
      open.hidden = false;
      kindSel.value = "";
      sync();
    }, "linkish");
    acts.append(close);
    box.append(open);
  }
  sync();
  return box;
}

// ---- An experiment, as a page of a lab notebook ---------------------------------
// The thinking on the page (question, settings, datasets, results, notes), the
// files and links in the margin; a header with its name, its status as a
// reading circle, what is saved, and one next step (the rest behind ⋯).

function exrSection(title, hint, ...content) {
  const sec = el("section", "exr-sec");
  const h = el("h2", "exr-h", title);
  sec.append(h);
  if (hint) sec.append(el("p", "exr-hint", hint));
  sec.append(...content);
  return sec;
}

// A text box that grows with what is in it.
function exrArea(item, key, placeholder, label) {
  const ta = exInput(item, key, { multiline: true, placeholder });
  ta.classList.add("exr-area");
  ta.rows = 2;
  ta.setAttribute("aria-label", label);
  const fit = () => { ta.style.height = "auto"; ta.style.height = Math.max(ta.scrollHeight || 0, 44) + "px"; };
  ta.addEventListener("input", fit);
  setTimeout(fit, 0);
  return ta;
}

// Name and value rows you type into; the empty last row adds one, Backspace on
// an empty row takes it away, Enter goes to the next row.
function exrTable(item, key, label, { numeric = false } = {}) {
  const tbl = el("div", "exr-kv" + (numeric ? " numeric" : ""));
  tbl.setAttribute("role", "table");
  tbl.setAttribute("aria-label", label);
  const draw = (focus = null) => {
    tbl.textContent = "";
    const rows = [...item[key], null]; // null: the row that adds one
    rows.forEach((pair, i) => {
      const row = el("div", "exr-kv-row" + (pair ? "" : " ghost"));
      row.setAttribute("role", "row");
      const k = el("input", "exr-k");
      const v = el("input", "exr-v");
      k.value = pair ? pair[0] : "";
      v.value = pair ? pair[1] : "";
      k.placeholder = pair ? "name" : (i ? "Add a row" : numeric ? "e.g. F1" : "e.g. learning rate");
      v.placeholder = pair ? "value" : (numeric ? "e.g. 0.91" : "e.g. 0.01");
      k.setAttribute("aria-label", `${label}, row ${i + 1}: name`);
      v.setAttribute("aria-label", `${label}, row ${i + 1}: value`);
      k.spellcheck = false;
      v.spellcheck = false;
      const typed = (which) => {
        if (pair) { pair[which] = which ? v.value : k.value; exSaveSoon(); return; }
        // The empty row, typed into: it becomes a row, and a new empty one follows.
        const made = [k.value, v.value];
        item[key].push(made);
        exSaveSoon();
        draw([item[key].length - 1, which]);
      };
      k.addEventListener("input", () => typed(0));
      v.addEventListener("input", () => typed(1));
      const keys = (e, which) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const next = tbl.querySelectorAll(".exr-kv-row")[i + (which ? 1 : 0)];
          const inp = next && next.querySelectorAll("input")[which ? 0 : 1];
          if (inp) inp.focus();
        } else if (e.key === "Backspace" && pair && !k.value && !v.value) {
          e.preventDefault();
          item[key].splice(i, 1);
          exSaveSoon();
          draw([Math.max(0, i - 1), 1]);
        }
      };
      k.addEventListener("keydown", (e) => keys(e, 0));
      v.addEventListener("keydown", (e) => keys(e, 1));
      row.append(k, v);
      if (pair) {
        const del = exButton("×", `Remove ${pair[0] || "this row"}`, () => { item[key].splice(i, 1); exSaveSoon(); draw(); }, "exr-kv-del");
        del.setAttribute("aria-label", `Remove ${label.toLowerCase()} row ${i + 1}`);
        row.append(del);
      } else row.append(el("span", "exr-kv-del-space"));
      tbl.append(row);
    });
    if (focus) {
      const r = tbl.querySelectorAll(".exr-kv-row")[focus[0]];
      const inp = r && r.querySelectorAll("input")[focus[1]];
      if (inp) {
        inp.focus();
        if (inp.setSelectionRange) inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    }
  };
  draw();
  return tbl;
}

// The datasets it uses, as chips; the others to add from a list.
function exrDatasets(item) {
  const box = el("div", "exr-chips");
  const draw = () => {
    box.textContent = "";
    for (const id of item.datasets) {
      const d = exView.datasets.find((x) => x.id === id);
      const chip = el("span", "exr-chip");
      const a = el("a", null, d ? d.name : id);
      a.setAttribute("href", "#/datasets/" + encodeURIComponent(id));
      const x = exButton("×", `Not used by this experiment`, () => {
        item.datasets = item.datasets.filter((z) => z !== id);
        exSaveSoon();
        draw();
      }, "exr-chip-x");
      x.setAttribute("aria-label", `Remove ${d ? d.name : id}`);
      chip.append(a, x);
      box.append(chip);
    }
    const rest = exView.datasets.filter((d) => !item.datasets.includes(d.id));
    if (rest.length) {
      const sel = el("select", "exr-add-ds");
      sel.setAttribute("aria-label", "Add a dataset it uses");
      const o0 = el("option", null, item.datasets.length ? "+ Add" : "+ Add a dataset");
      o0.value = "";
      sel.append(o0);
      for (const d of rest) { const o = el("option", null, d.name); o.value = d.id; sel.append(o); }
      sel.addEventListener("change", () => {
        if (!sel.value) return;
        item.datasets = [...new Set([...item.datasets, sel.value])];
        exSaveSoon();
        draw();
      });
      box.append(sel);
    } else if (!exView.datasets.length) {
      const a = el("a", "exr-hint", "Register a dataset");
      a.setAttribute("href", "#/datasets");
      box.append(el("span", "exr-hint", "None registered yet. "), a);
    }
  };
  draw();
  return box;
}

function exrStatus(item) {
  const grp = el("div", "exr-status");
  grp.setAttribute("role", "radiogroup");
  grp.setAttribute("aria-label", "Status");
  const btns = [];
  const pick = (v, focus) => {
    item.status = v;
    for (const b of btns) {
      const on = b.dataset.value === v;
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    }
    exSaveSoon();
  };
  for (const [v, t] of Object.entries(EX_STATUS)) {
    const b = el("button", "exr-st exr-st-" + v);
    b.type = "button";
    b.dataset.value = v;
    b.setAttribute("role", "radio");
    const mark = el("span", "exr-st-mark");
    mark.setAttribute("aria-hidden", "true");
    b.append(mark, el("span", null, t));
    b.addEventListener("click", () => pick(v, false));
    b.addEventListener("keydown", (e) => {
      const keys = Object.keys(EX_STATUS);
      const at = keys.indexOf(v);
      if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); pick(keys[(at + 1) % keys.length], true); }
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); pick(keys[(at + keys.length - 1) % keys.length], true); }
    });
    btns.push(b);
    grp.append(b);
  }
  for (const b of btns) { const on = b.dataset.value === item.status; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; }
  return grp;
}

// ---- An experiment: read, then Edit (no autosave) ---------------------------------
// Read: the record as a document (question; Settings; Log: results and notes),
// with its files in the margin, a tree of its folder among them. Edit: the same
// as a form on a copy, with a bar saying what is unsaved and Save / Cancel;
// nothing is written until Save. A new experiment is such a copy from the
// start: Create experiment makes it (and its folder).
const exRec = { item: null, draft: null, editing: false, isNew: false, hash: "", folder: null, body: null };
const EX_FIELDS = ["title", "status", "date", "question", "settings", "results", "datasets", "notes", "outputs", "links", "table"];
const exClone = (x) => JSON.parse(JSON.stringify(x));
function exBlank() {
  return { id: "", title: "", date: new Date().toISOString().slice(0, 10), status: "planned", question: "",
    settings: [], results: [], table: null, notes: "", outputs: "", folder: "", datasets: [], links: [], resolved: [] };
}
function exRecChangeCount() {
  if (!exRec.editing || !exRec.draft) return 0;
  const a = exRec.item || exBlank();
  let n = EX_FIELDS.filter((k) => JSON.stringify(exRec.draft[k] ?? null) !== JSON.stringify(a[k] ?? null)).length;
  if (exRec.folder && exRec.folder.mode !== "keep" && exRec.folder.mode !== "none") n += 1;
  return n;
}
function exRecChanged() {
  const n = exRecChangeCount();
  const st = document.querySelector(".exr-editbar-state");
  if (st) {
    st.textContent = "";
    const what = exRec.isNew ? "New experiment" : `Editing “${(exRec.item && exRec.item.title) || ""}”`;
    st.append(n ? el("span", "exr-dirty") : "", `${what} · ${n ? plural(n, "unsaved change") : "no changes yet"}`);
  }
  const save = document.querySelector(".exr-save");
  if (save) save.disabled = exRec.isNew ? exTitleIsDefault(exRec.draft.title) : !n;
  if (save && exRec.isNew && save.disabled) save.title = "Give it a title first";
}
const exFmtDate = (d) => {
  const t = Date.parse(d || "");
  return t ? new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
};

function exrStatusLabel(status) {
  const s_ = el("span", "exr-stl exr-st-" + status);
  const m = el("span", "exr-st-mark");
  m.setAttribute("aria-hidden", "true");
  s_.append(m, EX_STATUS[status] || status);
  return s_;
}

// A name and value table, read.
function exrReadTable(pairs, { numeric = false, empty = "None yet." } = {}) {
  if (!pairs.length) return el("p", "exr-empty", empty);
  const t = el("div", "exr-kv read" + (numeric ? " numeric" : ""));
  for (const [k, v] of pairs) {
    const row = el("div", "exr-kv-row");
    row.append(el("span", "exr-k", k), el("span", "exr-v", v));
    t.append(row);
  }
  return t;
}

// The experiment's folder, as a tree (two levels, folders first).
function exrTree(item) {
  const box = el("div", "exr-tree");
  if (!item.id || !item.folder) return box;
  api(`/api/experiments/${encodeURIComponent(item.id)}/tree`).then((t) => {
    if (!t.exists) { box.append(el("p", "exr-empty", "The folder isn't there any more.")); return; }
    const ul = el("ul", "exr-tree-list");
    const line = (e, depth) => {
      const li = el("li", "exr-tree-item" + (e.dir ? " dir" : ""));
      li.style.setProperty("--d", depth);
      li.append(el("span", "exr-tree-ic"), el("span", "exr-tree-name", e.name + (e.dir ? "/" : "")));
      if (e.dir) li.append(el("span", "exr-tree-n", e.count ? String(e.count) : "empty"));
      ul.append(li);
      for (const c of e.children || []) line(c, depth + 1);
      if (e.more) { const m = el("li", "exr-tree-item more", `${e.more} more`); m.style.setProperty("--d", depth + 1); ul.append(m); }
    };
    for (const e of t.entries) line(e, 0);
    if (t.more) ul.append(el("li", "exr-tree-item more", `${t.more} more`));
    box.append(ul);
  }).catch(() => {});
  return box;
}

async function exOpenVSCode(item) {
  try {
    const r = await api(`/api/experiments/${encodeURIComponent(item.id)}/vscode`, { method: "POST" });
    if (r.opened) setStatus(`Opening “${item.title || item.id}” in VS Code…`);
    else window.location.href = vscodeUrl(r.path);
  } catch (e) { setStatus("Couldn't open it: " + e.message, "error"); }
}

function exrHeadRead(item) {
  const head = el("header", "exr-head");
  const top = el("div", "exr-top");
  const crumbs = el("nav", "exr-crumbs");
  crumbs.setAttribute("aria-label", "Breadcrumb");
  const up = el("a", null, "Experiments");
  up.setAttribute("href", "#/experiments");
  crumbs.append(up, el("span", "exr-sep", "/"), el("span", "exr-here", item.title || item.id));
  const acts = el("div", "exr-acts");
  if (item.folder) {
    acts.append(exButton("Open in VS Code", "The code, with the terminal in this experiment's folder", () => exOpenVSCode(item)));
  }
  acts.append(exButton("Edit", "Change it; nothing is saved until Save (E)", () => exRecEdit(), "primary exr-edit"));
  const more = el("button", "exr-more", "⋯");
  more.type = "button";
  more.setAttribute("aria-label", "More for this experiment");
  more.setAttribute("aria-haspopup", "menu");
  more.addEventListener("click", () => {
    if (nbMenuOpen && nbMenuOpen.button === more) { closeNbMenu(); return; }
    openNbMenu(more, [
      ...(projView.projects.length > 1 ? [{ label: "Copy to project…", hint: "With the datasets it uses",
        fn: () => copyToProject({ experiments: [item.id] }, `“${item.title || item.id}”`) }] : []),
      { label: "Export as Markdown", hint: "This experiment, with [@key] citations", fn: () => {
        window.location.setAttribute("href", `/api/experiments/export?format=md&ids=${encodeURIComponent(item.id)}`);
      } },
      { label: "Sources as .bib", hint: "The papers it builds on", disabled: !item.links.some((l) => l.paper_id), fn: () => {
        window.location.setAttribute("href", `/api/experiments/${encodeURIComponent(item.id)}/bib`);
      } },
      { sep: true },
      { label: "Delete experiment…", hint: "To the trash; its folder on disk stays", danger: true, fn: () => exDeleteRecord(item) },
    ]);
  });
  acts.append(more);
  top.append(crumbs, acts);
  const h1 = el("h1", "exr-h1", item.title || item.id);
  const meta = el("div", "exr-metaline");
  meta.append(exrStatusLabel(item.status));
  if (item.date) meta.append(el("span", null, exFmtDate(item.date)));
  const names = item.datasets.map((id) => (exView.datasets.find((d) => d.id === id) || { name: id }).name);
  if (names.length) meta.append(el("span", null, names.join(", ")));
  if (item.updated_at) meta.append(el("span", "exr-saved", `Saved ${relTime(item.updated_at)}`));
  head.append(top, h1, meta);
  return head;
}

function renderExRead(body, item) {
  const rec = el("article", "exr");
  const grid = el("div", "exr-grid");
  const page = el("div", "exr-page");
  const q = el("section", "exr-sec");
  q.append(el("h2", "exr-h", "Question it tests"), item.question ? el("p", "exr-prose", item.question) : el("p", "exr-empty", "Not written yet."));
  const set = el("section", "exr-part");
  set.append(el("h2", "exr-part-h", "Settings"));
  const s1 = el("div", "exr-sub");
  s1.append(el("h3", "exr-h", "What it ran with"), exrReadTable(item.settings, { empty: "No settings yet." }));
  const s2 = el("div", "exr-sub");
  const chips = el("div", "exr-chips");
  for (const id of item.datasets) {
    const d = exView.datasets.find((x) => x.id === id);
    const a = el("a", "exr-chip", d ? d.name : id);
    a.setAttribute("href", "#/datasets/" + encodeURIComponent(id));
    chips.append(a);
  }
  s2.append(el("h3", "exr-h", "Datasets"), item.datasets.length ? chips : el("p", "exr-empty", "None."));
  set.append(s1, s2);
  const log = el("section", "exr-part");
  log.append(el("h2", "exr-part-h", "Log"));
  const l1 = el("div", "exr-sub");
  l1.append(el("h3", "exr-h", "Results"), exrReadTable(item.results, { numeric: true, empty: "No results yet." }));
  if (item.table && item.table.columns.length) {
    const t = el("table", "ex-table ex-small");
    const hr = el("tr");
    for (const c of item.table.columns) hr.append(el("th", null, c));
    t.append(hr);
    for (const r of item.table.rows) { const tr = el("tr"); for (const c of r) tr.append(el("td", null, c)); t.append(tr); }
    const wrap = el("div", "ex-wrap exr-rtable");
    wrap.append(t);
    l1.append(wrap);
  }
  const l2 = el("div", "exr-sub");
  l2.append(el("h3", "exr-h", "Notes"), item.notes ? el("p", "exr-prose", item.notes) : el("p", "exr-empty", "No notes."));
  log.append(l1, l2);
  page.append(q, set, log);

  const margin = el("aside", "exr-margin");
  margin.setAttribute("aria-label", "Files and sources");
  const files = el("section", "exr-card");
  files.append(el("h2", "exr-h", "Files"));
  if (item.folder) {
    const path = el("div", "ex-folder");
    const cp = exButton("Copy", "Copy its folder's path", async () => {
      try { await navigator.clipboard.writeText(item.folder); setStatus("Path copied."); }
      catch (e) { setStatus("Couldn't copy: " + e.message, "error"); }
    }, "linkish ex-folder-copy");
    path.append(el("code", "ex-folder-path", item.folder), cp);
    files.append(path, exrTree(item));
  } else {
    files.append(el("p", "exr-empty", "No folder yet."));
    const mk = exButton("Give it a folder…", "In the project's code folder, or a folder or repo you have", () => exRecEdit(true), "linkish");
    files.append(mk);
  }
  if (item.outputs) {
    const [, outRow] = exOutputsField(item);
    const plots = el("div", "exr-plots");
    plots.append(el("span", "ex-label", "Plots"), outRow);
    files.append(plots);
  }
  const links = el("section", "exr-card");
  links.append(el("h2", "exr-h", "Builds on"));
  if (!item.links.length) links.append(el("p", "exr-empty", "Nothing linked."));
  else {
    const resolved = new Map((item.resolved || []).map((r) => [`${r.kind}|${r.paper_id}|${r.highlight_id}|${r.claim_id}`, r]));
    const ul = el("ul", "exr-links");
    for (const l of item.links) {
      const r = resolved.get(`${l.kind}|${l.paper_id}|${l.highlight_id}|${l.claim_id}`) || {};
      const li = el("li");
      const a = el("a");
      if (l.kind === "claim") { a.textContent = `Claim: ${r.detail || l.claim_id}`; a.setAttribute("href", "#/claims?c=" + encodeURIComponent(l.claim_id)); }
      else {
        const p = lib.byId.get(l.paper_id);
        const label = r.label || (p ? byline(p) : l.paper_id);
        a.textContent = l.kind === "highlight" ? `“${clShort(r.detail || "", 80)}” — ${label}` : label;
        a.setAttribute("href", "#/paper/" + encodeURIComponent(l.paper_id) + (l.highlight_id ? "?hl=" + encodeURIComponent(l.highlight_id) : ""));
      }
      li.append(el("span", "exr-role", EX_ROLES[l.role] || l.role), a);
      ul.append(li);
    }
    links.append(ul);
  }
  margin.append(files, links);
  grid.append(page, margin);
  rec.append(exrHeadRead(item), grid);
  body.append(rec);
}

// Where its folder will be, chosen while editing (only before it has one).
function exrFolderChoice(d) {
  const box = el("div", "exr-folder-choice");
  if (d.folder) {
    box.append(el("code", "ex-folder-path", d.folder), el("p", "exr-hint", "Its folder stays where it is."));
    return box;
  }
  const name = "exr-folder-" + Math.random().toString(36).slice(2, 7);
  const opt = (value, label, hint, disabled = false) => {
    const l = el("label", "code-opt" + (disabled ? " off" : ""));
    const r = el("input");
    r.type = "radio"; r.name = name; r.value = value; r.disabled = disabled;
    r.checked = exRec.folder.mode === value;
    r.addEventListener("change", () => { exRec.folder.mode = value; path.hidden = value !== "existing"; exRecChanged(); if (value === "existing") path.focus(); });
    l.append(r, el("span", "code-opt-label", label));
    if (hint) l.append(el("span", "code-opt-hint", hint));
    box.append(l);
    return r;
  };
  const slug = exSlug(d.title) || "its-name";
  opt("code", "In the project's code folder", exView.codeDir ? `${exView.codeDir}/experiments/${slug}` : "The project has no code folder yet", !exView.codeDir);
  opt("existing", "A folder or repo I have", "Only outputs/ is added to it");
  const path = el("input", "code-path exr-path");
  path.type = "text";
  path.placeholder = "/home/you/code/my-repo";
  path.value = exRec.folder.path || "";
  path.hidden = exRec.folder.mode !== "existing";
  path.setAttribute("aria-label", "Path of the folder or repo");
  path.addEventListener("input", () => { exRec.folder.path = path.value.trim(); exRecChanged(); });
  box.append(path);
  opt("none", "None for now", "");
  if (!exView.codeDir) {
    const set = el("button", "linkish", "Set the project's code folder…");
    set.type = "button";
    set.addEventListener("click", () => openCodeFolder(projView.active, async (out) => { exView.codeDir = out && out.exists ? out.path : ""; renderExperimentsView(); }));
    box.append(set);
  }
  return box;
}

function renderExEdit(body) {
  const d = exRec.draft;
  const rec = el("article", "exr editing");
  const head = el("header", "exr-head");
  const bar = el("div", "exr-editbar");
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "Unsaved changes");
  const st = el("span", "exr-editbar-state");
  st.setAttribute("aria-live", "polite");
  const cancel = exButton("Cancel", "Leave without saving (Esc)", () => exRecCancel(), "exr-cancel");
  const save = exButton(exRec.isNew ? "Create experiment" : "Save", exRec.isNew ? "Make it, and its folder (Ctrl S)" : "Save the changes (Ctrl S)", () => exRecSave(), "primary exr-save");
  bar.append(st, cancel, save);
  const title = exInput(d, "title", { placeholder: "Name this experiment" });
  title.classList.add("ex-title-input", "exr-title");
  title.setAttribute("aria-label", "Title");
  title.addEventListener("input", () => { const f = document.querySelector(".exr-folder-choice .code-opt-hint"); if (f && exView.codeDir && !d.folder) f.textContent = `${exView.codeDir}/experiments/${exSlug(d.title) || "its-name"}`; });
  title.addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
  // Plain labelled fields: Title, then Status and Date side by side.
  const field = (label, input, cls = "") => { const l = el("label", "exr-field " + cls); l.append(el("span", "exr-flabel", label), input); return l; };
  const meta = el("div", "exr-fields");
  const status = el("select", "ex-input exr-status-sel");
  for (const [v, t] of Object.entries(EX_STATUS)) { const o = el("option", null, t); o.value = v; status.append(o); }
  status.value = d.status;
  status.addEventListener("change", () => { d.status = status.value; exRecChanged(); });
  const date = exInput(d, "date", { type: "date" });
  date.classList.add("exr-date");
  meta.append(field("Status", status), field("Date", date));
  const form = el("div", "exr-formhead");
  form.append(field("Title", title, "exr-field-title"), meta);
  head.append(bar, form);

  const grid = el("div", "exr-grid");
  const page = el("div", "exr-page");
  const q = exrSection("Question it tests", null, exrArea(d, "question", "e.g. Does data augmentation help on a small training set?", "Question it tests"));
  const set = el("section", "exr-part");
  set.append(el("h2", "exr-part-h", "Settings"),
    exrSection("What it runs with", "A setting per row: type in the last one to add another", exrTable(d, "settings", "Settings")),
    exrSection("Datasets", null, exrDatasets(d)));
  const log = el("section", "exr-part");
  const res = exrSection("Results", "What came out", exrTable(d, "results", "Results", { numeric: true }));
  log.append(el("h2", "exr-part-h", "Log"), res, exrSection("Notes", null, exrArea(d, "notes", "What you saw, what to try next…", "Notes")));
  page.append(q, set, log);

  const margin = el("aside", "exr-margin");
  margin.setAttribute("aria-label", "Folder and sources");
  const files = el("section", "exr-card");
  files.append(el("h2", "exr-h", "Folder"), exrFolderChoice(d));
  if (!exRec.isNew && d.outputs) {
    const out = exInput(d, "outputs", { placeholder: "e.g. runs/lr-0.01/plots, or a full path" });
    const f = el("details", "exr-change");
    f.append(el("summary", null, "Outputs folder"), out, el("p", "exr-hint", "Where the run writes its plots: relative to the project folder, or a full path."));
    files.append(f);
  }
  const links = el("section", "exr-card");
  links.append(exLinks(d));
  margin.append(files, links);
  grid.append(page, margin);
  rec.append(head, grid);
  body.append(rec);
  exRecChanged();
  if (exRec.isNew) setTimeout(() => title.focus(), 0);
}

function exRecEdit(focusFolder = false) {
  exRec.draft = exClone(exRec.item);
  exRec.editing = true;
  exRec.folder = { mode: exRec.item.folder ? "keep" : "none", path: "" };
  const body = $("#ex-body");
  body.textContent = "";
  renderExEdit(body);
  if (focusFolder) { const f = body.querySelector(".exr-folder-choice input"); if (f) f.focus(); }
}

async function exRecCancel() {
  const n = exRecChangeCount();
  if (n && !await appConfirm({ title: "Leave without saving?", message: `${plural(n, "unsaved change")} will be lost.`, ok: "Discard changes", danger: true })) return;
  exRec.editing = false;
  if (exRec.isNew) { location.hash = "#/experiments"; return; }
  const body = $("#ex-body");
  body.textContent = "";
  renderExRead(body, exRec.item);
}

async function exRecSave() {
  const d = exRec.draft;
  if (exTitleIsDefault(d.title)) { setStatus("Give it a title first.", "error"); const t = document.querySelector(".exr-title"); if (t) t.focus(); return; }
  if (exRec.folder.mode === "existing" && !exRec.folder.path) { setStatus("Give the path of the folder, or choose another.", "error"); return; }
  const save = document.querySelector(".exr-save");
  if (save) save.disabled = true;
  const json = { "Content-Type": "application/json" };
  const body_ = { ...d };
  delete body_.resolved; delete body_.cite_keys; delete body_.used_by;
  let item;
  try {
    item = exRec.isNew
      ? await api("/api/experiments", { method: "POST", headers: json, body: JSON.stringify(body_) })
      : await api(`/api/experiments/${encodeURIComponent(exRec.item.id)}`, { method: "PUT", headers: json, body: JSON.stringify(body_) });
  } catch (e) {
    if (save) save.disabled = false;
    setStatus("Not saved: " + e.message, "error");
    return;
  }
  let note = "";
  if (!item.folder && (exRec.folder.mode === "code" || exRec.folder.mode === "existing")) {
    try {
      item = await api(`/api/experiments/${encodeURIComponent(item.id)}/folder`, { method: "POST", headers: json,
        body: JSON.stringify({ path: exRec.folder.mode === "existing" ? exRec.folder.path : "" }) });
    } catch (e) { note = ` Its folder isn't made: ${e.message}.`; }
  }
  const wasNew = exRec.isNew;
  exRec.editing = false;
  exRec.isNew = false;
  exRec.item = null;
  setStatus(`${wasNew ? "Created" : "Saved"} “${item.title}”${item.folder && wasNew ? `, with its folder ${item.folder}` : ""}.${note}`, note ? "error" : undefined);
  const target = "#/experiments/" + encodeURIComponent(item.id);
  if (location.hash !== target) location.hash = target;
  else renderExperimentsView();
}

async function renderExRecord(body, item, isNew = false) {
  exView.kind = "experiment";
  exView.item = null; // nothing saves as you type here
  exRec.isNew = isNew;
  exRec.hash = location.hash;
  let c = null;
  try { c = await api(`/api/projects/${projUrlId(projView.active)}/code`); } catch (e) { c = null; }
  exView.codeDir = c && c.code_dir && c.exists ? c.path : "";
  if (isNew) {
    exRec.item = null;
    exRec.draft = exBlank();
    exRec.editing = true;
    exRec.folder = { mode: exView.codeDir ? "code" : "none", path: "" };
    renderExEdit(body);
    return;
  }
  exRec.item = item;
  exRec.editing = false;
  renderExRead(body, item);
}

// Ctrl/Cmd+S saves an experiment being edited; Esc cancels; E edits.
document.addEventListener("keydown", (e) => {
  if (currentView !== "experiments" || !exRec.item && !exRec.isNew) return;
  const k = String(e.key).toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === "s" && exRec.editing) { e.preventDefault(); exRecSave(); return; }
  if (e.key === "Escape" && exRec.editing && !document.querySelector("dialog[open]")) { e.preventDefault(); exRecCancel(); return; }
  const t = e.target;
  const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
  if (k === "e" && !exRec.editing && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); exRecEdit(); }
});
window.addEventListener("beforeunload", (e) => { if (exRecChangeCount()) { e.preventDefault(); e.returnValue = ""; } });

async function renderExEditor(body, kind, id) {
  const coll = kind === "experiment" ? "experiments" : "datasets";
  let item;
  try {
    item = await api(`/api/${coll}/${encodeURIComponent(id)}`);
  } catch (e) {
    body.append(el("p", "muted", e.message));
    return;
  }
  if (!item || typeof item !== "object" || !item.id) {
    body.append(el("p", "muted", `No such ${kind}.`));
    return;
  }
  for (const k of ["links", "resolved", "settings", "results", "datasets", "used_by"]) if (!Array.isArray(item[k])) item[k] = [];
  if (exView.saveTimer) await exSaveNow();
  exView.item = item;
  exView.kind = kind;
  exView.actBar = null;
  exView.folderBox = null;
  exView.codeDir = "";
  exView.claims = null;
  if (kind === "experiment") { await renderExRecord(body, item); return; }
  const back = el("a", "ex-back", kind === "experiment" ? "← All experiments" : "← All datasets");
  back.setAttribute("href", "#/" + coll);
  const state_ = el("span", "ex-save muted", "");
  state_.setAttribute("aria-live", "polite");
  exView.saveEl = state_;
  const top = el("div", "ex-top");
  const delTop = exDeleteButton(kind, () => [item], kind === "experiment" ? "Delete experiment" : "Delete dataset",
    () => { location.hash = "#/" + coll; }, "ex-del-top");
  top.append(back);
  if (kind !== "experiment") top.append(state_); // an experiment's is in its action bar
  if (kind === "experiment" && projView.projects.length > 1) {
    const cp = el("button", "ex-copy", "Copy to project…");
    cp.type = "button";
    cp.title = "A copy of this experiment, with the datasets it uses, in another project";
    cp.addEventListener("click", async () => {
      if (exView.saveTimer) await exSaveNow();
      copyToProject({ experiments: [item.id] }, `“${item.title || item.id}”`);
    });
    top.append(cp);
  }
  top.append(delTop);
  body.append(top);
  const form = el("div", "ex-form");

  {
    const name = exInput(item, "name");
    name.classList.add("ex-title-input");
    form.append(exField("Name", name));
    form.append(exField("Source", exInput(item, "source", { placeholder: "URL, DOI or a path on disk" })));
    const meta = el("div", "ex-row");
    meta.append(exField("Version or date", exInput(item, "version")), exField("Licence", exInput(item, "licence")),
      exField("Size", exInput(item, "size", { placeholder: "e.g. 12 GB, 40k images" })));
    form.append(meta);
    form.append(exField("Vision folder", exInput(item, "vision_folder", { placeholder: "the folder's name, as Vision shows it" }),
      "Images opened in Visualization from a folder of this name show that they belong to this dataset."));
    form.append(exField("Notes", exInput(item, "notes", { multiline: true, placeholder: "Access conditions, preprocessing…" })));
    const used = el("fieldset", "ex-ds");
    used.append(el("legend", null, "Used by"));
    if (!item.used_by.length) used.append(el("p", "muted ex-none", "No experiment uses it yet: tick it in an experiment's Datasets."));
    for (const e of item.used_by) {
      const a = el("a", "ex-used", e.title);
      a.setAttribute("href", "#/experiments/" + encodeURIComponent(e.id));
      const li = el("div", "ex-used-row");
      li.append(exStatusBadge(e.status), a, el("span", "muted", e.date || ""));
      used.append(li);
    }
    form.append(used);
  }
  form.append(exLinks(item));
  const foot = el("div", "ex-bar");
  foot.append(exButton("Sources as .bib", "The papers this builds on, as BibTeX, keyed as everywhere else", () => {
    window.location.setAttribute("href", `/api/${coll}/${encodeURIComponent(item.id)}/bib`);
  }));
  form.append(foot);
  body.append(form);
}

// Ctrl/Cmd+S on an experiment or dataset saves now (it saves as you type anyway).
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || String(e.key).toLowerCase() !== "s" || !exView.item) return;
  if (currentView !== "experiments" && currentView !== "datasets") return;
  e.preventDefault();
  clearTimeout(exView.saveTimer);
  exSaveNow();
});

// --- datasets ---

async function renderDatasetsView() {
  const r = parseRoute();
  await loadExData(true);
  const body = $("#ds-body");
  body.innerHTML = "";
  $("#ds-count").textContent = exView.datasets.length ? plural(exView.datasets.length, "dataset") : "";
  if (exView.error) { body.append(el("p", "muted", exView.error)); return; }
  if (r.id) return renderExEditor(body, "dataset", r.id);
  const bar = el("div", "ex-bar");
  bar.append(exButton("New dataset", "Record where a dataset comes from", async () => {
    const d = await api("/api/datasets", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "New dataset" }) });
    location.hash = "#/datasets/" + encodeURIComponent(d.id);
  }, "primary"));
  body.append(bar);
  if (!exView.datasets.length) {
    body.append(el("p", "ex-empty muted", "No datasets yet. Record where your data comes from, its version and licence, and the experiments that use it."));
    return;
  }
  const table = el("table", "ex-table");
  const head = el("tr");
  for (const t of ["Dataset", "Source", "Version", "Licence", "Size", "Used by", ""]) head.append(el("th", null, t));
  const thead = el("thead");
  thead.append(head);
  table.append(thead);
  const tb = el("tbody");
  for (const d of exView.datasets) {
    const tr = el("tr");
    const a = el("a", "ex-title", d.name);
    a.setAttribute("href", "#/datasets/" + encodeURIComponent(d.id));
    const td = el("td");
    td.append(a);
    if (d.vision_folder) td.append(el("span", "ex-vision muted", ` · Vision: ${d.vision_folder}`));
    tr.append(td, el("td", "ex-q", d.source || ""), el("td", null, d.version || ""), el("td", null, d.licence || ""),
      el("td", null, d.size || ""), el("td", "ex-n", d.used_by.length ? plural(d.used_by.length, "experiment") : ""));
    const tdDel = el("td", "ex-row-acts");
    tdDel.append(exDeleteButton("dataset", () => [d], "Delete", () => renderDatasetsView()));
    tr.append(tdDel);
    tb.append(tr);
  }
  table.append(tb);
  const wrap = el("div", "ex-wrap");
  wrap.append(table);
  body.append(wrap);
}

// From the other side: a paper's Info tab and a claim card list the
// experiments and datasets that link to them.
function usesLinks(uses) {
  const box = el("span", "info-uses");
  for (const e of (uses && uses.experiments) || []) {
    const a = el("a", "ex-use", e.title);
    a.setAttribute("href", "#/experiments/" + encodeURIComponent(e.id));
    a.title = `${EX_STATUS[e.status] || e.status} experiment: ${(e.roles || []).map((r) => EX_ROLES[r] || r).join(", ")}`;
    box.append(a);
  }
  for (const d of (uses && uses.datasets) || []) {
    const a = el("a", "ex-use ds", d.name);
    a.setAttribute("href", "#/datasets/" + encodeURIComponent(d.id));
    a.title = "Dataset";
    box.append(a);
  }
  return box;
}

// Export the whole log: a table for a spreadsheet, or Markdown (with [@key]
// citations) to paste into a paper or a note.
$("#ex-export").addEventListener("click", () => {
  const b = $("#ex-export");
  if (nbMenuOpen && nbMenuOpen.button === b) { closeNbMenu(); return; }
  openNbMenu(b, [
    { label: "As a table (.csv)", hint: "One row per experiment, a column per setting and result: for a spreadsheet",
      fn: () => { window.location.setAttribute("href", "/api/experiments/export?format=csv"); } },
    { label: "As Markdown (.md)", hint: "Each experiment written out, its sources cited as [@key]: for a paper or a note",
      fn: () => { window.location.setAttribute("href", "/api/experiments/export?format=md"); } },
  ]);
});

// ---- Credits for exported figures (#105) --------------------------------------------

// A figure leaves MonalLab with its credit: the citation, figure number, link
// and the paper's licence, in the PNG's own metadata, on the clipboard with
// "Copy with credit", and optionally as a .txt beside it. Every exported
// figure goes on the project's credits list, exportable as Markdown or LaTeX.
// A licence that is unknown or restricts reuse is flagged where you export.

const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const FIG_TXT_KEY = "monal-fig-txt";
function figTxtOn() {
  try { return localStorage.getItem(FIG_TXT_KEY) !== "0"; } catch (e) { return true; }
}
function setFigTxt(on) {
  try { localStorage.setItem(FIG_TXT_KEY, on ? "1" : "0"); } catch (e) { /* the default holds */ }
}

const licView = { paperId: null, lic: null };

async function loadLicence(paperId) {
  if (licView.paperId === paperId && licView.lic) return licView.lic;
  licView.paperId = paperId;
  licView.lic = null;
  try {
    let lic = await api(`/api/papers/${encodeURIComponent(paperId)}/licence`);
    if (!lic || typeof lic.label !== "string") lic = { id: "unknown", label: "Unknown licence", level: "unknown", url: "", note: "" };
    if (licView.paperId === paperId) licView.lic = lic;
  } catch (e) {
    if (licView.paperId === paperId) licView.lic = { id: "unknown", label: "Unknown licence", level: "unknown", url: "",
      note: "Couldn't look the licence up: check before reusing.", offline: true };
  }
  if (state.paperId === paperId) renderFigLicence();
  return licView.lic;
}

function currentLicence() {
  return licView.paperId === state.paperId && licView.lic ? licView.lic
    : { id: "unknown", label: "Unknown licence", level: "unknown", url: "", note: "" };
}

// Above the figures: the paper's licence, flagged when it limits reuse.
function renderFigLicence() {
  const box = $("#fig-licence");
  if (!box) return;
  box.innerHTML = "";
  const lic = licView.paperId === state.paperId ? licView.lic : null;
  if (!lic) { box.hidden = true; return; }
  box.hidden = false;
  box.className = "fig-licence " + (lic.level === "open" ? "ok" : "warn");
  const name = lic.url ? el("a", null, lic.label) : el("b", null, lic.label);
  if (lic.url) { name.href = lic.url; name.target = "_blank"; name.rel = "noopener noreferrer"; }
  box.append(el("span", "fig-licence-mark", lic.level === "open" ? "✓" : "!"), el("span", null, "Licence: "), name);
  if (lic.source) box.append(el("span", "muted", ` (from ${lic.source})`));
  box.append(el("span", "fig-licence-note", lic.note || ""));
  const credits = el("button", "fig-credits-btn", "Credits list");
  credits.type = "button";
  credits.title = "Every figure exported from this project, with its credit and licence";
  credits.addEventListener("click", openCredits);
  box.append(credits);
}

function figureSourceUrl(p) {
  if (p.doi) return "https://doi.org/" + String(p.doi).replace(/^https?:\/\/doi\.org\//, "");
  if (p.arxiv_id) return "https://arxiv.org/abs/" + p.arxiv_id;
  return "";
}

// "Figure 3 (p. 5) from Liu et al. (2019), Hyperbolic Graph Neural Networks,
// NeurIPS. https://doi.org/…. Licence: CC BY 4.0 (https://…)."
function figureCreditText(fig, lic = currentLicence()) {
  const p = state.paper || {};
  const parts = [`${fig.label} (p. ${fig.page}) from ${byline(p)}`];
  if (p.title) parts.push(p.title);
  if (p.venue) parts.push(p.venue);
  let text = parts.join(", ") + ".";
  const url = figureSourceUrl(p);
  if (url) text += " " + url + ".";
  text += ` Licence: ${lic.label}${lic.url ? ` (${lic.url})` : ""}.`;
  if (lic.level !== "open") text += " Check before reuse.";
  return text;
}

// --- PNG text chunks (iTXt): the credit inside the image file ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function utf8Bytes(s) {
  const bin = unescape(encodeURIComponent(String(s)));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// One iTXt chunk: keyword, no compression, no language, UTF-8 text.
function itxtChunk(keyword, text) {
  const key = utf8Bytes(keyword.replace(/[^\x20-\x7e]/g, "").slice(0, 79));
  const body = utf8Bytes(text);
  const data = new Uint8Array(key.length + 5 + body.length);
  data.set(key, 0);
  // key \0, compression flag 0, method 0, language "" \0, translated keyword "" \0
  data.set(body, key.length + 5);
  const chunk = new Uint8Array(12 + data.length);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, data.length);
  chunk.set([0x69, 0x54, 0x58, 0x74], 4); // "iTXt"
  chunk.set(data, 8);
  dv.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

// The PNG with text chunks put right after its header (IHDR), where every
// reader looks for them. Anything that isn't a PNG comes back unchanged.
function pngWithText(bytes, fields) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 33 || sig.some((b, i) => bytes[i] !== b)) return bytes;
  const ihdrLen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(8);
  const at = 8 + 12 + ihdrLen;
  const chunks = Object.entries(fields).filter(([, v]) => v).map(([k, v]) => itxtChunk(k, v));
  const out = new Uint8Array(bytes.length + chunks.reduce((n, c) => n + c.length, 0));
  out.set(bytes.subarray(0, at), 0);
  let o = at;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  out.set(bytes.subarray(at), o);
  return out;
}

function figureMetadata(fig, lic = currentLicence()) {
  const p = state.paper || {};
  return {
    Title: `${fig.label} — ${p.title || p.paper_id}`,
    Author: (p.authors || []).join(", "),
    Source: figureSourceUrl(p),
    Copyright: `${lic.label}${lic.url ? " " + lic.url : ""}`,
    Description: figureCreditText(fig, lic),
    Software: "MonalLab",
  };
}

async function withCredit(blob, fig, lic) {
  if (!blob || typeof blob.arrayBuffer !== "function") return blob; // nothing to read: as it is
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return new Blob([pngWithText(bytes, figureMetadata(fig, lic))], { type: "image/png" });
}

async function recordCredit(fig, how, lic) {
  try {
    await api("/api/credits", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paper_id: state.paperId, figure: figKey(fig), label: fig.label, page: fig.page,
        how, credit: figureCreditText(fig, lic) }) });
  } catch (e) {
    // The export itself worked; the list just misses it.
  }
}

async function figurePngBlob(fig) {
  const region = figRegion(fig);
  if (!region || !(await waitForPdf())) return null;
  let src = null;
  try {
    src = await renderPageCanvas(fig.page, PNG_WIDTH);
    const sx = Math.round(region.x * src.width), sy = Math.round(region.y * src.height);
    const sw = Math.max(1, Math.round(region.w * src.width));
    const sh = Math.max(1, Math.round(region.h * src.height));
    const out = document.createElement("canvas");
    out.width = sw;
    out.height = sh;
    const ctx = out.getContext("2d");
    // Flatten onto white: PDF pages render on transparency, and a transparent
    // figure dropped into dark slides is unreadable.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
    const blob = await new Promise((r) => out.toBlob(r, "image/png"));
    out.width = 0;
    out.height = 0;
    if (!blob) throw new Error("the browser could not encode the image");
    return blob;
  } finally {
    if (src) { src.width = 0; src.height = 0; }
  }
}

const blobDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

// The figure and its credit together: pasted into Word, Docs or Keynote it
// comes with its caption line; a plain-text paste gets the credit.
async function copyFigureWithCredit(fig) {
  setStatus(`Copying ${fig.label}…`);
  const lic = await loadLicence(state.paperId);
  let png;
  try {
    png = await withCredit(await figurePngBlob(fig), fig, lic);
  } catch (e) {
    setStatus("Couldn't render the figure: " + e.message, "error");
    return;
  }
  if (!png) return;
  const credit = figureCreditText(fig, lic);
  const warn = lic.level === "open" ? "" : ` Licence: ${lic.label}, check before reuse.`;
  try {
    const url = await blobDataUrl(png);
    const html = `<figure><img src="${url}" alt="${escapeHtml(fig.label)}"><figcaption>${escapeHtml(credit)}</figcaption></figure>`;
    await navigator.clipboard.write([new ClipboardItem({
      "image/png": png,
      "text/html": new Blob([html], { type: "text/html" }),
      "text/plain": new Blob([credit], { type: "text/plain" }),
    })]);
    setStatus(`${fig.label} copied with its credit.${warn}`, lic.level === "open" ? "" : "warn");
  } catch (e) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      setStatus(`${fig.label} copied (this browser took the image only: paste the credit from the Credits list).${warn}`);
    } catch (e2) {
      try {
        await navigator.clipboard.writeText(credit);
        setStatus("This browser can't copy images: the credit line was copied; use PNG for the figure.", "error");
      } catch (e3) {
        setStatus("Copy failed: the browser blocked clipboard access.", "error");
        return;
      }
    }
  }
  recordCredit(fig, "copy", lic);
}

// --- the credits list ---

const crView = { open: false, back: null };

async function openCredits() {
  if (crView.open) return;
  crView.open = true;
  crView.back = document.activeElement;
  $("#cr").hidden = false;
  $("#cr-close").focus();
  await renderCredits();
}

function closeCredits(restoreFocus = true) {
  if (!crView.open) return;
  crView.open = false;
  $("#cr").hidden = true;
  if (restoreFocus && crView.back && crView.back.focus) crView.back.focus();
  crView.back = null;
}

async function renderCredits() {
  const body = $("#cr-body");
  body.innerHTML = "";
  let items;
  try {
    items = (await api("/api/credits")).credits || [];
  } catch (e) {
    body.append(el("p", "addp-msg error", looksLikeOldServer(e) ? `The credits list needs a newer server: ${STALE_SERVER}` : e.message));
    return;
  }
  $("#cr-count").textContent = items.length ? plural(items.length, "figure") : "";
  if (!items.length) {
    body.append(el("p", "addp-msg", "No figures exported yet. PNG or Copy with credit on a figure adds it here."));
    return;
  }
  const flagged = items.filter((c) => (c.licence || {}).level !== "open").length;
  if (flagged) body.append(el("p", "cr-flag", `${plural(flagged, "figure")} with an unknown or restrictive licence: check before reusing ${flagged === 1 ? "it" : "them"}.`));
  const list = el("ul", "cr-list");
  for (const c of items) {
    const li = el("li", "cr-item" + ((c.licence || {}).level === "open" ? "" : " warn"));
    const badge = el("span", "cr-badge", (c.licence || {}).label || "Unknown licence");
    li.append(badge, el("span", "cr-credit", c.credit));
    const del = el("button", "cr-del", "×");
    del.type = "button";
    del.setAttribute("aria-label", `Take ${c.label} of ${c.paper_id} off the list`);
    del.title = "Take it off the list (the exported file is untouched)";
    del.addEventListener("click", async () => {
      try {
        await api(`/api/credits?paper_id=${encodeURIComponent(c.paper_id)}&figure=${encodeURIComponent(c.figure)}`, { method: "DELETE" });
      } catch (e) { setStatus(e.message, "error"); }
      renderCredits();
    });
    li.append(del);
    list.append(li);
  }
  body.append(list);
}

$("#cr-close").addEventListener("click", () => closeCredits());
$("#cr").addEventListener("click", (e) => { if (e.target === $("#cr")) closeCredits(); });
$("#cr").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeCredits(); }
});
document.querySelectorAll("[data-cr-export]").forEach((b) => b.addEventListener("click", () => {
  window.location.href = `/api/credits/export?format=${encodeURIComponent(b.dataset.crExport)}`;
}));

// ---- Export an annotated PDF (#124) ----------------------------------------------

// A copy of the paper's PDF with its highlights and ink marks written in as PDF
// annotations, for a supervisor or co-author: they open it in Acrobat, Preview
// or Firefox and see (and can reply to) every mark. The original is untouched.
async function exportAnnotatedPdf(paperId) {
  if (!paperId) return;
  setStatus("Exporting the annotated PDF…");
  try {
    const res = await fetch(`/api/papers/${encodeURIComponent(paperId)}/annotated.pdf`);
    if (!res.ok) {
      let detail = res.statusText;
      try { detail = (await res.json()).detail || detail; } catch (e) { /* not JSON */ }
      throw new Error(detail);
    }
    let n = {};
    try { n = JSON.parse(res.headers.get("X-Monal-Export") || "{}"); } catch (e) { /* counts are optional */ }
    const name = `${paperId}.annotated.pdf`;
    downloadBlob(await res.blob(), name);
    const parts = [plural(n.highlights || 0, "highlight"), plural(n.ink || 0, "ink mark")];
    if (n.notes) parts.push(plural(n.notes, "margin note"));
    const marks = parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1];
    const left = n.skipped ? ` (${plural(n.skipped, "highlight")} without a page left out)` : "";
    setStatus(n.highlights || n.ink || n.notes ? `Exported ${name} with ${marks}${left}.`
      : `Exported ${name}: a clean copy, as this paper has no marks on its pages${left}.`);
  } catch (e) {
    setStatus("Couldn't export the annotated PDF: " + e.message, "error");
  }
}

function downloadBlob(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

// ---- Section outline (#65) ---------------------------------------------------

// Sections are page-level, not pixel-level: that is all the extraction gives
// us, and it is enough to navigate by and to attribute a highlight to.
function sectionForPage(sections, page) {
  let best = -1;
  for (let i = 0; i < sections.length; i++) {
    if (sections[i].page <= page) best = i;
    else break;
  }
  return best;
}

async function loadOutline(paperId) {
  state.outline = null;
  renderOutline(); // drop the previous paper's sections, and its breadcrumb
  try {
    const data = await api(`/api/papers/${encodeURIComponent(paperId)}/outline`);
    if (state.paperId !== paperId) return; // moved on while it was extracting
    state.outline = data;
    renderOutline();
  } catch (e) {
    // Navigation, not content — reading works without it. But say why it is
    // missing instead of leaving the panel on "Loading…" forever.
    if (state.paperId !== paperId) return;
    state.outline = { source: "none", sections: [], error: featureError(e, "The outline") };
    renderOutline();
  }
}

function renderOutline() {
  const box = $("#outline");
  if (!box) return;
  box.innerHTML = "";
  const data = state.outline;
  const sections = (data && data.sections) || [];
  $("#outline-count").textContent = sections.length ? String(sections.length) : "";
  if (!sections.length) {
    let msg = "Loading…";
    if (data && data.error) msg = data.error;
    else if (data) msg = "No sections found. This PDF has no bookmarks and no headings we could detect.";
    box.append(el("p", "muted", msg));
    markCurrentSection(); // clears the breadcrumb's section
    return;
  }
  if (data.source === "headings") {
    box.append(el("p", "outline-note",
      "Detected from the text — this PDF has no bookmarks."));
  }
  // Bucket each highlight into exactly one section. Two sections often start
  // on the same page (Abstract and §1), and a range test would then count the
  // same highlight twice, so the per-section counts wouldn't sum to the total.
  const hls = ((state.paper && state.paper.highlights) || []).filter(hlListed);
  const counts = new Array(sections.length).fill(0);
  for (const h of hls) {
    if (!h.page) continue;
    const i = sectionForPage(sections, h.page);
    if (i >= 0) counts[i] += 1;
  }
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    const n = counts[i];
    const row = el("button", `outline-item lvl${Math.min(sec.level || 1, 4)}`);
    row.type = "button";
    row.dataset.index = String(i);
    row.append(el("span", "outline-title", sec.title));
    if (n) row.append(el("span", "outline-n", String(n)));
    row.append(el("span", "outline-page", "p." + sec.page));
    row.setAttribute("aria-label",
      `${sec.title}, page ${sec.page}${n ? `, ${n} highlight${n === 1 ? "" : "s"}` : ""}`);
    row.addEventListener("click", () => gotoPage(sec.page));
    box.append(row);
  }
  markCurrentSection();
}

// Show which section the page being read belongs to, in the viewer toolbar and
// as the highlighted row in the panel.
function markCurrentSection() {
  const sections = (state.outline && state.outline.sections) || [];
  const label = $("#cur-section");
  if (!sections.length) {
    if (label) { label.textContent = ""; label.hidden = true; }
    return;
  }
  const i = sectionForPage(sections, state.currentPage);
  if (label) {
    label.textContent = i >= 0 ? sections[i].title : "";
    label.hidden = i < 0;
    label.title = i >= 0 ? `Section at page ${sections[i].page}` : "";
  }
  document.querySelectorAll("#outline .outline-item").forEach((b) => {
    const on = Number(b.dataset.index) === i;
    b.classList.toggle("on", on);
    if (on) b.setAttribute("aria-current", "true");
    else b.removeAttribute("aria-current");
  });
}

// ---- Note + research tags (#57) --------------------------------------------

// Default vocabulary + tags already in use, for the picker's suggestions.
let tagVocab = { vocabulary: [], used: [] };

async function loadTagVocab() {
  try {
    tagVocab = await api("/api/tags");
  } catch (e) {
    // Suggestions are a convenience; free-form tags still work without them.
  }
}

function tagSuggestions() {
  const seen = new Set();
  const out = [];
  for (const t of tagVocab.vocabulary || []) {
    if (!seen.has(t)) { seen.add(t); out.push(t); }
  }
  for (const u of tagVocab.used || []) {
    if (u && u.tag && !seen.has(u.tag)) { seen.add(u.tag); out.push(u.tag); }
  }
  return out;
}

function patchHighlight(paperId, hid, patch) {
  return api(
    `/api/papers/${encodeURIComponent(paperId)}/highlights/${encodeURIComponent(hid)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
}

let editorSeq = 0;

// Inline note + tag editor for one highlight. The note autosaves on a debounce
// (it is free text you keep typing); tags save the moment one is added or
// removed, since those are discrete clicks. `onSaved` lets each view refresh.
//
// The note is stored and edited as plain text. Markdown is welcome *in* it, but
// it is deliberately never rendered as HTML — these notes are written by the
// user and read back into the DOM, so rendering would mean innerHTML.
function highlightEditor(h, paperId, onSaved, draft = null) {
  const wrap = el("div", "hl-edit");
  const uid = `he${++editorSeq}`;
  const status = el("span", "hl-edit-status");
  let tags = [...(h.tags || [])];

  const announce = (msg, isError) => {
    status.textContent = msg;
    status.classList.toggle("error", !!isError);
    if (!isError) setTimeout(() => { if (status.textContent === msg) status.textContent = ""; }, 1400);
  };

  const save = async (patch) => {
    try {
      const out = await patchHighlight(paperId, h.id, patch);
      // Keep the in-memory highlight in step so a re-render shows the truth.
      if (patch.note !== undefined) h.note = out.note;
      if (patch.tags !== undefined) { h.tags = out.tags; tags = [...out.tags]; }
      announce("saved");
      if (onSaved) onSaved(out);
      return out;
    } catch (e) {
      announce("save failed: " + e.message, true);
      return null;
    }
  };

  // --- note
  const noteLabel = el("label", "hl-edit-label", "Note");
  noteLabel.htmlFor = `${uid}-note`;
  const note = el("textarea", "hl-note-input");
  note.id = `${uid}-note`;
  note.rows = 3;
  note.value = h.note || "";
  note.placeholder = "Why does this matter? (Markdown welcome)";
  let noteTimer = null;
  const scheduleSave = () => {
    clearTimeout(noteTimer);
    status.textContent = "…";
    noteTimer = setTimeout(() => save({ note: note.value }), 600);
  };
  note.addEventListener("input", scheduleSave);
  // Reopened after a re-render with text typed since the last save: keep it,
  // and save it too.
  if (draft !== null && draft !== note.value) {
    note.value = draft;
    scheduleSave();
  }
  // Don't lose a note the user navigates away from mid-debounce.
  note.addEventListener("blur", () => {
    clearTimeout(noteTimer);
    if (note.value !== (h.note || "")) save({ note: note.value });
  });
  note.addEventListener("keydown", (e) => e.stopPropagation()); // keep "n" typable

  // --- tags
  const tagLabel = el("label", "hl-edit-label", "Tags");
  tagLabel.htmlFor = `${uid}-tag`;
  const chips = el("div", "hl-tags");

  const addTag = async (raw) => {
    const tag = String(raw || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (!tag || tags.includes(tag)) return;
    await save({ tags: [...tags, tag] });
    drawChips();
  };
  const removeTag = async (tag) => {
    await save({ tags: tags.filter((t) => t !== tag) });
    drawChips();
  };

  function drawChips() {
    chips.innerHTML = "";
    for (const t of tags) {
      const chip = el("span", "hl-tag", t);
      const x = el("button", "hl-tag-x", "×");
      x.type = "button";
      x.setAttribute("aria-label", `Remove tag ${t}`);
      x.addEventListener("click", () => removeTag(t));
      chip.append(x);
      chips.append(chip);
    }
    if (!tags.length) chips.append(el("span", "muted", "none yet"));
  }
  drawChips();

  const tagInput = el("input", "hl-tag-input");
  tagInput.id = `${uid}-tag`;
  tagInput.type = "text";
  tagInput.setAttribute("list", `${uid}-list`);
  tagInput.placeholder = "add a tag…";
  const list = el("datalist");
  list.id = `${uid}-list`;
  for (const t of tagSuggestions()) list.append(el("option", null, t));
  tagInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      addTag(tagInput.value);
      tagInput.value = "";
    }
  });
  // A datalist pick fires change, not Enter.
  tagInput.addEventListener("change", () => {
    if (tagInput.value) { addTag(tagInput.value); tagInput.value = ""; }
  });

  // Quick-add buttons for the default vocabulary the user hasn't used here.
  const quick = el("div", "hl-quick");
  for (const t of (tagVocab.vocabulary || [])) {
    const b = el("button", "hl-quick-tag", t);
    b.type = "button";
    b.addEventListener("click", () => { addTag(t); });
    quick.append(b);
  }

  wrap.append(noteLabel, note, tagLabel, chips, tagInput, list, quick, status);
  wrap.addEventListener("click", (e) => e.stopPropagation()); // card jumps to page
  return wrap;
}

// Toggle an editor under `card`, for the highlight `h`.
function toggleHighlightEditor(card, h, paperId, onSaved, { focus = true, draft = null } = {}) {
  const open = card.querySelector(".hl-edit");
  if (open) { open.remove(); return null; }
  const ed = highlightEditor(h, paperId, onSaved, draft);
  card.append(ed);
  const ta = ed.querySelector("textarea");
  if (ta && focus) ta.focus();
  return ed;
}

function renderHighlights() {
  const box = $("#highlights");
  // A note being written stays open through a re-render (a save refreshes the
  // panel), with what's typed, the caret and the focus where they were.
  const reopen = [...box.querySelectorAll(".hl")].filter((c) => c.querySelector(".hl-edit")).map((c) => {
    const ta = c.querySelector(".hl-edit textarea");
    const act = document.activeElement;
    return {
      hid: c.dataset.hid, note: ta ? ta.value : null,
      sel: ta ? [ta.selectionStart, ta.selectionEnd] : null,
      focus: act && act.closest && act.closest(".hl") === c
        ? (act === ta ? "note" : act.nodeName === "INPUT" ? "tag" : "other") : null,
    };
  });
  const scrollers = [box, box.parentElement].filter(Boolean).map((n) => [n, n.scrollTop]);
  box.innerHTML = "";
  const all = (state.paper && state.paper.highlights) || [];
  // In page order (#177), top to bottom on a page, as you read the paper: not
  // in the order they were made.
  // A highlight with no page (an older or imported one) goes last.
  const at = (h) => (h.rects && h.rects[0]) || { y: 0, x: 0 };
  const pg = (h) => (h.page > 0 ? h.page : Infinity);
  const hls = all.filter(hlListed).sort((a, b) =>
    (pg(a) - pg(b)) || at(a).y - at(b).y || at(a).x - at(b).x);
  $("#hl-count").textContent = hls.length ? String(hls.length) : "";
  // Ink marks kept on the page only: say they are there, and how to add one.
  const pageOnly = all.length - hls.length;
  const pageOnlyNote = () => el("p", "hl-pageonly",
    `${pageOnly} ink mark${pageOnly === 1 ? "" : "s"} on the page only — click one on the page to add it here.`);
  if (!hls.length) {
    box.appendChild(el("div", "empty", "Select text in the PDF and click “+ Highlight”."));
    if (pageOnly) box.appendChild(pageOnlyNote());
    return;
  }
  for (const h of hls) {
    // A margin note: the page leads, the paper's words are set in the paper
    // serif, your note and tags in the interface face; --hl-c is its colour.
    const card = el("div", "hl");
    card.tabIndex = 0; // focusable, so "n" knows which highlight you mean
    card.dataset.hid = h.id;
    if (h.page) card.dataset.page = String(h.page);
    card.style.setProperty("--hl-c", hlSolid(h.color));
    const isInk = h.kind === "ink";
    if (isInk) card.classList.add("ink");
    card.append(el("span", "hl-page", h.page ? `p. ${h.page}` : "p. ?"));
    // An ink mark has no text: its note, or what kind of mark it is.
    const htext = el("div", "htext clamped", isInk ? `✎ ${inkLabel(h)}` : cleanHighlightText(h.text || h.note));
    card.append(htext);
    if (isInk) card.append(inkPreview(h, state.paperId));
    // A note is the user's own words, so show it even when there's a passage.
    if (h.note) card.append(el("div", "hnote", h.note));
    if (h.tags && h.tags.length) {
      const tagRow = el("div", "hl-tags");
      for (const t of h.tags) tagRow.append(el("span", "hl-tag", t));
      card.append(tagRow);
    }
    if (h.latex) card.append(highlightEquation(h, state.paperId));
    const chips = claimChips(state.paperId, h.id);
    if (chips) card.append(chips);
    const meta = el("div", "hmeta");
    // The page leads the card; an ink mark still says what kind of mark it is.
    if (isInk) meta.append(el("span", null, `ink · ${inkVerb(h)}`));
    const edit = el("button", "hl-edit-btn", h.note || (h.tags || []).length ? "Edit note" : "Add note");
    edit.type = "button";
    edit.title = "Add or edit a note and tags (N)";
    edit.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleHighlightEditor(card, h, state.paperId, () => refreshCurrentPaperMeta());
    });
    meta.append(edit);
    const toClaim = el("button", "hl-edit-btn hl-claim-btn", "+ claim");
    toClaim.type = "button";
    toClaim.title = "Link this highlight to a claim: supports, challenges or extends it (#102)";
    toClaim.addEventListener("click", (ev) => { ev.stopPropagation(); toggleClaimLinker(card, h); });
    meta.append(toClaim);
    if (!isInk && (h.text || "").trim()) {
      const toNote = el("button", "hl-edit-btn hl-tonote-btn", "To note");
      toNote.type = "button";
      toNote.title = "Quote this in your note on the paper (Notes tab), with its page";
      toNote.addEventListener("click", (ev) => { ev.stopPropagation(); rnQuote(h); });
      meta.append(toNote);
    }
    if (isInk) {
      // Off the lists, back to page markup only (it stays on the page).
      const off = el("button", "hl-edit-btn hl-pageonly-btn", "page only");
      off.type = "button";
      off.title = "Take this mark off Highlights; it stays on the page";
      off.addEventListener("click", (ev) => { ev.stopPropagation(); setInkListed(h, false); });
      meta.append(off);
    }
    // Two steps: the first click arms it ("Delete?"), the second deletes, so a
    // stray click on a card that only shows its buttons on hover loses nothing.
    const del = el("button", "del", "delete");
    del.type = "button";
    del.title = "Delete this highlight";
    let disarm = null;
    del.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!del.classList.contains("confirm")) {
        del.classList.add("confirm");
        del.textContent = "Delete?";
        del.title = "Click again to delete this highlight";
        disarm = setTimeout(() => {
          del.classList.remove("confirm");
          del.textContent = "delete";
          del.title = "Delete this highlight";
        }, 4000);
        return;
      }
      clearTimeout(disarm);
      deleteHighlight(h.id);
    });
    meta.append(del);
    card.append(meta);
    if (!isInk) offerLatexFor(h, meta); // adds "∑ LaTeX" if there is maths under it
    // An ink mark has no passage to find on the page, so it is flashed.
    if (h.page) card.addEventListener("click", () => (isInk ? flashHighlight(h.id) : gotoPage(h.page)));
    box.appendChild(card);
    addMoreToggle(card, htext); // after insertion so overflow can be measured
  }
  if (pageOnly) box.appendChild(pageOnlyNote());
  markHereCards();
  for (const r of reopen) {
    const card = [...box.querySelectorAll(".hl")].find((c) => c.dataset.hid === r.hid);
    const h = ((state.paper && state.paper.highlights) || []).find((x) => x.id === r.hid);
    if (!card || !h) continue;
    const ed = toggleHighlightEditor(card, h, state.paperId, () => refreshCurrentPaperMeta(),
      { focus: false, draft: r.note });
    const ta = ed && ed.querySelector("textarea");
    if (r.focus === "note" && ta) {
      ta.focus({ preventScroll: true });
      if (r.sel && r.sel[0] != null && ta.setSelectionRange) ta.setSelectionRange(r.sel[0], r.sel[1]);
    } else if (r.focus === "tag") {
      const inp = ed.querySelector("input");
      if (inp) inp.focus({ preventScroll: true });
    }
  }
  for (const [n, top] of scrollers) n.scrollTop = top;
}

// The notes on the page you are reading stand out; the rest step back.
function markHereCards() {
  for (const c of document.querySelectorAll("#highlights .hl")) {
    if (Number(c.dataset.page) === state.currentPage) c.setAttribute("data-here", "");
    else c.removeAttribute("data-here");
  }
}

// Show a "more"/"less" toggle only when the (clamped) text actually overflows.
function addMoreToggle(card, htext, metaSel = ".hmeta") {
  if (htext.scrollHeight - htext.clientHeight <= 2) return; // fits in the clamp
  const toggle = el("button", "more", "Show all");
  toggle.type = "button";
  toggle.addEventListener("click", (ev) => {
    ev.stopPropagation(); // don't trigger the card's jump-to-page
    const clamped = htext.classList.toggle("clamped");
    toggle.textContent = clamped ? "Show all" : "Show less";
  });
  card.insertBefore(toggle, card.querySelector(metaSel));
}

// ---- Your note on the paper (the reader's Notes tab) ------------------------------
// A note of its own per paper ("reading-<paper>"), made on the first word you
// type and kept in Notes like any other. It opens with a heading and the paper
// cited, which stay out of the box here; a highlight's To note adds its quote.
// Below it, the other notes that cite the paper.
const rn = { paperId: null, name: null, head: "", exists: false, timer: null, version: null };
const rnName = (pid) => ("reading-" + String(pid || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "")).slice(0, 80).replace(/-+$/, "");
const rnTitle = (p) => "Notes on " + String(p.title || p.paper_id).replace(/\s+/g, " ").trim().slice(0, 180);
const rnHead = (p) => `# ${rnTitle(p)}\n\n*On [@${p.paper_id}].*\n\n`;
// [head, body] of a reading note: the head only when it is the one made here.
function rnSplit(text, pid) {
  const m = String(text || "").match(/^# [^\n]*\n\n\*On \[@([^\]\s,;]+)\]\.\*\n(\n|$)/);
  if (m && m[1] === pid) return [m[0].endsWith("\n\n") ? m[0] : m[0] + "\n", text.slice(m[0].length)];
  return ["", String(text || "")];
}

async function rnLoad() {
  const p = state.paper;
  if (!p) return;
  if (rn.timer) await rnSaveNow();
  Object.assign(rn, { paperId: p.paper_id, name: rnName(p.paper_id), head: rnHead(p), exists: false, version: null });
  const ta = $("#rn-text");
  ta.value = "";
  $("#rn-state").textContent = "";
  $("#rn-open").hidden = true;
  let notes = [];
  try { notes = await loadNotes(); } catch (e) { /* Notes unavailable: the box still works */ }
  if (state.paperId !== p.paper_id) return;
  if (notes.some((n) => n.name === rn.name)) {
    try {
      const n = await api(`/api/notes/${encodeURIComponent(rn.name)}`);
      if (state.paperId !== p.paper_id || rn.name !== n.name) return;
      if (n.kind === "md") {
        const [head, body] = rnSplit(n.text, p.paper_id);
        rn.head = head;
        ta.value = body;
        rn.exists = true;
        rn.version = n.version || null;
        rnShowOpen();
        const when = relTime(n.updated_at);
        $("#rn-state").textContent = when ? `Saved ${when === "just now" ? "just now" : when.endsWith("ago") ? when : "on " + when}` : "";
      }
    } catch (e) { /* shown as empty */ }
  }
  rnRenderOthers(notes);
}

// The saved note, when it is newer than the one in the box: written in Notes
// while this paper stayed open, or in another window. Not while you type here.
// `mine` is text that lost to it, offered back.
async function rnRefresh(mine = null) {
  const pid = rn.paperId, name = rn.name;
  if (!pid || !name || (rn.timer && mine == null)) return;
  let notes = null;
  try { notes = await loadNotes(); } catch (e) { return; }
  if (rn.paperId !== pid) return;
  rnRenderOthers(notes);
  if (!notes.some((n) => n.name === name)) return;
  let n;
  try { n = await api(`/api/notes/${encodeURIComponent(name)}`); } catch (e) { return; }
  if (rn.paperId !== pid || n.kind !== "md" || (rn.timer && mine == null)) return;
  if (n.version === rn.version && mine == null) return;
  const ta = $("#rn-text");
  const [head, body] = rnSplit(n.text, pid);
  rn.head = head;
  rn.version = n.version || null;
  rn.exists = true;
  const at = [ta.selectionStart, ta.selectionEnd];
  ta.value = body;
  if (ta.setSelectionRange && document.activeElement === ta) ta.setSelectionRange(at[0], at[1]);
  rnShowOpen();
  const st = $("#rn-state");
  if (mine == null) { st.textContent = "Updated from Notes"; return; }
  st.textContent = "Changed in Notes meanwhile; showing that version. ";
  const back = el("button", "linkish", "Use mine");
  back.type = "button";
  back.title = "Put back what you typed here, over the other version";
  back.addEventListener("click", () => {
    if (rn.paperId !== pid) return;
    ta.value = mine;
    rnSchedule();
  });
  st.append(back);
}

function rnShowOpen() {
  const a = $("#rn-open");
  a.setAttribute("href", "#/notes/" + encodeURIComponent(rn.name));
  a.hidden = false;
}

function rnRenderOthers(notes) {
  const box = $("#rn-others");
  box.textContent = "";
  const pid = rn.paperId;
  const others = (notes || []).filter((n) => n.name !== rn.name && (n.keys || []).includes(pid));
  const own = (notes || []).some((n) => n.name === rn.name) || ($("#rn-text").value || "").trim();
  $("#rn-count").textContent = String((own ? 1 : 0) + others.length || "");
  if (!others.length) {
    const hint = el("p", "muted", "Other notes that cite it show here. In a note, cite it as ");
    hint.append(el("code", "rn-key", `[@${pid}]`), ".");
    box.append(hint);
    return;
  }
  box.append(el("h3", null, others.length === 1 ? "Another note cites it" : `${others.length} other notes cite it`));
  const ul = el("ul");
  for (const n of others) {
    const a = el("a");
    a.setAttribute("href", "#/notes/" + encodeURIComponent(n.name));
    a.append(el("span", "nav-note-ic"), el("span", "nav-sub-label", n.title), el("span", "rn-when", relTime(n.updated_at)));
    const li = el("li");
    li.append(a);
    ul.append(li);
  }
  box.append(ul);
}

function rnSchedule() {
  clearTimeout(rn.timer);
  $("#rn-state").textContent = "Editing…";
  rn.timer = setTimeout(rnSaveNow, 700);
}

async function rnSaveNow() {
  clearTimeout(rn.timer);
  rn.timer = null;
  const pid = rn.paperId, name = rn.name, body = $("#rn-text").value;
  if (!pid || !name) return;
  const json = { "Content-Type": "application/json" };
  try {
    if (!rn.exists) {
      if (!body.trim()) { if (rn.paperId === pid) $("#rn-state").textContent = ""; return; }
      const p = state.paper && state.paper.paper_id === pid ? state.paper : { paper_id: pid };
      const made = await api("/api/notes", { method: "POST", headers: json,
        body: JSON.stringify({ title: rnTitle(p), name }) });
      // Someone made it meanwhile (another window): keep what they wrote, add this.
      if (made && made.existed && made.text) {
        const [head, old] = rnSplit(made.text, pid);
        rn.head = head;
        if (old.trim() && !body.startsWith(old)) $("#rn-text").value = old.replace(/\s*$/, "\n\n") + body;
      }
      rn.version = (made && made.version) || null;
      rn.exists = true;
    }
    const text = rn.head + (rn.paperId === pid ? $("#rn-text").value : body);
    let out;
    try {
      out = await api(`/api/notes/${encodeURIComponent(name)}`, { method: "PUT", headers: json,
        body: JSON.stringify({ text, base: rn.version || undefined }) });
    } catch (e) {
      // Written in Notes (or another window) since it was read here: show that
      // one, with what was typed here a click away.
      if (e.status === 409 && rn.paperId === pid) { await rnRefresh(rnSplit(text, pid)[1]); return; }
      throw e;
    }
    if (rn.paperId === pid) rn.version = (out && out.version) || rn.version;
    // The same note open in Notes shows what was written here.
    if (nb.name === name && !nb.saveTimer && out) {
      nb.text = text;
      nb.version = out.version || null;
      $("#nb-text").value = text;
    }
    if (rn.paperId === pid) {
      $("#rn-state").textContent = "Saved";
      rnShowOpen();
    }
    const notes = await loadNotes().catch(() => null);
    if (notes && rn.paperId === pid) rnRenderOthers(notes);
  } catch (e) {
    if (rn.paperId === pid) $("#rn-state").textContent = "Not saved: " + e.message;
  }
}

// A highlight's words as a quote in your note, at the end, with its page.
function rnQuote(h) {
  const q = cleanHighlightText(h.text || "").replace(/\s+/g, " ").trim();
  if (!q || !state.paperId) return;
  selectTab("#tab-notes");
  const ta = $("#rn-text");
  const cite = `[@${state.paperId}${h.page ? ", p. " + h.page : ""}]`;
  const lead = !ta.value ? "" : ta.value.endsWith("\n\n") ? "" : ta.value.endsWith("\n") ? "\n" : "\n\n";
  ta.value += `${lead}> ${q} ${cite}\n\n`;
  ta.focus();
  if (ta.setSelectionRange) ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.scrollTop = ta.scrollHeight;
  rnSchedule();
}

$("#rn-text").addEventListener("input", rnSchedule);
$("#rn-text").addEventListener("blur", () => { if (rn.timer) rnSaveNow(); });
window.addEventListener("pagehide", () => { if (rn.timer) rnSaveNow(); });
// Back to this window (the note may have been edited in another): the reader's
// note and the open note in Notes take the saved version if it is newer.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (currentView === "reader") rnRefresh();
  else if (currentView === "notes" && nb.name && nb.kind === "md") nbTakeSaved(nb.name);
});

// ---- The paper panel's width: drag its left edge (or arrow keys on it) ----------
const RD_PANEL_W_KEY = "monal-reader-panel-w";
const RD_PANEL_MIN = 300, RD_PANEL_MAX = 720;
function setReaderPanelWidth(w, keep = true) {
  const v = Math.round(Math.max(RD_PANEL_MIN, Math.min(RD_PANEL_MAX, w)));
  document.documentElement.style.setProperty("--rd-panel-w", v + "px");
  $("#panel-resize").setAttribute("aria-valuenow", String(v));
  if (keep) { try { localStorage.setItem(RD_PANEL_W_KEY, String(v)); } catch (e) { /* not kept */ } }
  refitReader();
}
(function initReaderPanelWidth() {
  const r = $("#panel-resize");
  r.setAttribute("aria-valuemin", String(RD_PANEL_MIN));
  r.setAttribute("aria-valuemax", String(RD_PANEL_MAX));
  let w = NaN;
  try { w = Number(localStorage.getItem(RD_PANEL_W_KEY)); } catch (e) { /* storage blocked */ }
  if (w) document.documentElement.style.setProperty("--rd-panel-w", Math.max(RD_PANEL_MIN, Math.min(RD_PANEL_MAX, w)) + "px");
  r.setAttribute("aria-valuenow", String(w || 360));
  const now = () => $("#reader-panel").getBoundingClientRect().width || 360;
  r.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const x0 = e.clientX, w0 = now();
    r.classList.add("dragging");
    if (r.setPointerCapture) r.setPointerCapture(e.pointerId);
    const move = (ev) => setReaderPanelWidth(w0 + (x0 - ev.clientX), false);
    const up = (ev) => {
      r.removeEventListener("pointermove", move);
      r.removeEventListener("pointerup", up);
      r.classList.remove("dragging");
      setReaderPanelWidth(w0 + (x0 - ev.clientX));
    };
    r.addEventListener("pointermove", move);
    r.addEventListener("pointerup", up);
  });
  r.addEventListener("dblclick", () => {
    document.documentElement.style.setProperty("--rd-panel-w", ""); // the usual width
    try { localStorage.removeItem(RD_PANEL_W_KEY); } catch (e) { /* not kept */ }
    r.setAttribute("aria-valuenow", "360");
    refitReader();
  });
  r.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 60 : 20;
    if (e.key === "ArrowLeft") setReaderPanelWidth(now() + step);
    else if (e.key === "ArrowRight") setReaderPanelWidth(now() - step);
    else return;
    e.preventDefault();
  });
})();

async function deleteHighlight(hid) {
  try {
    const out = await api(`/api/papers/${encodeURIComponent(state.paperId)}/highlights/${encodeURIComponent(hid)}`,
      { method: "DELETE" });
    await refreshCurrentPaperMeta();
    showUndo("Highlight moved to the trash.", out.entry, state.paperId);
  } catch (e) {
    setStatus("delete failed: " + e.message, "error");
  }
}

async function refreshCurrentPaperMeta() {
  state.paper = await api(`/api/papers/${encodeURIComponent(state.paperId)}`);
  renderHighlights();
  renderPaperInfo();
  renderOutline(); // per-section counts follow the highlights
  renderFigures(); // a figure's "Saved" state and drawn region live in a highlight
  redrawAllHighlights();
  await refreshLibrary();
}

async function reindex() {
  setStatus("Rebuilding the search index…");
  try {
    const r = await api("/api/reindex", { method: "POST" });
    // An older server answers { indexed } only, and fails when Ollama is off.
    const vectors = r.vectors == null ? r.indexed : r.vectors;
    if (!r.indexed) setStatus("Nothing to index yet: highlight something first.");
    else if (vectors) setStatus(`Indexed ${plural(r.indexed, "highlight")}, for keyword search and by meaning.`);
    else {
      setStatus(`Indexed ${plural(r.indexed, "highlight")} for keyword search. Search by meaning needs Ollama: see Settings.`);
      markDegraded(true);
    }
    if (vectors) markDegraded(false);
    hlsView.resultsKey = ""; // re-run any search against the new index
    if (currentView === "highlights") renderHighlightsView();
    if (currentView === "settings") renderSettingsView();
  } catch (e) {
    setStatus("reindex failed: " + e.message, "error");
  }
}

// ---- Settings: services, the search index, the library -------------------------
// One place for what the app depends on, so a missing Ollama or a stale index
// is said once, plainly, with the fix, rather than leaking into error messages.
// The Settings link carries a dot (data-degraded) when search is degraded.

function markDegraded(on) {
  const link = $("#nav-settings-link");
  if (!link) return;
  if (on) {
    link.setAttribute("data-degraded", "");
    link.title = "Settings: search is limited (open for details)";
  } else {
    link.removeAttribute("data-degraded");
    link.title = "Settings: services, search index, library, shortcuts";
  }
}

const OLLAMA_SAY = {
  running: (o) => [`Running at ${o.url}, with ${o.model}.`, ""],
  "model-missing": (o) => [`Running at ${o.url}, but without ${o.model}, the model search by meaning uses.`,
    `ollama pull ${o.model}`],
  off: (o) => [`Not running at ${o.url}. Search by meaning and the topic map by meaning need it; keyword search doesn't.`,
    "ollama serve"],
};

function stRow(label, ...value) {
  const row = el("div", "st-row");
  row.append(el("span", "st-k", label));
  const v = el("div", "st-v");
  v.append(...value);
  row.append(v);
  return row;
}

async function renderSettingsView() {
  syncThemePicker();
  const search = $("#st-search");
  const libBox = $("#st-library");
  let st;
  try {
    st = await api("/api/status");
  } catch (e) {
    setChildren(search, el("p", "notice", featureError(e, "Settings")));
    setChildren(libBox);
    return;
  }
  if (typeof st.trash_days === "number") syncTrashTip(st.trash_days);
  stLoad(st.trash_days);
  const o = st.ollama;
  const [say, fix] = (OLLAMA_SAY[o.state] || OLLAMA_SAY.off)(o);
  const ollama = [el("span", "st-state", say)];
  if (fix) {
    const how = el("span", "st-fix");
    how.append(o.state === "off" ? "Start it with " : "Get it with ", el("code", null, fix), ", then Reindex.");
    ollama.push(how);
  }
  const ix = st.index;
  const n = ix.highlights;
  let words;
  if (ix.error) words = `The index can't be opened: ${ix.error}`;
  else if (!n) words = "No highlights yet. Search covers your highlights and notes, not whole papers.";
  else {
    words = `${ix.keyword} of ${plural(n, "highlight")} searchable by keyword, ${ix.vectors} by meaning.`;
  }
  const behind = indexBehind(ix);
  const re = el("button", behind ? "primary" : null, "Reindex");
  re.type = "button";
  re.addEventListener("click", async () => { re.disabled = true; await reindex(); re.disabled = false; });
  const idx = [el("span", "st-state", words)];
  if (behind) {
    let fix = "Reindex once Ollama is running to search them by meaning too.";
    if (ix.keyword < n) fix = "Some highlights were made outside the app (an import, the command line): Reindex adds them.";
    else if (ix.outdated) {
      fix = "Built before MonalLab used the search prefixes this model expects. "
        + "Reindex once (with Ollama running) for better results by meaning.";
    }
    idx.push(el("span", "st-fix", fix));
  }
  setChildren(search,
    stRow("Ollama", ...ollama),
    stRow("Search index", ...idx, re));
  markDegraded(searchLimited(st));

  const L = st.library;
  // A sentence with a link or a path in it is one item, so the row's gaps
  // don't open up inside it.
  const sentence = (...parts) => { const s = el("span"); s.append(...parts); return s; };
  setChildren(libBox,
    stRow("Folder", el("code", "st-path", L.root)),
    stRow("Papers", sentence(`${plural(L.papers, "paper")}, as plain files in `, el("code", "st-path", L.literature))),
    stRow("Index file", el("code", "st-path", L.index_file),
      el("span", "st-fix", "A cache: safe to delete; Reindex rebuilds it.")));
  renderTrashSettings(st.trash_days, st.trash_items);
  renderCiteSettings();
  $("#st-about").textContent = `MonalLab ${st.version}`;
}

// ---- Settings: one Save for the page ---------------------------------------------
// The citation style, figure exports, the trash and the theme are a draft until
// Save; Discard puts back what was saved. The theme shows as you pick it.
// Leaving with unsaved changes (another page, a reload) asks first.
const stDraft = { saved: null, now: null };
const ST_KEYS = ["style", "figTxt", "days", "theme"];
const ST_NAMES = { style: "citation style", figTxt: "figure exports", days: "trash", theme: "theme" };
// "citation style", "citation style and theme", "a, b and c"
const stList = (keys) => {
  const w = keys.map((k) => ST_NAMES[k]);
  return w.length < 2 ? w.join("") : `${w.slice(0, -1).join(", ")} and ${w.at(-1)}`;
};

function savedTheme() {
  try { const t = localStorage.getItem("monal-theme"); if (THEMES.includes(t)) return t; } catch (e) { /* none kept */ }
  return currentTheme();
}

// What is saved now; an unsaved draft survives a redraw of the page.
function stLoad(days) {
  const saved = { style: citeStyle(), figTxt: figTxtOn(), days, theme: savedTheme() };
  const keep = stDraft.now && stDirty();
  stDraft.saved = saved;
  if (!keep) stDraft.now = { ...saved };
  syncStBar();
}

function stChanged() {
  if (!stDraft.now) return [];
  return ST_KEYS.filter((k) => stDraft.now[k] !== stDraft.saved[k]);
}
const stDirty = () => stChanged().length > 0;

function stSet(key, value) {
  if (!stDraft.now) stLoad(stDraft.saved ? stDraft.saved.days : undefined);
  stDraft.now[key] = value;
  syncStBar();
}

function syncStBar() {
  const bar = $("#st-savebar");
  const changed = stChanged();
  if (changed.length) bar.setAttribute("data-dirty", ""); else bar.removeAttribute("data-dirty");
  $("#st-save-state").textContent = changed.length
    ? "Unsaved changes: " + stList(changed)
    : "All changes saved";
  $("#st-save").disabled = !changed.length;
  $("#st-discard").disabled = !changed.length;
}

// Save every change; false if one was refused or not confirmed (then nothing is).
async function saveSettings() {
  const { now, saved } = stDraft;
  if (!now) return true;
  let deleted = 0;
  if (now.days !== saved.days) {
    const n = now.days;
    if (!(n === 0 || (Number.isInteger(n) && n >= 1 && n <= 3650))) {
      setStatus("Choose from 1 to 3650 days, or “Until I empty it”.", "error");
      const d = $("#st-trash").querySelector(".st-days");
      if (d) d.focus();
      return false;
    }
    const put = (dry) => api("/api/trash/settings", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ days: n, dry_run: dry }) });
    try {
      const dry = await put(true);
      if (dry.would_delete && !await appConfirm({
        title: `Delete ${plural(dry.would_delete, "item")} from the trash now?`,
        message: `${dry.would_delete === 1 ? "It is" : "They are"} older than ${plural(n, "day")}, so saving deletes `
          + `${dry.would_delete === 1 ? "it" : "them"} for good. This can't be undone.`,
        ok: dry.would_delete === 1 ? "Delete it and save" : "Delete them and save", danger: true })) return false;
      deleted = (await put(false)).deleted || 0;
      trashView.days = n;
      syncTrashTip(n);
    } catch (e) {
      setStatus("could not save: " + e.message, "error");
      return false;
    }
  }
  if (now.style !== saved.style) setCiteStyle(now.style);
  if (now.figTxt !== saved.figTxt) setFigTxt(now.figTxt);
  if (now.theme !== saved.theme) setTheme(now.theme);
  stDraft.saved = { ...now };
  syncStBar();
  setStatus("Settings saved." + (deleted ? ` ${plural(deleted, "item")} deleted from the trash for good.` : ""));
  if (currentView === "settings") await renderSettingsView();
  return true;
}

// Back to what is saved: the theme too, and the page redrawn with it.
function discardSettings(redraw = true) {
  if (!stDraft.now) return;
  if (stDraft.now.theme !== stDraft.saved.theme) setTheme(stDraft.saved.theme, false);
  stDraft.now = { ...stDraft.saved };
  syncStBar();
  if (redraw && currentView === "settings") renderSettingsView();
}

// Leaving Settings with changes not saved: true to go on (they're dropped).
async function leaveSettings() {
  if (!stDirty()) return true;
  const ok = await appConfirm({ title: "Leave without saving?",
    message: `Your changes to the ${stList(stChanged())} aren't saved.`,
    ok: "Discard changes", cancel: "Stay", danger: true });
  if (ok) discardSettings(false);
  return ok;
}

$("#st-save").addEventListener("click", async () => {
  const b = $("#st-save");
  b.disabled = true;
  try { await saveSettings(); } finally { syncStBar(); }
});
$("#st-discard").addEventListener("click", () => { discardSettings(); setStatus("Changes discarded."); });
window.addEventListener("beforeunload", (e) => {
  if (!stDirty()) return;
  e.preventDefault();
  e.returnValue = "";
});

// The index is behind the sidecars: highlights missing from keyword search, or
// (of those in it) from search by meaning.
function indexBehind(ix) {
  const n = ix.highlights;
  return !!n && (ix.keyword < n || ix.vectors < Math.min(ix.keyword, n) || !!ix.outdated);
}

// Search is limited: Ollama not ready, or the index behind.
const searchLimited = (st) => st.ollama.state !== "running" || indexBehind(st.index);

// The Trash link's tooltip says the retention that is set (#175), not a
// fixed 30 days. Called with each /api/status answer (start-up, Settings).
function syncTrashTip(days) {
  $("#nav-trash-link").setAttribute("title", days > 0
    ? `Deleted papers, PDFs and highlights, kept for ${plural(days, "day")}`
    : "Deleted papers, PDFs and highlights, kept until you empty the trash");
}

// Once at start-up, so the Settings link carries its dot before anyone opens
// Settings or searches. Quiet: a failure here leaves the link unmarked.
async function checkServices() {
  try {
    const st = await api("/api/status");
    if (st && st.ollama && st.index) markDegraded(searchLimited(st));
    // Search by meaning needs Ollama: without it, start on keyword search.
    if (st && st.ollama && st.ollama.state !== "running" && !hlsView.modeChosen && hlsView.mode === "semantic") {
      hlsView.mode = "keyword";
      const r = document.querySelector('input[name=hmode][value="keyword"]');
      if (r) r.checked = true;
    }
    if (st && typeof st.trash_days === "number") syncTrashTip(st.trash_days);
  } catch (e) { /* the Settings page says what's wrong when opened */ }
}

// ---- Settings: citation style (#156) ----------------------------------------------
// One style for every "Copy citation" and "Copy bibliography", with a preview
// on a paper of your own, and where a journal's .csl file goes.
async function renderCiteSettings() {
  const box = $("#st-cite");
  if (!box) return;
  let styles;
  try {
    styles = await loadCiteStyles();
  } catch (e) {
    setChildren(box, stRow("Style", el("span", "st-state", "Citation styles aren't available: " + e.message)));
    return;
  }
  const pick = el("select", "st-style");
  pick.id = "st-style";
  for (const s of styles) {
    const o = el("option", null, s.bundled ? s.title : `${s.title} (your style)`);
    o.value = s.id;
    pick.append(o);
  }
  const draftStyle = stDraft.now ? stDraft.now.style : citeStyle();
  pick.value = styles.some((s) => s.id === draftStyle) ? draftStyle : citeStyle();
  const label = el("label", "st-check", "");
  label.htmlFor = "st-style";
  const preview = el("p", "st-preview");
  preview.setAttribute("aria-live", "polite");
  const showPreview = async () => {
    const p = lib.papers.find((x) => x.authors && x.authors.length && x.year) || lib.papers[0];
    if (!p) { preview.textContent = ""; return; }
    try {
      const out = await formatCitations({ paper_ids: [p.paper_id], cached_only: true }, pick.value);
      // The server escapes every field and keeps only the formatter's own tags
      // (<i>, <b>, <sup>, …): see citestyles._safe_html.
      preview.innerHTML = out.entries[0].html;
    } catch (e) {
      preview.textContent = "";
    }
  };
  // Saved with the page's Save; the example shows it straight away.
  pick.addEventListener("change", () => { stSet("style", pick.value); showPreview(); });
  const folder = el("code", "st-path", citeStyles.folder);
  setChildren(box,
    stRow("Style", pick, el("span", "st-fix", "Used by Copy citation and Copy bibliography.")),
    stRow("Example", preview),
    stRow("Figure exports", (() => {
      const l = el("label", "st-check");
      const box2 = el("input");
      box2.type = "checkbox";
      box2.checked = stDraft.now ? stDraft.now.figTxt : figTxtOn();
      box2.addEventListener("change", () => stSet("figTxt", box2.checked));
      l.append(box2, el("span", null, "Save a .txt with the credit beside each exported PNG (the credit is inside the PNG either way)"));
      return l;
    })()),
    stRow("Your own", (() => {
      const line = el("span", "st-fix");
      line.append("A journal's style: put its .csl file in ", folder,
        ", then reload this page. Styles are at citationstyles.org.");
      return line;
    })()));
  showPreview();
}

// ---- Settings: the trash ---------------------------------------------------------
// How long deleted things are kept, and emptying it. Both can delete for good,
// so each asks first, in a strip under its row that says exactly what goes;
// focus starts on Cancel. Cancel (or Esc) gives focus back to the button that
// asked; after the deletion, to that button if it is still there, else to the
// section's heading, so the keyboard never drops to the top of the page.

function confirmStrip(row, message, confirmLabel, onConfirm, opener = document.activeElement) {
  row.parentNode.querySelectorAll(".confirm-strip").forEach((s) => s.remove());
  const section = row.closest("section");
  const heading = section && section.querySelector("h1, h2");
  const refocus = () => {
    if (opener && opener.isConnected && !opener.hidden && !opener.disabled) { opener.focus(); return; }
    if (heading && heading.isConnected) {
      if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
      heading.focus();
    }
  };
  const strip = el("div", "confirm-strip");
  strip.setAttribute("role", "group");
  strip.setAttribute("aria-label", "Confirm");
  const yes = el("button", "danger-solid", confirmLabel);
  const no = el("button", null, "Cancel");
  yes.type = no.type = "button";
  const close = () => { strip.remove(); };
  no.addEventListener("click", () => { close(); refocus(); });
  strip.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || no.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    close();
    refocus();
  });
  yes.addEventListener("click", async () => {
    yes.disabled = no.disabled = true;
    try { await onConfirm(); } finally { close(); refocus(); }
  });
  strip.append(el("span", null, message), yes, no);
  row.after ? row.after(strip) : row.parentNode.insertBefore(strip, row.nextSibling);
  no.focus();
  return strip;
}

function renderTrashSettings(savedDays, items) {
  const box = $("#st-trash");
  const days = stDraft.now ? stDraft.now.days : savedDays;
  const until = days === 0;
  const input = el("input", "st-days");
  input.type = "number";
  input.min = "1";
  input.max = "3650";
  input.value = until ? "30" : String(Number.isFinite(days) ? days : "");
  input.id = "st-days";
  input.disabled = until;
  const label = el("label", null, "days");
  label.htmlFor = "st-days";
  const never = el("input");
  never.type = "checkbox";
  never.id = "st-never";
  never.checked = until;
  const neverL = el("label", "st-check");
  neverL.append(never, " Until I empty it");
  // Saved with the page's Save, which asks first when a shorter time deletes some now.
  // 0 is "Until I empty it" (the checkbox); a typed 0, nothing or a word is no
  // number of days, and Save says so.
  const draft = () => {
    const v = Number(input.value);
    stSet("days", never.checked ? 0 : (input.value.trim() !== "" && v >= 1 ? v : NaN));
  };
  never.addEventListener("change", () => { input.disabled = never.checked; draft(); });
  input.addEventListener("input", draft);
  const keepRow = stRow("Keep deleted items", input, label, neverL,
    el("span", "st-fix", "Papers, PDFs and highlights you delete wait in the trash this long, then they are deleted for good."));

  const link = el("a", null, items ? plural(items, "item") : "Nothing");
  link.href = "#/trash";
  const empty = el("button", "danger", "Empty trash");
  empty.type = "button";
  empty.disabled = !items;
  const inRow = stRow("In the trash", link, empty);
  empty.addEventListener("click", () => confirmStrip(inRow,
    `Delete ${plural(items, "item")} for good? This can't be undone.`, "Delete for good", emptyTrash, empty));
  setChildren(box, keepRow, inRow);
}

async function emptyTrash() {
  try {
    const r = await api("/api/trash", { method: "DELETE" });
    setStatus(r.entries ? `Emptied the trash: ${plural(r.entries, "item")} deleted for good.` : "The trash was already empty.");
  } catch (e) {
    setStatus("could not empty the trash: " + e.message, "error");
  }
  if (currentView === "settings") await renderSettingsView();
  if (currentView === "trash") await renderTrashView();
}

function syncThemePicker() {
  const now = currentTheme();
  document.querySelectorAll("[data-theme-pick]").forEach((b) =>
    b.setAttribute("aria-checked", String(b.dataset.themePick === now)));
}

// ---- Search or jump to (Ctrl K) ------------------------------------------------
// One box for papers, highlights and actions. Papers and highlights match by
// words, locally (no round trip per key); "Search highlights by meaning" hands
// the query to the Highlights page's semantic search. Maintenance actions such
// as Reindex live here rather than in the top bar.

const cmdk = { open: false, q: "", scope: "all", items: [], active: 0, back: null, hls: null };
const CMDK_SCOPES = [["all", "All"], ["papers", "Papers"], ["hls", "Highlights"], ["writing", "Notes & writing"], ["actions", "Actions"]];

// ---- Keyboard shortcuts (#178) ----------------------------------------------------
let keysReturnFocus = null;
let keysOpen = false;
function openKeys() {
  keysOpen = true;
  keysReturnFocus = document.activeElement;
  setChildren($("#keys-list"), ...[...document.querySelector("#view-settings .st-keys").childNodes].map(copyNode));
  $("#keys").removeAttribute("hidden");
  $("#keys-close").focus();
}
// A copy of a node with its text and elements (no listeners or ids to copy).
function copyNode(n) {
  if (n.nodeType !== 1) return document.createTextNode(n.textContent);
  const c = document.createElement(n.tagName.toLowerCase());
  for (const k of n.childNodes) c.append(copyNode(k));
  return c;
}
function closeKeys() {
  keysOpen = false;
  $("#keys").setAttribute("hidden", "");
  if (keysReturnFocus && keysReturnFocus.isConnected && keysReturnFocus.focus) keysReturnFocus.focus();
  keysReturnFocus = null;
}
$("#keys-close").addEventListener("click", closeKeys);
// A click on the dimmed page around the box closes it too.
$("#keys").addEventListener("click", (e) => { if (e.target === $("#keys")) closeKeys(); });

function cmdkActions(q, actionsOnly) {
  const go = (hash) => () => { location.hash = hash; };
  const acts = [];
  if (q && !actionsOnly) {
    acts.push({ label: `Search highlights by meaning for “${q}”`, icon: "search", always: true,
      run: go("#/highlights?q=" + encodeURIComponent(q)) });
  }
  const last = lastReadPaper();
  const lastP = last && lib.byId.get(last);
  if (lastP) acts.push({ label: `Resume reading: ${lastP.title || last}`, run: go(paperHref(lastP)) });
  if (state.paper && location.hash.startsWith("#/paper/")) {
    acts.push({ label: "Export this paper as an annotated PDF", run: () => exportAnnotatedPdf(state.paper.paper_id) });
  }
  acts.push(
    { label: "Go to Papers", run: go("#/papers") },
    { label: "Go to Highlights", run: go("#/highlights") },
    { label: "Go to Suggested reading", run: go("#/papers/suggested") },
    { label: "Go to the topic map", run: go("#/map") },
    { label: "Go to the synthesis table", run: go("#/matrix") },
    { label: "Go to the argument map", run: go("#/claims") },
    { label: "Go to Notes", run: go("#/notes") },
    { label: "New note…", run: () => { location.hash = "#/notes"; setTimeout(() => $("#nb-new").click(), 0); } },
    { label: "Go to Writing", run: go("#/writing") },
    { label: "New writing (a template or a .zip)", run: go("#/writing/new") },
    { label: "Open Visualization (browse)", run: () => { location.hash = "#/visualization/browse"; } },
    { label: "Export the library as BibTeX", run: () => $("#papers-exportbib").click() },
    { label: "Add a paper (OpenAlex, PDF or BibTeX)…", run: () => { location.hash = "#/papers"; openAddPaper(); } },
    { label: "Import a .bib or CSL-JSON file…", run: () => $("#papers-importbib").click() },
    { label: "Figure credits (every exported figure and its licence)…", run: openCredits },
    { label: "Import from Zotero (items, PDFs and annotations)…", run: () => { location.hash = "#/papers"; openZotero(); } },
    { label: "Check arXiv for newer versions", run: () => $("#papers-checkarxiv").click() },
    { label: "Rebuild the search index", hint: "Reindex", run: reindex },
    { label: "Switch theme (light, dark, night)", hint: THEME_LABEL[currentTheme()], run: cycleTheme },
    { label: "Collapse or expand the menu", hint: "L", run: toggleNav },
    { label: "Show keyboard shortcuts", hint: "?", run: () => setTimeout(openKeys, 0) },
  );
  return acts;
}

// Text with the query's words marked, as a list of strings and <mark> nodes
// (titles and highlights are user data: never innerHTML).
function cmdkMarked(text, words) {
  if (!words.length) return [text];
  const out = [];
  const lower = text.toLowerCase();
  let i = 0;
  while (i < text.length) {
    let best = -1, len = 0;
    for (const w of words) {
      const j = lower.indexOf(w, i);
      if (j !== -1 && (best === -1 || j < best)) { best = j; len = w.length; }
    }
    if (best === -1) { out.push(text.slice(i)); break; }
    if (best > i) out.push(text.slice(i, best));
    out.push(el("mark", null, text.slice(best, best + len)));
    i = best + len;
  }
  return out;
}

function cmdkResults() {
  const raw = cmdk.q.trim();
  const actionsOnly = raw.startsWith(">");
  const q = (actionsOnly ? raw.slice(1) : raw).trim();
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hasAll = (hay) => words.every((w) => hay.includes(w));
  const mem = readingMemory();
  const groups = [];

  if (!actionsOnly && (cmdk.scope === "all" || cmdk.scope === "papers")) {
    let papers = lib.papers.filter((p) => hasAll(
      [p.title, (p.authors || []).join(" "), p.venue, p.year, p.paper_id].join(" ").toLowerCase()));
    papers = papers.slice().sort((a, b) => ((mem[b.paper_id] || {}).t || 0) - ((mem[a.paper_id] || {}).t || 0));
    if (!words.length) papers = papers.slice(0, 5);
    groups.push(["Papers", papers.slice(0, 8).map((p) => ({
      kind: "paper", title: p.title || p.paper_id, words,
      sub: [byline(p) + (p.venue ? ". " + displayVenue(p.venue) : ""),
        p.n_highlights ? plural(p.n_highlights, "highlight") : "", p.has_pdf ? "" : "no PDF"].filter(Boolean).join(", "),
      hint: p.status ? STATUS_LABEL[p.status] : "",
      run: () => { location.hash = paperHref(p); },
    }))]);
  }
  if (!actionsOnly && words.length && (cmdk.scope === "all" || cmdk.scope === "hls")) {
    const hls = (cmdk.hls || []).filter((h) => hasAll(
      [h.text, h.note, (h.tags || []).join(" ")].join(" ").toLowerCase()));
    groups.push(["Highlights", hls.slice(0, 8).map((h) => ({
      kind: "hl", title: cleanHighlightText(h.text || h.note || "").slice(0, 220), words,
      sub: [h.title || h.paper_id, h.page ? `p. ${h.page}` : ""].filter(Boolean).join(", ")
        + ((h.tags || []).length ? `. Tags: ${h.tags.join(", ")}` : ""),
      run: () => { location.hash = paperHref(h); },
    }))]);
  }
  if (!actionsOnly && (cmdk.scope === "all" || cmdk.scope === "writing")) {
    // The project's manuscripts and notes, by title; the last edited first.
    const ms = (wr.list || []).filter((m) => hasAll((m.title + " " + m.id).toLowerCase()))
      .map((m) => ({ kind: "action", icon: "writing", title: m.title, words, sub: "Writing" + (m.pdf ? "" : ", not compiled yet"),
        run: () => { location.hash = "#/writing/" + encodeURIComponent(m.id); } }));
    const ns = (nb.notes || []).filter((n) => hasAll((n.title + " " + n.name).toLowerCase()))
      .map((n) => ({ kind: "action", icon: "note", title: n.title, words, sub: n.kind === "ink" ? "Handwritten note" : "Note",
        run: () => { location.hash = "#/notes/" + encodeURIComponent(n.name); } }));
    const both = [...ms, ...ns];
    groups.push(["Notes and writing", cmdk.scope === "writing" || words.length ? both.slice(0, 8) : both.slice(0, 3)]);
  }
  if (cmdk.scope === "all" || cmdk.scope === "actions") {
    const acts = cmdkActions(q, actionsOnly).filter((a) => a.always || hasAll(a.label.toLowerCase() + " " + (a.hint || "").toLowerCase()));
    groups.push(["Actions", acts.map((a) => ({ kind: "action", icon: a.icon || "action", title: a.label, words: a.always ? [] : words, hint: a.hint || "", run: a.run }))]);
  }
  return groups.filter(([, items]) => items.length);
}

function renderCmdk() {
  const list = $("#cmdk-list");
  list.innerHTML = "";
  const scopes = $("#cmdk-scopes");
  scopes.innerHTML = "";
  for (const [id, label] of CMDK_SCOPES) {
    const b = el("button", "chip", label);
    b.type = "button";
    b.setAttribute("aria-pressed", String(cmdk.scope === id));
    b.addEventListener("click", () => { cmdk.scope = id; cmdk.active = 0; renderCmdk(); $("#cmdk-q").focus(); });
    scopes.append(b);
  }
  const groups = cmdkResults();
  cmdk.items = [];
  for (const [name, items] of groups) {
    const gid = "cmdk-g-" + name.toLowerCase().replace(/[^a-z]+/g, "-");
    const grp = el("div");
    grp.setAttribute("role", "group");
    grp.setAttribute("aria-labelledby", gid);
    const head = el("div", "cmdk-group", name);
    head.id = gid;
    grp.append(head);
    for (const it of items) {
      const idx = cmdk.items.length;
      const row = el("div", "cmdk-item" + (it.kind === "hl" ? " hlitem" : ""));
      row.id = "cmdk-opt-" + idx;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(idx === cmdk.active));
      const ic = el("span", "cmdk-ic " + it.kind + " i-" + (it.icon || it.kind));
      ic.setAttribute("aria-hidden", "true");
      const txt = el("span", "cmdk-txt");
      const t = el("span", "cmdk-title");
      for (const part of cmdkMarked(it.title, it.words || [])) t.append(part);
      txt.append(t);
      if (it.sub) txt.append(el("span", "cmdk-sub", it.sub));
      row.append(ic, txt);
      if (it.hint) row.append(el("span", "cmdk-hint", it.hint));
      row.addEventListener("mousemove", () => { if (cmdk.active !== idx) { cmdk.active = idx; markCmdkActive(); } });
      row.addEventListener("click", () => runCmdk(idx));
      grp.append(row);
      cmdk.items.push(it);
    }
    list.append(grp);
  }
  if (!cmdk.items.length) {
    list.append(el("p", "cmdk-empty", "Nothing matches. Try other words, or start with > to list actions."));
  }
  if (cmdk.active >= cmdk.items.length) cmdk.active = 0;
  markCmdkActive();
}

function markCmdkActive() {
  const input = $("#cmdk-q");
  document.querySelectorAll("#cmdk-list .cmdk-item").forEach((row, i) => {
    const on = i === cmdk.active;
    row.setAttribute("aria-selected", String(on));
    if (on && row.scrollIntoView) row.scrollIntoView({ block: "nearest" });
  });
  if (cmdk.items.length) input.setAttribute("aria-activedescendant", "cmdk-opt-" + cmdk.active);
  else input.removeAttribute("aria-activedescendant");
}

function runCmdk(idx) {
  const it = cmdk.items[idx];
  if (!it) return;
  closeCmdk(false);
  it.run();
}

async function openCmdk(initial) {
  if (cmdk.open) { $("#cmdk-q").focus(); return; }
  cmdk.open = true;
  cmdk.back = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
  if (cmdk.back && cmdk.back.id === "gq") cmdk.back = null;
  cmdk.q = initial || "";
  cmdk.scope = "all";
  cmdk.active = 0;
  const input = $("#cmdk-q");
  input.value = cmdk.q;
  $("#cmdk").hidden = false;
  renderCmdk();
  input.focus();
  if (input.select) input.select();
  // Highlights for local matching, loaded once (the same list the Highlights page uses).
  if (!cmdk.hls) {
    try { cmdk.hls = await ensureHighlights(); } catch (e) { cmdk.hls = []; }
    if (cmdk.open) renderCmdk();
  }
}

function closeCmdk(restoreFocus = true) {
  if (!cmdk.open) return;
  cmdk.open = false;
  $("#cmdk").hidden = true;
  if (restoreFocus && cmdk.back && cmdk.back.focus) cmdk.back.focus();
  cmdk.back = null;
}

$("#cmdk-q").addEventListener("input", (e) => { cmdk.q = e.target.value; cmdk.active = 0; renderCmdk(); });
$("#cmdk-q").addEventListener("keydown", (e) => {
  const n = cmdk.items.length;
  if (e.key === "ArrowDown") { e.preventDefault(); if (n) { cmdk.active = (cmdk.active + 1) % n; markCmdkActive(); } }
  else if (e.key === "ArrowUp") { e.preventDefault(); if (n) { cmdk.active = (cmdk.active - 1 + n) % n; markCmdkActive(); } }
  else if (e.key === "Enter") { e.preventDefault(); runCmdk(cmdk.active); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeCmdk(); }
});
// Keep Tab inside the dialog; Escape from a scope chip closes it too.
$("#cmdk").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeCmdk(); return; }
  if (e.key !== "Tab") return;
  const f = [$("#cmdk-q"), ...document.querySelectorAll("#cmdk-scopes button")];
  const i = f.indexOf(document.activeElement);
  if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
  else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
});
// A click on the dimmed backdrop (outside the box) closes it.
$("#cmdk").addEventListener("mousedown", (e) => { if (e.target === $("#cmdk")) closeCmdk(); });

// ---- Theme (light / dark / night) ------------------------------------------

const THEMES = ["light", "dark", "night"];
const THEME_LABEL = { light: "☀ Light", dark: "☾ Dark", night: "✦ Night" };

function currentTheme() {
  const t = document.documentElement.getAttribute("data-theme");
  return THEMES.includes(t) ? t : "dark";
}

// persist false: shown only (Settings' picker, until Save).
function setTheme(theme, persist = true) {
  document.documentElement.setAttribute("data-theme", theme);
  if (persist) {
    try { localStorage.setItem("monal-theme", theme); } catch (e) { /* storage blocked */ }
    // Saved at once (Settings' Save, a shortcut): Settings' draft follows it.
    if (stDraft.now) { stDraft.saved.theme = stDraft.now.theme = theme; syncStBar(); }
  }
  // The topic map is a canvas: it reads the theme's colours when drawn.
  if (currentView === "map" && typeof drawMap === "function") { try { drawMap(); } catch (e) { /* not drawn yet */ } }
  syncThemePicker();
}

// ---- Collapsible navigation and reader panel (#82) ---------------------------
// The state lives on <html> (data-nav="rail", data-panel="closed") so the CSS
// can lay out from it, and in localStorage so it survives a reload; the inline
// script in index.html applies it before the first paint.
// The menu has a setting of its own in the reader, where it starts as icons to
// give the page the width.
const NAV_KEY = "monal-nav";
// v2: the redesign starts the reader as icons again, also for anyone who had
// opened the menu there before; their choice is remembered from then on.
const NAV_READER_KEY = "monal-nav-reader-v2";
const PANEL_KEY = "monal-panel";

const navCollapsed = () => document.documentElement.getAttribute("data-nav") === "rail";
const panelCollapsed = () => document.documentElement.getAttribute("data-panel") === "closed";
// Folded: the icon strip stays, the open tab's content is put away. Click the
// open tab to fold it; click any tab to unfold to it.
const panelFolded = () => document.documentElement.getAttribute("data-panel") === "folded";

function foldPanel() {
  setLayout("data-panel", PANEL_KEY, true, "folded");
}
function unfoldPanel() {
  setLayout("data-panel", PANEL_KEY, false);
}

// Keep each toggle's state and accessible name in step with the layout. The
// visible text is the name (WCAG 2.5.3); in the icon rail it is the glyph,
// with the words kept for assistive tech.
function syncLayoutControls() {
  const nav = navCollapsed();
  const panel = panelCollapsed();
  const nt = $("#nav-toggle");
  nt.setAttribute("aria-expanded", String(!nav));
  nt.querySelector(".nt-glyph").textContent = nav ? "»" : "«";
  nt.querySelector(".nt-label").textContent = nav ? "Expand menu" : "Collapse";
  nt.title = nav ? "Expand the menu (L)" : "Collapse the menu to icons (L)";
  $("#panel-hide").setAttribute("aria-expanded", String(!panel));
  $("#panel-rail").setAttribute("aria-expanded", String(!panel));
  // Each tab says whether its content shows, and what a click on it does.
  const folded = panelFolded();
  for (const [tab] of PANEL_TABS) {
    const b = $(tab);
    const on = b.getAttribute("aria-selected") === "true";
    const name = b.querySelector(".tab-label").textContent;
    b.setAttribute("aria-expanded", String(on && !folded));
    b.title = on && !folded ? `${name} (click to fold)` : name;
  }
}

function setLayout(attr, key, collapsed, value) {
  const root = document.documentElement;
  if (collapsed) root.setAttribute(attr, value);
  else root.removeAttribute(attr);
  try { localStorage.setItem(key, collapsed ? value : "open"); } catch (e) { /* storage blocked */ }
  syncLayoutControls();
  refitReader(); // the page column changed width (debounced: one fit with the observer's)
}

// ---- Narrow screens ------------------------------------------------------------
// Below 1000 px the menu is icons, whatever is saved: expanding it lays it
// over the page for this visit (nothing saved), and going to a page folds it
// again. Below 900 px the reader's side panel starts folded (once a visit) and,
// opened, lies over the PDF instead of squeezing it.
const NARROW_MENU = "(max-width: 999px)";
const NARROW_READER = "(max-width: 899px)";
const isNarrow = (q) => typeof matchMedia === "function" && matchMedia(q).matches;
const narrowState = { navOpen: false, panelFolded: false };
function foldNarrowNav() {
  narrowState.navOpen = false;
  applyNavLayout();
}

function toggleNav() {
  if (isNarrow(NARROW_MENU)) {
    narrowState.navOpen = !narrowState.navOpen;
    applyNavLayout();
    return;
  }
  setLayout("data-nav", currentView === "reader" ? NAV_READER_KEY : NAV_KEY, !navCollapsed(), "rail");
}

// Apply the menu setting of the view being shown, without saving anything.
function applyNavLayout() {
  const reading = currentView === "reader";
  const root = document.documentElement;
  if (reading && isNarrow(NARROW_READER) && !narrowState.panelFolded) {
    narrowState.panelFolded = true;
    if (!root.hasAttribute("data-panel")) root.setAttribute("data-panel", "folded");
  }
  if (isNarrow(NARROW_MENU)) {
    if (narrowState.navOpen) root.setAttribute("data-nav-over", "");
    else root.removeAttribute("data-nav-over");
    if (narrowState.navOpen) root.removeAttribute("data-nav");
    else root.setAttribute("data-nav", "rail");
    syncLayoutControls();
    return;
  }
  root.removeAttribute("data-nav-over");
  let saved = null;
  try { saved = localStorage.getItem(reading ? NAV_READER_KEY : NAV_KEY); } catch (e) { /* storage blocked */ }
  if (reading ? saved !== "open" : saved === "rail") document.documentElement.setAttribute("data-nav", "rail");
  else document.documentElement.removeAttribute("data-nav");
  syncLayoutControls();
}

function togglePanel() {
  const closing = !panelCollapsed();
  const active = document.activeElement;
  const focusInPanel = !!(active && active.closest && active.closest("#reader-panel"));
  setLayout("data-panel", PANEL_KEY, closing, "closed");
  // Don't leave focus on a control that just disappeared: hand it to the
  // control that brings the panel back, and back again.
  if (closing && focusInPanel) $("#panel-rail").focus();
  else if (!closing && active === $("#panel-rail")) $("#panel-hide").focus();
}

function cycleTheme() {
  setTheme(THEMES[(THEMES.indexOf(currentTheme()) + 1) % THEMES.length]);
}

// ---- Wire up ---------------------------------------------------------------

setTheme(currentTheme()); // sync the button label with the already-applied theme


// Citation cards: delegated, because markers are created per page render.
// focusin as well as mouseover, so the cards are reachable by keyboard.
$("#pages").addEventListener("mouseover", (e) => {
  const b = e.target.closest(".cite-marker");
  if (b) showCiteCard(b);
});
$("#pages").addEventListener("focusin", (e) => {
  const b = e.target.closest(".cite-marker");
  if (b) showCiteCard(b);
});
$("#pages").addEventListener("mouseout", (e) => {
  if (e.target.closest(".cite-marker")) scheduleHideCiteCard();
});
$("#pages").addEventListener("focusout", (e) => {
  if (e.target.closest(".cite-marker")) scheduleHideCiteCard();
});
$("#cite-card").addEventListener("mouseenter", () => clearTimeout(citeHideTimer));
$("#cite-card").addEventListener("mouseleave", scheduleHideCiteCard);
// Scrolling moves the page under a card anchored to the viewport.
$("#pages").addEventListener("scroll", hideCiteCard, { passive: true });

document.addEventListener("selectionchange", onSelectionChange);
$("#nav-toggle").addEventListener("click", toggleNav);
// Crossing the narrow line (a window resized, a tablet turned) re-applies the
// layout; a click on the page beside the laid-over menu folds it.
if (typeof matchMedia === "function") {
  const mq = matchMedia(NARROW_MENU);
  if (mq.addEventListener) mq.addEventListener("change", () => { narrowState.navOpen = false; applyNavLayout(); });
}
document.addEventListener("click", (e) => {
  if (!narrowState.navOpen || !e.target.closest || e.target.closest("#app-nav")) return;
  foldNarrowNav();
});
// The keyboard too: focus moving to the page beside the laid-over menu folds
// it, so nothing focused is hidden under it (WCAG 2.4.11); Escape folds it
// (in the keydown handler below).
document.addEventListener("focusin", (e) => {
  if (!narrowState.navOpen || !e.target || !e.target.closest || e.target.closest("#app-nav")) return;
  foldNarrowNav();
});
$("#panel-hide").addEventListener("click", togglePanel);
$("#panel-rail").addEventListener("click", togglePanel);
// In the icon rail a link shows only its icon: give each a tooltip with its name.
document.querySelectorAll(".navlink").forEach((a) => {
  if (!a.title) a.title = (a.querySelector("span") || a).textContent.trim();
});
selectTab(rememberedReaderTab(), true);
syncLayoutControls();
$("#make-highlight").addEventListener("click", () => makeHighlight());
$("#make-latex").addEventListener("click", latexFromSelection);
$("#make-cite").addEventListener("click", citeFromSelection);
// A pinned card (opened by Cite) closes on a click anywhere outside it.
document.addEventListener("mousedown", (e) => {
  const card = $("#cite-card");
  if (card.dataset.pinned && !card.hidden && !card.contains(e.target) && !e.target.closest?.("#floating")) hideCiteCard();
});
$("#eq-mode").addEventListener("click", startEquationCapture);
$("#export-pdf").addEventListener("click", () => exportAnnotatedPdf(state.paper && state.paper.paper_id));
$("#ink-btn").addEventListener("click", () => toggleInkMenu());
for (const [btn, mode] of [["#ink-fab", "annotate"], ["#ink-fab-hl", "highlight"]]) $(btn).addEventListener("click", () => {
  startInk(mode);
  const on = document.querySelector("#ink-tools [aria-pressed='true']");
  if (on) on.focus();
});
$("#ink-done").addEventListener("click", () => { const m = ink.mode; setInkTool(null); inkFab(m).focus(); });
// The pill says which tool is on, and switches between them.
for (const b of document.querySelectorAll("#ink-modes [data-mode]")) {
  b.addEventListener("click", () => startInk(b.dataset.mode));
}
$("#ink-undo").addEventListener("click", () => { if (ink.undo.length) undoInk(); else setStatus("nothing to undo"); });
loadInkPrefs();
renderInkMenu();
// In text selection, a click on an ink mark opens its menu (add it to
// Highlights, take it off, delete it); the pointer shows which marks you can.
$("#pages").addEventListener("click", onPagesClickForInk);
$("#pages").addEventListener("pointerup", () => { if (inkOnText()) setTimeout(highlightSelectionNow, 0); });
$("#pages").addEventListener("pointermove", onPagesHoverForInk);
// The menu closes on a click elsewhere; the chosen tool stays on.
// Ask the event's path, not target.closest(): a click on a tool, colour or
// width re-renders the menu, so by now its button is out of the document.
document.addEventListener("click", (e) => {
  if (!inkMenuOpen()) return;
  const path = e.composedPath ? e.composedPath() : [];
  if (path.some((n) => n.classList && n.classList.contains("ink-wrap"))) return;
  if (e.target.closest && e.target.closest(".ink-wrap")) return;
  toggleInkMenu(false);
});
$("#make-highlight-note").addEventListener("click", () => makeHighlight(null, true));
document.querySelectorAll("#swatches .swatch").forEach((b) => {
  if (b.classList.contains("swatch-custom")) return; // the colour wheel, below
  // mousedown would clear the selection before we read it; click keeps it.
  b.addEventListener("click", () => makeHighlight(b.dataset.color));
});
wireHlPicker();
setHlColor(state.hlColor); // mark the default swatch active
// Reindex lives on the Settings page and in Ctrl K.
// Settings' picker shows the theme at once and saves it with the page's Save.
document.querySelectorAll("[data-theme-pick]").forEach((b) =>
  b.addEventListener("click", () => { setTheme(b.dataset.themePick, false); stSet("theme", b.dataset.themePick); }));

// "/" from any page: open Highlights and put the cursor in its search box.
// The box can only take focus once the view is shown, so a jump from another
// page asks route() to focus it after showView().
let focusHighlightSearch = false;
function openHighlightSearch() {
  if (currentView === "highlights") { $("#hls-q").focus(); return; }
  focusHighlightSearch = true;
  location.hash = "#/highlights";
}

// Papers page controls.
$("#papers-q").addEventListener("input", (e) => { papersView.q = e.target.value; renderPapers(); });
// The timeline follows its column's width (the pane opening, the window).
if (typeof ResizeObserver !== "undefined") {
  let tlW = 0;
  new ResizeObserver((entries) => {
    const w = Math.round(entries[0].contentRect.width);
    if (Math.abs(w - tlW) > 24 && currentView === "papers") { tlW = w; renderTimeline(); }
  }).observe($("#papers-tl-chart"));
}
$("#papers-more").addEventListener("click", () => {
  const m = $("#papers-more-menu"), open = m.hasAttribute("hidden");
  if (open) m.removeAttribute("hidden"); else m.setAttribute("hidden", "");
  $("#papers-more").setAttribute("aria-expanded", String(open));
});
$("#papers-more-menu").addEventListener("click", (e) => {
  if (e.target.closest && e.target.closest("button")) {
    $("#papers-more-menu").setAttribute("hidden", "");
    $("#papers-more").setAttribute("aria-expanded", "false");
  }
});
document.addEventListener("pointerdown", (e) => {
  const m = $("#papers-more-menu");
  if (m.hasAttribute("hidden") || (e.target && e.target.closest && e.target.closest(".ph-more-wrap"))) return;
  m.setAttribute("hidden", "");
  $("#papers-more").setAttribute("aria-expanded", "false");
});
$("#papers-cmdk").addEventListener("click", () => openCmdk());
$("#ph-newnote").addEventListener("click", () => {
  const b = $("#ph-newnote");
  if (nbMenuOpen && nbMenuOpen.button === b) { closeNbMenu(); return; }
  const picked = papersView.detail && lib.byId.get(papersView.detail);
  openNbMenu(b, [
    ...(picked ? [{ label: "On the paper picked", hint: `Your note on “${String(picked.title || picked.paper_id).slice(0, 60)}”, beside it in the reader`,
      fn: () => { rememberReaderTab("#tab-notes"); location.hash = "#/paper/" + encodeURIComponent(picked.paper_id); } }] : []),
    { label: "Typed note", hint: "Markdown: citations, math, sketches; to Word, PDF or LaTeX", fn: () => { location.hash = "#/notes"; newNote("md"); } },
    { label: "Handwritten note", hint: "Pages to write and draw on with a pen; to PDF", fn: () => { location.hash = "#/notes"; newNote("ink"); } },
  ]);
});
$("#papers-has").addEventListener("change", (e) => {
  papersView.has = e.target.value;
  syncPapersHash();
  renderPapers();
});
document.querySelectorAll(".ptable th[data-sort]").forEach((th) => {
  th.querySelector("button").addEventListener("click", () => {
    // The same column again reverses it.
    papersView.flip = papersView.sort === th.dataset.sort && !papersView.flip;
    papersView.sort = th.dataset.sort;
    renderPapers();
  });
});
// The "⋯" menu closes on a click or focus elsewhere, and when its row moves.
for (const type of ["click", "focusin"]) {
  document.addEventListener(type, (e) => {
    if (rowMenu && !(e.target.closest && e.target.closest(".row-menu, .row-menu-btn"))) closeRowMenu();
  });
}
document.addEventListener("scroll", () => closeRowMenu(), true);
window.addEventListener("resize", () => closeRowMenu());

// Highlights page controls.
let hlsTimer = null;
$("#hls-q").addEventListener("input", (e) => {
  clearTimeout(hlsTimer);
  hlsTimer = setTimeout(() => { hlsView.q = e.target.value.trim(); syncHlsHash(); renderHighlightsView(); }, 300);
});
document.querySelectorAll("input[name=hmode]").forEach((r) => r.addEventListener("change", (e) => {
  hlsView.mode = e.target.value;
  hlsView.modeChosen = true;
  renderHighlightsView();
}));
document.querySelectorAll("#hls-group button").forEach((b) => b.addEventListener("click", () => {
  hlsView.group = b.dataset.group;
  renderHighlightsView();
}));
$("#hls-export").addEventListener("click", exportHighlightsMarkdown);

// Year range: debounced so typing "2019" doesn't filter on "2", "20", "201".
let yearTimer = null;
const onYearInput = () => {
  clearTimeout(yearTimer);
  yearTimer = setTimeout(() => {
    const read = (sel) => {
      const v = parseInt($(sel).value, 10);
      return Number.isFinite(v) ? v : null;
    };
    hlsView.from = read("#hls-from");
    hlsView.to = read("#hls-to");
    renderHighlightsView();
  }, 350);
};
$("#hls-from").addEventListener("input", onYearInput);
$("#hls-to").addEventListener("input", onYearInput);

$("#hls-copyquotes").addEventListener("click", copySelectedQuotes);

// --- citation graph / suggested (#61)
document.querySelectorAll("#cg-mode button").forEach((b) => b.addEventListener("click", () => {
  cgView.mode = b.dataset.cg;
  renderCitegraph();
}));
$("#sg-refresh").addEventListener("click", () => renderSuggestedView(true));
$("#papers-tabs").addEventListener("click", (e) => {
  const b = e.target.closest && e.target.closest("[role=tab]");
  if (b) setPapersTab(b.dataset.tab);
});
$("#papers-tabs").addEventListener("keydown", (e) => {
  const i = PAPER_TABS.indexOf(papersView.tab);
  const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: PAPER_TABS.length - 1 }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  setPapersTab(PAPER_TABS[(next + PAPER_TABS.length) % PAPER_TABS.length], { focus: true });
});

// --- figure gallery (#63)
$("#fig-add-figure").addEventListener("click", () => addFigureByHand("figure"));
$("#fig-add-table").addEventListener("click", () => addFigureByHand("table"));
document.querySelectorAll("#fig-kind button").forEach((b) => b.addEventListener("click", () => {
  figView.kind = b.dataset.kind;
  renderFigures();
}));

// --- matrix controls
$("#mx-addcol").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("#mx-newname").value.trim();
  if (!name) return;
  const tag = $("#mx-newtag").value.trim().toLowerCase();
  const cols = [...((mxView.data && mxView.data.columns) || []), { name, tag: tag || null }];
  try {
    applyMatrix(await putColumns(cols));
    $("#mx-newname").value = "";
    $("#mx-newtag").value = "";
    $("#mx-newname").focus();
  } catch (err) {
    setStatus("could not add column: " + err.message, "error");
  }
});
document.querySelectorAll("[data-export]").forEach((b) =>
  b.addEventListener("click", () => exportMatrix(b.dataset.export)));

// --- Claims (#102)
$("#cl-new").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#cl-newtext");
  const text = input.value.trim();
  if (!text) return;
  try { await loadClaims(); } catch (err) { setStatus("claims need a newer server: " + STALE_SERVER, "error"); return; }
  clView.data.claims.push({ id: clNewId(), text, differ: "", gap: "", from: null, links: [] });
  input.value = "";
  await saveClaims();
});
$("#cl-question").addEventListener("input", () => {
  if (!clView.data) return;
  clView.data.question = $("#cl-question").value;
  saveClaimsSoon();
});
document.querySelectorAll("[data-cl-export]").forEach((b) => b.addEventListener("click", async () => {
  if (clView.saveTimer) await saveClaims({ rerender: false }); // export what is on screen
  window.location.href = `/api/claims/export?format=${b.dataset.clExport}`;
}));

// --- BibTeX export / import (#59)
$("#papers-checkarxiv").addEventListener("click", (e) => checkAllArxiv(e.currentTarget));
$("#papers-fetchpdfs").addEventListener("click", (e) => downloadMissingPdfs(e.currentTarget));
$("#papers-copybib").addEventListener("click", copyBibliography);
$("#papers-exportbib").addEventListener("click", () => {
  // The endpoint sets Content-Disposition, so a plain navigation downloads it.
  window.location.href = "/api/export/bib";
});
// ---- Add a paper (#143) ------------------------------------------------------
// One dialog for three ways in: search OpenAlex (a title, author, DOI, arXiv id,
// OpenAlex id, or a Google Scholar link with the title in it), paste BibTeX
// (Google Scholar's Cite → BibTeX; the import of #59), or bring the PDF itself.
// A search result is added through /api/citations/add with its OpenAlex id,
// which also fetches its open-access PDF (#113). An uploaded PDF is read on the
// server without the network; it is looked up on OpenAlex only for an open
// paper, or when you ask.

const addp = { open: false, back: null, upload: null };

function openAddPaper() {
  if (addp.open) return;
  addp.open = true;
  addp.back = document.activeElement;
  $("#addp").hidden = false;
  $("#addp-q").focus();
}

function closeAddPaper(restoreFocus = true) {
  if (!addp.open) return;
  addp.open = false;
  $("#addp").hidden = true;
  addp.upload = null;
  renderAddPdf();
  $("#addp-results").innerHTML = "";
  if (restoreFocus && addp.back && addp.back.focus) addp.back.focus();
  addp.back = null;
}

const looksLikeBib = (t) => /^\s*(@\w|\[\s*\{|\{\s*")/.test(t);
const shortAuthors = (a) => (!a || !a.length ? "" : a.length > 2 ? `${a[0]} et al.` : a.join(", "));

function addpMessage(text, error = false) {
  const box = $("#addp-results");
  box.innerHTML = "";
  box.append(el("p", error ? "addp-msg error" : "addp-msg", text));
}

async function addpSubmit() {
  const q = $("#addp-q").value.trim();
  if (!q) return;
  if (looksLikeBib(q)) { await addpImportBib(q); return; }
  addpMessage("Searching OpenAlex…");
  try {
    renderAddResults(await api(`/api/add/find?q=${encodeURIComponent(q)}`));
  } catch (e) {
    addpMessage(looksLikeOldServer(e) ? `Adding papers needs a newer server: ${STALE_SERVER}` : e.message, true);
  }
}

async function addpImportBib(text) {
  addpMessage("Importing…");
  try {
    const out = await api("/api/import/bib", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const bits = [`${out.created} added`];
    if (out.updated) bits.push(`${out.updated} updated`);
    addpMessage(`Imported: ${bits.join(", ")}. Their PDFs can be fetched with “Get missing PDFs”.`);
    $("#addp-q").value = "";
    await refreshLibrary();
    renderPapers();
    setStatus(`${bits.join(", ")} — run Reindex to search them`);
  } catch (e) {
    addpMessage("import failed: " + e.message, true);
  }
}

function renderAddResults(out) {
  const box = $("#addp-results");
  box.innerHTML = "";
  if (out.via === "scholar") box.append(el("p", "addp-msg", "Searching by the title in the Google Scholar link."));
  if (!out.results.length) {
    box.append(el("p", "addp-msg", out.kind === "text"
      ? "Nothing found on OpenAlex. Try the exact title, or its DOI."
      : "OpenAlex doesn't know that id. Try the title instead."));
    return;
  }
  for (const rec of out.results) box.append(addResultRow(rec));
}

function addResultRow(rec) {
  const row = el("div", "addp-row");
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", rec.title);
  const main = el("div", "addp-main");
  main.append(el("div", "addp-title", rec.title || "(untitled)"));
  main.append(el("div", "addp-meta", citeLine(shortAuthors(rec.authors), rec.year, rec.venue)));
  const badges = el("div", "addp-badges");
  badges.append(el("span", rec.has_free_pdf ? "addp-badge free" : "addp-badge",
    rec.has_free_pdf ? "Free PDF" : "No free PDF"));
  if (rec.cited_by_count) badges.append(el("span", "addp-badge", `cited ${rec.cited_by_count}`));
  main.append(badges);
  const btn = el("button", null, rec.in_library ? "Open" : "Add");
  btn.type = "button";
  btn.title = rec.in_library ? "It's in your library: open it" : "Add it to your library, with its PDF if there's a free one";
  btn.addEventListener("click", () => (rec.in_library ? addpOpen(rec.in_library) : addFromOpenAlex(rec, btn)));
  row.append(main, btn);
  return row;
}

function addpOpen(pid) {
  closeAddPaper(false);
  location.hash = `#/paper/${encodeURIComponent(pid)}`;
}

async function addFromOpenAlex(rec, btn) {
  btn.disabled = true;
  btn.textContent = "Adding…";
  try {
    const out = await api("/api/citations/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ openalex_id: rec.openalex_id }),
    });
    rec.in_library = out.paper_id;
    btn.textContent = "Open";
    btn.disabled = false;
    btn.title = "It's in your library: open it";
    setStatus(`added “${out.title || rec.title}” — ${out.has_pdf ? "with its PDF" : "no free PDF; you can upload one"}`);
    await refreshLibrary();
    renderPapers();
  } catch (e) {
    btn.textContent = "Add";
    btn.disabled = false;
    setStatus("add failed: " + e.message, "error");
  }
}

// --- an uploaded PDF ---

async function uploadAddPdf(file) {
  if (!file) return;
  if (!(file.type === "application/pdf" || /\.pdf$/i.test(file.name || ""))) {
    addp.upload = null;
    renderAddPdf("That isn't a PDF.");
    return;
  }
  openAddPaper();
  $("#addp-results").innerHTML = ""; // one thing at a time: the PDF's form
  addp.upload = { name: file.name || "PDF", reading: true };
  renderAddPdf();
  try {
    const out = await api("/api/add/pdf", { method: "POST", headers: { "Content-Type": "application/pdf" }, body: file });
    const f = out.found || {};
    addp.upload = {
      name: file.name || "PDF", token: out.token, found: f,
      tier: $("#addp-private").checked ? "private" : "open_access",
      candidates: null, looked: false, looking: false, note: "", attach: "",
      form: { title: f.title || "", authors: "", year: "", venue: "", doi: f.doi || "", cite_format: "" },
    };
    renderAddPdf();
    lookupUpload();
  } catch (e) {
    addp.upload = null;
    renderAddPdf(looksLikeOldServer(e) ? `Uploading needs a newer server: ${STALE_SERVER}` : "upload failed: " + e.message);
  }
}

// What to look the upload up by: its DOI (an arXiv id comes as its DOI), else its title.
const uploadQuery = (u) => u.found.doi || u.found.title || "";

async function lookupUpload(force = false) {
  const u = addp.upload;
  if (!u || !u.token || u.looking) return;
  if (u.tier !== "open_access" && !force) { renderAddPdf(); return; } // private: only when asked
  const q = uploadQuery(u);
  if (!q) { u.looked = true; u.note = "Nothing in the file to look it up by: fill in its details."; renderAddPdf(); return; }
  u.looking = true;
  renderAddPdf();
  try {
    const out = await api(`/api/add/find?q=${encodeURIComponent(q)}`);
    u.candidates = out.results.slice(0, 3);
    u.note = u.candidates.length ? "" : "OpenAlex has no match: fill in its details.";
    if (u.candidates.length && (out.kind === "doi" || u.candidates.length === 1)) chooseCandidate(u, 0);
  } catch (e) {
    u.candidates = [];
    u.note = e.message;
  }
  u.looking = false;
  u.looked = true;
  renderAddPdf();
}

function chooseCandidate(u, i) {
  u.choice = i;
  const rec = u.candidates[i];
  if (!rec) return;
  u.form = {
    title: rec.title || u.form.title, authors: (rec.authors || []).join("; "),
    year: rec.year ? String(rec.year) : "", venue: rec.venue || "", doi: rec.doi || u.form.doi,
    cite_format: u.form.cite_format || "",
  };
  // The paper is already in the library without a PDF: attach this one to it.
  const mine = rec.in_library && lib.byId.get(rec.in_library);
  if (mine && !mine.has_pdf) u.attach = rec.in_library;
  u.note = mine && mine.has_pdf ? "This paper is already in your library, with a PDF." : "";
}

function renderAddPdf(message = "") {
  const box = $("#addp-pdf");
  box.innerHTML = "";
  const u = addp.upload;
  box.hidden = !u && !message;
  if (!u) {
    if (message) box.append(el("p", "addp-msg error", message));
    return;
  }
  box.append(el("div", "addp-pdf-head", u.reading ? `Reading ${u.name}…` : u.name));
  if (u.reading) return;

  const f = u.found;
  const bits = [];
  if (f.doi) bits.push(`DOI ${f.doi}`);
  if (f.title) bits.push(`title “${f.title}”`);
  box.append(el("div", "addp-found", bits.length ? `Read from the file: ${bits.join(" and ")}.` : "Nothing identifying in the file."));

  const tiers = el("fieldset", "addp-tiers");
  tiers.append(el("legend", "visually-hidden", "Where it goes"));
  for (const [val, label, hint] of [
    ["open_access", "Open access", "its details are looked up online"],
    ["private", "Private", "stays on this computer"],
  ]) {
    const lab = el("label");
    const r = el("input");
    r.type = "radio";
    r.name = "addp-tier";
    r.value = val;
    r.checked = u.tier === val;
    r.addEventListener("change", () => { u.tier = val; if (val === "open_access" && !u.looked) lookupUpload(); else renderAddPdf(); });
    lab.append(r, el("span", null, label), el("span", "muted", `— ${hint}`));
    tiers.append(lab);
  }
  box.append(tiers);

  if (u.looking) box.append(el("p", "addp-msg", "Looking it up on OpenAlex…"));
  else if (u.candidates && u.candidates.length) {
    const cands = el("div", "addp-cands");
    cands.setAttribute("role", "radiogroup");
    cands.setAttribute("aria-label", "Which paper is it?");
    u.candidates.forEach((rec, i) => {
      const lab = el("label");
      const r = el("input");
      r.type = "radio";
      r.name = "addp-cand";
      r.checked = u.choice === i;
      r.addEventListener("change", () => { chooseCandidate(u, i); renderAddPdf(); });
      lab.append(r, el("span", null, [rec.title, citeLine(shortAuthors(rec.authors), rec.year)].filter(Boolean).join(". ")));
      cands.append(lab);
    });
    box.append(cands);
  } else if (u.tier === "private" && !u.looked && uploadQuery(u)) {
    const look = el("button", null, "Look it up on OpenAlex");
    look.type = "button";
    look.title = "Sends only its DOI or title, never the file";
    look.addEventListener("click", () => lookupUpload(true));
    box.append(look);
  }
  if (u.note) box.append(el("p", "addp-msg", u.note));

  const fields = el("div", "addp-fields");
  const field = (key, label, wide, type = "text") => {
    const lab = el("label", wide ? "wide" : null, label);
    const input = el("input");
    input.type = type;
    input.dataset.field = key;
    input.value = u.form[key] || "";
    input.addEventListener("input", () => { u.form[key] = input.value; });
    lab.append(input);
    fields.append(lab);
  };
  field("title", "Title", true);
  field("authors", "Authors (separated by ;)", true);
  field("year", "Year", false, "number");
  field("venue", "Venue", false);
  field("doi", "DOI", true);
  fields.append(citeFormatField(u.form.cite_format || "", (v) => { u.form.cite_format = v; }));
  const orphans = lib.papers.filter((p) => !p.has_pdf);
  if (orphans.length) {
    const lab = el("label", "wide", "Or attach it to a paper that has no PDF");
    const sel = el("select");
    sel.dataset.field = "attach";
    const none = el("option", null, "— no, add it as a new paper —");
    none.value = "";
    sel.append(none);
    for (const p of orphans) {
      const o = el("option", null, p.title || p.paper_id);
      o.value = p.paper_id;
      o.selected = u.attach === p.paper_id;
      sel.append(o);
    }
    sel.value = u.attach || "";
    sel.addEventListener("change", () => { u.attach = sel.value; renderAddPdf(); });
    lab.append(sel);
    fields.append(lab);
  }
  box.append(fields);

  const acts = el("div", "addp-acts");
  const go = el("button", "primary", u.attach ? "Attach PDF" : "Add paper");
  go.type = "button";
  go.id = "addp-pdf-go";
  go.addEventListener("click", () => commitUpload());
  const cancel = el("button", null, "Cancel");
  cancel.type = "button";
  cancel.addEventListener("click", () => { addp.upload = null; renderAddPdf(); });
  acts.append(go, cancel);
  box.append(acts);
  if (message) box.append(el("p", "addp-msg", message));
}

// How a paper cites its references, if the reader knows (its journal's style):
// read with that style first, so its reference list and in-text citations come
// out right where detection would guess wrong. Detect is the default.
// [value, label, short label (for the narrow Info tab)]
const CITE_FORMATS = [
  ["", "Detect it", "Detect it"],
  ["numeric", "Numbered: [1], [2]… (IEEE, ACM, Vancouver, Nature)", "Numbered [1]"],
  ["author-year", "Author–year: (Smith, 2019) (APA, Harvard, Chicago, Springer)", "Author–year (Smith, 2019)"],
];

function citeFormatSelect(value, onChange, short = false) {
  const sel = el("select", "cite-format");
  for (const [v, t, s] of CITE_FORMATS) {
    const o = el("option", null, short ? s : t);
    o.value = v;
    sel.append(o);
  }
  sel.value = value || "";
  sel.addEventListener("change", () => onChange(sel.value));
  return sel;
}

function citeFormatField(value, onChange) {
  const lab = el("label", "wide", "How it cites its references (its journal's style)");
  const sel = citeFormatSelect(value, onChange);
  sel.dataset.field = "cite_format";
  lab.append(sel);
  return lab;
}

// Changed in a paper's Info: saved, and its reference list read again with it.
async function setCiteFormat(paperId, format) {
  const updated = await api(`/api/papers/${encodeURIComponent(paperId)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cite_format: format }) });
  if (state.paper && state.paper.paper_id === paperId) {
    state.paper.cite_format = format;
    await loadCitations(paperId);
  }
  return updated;
}

async function commitUpload(attachTo) {
  const u = addp.upload;
  if (!u || !u.token) return;
  const attach = attachTo || u.attach;
  const body = attach ? { attach_to: attach } : {
    tier: u.tier,
    title: u.form.title.trim(),
    authors: u.form.authors.split(/;|\n/).map((a) => a.trim()).filter(Boolean),
    year: parseInt(u.form.year, 10) || null,
    venue: u.form.venue.trim(),
    doi: u.form.doi.trim(),
    cite_format: u.form.cite_format || "",
  };
  if (!attach && !body.title) { renderAddPdf("Give it a title."); return; }
  try {
    const out = await api(`/api/add/pdf/${encodeURIComponent(u.token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (out.exists) {
      const p = lib.byId.get(out.exists);
      const name = (p && p.title) || out.exists;
      renderAddPdf(`“${name}” is already in your library${out.has_pdf ? ", with a PDF." : ", without a PDF."}`);
      const acts = $("#addp-pdf .addp-acts");
      const b = el("button", null, out.has_pdf ? "Open it" : "Attach this PDF to it");
      b.type = "button";
      b.addEventListener("click", () => (out.has_pdf ? addpOpen(out.exists) : commitUpload(out.exists)));
      acts.append(b);
      return;
    }
    addp.upload = null;
    renderAddPdf();
    await refreshLibrary();
    renderPapers();
    setStatus(out.attached ? `PDF attached to “${out.title || out.paper_id}”` : `added “${out.title}” — run Reindex to search it`);
    closeAddPaper();
  } catch (e) {
    renderAddPdf((e.status === 409 ? "" : "could not add it: ") + e.message);
  }
}

// ---- Import from Zotero (#106) ---------------------------------------------------

// Zotero 7 serves a local API on this computer (off by default). The dialog
// says how to turn it on when it doesn't answer, lists the collections when it
// does, and imports the chosen ones: items, PDFs and annotations.
const zot = { open: false, back: null, busy: false };

function zotMessage(text, error = false) {
  const body = $("#zot-body");
  body.innerHTML = "";
  body.append(el("p", error ? "addp-msg error" : "addp-msg", text));
  return body;
}

async function openZotero() {
  if (zot.open) return;
  zot.open = true;
  zot.back = document.activeElement;
  $("#zot").hidden = false;
  $("#zot-close").focus();
  await loadZotero();
}

function closeZotero(restoreFocus = true) {
  if (!zot.open) return;
  zot.open = false;
  $("#zot").hidden = true;
  $("#zot-foot").hidden = true;
  if (restoreFocus && zot.back && zot.back.focus) zot.back.focus();
  zot.back = null;
}

async function loadZotero() {
  $("#zot-foot").hidden = true;
  zotMessage("Looking for Zotero on this computer…");
  let st;
  try {
    st = await api("/api/zotero/status");
  } catch (e) {
    zotMessage(looksLikeOldServer(e) ? `Importing from Zotero needs a newer server: ${STALE_SERVER}` : e.message, true);
    return;
  }
  if (!st.ok) {
    const body = zotMessage(st.message, true);
    if (st.reason === "api_off") {
      const steps = el("ol", "zot-steps");
      for (const t of ["In Zotero 7, open Settings (Edit → Settings on Windows and Linux, Zotero → Settings on a Mac).",
        "Go to Advanced.",
        "Tick “Allow other applications on this computer to communicate with Zotero”."]) steps.append(el("li", null, t));
      body.append(steps);
    }
    const again = el("button", "zot-retry", "Check again");
    again.type = "button";
    again.addEventListener("click", loadZotero);
    body.append(again);
    return;
  }
  let cols;
  try {
    cols = (await api("/api/zotero/collections")).collections || [];
  } catch (e) {
    zotMessage(e.message, true);
    return;
  }
  const body = $("#zot-body");
  body.innerHTML = "";
  const list = el("div", "zot-cols");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "Collections to import");
  const row = (label, count, depth, value, all) => {
    const l = el("label", all ? "zot-col all" : "zot-col");
    if (depth) l.style.paddingLeft = `${8 + depth * 18}px`;
    const box = el("input");
    box.type = "checkbox";
    box.value = value;
    l.append(box, el("span", null, label));
    if (count != null) l.append(el("span", "muted", String(count)));
    list.append(l);
    return box;
  };
  const all = row("Everything in My Library", null, 0, "", true);
  const boxes = cols.map((c) => row(c.name || "(untitled)", c.items, c.depth || 0, c.key, false));
  // The whole library includes every collection: one or the other.
  all.addEventListener("change", () => { for (const b of boxes) b.disabled = all.checked; });
  if (!cols.length) all.checked = true;
  body.append(list);
  $("#zot-foot").hidden = false;
}

async function importZotero() {
  if (zot.busy) return;
  const all = $("#zot-body").querySelector(".zot-col.all input");
  const keys = [...document.querySelectorAll("#zot-body .zot-col input")].filter((b) => b.checked && b.value).map((b) => b.value);
  if (!(all && all.checked) && !keys.length) {
    setStatus("Pick a collection to import, or Everything in My Library.", "error");
    return;
  }
  zot.busy = true;
  $("#zot-go").disabled = true;
  zotMessage("Importing from Zotero…");
  try {
    const out = await api("/api/zotero/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ collections: all && all.checked ? [] : keys,
        tier: $("#zot-private").checked ? "private" : "open_access" }),
    });
    const bits = [`${plural(out.items, "item")}: ${out.created} new, ${out.updated} already in your library`];
    if (out.pdfs) bits.push(`${plural(out.pdfs, "PDF")} copied`);
    bits.push(`${plural(out.highlights_added, "highlight")} added`
      + (out.highlights_updated ? `, ${out.highlights_updated} updated` : ""));
    zotMessage(`Imported ${bits.join("; ")}.`);
    $("#zot-foot").hidden = true;
    await refreshLibrary();
    renderPapers();
    // The server adds the imported highlights to search after replying.
    setStatus(`Imported from Zotero: ${bits.join("; ")}. The new highlights are searchable by keyword now.`);
  } catch (e) {
    zotMessage("Import failed: " + e.message, true);
  } finally {
    zot.busy = false;
    $("#zot-go").disabled = false;
  }
}

$("#papers-zotero").addEventListener("click", openZotero);
$("#zot-close").addEventListener("click", () => closeZotero());
$("#zot-go").addEventListener("click", importZotero);
$("#zot").addEventListener("click", (e) => { if (e.target === $("#zot")) closeZotero(); });
$("#zot").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeZotero(); }
});

$("#papers-add").addEventListener("click", openAddPaper);
$("#addp-close").addEventListener("click", () => closeAddPaper());
$("#addp").addEventListener("click", (e) => { if (e.target === $("#addp")) closeAddPaper(); });
$("#addp").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeAddPaper(); }
});
$("#addp-form").addEventListener("submit", (e) => { e.preventDefault(); addpSubmit(); });
// Enter searches; Shift+Enter (or a paste) keeps the newlines BibTeX needs.
$("#addp-q").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !looksLikeBib($("#addp-q").value)) { e.preventDefault(); addpSubmit(); }
});
$("#addp-file").addEventListener("change", (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  uploadAddPdf(file);
});
// A PDF dropped on the dialog's drop zone, or anywhere on the Papers page.
for (const [zone, cls] of [["#addp-drop", "over"], ["#view-papers", "pdf-over"]]) {
  const z = $(zone);
  const hasFile = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
  z.addEventListener("dragover", (e) => { if (hasFile(e)) { e.preventDefault(); z.classList.add(cls); } });
  z.addEventListener("dragleave", () => z.classList.remove(cls));
  z.addEventListener("drop", (e) => {
    z.classList.remove(cls);
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    uploadAddPdf(file);
  });
}

$("#papers-importbib").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = ""; // let the same file be picked again after a fix
  if (!file) return;
  setStatus(`importing ${file.name}…`);
  try {
    const out = await api("/api/import/bib", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: await file.text() }),
    });
    await refreshLibrary();
    renderPapers();
    const bits = [`${out.created} added`];
    if (out.updated) bits.push(`${out.updated} updated`);
    if (out.pdfs) bits.push(`${out.pdfs} PDF(s) attached`);
    // New papers are not searchable until the index is rebuilt.
    setStatus(`${bits.join(", ")} — run Reindex to search them`);
  } catch (err) {
    setStatus("import failed: " + err.message, "error");
  }
});
$("#hls-selnone").addEventListener("click", () => {
  hlsView.selected.clear();
  renderHighlightsView();
});

// Reader panel tabs (arrow keys move between them, per the ARIA tabs pattern).
// Delegated, so every tab in PANEL_TABS is clickable: Outline and Citations
// were each added with a panel but without a click handler of their own, which
// left them reachable by arrow key only.
document.querySelector(".tabs").addEventListener("click", (e) => {
  const tab = e.target && e.target.closest('[role="tab"]');
  if (!tab || !tab.id) return;
  // The open tab folds back into the strip; any tab brings it out again.
  if (tab.getAttribute("aria-selected") === "true" && !panelFolded()) foldPanel();
  else { selectTab("#" + tab.id); rememberReaderTab("#" + tab.id); }
  syncLayoutControls();
});
document.querySelector(".tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  // Wrap around the tab list rather than toggling, now that there are three.
  const ids = PANEL_TABS.map(([tab]) => tab);
  const here = ids.indexOf("#" + (e.target && e.target.id));
  if (here < 0) return;
  const step = e.key === "ArrowRight" ? 1 : -1;
  const next = ids[(here + step + ids.length) % ids.length];
  selectTab(next);
  rememberReaderTab(next);
  $(next).focus();
  e.preventDefault();
});

$("#pg-prev").addEventListener("click", () => gotoPage(state.currentPage - 1));
// Scrolling yourself ends a link's hold on the page.
for (const ev of ["wheel", "pointerdown", "keydown", "touchstart"]) {
  $("#pages").addEventListener(ev, () => { state.pendingPage = null; }, { passive: true });
}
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
  // Ctrl/Cmd + K opens "search or jump to" from anywhere, fields included.
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
    e.preventDefault();
    if (cmdk.open) closeCmdk(); else openCmdk();
    return;
  }
  if (cmdk.open) return; // the palette handles its own keys
  if (keysOpen) {
    // The shortcuts dialog: Esc closes it; Tab stays on its one button.
    if (e.key === "Escape") { closeKeys(); e.preventDefault(); }
    else if (e.key === "Tab") { $("#keys-close").focus(); e.preventDefault(); }
    return;
  }
  // Escape folds the menu laid over a narrow page, back to its toggle.
  if (e.key === "Escape" && narrowState.navOpen) { foldNarrowNav(); $("#nav-toggle").focus(); return; }
  // Markup (#121): Esc closes its menu, then goes back to text selection.
  if (e.key === "Escape" && inkMenuOpen()) { toggleInkMenu(false); $("#ink-btn").focus(); return; }
  if (e.key === "Escape" && ink.tool) { const m = ink.mode; setInkTool(null); inkFab(m).focus(); return; }
  if (e.key === "Escape" && closeInkPop()) return; // a mark's menu
  if (e.key === "Escape" && !$("#papers-more-menu").hasAttribute("hidden")) {
    $("#papers-more-menu").setAttribute("hidden", "");
    $("#papers-more").setAttribute("aria-expanded", "false");
    $("#papers-more").focus();
    return;
  }
  if (e.key === "Escape" && nbMenuOpen) { closeNbMenu(true); return; }
  if (e.key === "Escape" && rowMenu) { closeRowMenu(true); return; }
  if (e.key === "Escape" && currentView === "papers" && papersView.detail) { closePaperDetail(); return; }
  // Escape closes the citation card wherever focus is.
  if (e.key === "Escape" && !$("#cite-card").hidden) {
    hideCiteCard();
    if (t && t.closest && t.closest(".cite-marker")) t.blur();
    return;
  }
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
  // "/" jumps to search from anywhere, like most research tools.
  if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) { openHighlightSearch(); e.preventDefault(); return; }
  if (e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey) { openKeys(); e.preventDefault(); return; }
  if (currentView === "reader" && state.pdfDoc) {
    // Ctrl+Z undoes the last mark made in this session.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
      if (ink.undo.length) { undoInk(); e.preventDefault(); }
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const k = e.key.toLowerCase();
      // M opens Annotate PDF and H the Highlight tool (each with its last
      // drawing tool); M closes either.
      if (k === "m") { if (ink.tool) setInkTool(null); else startInk("annotate"); e.preventDefault(); return; }
      if (k === "h" && !ink.tool) { startInk("highlight"); e.preventDefault(); return; }
      // While marking up, P / H / E pick the pen, highlighter and eraser; the
      // rest of the time they keep their jobs (panel, Equation).
      const pick = ink.tool && { p: "pen", h: "highlighter", e: "eraser" }[k];
      if (pick) { setInkTool(pick); e.preventDefault(); return; }
    }
  }
  // "l" collapses the menu (any view), "p" the reader's panel (#82); the same
  // letters Vision uses for its list.
  if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === "l" || e.key === "L") { toggleNav(); e.preventDefault(); return; }
    if ((e.key === "p" || e.key === "P") && currentView === "reader") {
      togglePanel(); e.preventDefault(); return;
    }
  }
  if (currentView !== "reader" || !state.pdfDoc) return;
  // "n" opens the note editor for the focused highlight, else the first one.
  if (e.key === "n" || e.key === "N") {
    const focused = t && t.closest ? t.closest(".hl") : null;
    const card = focused || $("#highlights .hl");
    if (card) {
      const h = ((state.paper && state.paper.highlights) || [])
        .find((x) => x.id === card.dataset.hid);
      if (h) {
        card.focus();
        toggleHighlightEditor(card, h, state.paperId, () => refreshCurrentPaperMeta());
        e.preventDefault();
        return;
      }
    }
  }
  // "e" starts equation mode (#64).
  if ((e.key === "e" || e.key === "E") && !e.ctrlKey && !e.metaKey && !e.altKey) {
    startEquationCapture();
    e.preventDefault();
    return;
  }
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
// Re-apply the active fit when the page column changes width: a window resize,
// or a collapsed/expanded panel (#82). Goes through applyScale, which keeps the
// reading position anchored (the zoom -> page 1 bug, #53, came from not doing so).
function refitReader() {
  if (!state.fitMode || !state.pages.length) return;
  // Hidden reader: #pages is 0 px wide, so a fit now would shrink to the
  // minimum zoom. Refit when the reader is shown again instead.
  if (currentView !== "reader") { readerNeedsRefit = true; return; }
  // At once for a single change (a panel folding), so the page doesn't sit at
  // the old size first; while changes keep coming (a window being dragged),
  // once more when they stop.
  const width = () => $("#pages").clientWidth;
  let fitWidth = null;
  const refit = () => { fitWidth = width(); if (state.fitMode === "page") fitToPage(); else fitToWidth(); };
  if (!resizeTimer) refit();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    resizeTimer = null;
    if (fitWidth === null || width() !== fitWidth) refit(); // skip a redraw at the same width
  }, 150);
}
// The page column's own width decides the fit: a window resize, the menu or
// the side panel folding all change it. Watched with a ResizeObserver (no
// measuring on resize events); same-width callbacks are skipped.
function observesPages() { return typeof ResizeObserver !== "undefined"; }
if (observesPages()) {
  let lastWidth = -1;
  new ResizeObserver(([entry]) => {
    const w = Math.round(entry.contentRect.width);
    if (w === lastWidth) return;
    lastWidth = w;
    refitReader();
  }).observe($("#pages"));
} else {
  window.addEventListener("resize", refitReader);
}

window.addEventListener("hashchange", () => { route().catch((e) => setStatus(e.message, "error")); });
loadTagVocab(); // tag suggestions; failure is non-fatal
// Which project this is (failure leaves the whole library), then its notes, under Notes.
loadProjects().then(() => { loadWritings(); return loadNotes(); }).catch(() => { /* the notes come with the Notes view */ });
showFlash();
refreshLibrary()
  .catch((e) => setStatus(e.message, "error"))
  .then(() => route())
  .catch((e) => setStatus(e.message, "error"))
  .then(() => checkServices());
