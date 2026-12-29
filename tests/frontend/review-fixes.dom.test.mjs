/**
 * Fixes from the design review (patch 5), through the real index.html:
 * narrow screens (the menu as icons, laid over the page when expanded; the
 * reader's panel folded), the citation graph when OpenAlex can't be reached,
 * the Add paper dialog closing when the page changes, reference-style lines,
 * the map's colours from the theme and the paper detail panel.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const clean = (t) => t.replace(/\s+/g, " ").trim();
const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });

async function app({ width = 1440 } = {}) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.ctx.matchMedia = (q) => ({ matches: width <= Number(q.match(/max-width: (\d+)px/)[1]), addEventListener() {} });
  const lib = h.lex("lib");
  lib.papers = [{ paper_id: "liu2019", title: "Hyperbolic Graph Neural Networks", authors: ["Qi Liu", "Douwe Kiela"],
    year: 2019, venue: "neural information processing systems", has_pdf: true, tier: "open_access", n_highlights: 2 }];
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  lib.highlights = [];
  return h;
}
const attr = (h, name) => h.document.documentElement.getAttribute(name);

// --- Narrow screens ----------------------------------------------------------------------

test("on a narrow screen the menu is icons, whatever is saved", async () => {
  const h = await app({ width: 390 });
  h.ctx.localStorage.setItem("monal-nav", "open");
  h.run('showView("papers")');
  assert.equal(attr(h, "data-nav"), "rail");
  assert.equal(attr(h, "data-nav-over"), null);
});

test("expanded there, it lies over the page, saves nothing, and folds again on the next page", async () => {
  const h = await app({ width: 390 });
  h.run('showView("papers")');
  h.run("toggleNav()");
  assert.equal(attr(h, "data-nav"), null);
  assert.equal(attr(h, "data-nav-over"), "");
  assert.equal(h.ctx.localStorage.getItem("monal-nav"), null, "a narrow screen doesn't change the saved menu");
  h.run('showView("highlights")');
  assert.equal(attr(h, "data-nav"), "rail");
  assert.equal(attr(h, "data-nav-over"), null);
});

test("the laid-over menu folds for the keyboard too: Escape, or focus moving to the page", async () => {
  const h = await app({ width: 390 });
  const focusin = (node) => {
    node.focus(); // the fake DOM fires nothing on focus: hand the document what a browser would
    h.document.dispatchEvent(h.makeEvent("focusin", { target: node, bubbles: true }));
  };
  h.run('showView("papers")');
  h.run("toggleNav()");
  focusin(h.$("#app-nav .navlink"));
  assert.equal(attr(h, "data-nav-over"), "", "moving within the menu keeps it open");
  h.document.dispatchEvent(h.makeEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(attr(h, "data-nav-over"), null, "Escape folds it");
  assert.equal(attr(h, "data-nav"), "rail");
  assert.equal(h.document.activeElement.id, "nav-toggle", "focus goes back to the toggle");

  h.run("toggleNav()");
  focusin(h.$("#papers-q"));
  assert.equal(attr(h, "data-nav-over"), null, "focus on the page beside it folds it");
  assert.equal(h.ctx.localStorage.getItem("monal-nav"), null, "and nothing is saved");
});

test("on a wide screen the saved menu applies as before", async () => {
  const h = await app({ width: 1440 });
  h.run('showView("papers")');
  assert.equal(attr(h, "data-nav"), null);
  h.run("toggleNav()");
  assert.equal(attr(h, "data-nav"), "rail");
  assert.equal(h.ctx.localStorage.getItem("monal-nav"), "rail");
});

test("on a narrow screen the reader's panel starts folded, once, and a choice stays", async () => {
  const h = await app({ width: 600 });
  h.run('showView("reader")');
  assert.equal(attr(h, "data-panel"), "folded");
  h.document.documentElement.removeAttribute("data-panel"); // the reader opens it again
  h.run('showView("papers")');
  h.run('showView("reader")');
  assert.equal(attr(h, "data-panel"), null, "not folded a second time");
  const wide = await app({ width: 1440 });
  wide.run('showView("reader")');
  assert.equal(wide.document.documentElement.getAttribute("data-panel"), null);
});

// --- The citation graph offline ------------------------------------------------------------

test("when OpenAlex can't be reached the Citations tab says so, offers Retry and keeps the detail", async () => {
  const h = await app();
  h.run('state.paperId = "liu2019"');
  const asked = [];
  let online = false;
  h.ctx.fetch = (url) => {
    asked.push(url);
    return ok(online
      ? { paper_id: "liu2019", error: "", references: [], cited_by: [] }
      : { paper_id: "liu2019", error: "OpenAlex request failed: <urlopen error timed out>", error_kind: "offline",
        references: [], cited_by: [] });
  };
  await h.run('loadCitegraph("liu2019")');
  await h.settle(5);
  assert.match(clean(h.$("#citegraph").textContent), /^Couldn't reach OpenAlex, so this paper's references and citing papers can't be shown\./);
  assert.equal(h.$("#citegraph details code").textContent, "OpenAlex request failed: <urlopen error timed out>");
  online = true;
  h.$("#citegraph .cg-error button").click();
  await h.settle(10);
  assert.equal(asked.filter((u) => u.includes("/citegraph")).length, 2);
  assert.equal(h.$("#citegraph .cg-error"), null);
});

test("other citation-graph errors read as a sentence", async () => {
  const h = await app();
  h.run('state.paperId = "liu2019"');
  h.ctx.fetch = () => ok({ error: "no DOI on this paper, so OpenAlex can't be asked", references: [], cited_by: [] });
  await h.run('loadCitegraph("liu2019")');
  await h.settle(5);
  assert.equal(clean(h.$("#citegraph").textContent), "No DOI on this paper, so OpenAlex can't be asked.");
  assert.equal(h.$("#citegraph button"), null);
});

// --- Dialogs, lines, colours ------------------------------------------------------------

test("the Add paper dialog closes when the page changes", async () => {
  const h = await app();
  h.ctx.fetch = () => ok([]);
  h.run("openAddPaper()");
  assert.equal(h.$("#addp").hidden, false);
  h.win.location.hash = "#/highlights";
  await h.run("route()");
  await h.settle(5);
  assert.equal(h.$("#addp").hidden, true);
});

test("records read like references: Liu et al. (2019). Venue", async () => {
  const h = await app();
  assert.equal(h.run('citeLine(firstAuthor(["Qi Liu", "Douwe Kiela"]), 2019, "neural information processing systems")'),
    "Qi Liu et al. (2019). Neural Information Processing Systems");
  assert.equal(h.run('citeLine("", 2019, "")'), "(2019)");
  assert.equal(h.run('citeLine("Kipf", null, "ICLR")'), "Kipf. ICLR");
});

test("the map's status colours are the status pills' tokens", async () => {
  const h = await app();
  // No CSS here, so the fallbacks show which token each status uses.
  assert.deepEqual(["", "to-read", "skimmed", "read", "cited"].map((s) => h.run(`mapStatusColor(${JSON.stringify(s)})`)),
    ["#9ea3bb", "#7aa7f5", "#d6a466", "#5cc88a", "#8f98ff"]);
});

test("the paper detail panel reads like a reference, with where you are in it as a list", async () => {
  const h = await app();
  h.ctx.fetch = () => ok({ paper_id: "liu2019", highlights: [
    { id: "h1", page: 2, color: "green", text: "trees embed with low distortion", tags: ["result", "method"], created_at: "2026-12-20" }] });
  h.ctx.localStorage.setItem("monal-reading", JSON.stringify({ liu2019: { page: 3, pages: 12, t: Date.now() - 3 * 3600000 } }));
  h.lex("showPaperDetail")("liu2019");
  await h.settle(10);
  assert.equal(clean(h.$("#paper-detail .pd-authors").textContent), "Qi Liu, Douwe Kiela (2019). Neural Information Processing Systems");
  const dl = [...h.$$("#paper-detail .pd-dl dt")].map((dt) => dt.textContent);
  assert.deepEqual(dl.slice(0, 1), ["Venue"]);
  const reading = [...h.$$("#paper-detail .pd-dl dd")][dl.indexOf("Reading")].textContent;
  assert.match(reading, /page 3 of 12; opened 3 h ago$/);
  assert.equal(h.$("#paper-detail .pd-open").textContent, "Continue on page 3");
  assert.equal(h.$("#paper-detail .pd-stat"), null);
  assert.equal(h.$("#paper-detail .pd-hl small").textContent, "p. 2, result, method");
  assert.match(h.$("#paper-detail .pd-label a").textContent, /^See all 2$/);
});
