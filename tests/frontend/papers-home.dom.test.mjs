/**
 * Papers as the home page, through the real index.html: a timeline of topics
 * by year (status as fill, highlights as size, the picked paper ringed), the
 * list with how far you've read and a tick per highlight, the paper you read
 * last in the pane, and the next steps of the review from your own data.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const P = (id, year, status, n, extra = {}) => ({ paper_id: id, title: id.toUpperCase(), authors: [`A. ${id}`], year, status,
  n_highlights: n, has_pdf: true, tier: "open_access", ...extra });
const PAPERS = [P("liu2019", 2019, "skimmed", 12), P("weber2019", 2019, "to-read", 11), P("kipf2017", 2017, "read", 1),
  P("nil2022", 2022, "", 0, { authors: [] })];
const MAP = { mode: "embed", clusters: [{ id: 0, label: "graph learning, gnn", size: 3 }, { id: 1, label: "time series", size: 1 }],
  papers: [{ paper_id: "liu2019", cluster: 0 }, { paper_id: "weber2019", cluster: 0 }, { paper_id: "kipf2017", cluster: 0 },
    { paper_id: "nil2022", cluster: 1 }],
  suggested: [{ title: "GraphSAGE", year: 2017, via: ["kipf2017"], cited_by_library: 2 }] };
const HLS = [{ paper_id: "liu2019", id: "h1", tags: ["claim"] }, { paper_id: "liu2019", id: "h2", tags: ["dataset"] },
  { paper_id: "weber2019", id: "h3", tags: ["dataset"] }];

async function app({ reading = {} } = {}) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.ctx.localStorage.setItem("monal-reading", JSON.stringify(reading));
  h.ctx.fetch = (url) => {
    if (url === "/api/papers") return ok(PAPERS);
    if (url === "/api/map") return ok(MAP);
    if (url === "/api/claims") return ok({ question: "", claims: [] });
    if (url === "/api/matrix") return ok({ columns: [], rows: [] });
    if (url === "/api/highlights") return ok(HLS);
    if (url.startsWith("/api/suggested")) return ok([{ title: "GraphSAGE" }, { title: "ChebNet" }]);
    if (url.startsWith("/api/papers/")) return ok({ ...PAPERS[0], highlights: [] });
    return ok([]);
  };
  await h.run("refreshLibrary()");
  h.win.location.hash = "#/home";
  await h.run("route()");
  await h.settle(20);
  return h;
}

test("the timeline: a row per topic, a circle per paper, its status as its fill", async () => {
  const h = await app();
  assert.equal(h.$("#papers-h").textContent, "Your literature, 2017 to 2022");
  assert.deepEqual([...h.$$("#papers-tl-chart .tl-topic")].map((t) => t.textContent), ["Graph learning, gnn", "Time series"]);
  const dots = Object.fromEntries([...h.$$("#papers-tl-chart .tl-paper")].map((g) =>
    [g.getAttribute("data-pid"), g.querySelector(".tl-dot").getAttribute("class")]));
  assert.deepEqual(dots, { liu2019: "tl-dot skimmed", weber2019: "tl-dot to-read", kipf2017: "tl-dot read", nil2022: "tl-dot none" });
  assert.equal(h.$$("#papers-tl-chart .tl-half").length, 1, "skimmed is half filled");
  assert.equal(h.$$("#papers-tl-chart .tl-dot.suggested").length, 1, "a suggestion, in its citing paper's row");
  // More highlights, a bigger circle.
  const r = (pid) => Number(h.$(`#papers-tl-chart [data-pid="${pid}"] .tl-dot`).getAttribute("r"));
  assert.ok(r("liu2019") > r("kipf2017") && r("kipf2017") > r("nil2022"));
});

test("the paper read last is in the pane, ringed in the timeline; a circle picks another", async () => {
  const h = await app({ reading: { weber2019: { page: 2, pages: 12, t: Date.now() - 60000 } } });
  assert.equal(h.$("#paper-detail").hidden, false);
  assert.equal(h.$("#paper-detail .pd-title").textContent, "WEBER2019");
  assert.equal(h.$("#paper-detail .pd-open").textContent, "Continue on page 2");
  assert.equal(h.$("#papers-tl-chart .tl-paper.picked").getAttribute("data-pid"), "weber2019");
  assert.ok(h.$("#papers-tl-chart .tl-paper.picked .tl-ring"));
  h.$('#papers-tl-chart [data-pid="kipf2017"]').click();
  await h.settle(5);
  assert.equal(h.$("#paper-detail .pd-title").textContent, "KIPF2017");
  assert.equal(h.$("#papers-rows tr.selected").dataset.pid, "kipf2017");
});

test("the list: how far you've read, and a tick per highlight up to twelve", async () => {
  const h = await app({ reading: { liu2019: { page: 1, pages: 12, t: Date.now() } } });
  const row = (pid) => h.$(`#papers-rows tr[data-pid="${pid}"]`);
  assert.equal(row("liu2019").querySelector(".page-n").textContent, "1 of 12");
  assert.equal(row("weber2019").querySelector(".page-cell").textContent, "—");
  assert.equal(row("liu2019").querySelectorAll(".hl-tick").length, 12);
  assert.equal(row("kipf2017").querySelectorAll(".hl-tick").length, 1);
  assert.deepEqual([...h.$$(".ptable thead th")].map((t) => t.textContent.trim()), ["Title", "Status", "Page", "Highlights", "Actions"]);
});

test("next in your review comes from your own data, as links that do it", async () => {
  const h = await app();
  await h.settle(20);
  const steps = [...h.$$("#paper-detail .pd-step")].map((a) => a.querySelector(".pd-step-t").textContent + " | " + a.querySelector(".pd-step-p").textContent);
  assert.deepEqual(steps, [
    "Make your first claim | One highlight in liu2019 (2019) is tagged “claim”",
    "Fill the synthesis table | “dataset” can become a column",
    "Review 2 suggested papers | Your papers cite them and you don't have them yet",
  ]);
  assert.match(h.$("#paper-detail .pd-nudge p").textContent, /haven't used any of them in a claim or a table yet/);
});

test("the many actions live behind More; New note asks which kind, or one on the paper picked", async () => {
  const h = await app();
  assert.equal(h.$("#papers-more-menu").hasAttribute("hidden"), true);
  h.$("#papers-more").click();
  assert.equal(h.$("#papers-more-menu").hasAttribute("hidden"), false);
  assert.deepEqual([...h.$$("#papers-more-menu button")].filter((b) => !b.hasAttribute("hidden")).map((b) => b.textContent),
    ["Import from Zotero", "Copy bibliography", "Export .bib", "Check arXiv"]);
  h.$("#ph-newnote").click();
  // The paper read last is picked in the pane: a note on it opens beside it.
  assert.deepEqual([...h.$$(".nb-menu .nb-menu-label")].map((x) => x.textContent), ["On the paper picked", "Typed note", "Handwritten note"]);
  h.$$(".nb-menu button")[0].click();
  assert.match(h.ctx.location.hash, /^#\/paper\//);
  assert.equal(h.ctx.localStorage.getItem("monal-reader-tab"), "#tab-notes");
});
