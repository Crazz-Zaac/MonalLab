/**
 * Papers and Highlights in the redesign (patch 3), through the real index.html:
 * a paper's line reads like a reference (authors (year). Venue), lower-case
 * venues are shown in title case, and highlight cards are margin notes led by
 * their page, with "Open" first among buttons that carry their full names.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const clean = (t) => t.replace(/\s+/g, " ").trim();

async function app() {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  const lib = h.lex("lib");
  lib.papers = [{ paper_id: "liu2019", title: "Hyperbolic Graph Neural Networks", authors: ["Qi Liu", "Douwe Kiela"],
    year: 2019, venue: "neural information processing systems", has_pdf: true, tier: "open_access", n_highlights: 1 }];
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  return h;
}

test("lower-case venues are shown in title case; venues with capitals are left alone", async () => {
  const h = await app();
  assert.equal(h.run('displayVenue("neural information processing systems")'), "Neural Information Processing Systems");
  assert.equal(h.run('displayVenue("journal of the royal society interface")'), "Journal of the Royal Society Interface");
  assert.equal(h.run('displayVenue("ACM SIGKDD Conference")'), "ACM SIGKDD Conference");
  assert.equal(h.run('displayVenue("arXiv")'), "arXiv");
});

test("a paper's line reads like a reference, with the venue in italics", async () => {
  const h = await app();
  h.win.location.hash = "#/papers";
  await h.run("route()");
  await h.settle(5);
  const sub = h.$("#papers-rows .pauthors");
  assert.equal(clean(sub.textContent), "Qi Liu, Douwe Kiela (2019). Neural Information Processing Systems");
  assert.equal(sub.querySelector("em.pvenue").textContent, "Neural Information Processing Systems");
});

test("a highlight card leads with its page; Open comes first and names the page", async () => {
  const h = await app();
  h.run(`window.__card = highlightCard({ id: "h1", paper_id: "liu2019", page: 7, color: "green",
    text: "hyperbolic space embeds trees with low distortion", tags: ["result"] })`);
  const card = h.win.__card;
  assert.equal(card.firstChild.className, "hlc-page");
  assert.equal(card.firstChild.textContent, "p. 7");
  assert.ok(card.style.getPropertyValue("--hl-c"));
  const actions = [...card.querySelector(".hlc-actions").children].map((b) => b.textContent);
  assert.deepEqual(actions, ["Open", "Copy as quote", "Copy as citation", "To notebook", "Note ✎", "Delete"]);
  assert.equal(card.querySelector("a.open").getAttribute("aria-label"), "Open at page 7");
  assert.equal(/p\.\s?7/.test(card.querySelector(".hlc-meta").textContent), false, "the page is not repeated");
});

// --- Delete from the Highlights page ---------------------------------------------------------

const HLS = [
  { id: "h1", paper_id: "liu2019", title: "Hyperbolic Graph Neural Networks", page: 2, color: "yellow",
    text: "hyperbolic space embeds trees", tags: [], note: "" },
  { id: "h2", paper_id: "liu2019", title: "Hyperbolic Graph Neural Networks", page: 5, color: "green",
    text: "the output of a hyperbolic GNN", tags: [], note: "for chapter 2" },
];

async function highlightsPage({ fail = false } = {}) {
  const h = await app();
  let hls = HLS.map((x) => ({ ...x }));
  const asked = [];
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    asked.push(`${method} ${url}`);
    let status = 200;
    let reply = [];
    if (method === "DELETE") {
      if (fail) status = 500;
      else hls = hls.filter((x) => !url.endsWith("/" + x.id));
      reply = fail ? { detail: "disk full" } : { n_highlights: hls.length, entry: "trash-" + url.split("/").pop() };
    } else if (method === "POST" && url.startsWith("/api/trash/")) {
      hls = HLS.map((x) => ({ ...x })); // the one deleted is back
      reply = { kind: "highlight", restored: ["h1"], index: { added: 1, note: "" } };
    } else if (url.startsWith("/api/highlights")) reply = hls;
    else if (url.startsWith("/api/papers")) reply = [{ paper_id: "liu2019", title: "Hyperbolic Graph Neural Networks",
      authors: [], year: 2019, has_pdf: true, tier: "open_access", n_highlights: hls.length }];
    return Promise.resolve({ ok: status < 400, status, statusText: status < 400 ? "OK" : "Error",
      json: () => Promise.resolve(reply) });
  };
  h.lex("lib").highlights = hls.map((x) => ({ ...x }));
  h.run('hlsView.group = "list"');
  h.win.location.hash = "#/highlights";
  await h.run("route()");
  await h.settle(5);
  return { h, asked };
}
const cardIds = (h) => [...h.$$("#hls-list .hlc")].map((c) => c.querySelector("a.open").href);
const delOf = (h, i) => [...h.$$("#hls-list .hlc")][i].querySelector(".del");

test("Delete takes two clicks; the first only arms it", async () => {
  const { h, asked } = await highlightsPage();
  assert.equal(h.$$("#hls-list .hlc").length, 2);
  const del = delOf(h, 0);
  assert.equal(del.textContent, "Delete");
  del.click();
  await h.settle(5);
  assert.equal(del.textContent, "Delete?");
  assert.ok(del.classList.contains("confirm"));
  assert.equal(asked.filter((a) => a.startsWith("DELETE")).length, 0, "nothing deleted yet");
  // A note is lost with the highlight, so the armed button says so.
  delOf(h, 1).click();
  assert.equal(delOf(h, 1).textContent, "Delete with its note?");
});

test("the second click deletes it: gone from the list and the counts, focus on the next card", async () => {
  const { h, asked } = await highlightsPage();
  h.run('hlsView.selected.add(hlKey(lib.highlights[0]))');
  delOf(h, 0).click();
  delOf(h, 0).click();
  await h.settle(15);
  assert.ok(asked.includes("DELETE /api/papers/liu2019/highlights/h1"), asked.join("\n"));
  assert.equal(h.$$("#hls-list .hlc").length, 1);
  assert.match(cardIds(h)[0], /hl=h2/);
  assert.equal(h.$("#nav-highlights").textContent, "1");
  assert.equal(h.run("hlsView.selected.size"), 0, "no longer picked for copying");
  assert.match(h.$("#status").textContent, /^Highlight moved to the trash\. Undo$/);
  assert.equal(h.document.activeElement === h.$("#hls-list .hlc a.open"), true, "focus is on the next card");
});

test("a failed delete keeps the highlight and says why", async () => {
  const { h } = await highlightsPage({ fail: true });
  delOf(h, 0).click();
  delOf(h, 0).click();
  await h.settle(10);
  assert.equal(h.$$("#hls-list .hlc").length, 2);
  assert.match(h.$("#status").textContent, /could not delete the highlight/);
  assert.equal(h.$("#status").getAttribute("data-kind"), "error");
  assert.equal(delOf(h, 0).disabled, false);
});

test("Undo in the message puts the highlight back", async () => {
  const { h, asked } = await highlightsPage();
  delOf(h, 0).click();
  delOf(h, 0).click();
  await h.settle(15);
  assert.equal(h.$$("#hls-list .hlc").length, 1);
  h.$("#status .status-undo").click();
  await h.settle(15);
  assert.ok(asked.includes("POST /api/trash/trash-h1/restore"), asked.join("\n"));
  assert.equal(h.$$("#hls-list .hlc").length, 2);
  assert.equal(h.$("#status").textContent, "Restored.");
});

// --- The Trash page ------------------------------------------------------------------------

const DAY = 86400000;
async function trashPage(entries) {
  const h = await app();
  const asked = [];
  let list = entries.map((x) => ({ ...x }));
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    asked.push(`${method} ${url}`);
    let reply = [];
    if (url === "/api/trash/settings") reply = { days: 30 };
    else if (url === "/api/trash") reply = list;
    else if (method === "POST" && url.startsWith("/api/trash/")) {
      const entry = decodeURIComponent(url.split("/")[3]);
      const m = list.find((x) => x.entry === entry);
      list = list.filter((x) => x.entry !== entry);
      reply = { ...m, restored: ["x"], index: { added: 0, note: "not searchable yet (Ollama is down); Reindex to add it" } };
    } else if (url.startsWith("/api/papers")) reply = [];
    else if (url.startsWith("/api/highlights")) reply = [];
    return Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(reply) });
  };
  h.win.location.hash = "#/trash";
  await h.run("route()");
  await h.settle(10);
  return { h, asked };
}

test("the Trash page lists what was deleted and when each goes for good", async () => {
  const now = Date.now();
  const iso = (t) => new Date(t).toISOString();
  const { h } = await trashPage([
    { entry: "e1", kind: "highlight", paper_id: "liu2019", title: "Hyperbolic Graph Neural Networks",
      deleted_at: iso(now - 2 * 3600000), expires_at: iso(now - 2 * 3600000 + 30 * DAY),
      highlight: { id: "h1", page: 4, text: "hyperbolic space embeds trees" } },
    { entry: "e2", kind: "paper", paper_id: "kipf2017", title: "GCN", n_highlights: 3,
      deleted_at: iso(now - 28 * DAY), expires_at: iso(now + 2 * DAY - 60000) },
  ]);
  assert.equal(h.$("#tr-h").textContent, "Trash");
  assert.equal(h.document.title, "Trash · MonalLab");
  assert.equal(h.$("#nav-trash-link").getAttribute("aria-current"), "page");
  assert.equal(h.$("#tr-count").textContent, "2 items");
  assert.match(clean(h.$("#tr-intro").textContent), /stay here for 30 days, then they are deleted for good/);
  const rows = [...h.$$("#tr-list .tr-row")];
  assert.deepEqual(rows.map((r) => r.querySelector(".tr-kind").textContent), ["Highlight", "Paper"]);
  assert.equal(rows[0].querySelector(".tr-quote").textContent, "hyperbolic space embeds trees");
  assert.equal(rows[0].querySelector(".tr-from").textContent, "Hyperbolic Graph Neural Networks, p. 4");
  assert.equal(clean(rows[0].querySelector(".tr-when").textContent), "Deleted 2 h ago. Deleted for good in 30 days");
  assert.equal(rows[1].querySelector(".tr-from").textContent, "with 3 highlights");
  // Close to the end it says so, in the notice colour.
  assert.equal(rows[1].querySelector(".tr-soon").textContent, "Deleted for good in 2 days");
});

test("Restore on the Trash page puts it back and says when search needs a Reindex", async () => {
  const now = new Date().toISOString();
  const { h, asked } = await trashPage([
    { entry: "e1", kind: "highlight", paper_id: "liu2019", title: "HGNN", deleted_at: now, expires_at: now,
      highlight: { id: "h1", page: 4, text: "trees" } },
  ]);
  const btn = h.$("#tr-list .tr-act");
  assert.equal(btn.getAttribute("aria-label"), "Restore highlight from HGNN");
  btn.click();
  await h.settle(15);
  assert.ok(asked.includes("POST /api/trash/e1/restore"));
  assert.equal(h.$("#tr-list .tr-empty").textContent, "Nothing in the trash.");
  assert.match(h.$("#status").textContent, /Restored\. Reindex/);
});
