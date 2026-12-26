/**
 * Search that says what it could do, and the Settings page, through the real
 * index.html: the Highlights page names a keyword fallback (Ollama off, or
 * nothing indexed by meaning) and an index not built yet, with the fix; the
 * Settings page reports Ollama, the index and the library from /api/status,
 * and the Settings link is marked while search is limited.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const clean = (t) => t.replace(/\s+/g, " ").trim();
const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const HLS = [{ id: "h1", paper_id: "weber2019", title: "Essential guidelines", page: 2, color: "yellow",
  text: "A good benchmarking study is neutral.", tags: [] }];

async function searching(reply, q = "benchmark") {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  const lib = h.lex("lib");
  lib.papers = [{ paper_id: "weber2019", title: "Essential guidelines", authors: ["L. Weber"], year: 2019,
    has_pdf: true, tier: "open_access", n_highlights: 1 }];
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  lib.highlights = HLS.map((x) => ({ ...x }));
  const asked = [];
  h.ctx.fetch = (url, opts = {}) => {
    asked.push(`${opts.method || "GET"} ${url}`);
    if (url.startsWith("/api/search")) return ok(reply);
    if (url === "/api/reindex") return ok({ indexed: 1, vectors: 0, note: "Could not reach Ollama" });
    return ok([]);
  };
  h.run('hlsView.mode = "semantic"');
  h.win.location.hash = "#/highlights?q=" + encodeURIComponent(q);
  await h.run("route()");
  await h.settle(10);
  return { h, asked };
}
const hit = { paper_id: "weber2019", id: "h1", text: HLS[0].text, page: 2, score: 1.2, tags: "" };

test("with Ollama off, search by meaning shows keyword matches and says so", async () => {
  const { h } = await searching({ results: [hit], mode: "keyword", fallback: "ollama", note: "x", indexed: 1 });
  assert.equal(clean(h.$(".search-notice").textContent),
    "Search by meaning needs Ollama, which isn't running, so these are keyword matches. Settings.");
  assert.equal(h.$(".search-notice a").href, "#/settings");
  assert.equal(h.$$("#hls-list .hlc").length, 1);
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), true);
});

test("with nothing indexed by meaning yet, the same, for its own reason", async () => {
  const { h } = await searching({ results: [hit], mode: "keyword", fallback: "no-vectors", note: "", indexed: 1 });
  assert.match(clean(h.$(".search-notice").textContent), /^Your highlights aren't indexed by meaning yet/);
});

test("an index not built yet offers Reindex, not 'no matches'", async () => {
  const { h, asked } = await searching({ results: [], mode: "semantic", fallback: null, note: "", indexed: 0 });
  assert.equal(clean(h.$(".search-notice").textContent), "Your highlights aren't indexed for search yet. Reindex now");
  assert.equal(/No highlights match/.test(h.$("#hls-list").textContent), false);
  h.$(".search-notice button").click();
  await h.settle(10);
  assert.ok(asked.includes("POST /api/reindex"));
  assert.match(h.$("#status").textContent, /Indexed 1 highlight for keyword search\. Search by meaning needs Ollama/);
});

test("a search that finds nothing says what it searched for; an older server's list still works", async () => {
  const none = await searching({ results: [], mode: "semantic", fallback: null, note: "", indexed: 3 }, "zebra");
  assert.equal(none.h.$(".search-notice"), null);
  assert.match(none.h.$("#hls-list").textContent, /No highlights match “zebra”\./);
  const old = await searching([hit]);
  assert.equal(old.h.$$("#hls-list .hlc").length, 1);
  assert.equal(old.h.$(".search-notice"), null);
});

// --- Settings ----------------------------------------------------------------------------

const STATUS = (over = {}) => ({
  version: "0.9.0",
  ollama: { state: "off", url: "http://localhost:11434", model: "nomic-embed-text", models: [] },
  index: { highlights: 31, keyword: 31, vectors: 0, error: "" },
  library: { root: "/home/rabin/research", literature: "/home/rabin/research/literature", papers: 6,
    index_file: "/home/rabin/research/.monal/index.db" },
  trash_days: 30, trash_items: 1, ...over,
});

async function settings(status) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.ctx.fetch = (url) => ok(url === "/api/status" ? status : []);
  h.win.location.hash = "#/settings";
  await h.run("route()");
  await h.settle(10);
  return h;
}
// "Label: value", from each row's two parts.
const rows = (h, box) => [...h.$$(`${box} .st-row`)].map((r) =>
  `${r.querySelector(".st-k").textContent}: ${clean(r.querySelector(".st-v").textContent)}`);

test("Settings says Ollama is off, what still works, and how to start it", async () => {
  const h = await settings(STATUS());
  assert.equal(h.document.title, "Settings · MonalLab");
  assert.equal(h.$("#nav-settings-link").getAttribute("aria-current"), "page");
  const [ollama, index] = rows(h, "#st-search");
  assert.match(ollama, /^Ollama: Not running at http:\/\/localhost:11434\. Search by meaning .* keyword search doesn't\./);
  assert.match(ollama, /Start it with ollama serve, then Reindex\./);
  assert.match(index, /^Search index: 31 of 31 highlights searchable by keyword, 0 by meaning\./);
  assert.equal(h.$("#st-search button").className, "primary", "Reindex is the thing to do");
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), true);
  assert.deepEqual(rows(h, "#st-library").map((r) => r.split(":")[0]), ["Folder", "Papers", "Index file"]);
  assert.equal(h.$("#st-days").value, "30", "the trash has its own section");
  assert.equal(h.$("#st-about").textContent, "MonalLab 0.9.0");
});

test("with Ollama running and the index complete, nothing is marked", async () => {
  const h = await settings(STATUS({
    ollama: { state: "running", url: "http://localhost:11434", model: "nomic-embed-text", models: ["nomic-embed-text:latest"] },
    index: { highlights: 31, keyword: 31, vectors: 31, error: "" },
  }));
  const [ollama, index] = rows(h, "#st-search");
  assert.equal(ollama, "Ollama: Running at http://localhost:11434, with nomic-embed-text.");
  assert.match(index, /31 of 31 highlights searchable by keyword, 31 by meaning\.\s*Reindex$/);
  assert.equal(h.$("#st-search button").className, "", "Reindex is there, but not pressed on you");
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), false);
});

test("a model that isn't pulled says which one and how", async () => {
  const h = await settings(STATUS({
    ollama: { state: "model-missing", url: "http://localhost:11434", model: "nomic-embed-text", models: ["llama3"] } }));
  assert.match(rows(h, "#st-search")[0], /but without nomic-embed-text.*Get it with ollama pull nomic-embed-text, then Reindex\./);
});

test("the theme picker on Settings sets the theme and shows which is on", async () => {
  const h = await settings(STATUS());
  h.$('[data-theme-pick="night"]').click();
  assert.equal(h.document.documentElement.getAttribute("data-theme"), "night");
  assert.deepEqual([...h.$$("[data-theme-pick]")].map((b) => b.getAttribute("aria-checked")), ["false", "false", "true"]);
});

// The dot is there from the start: the app asks /api/status once it has loaded,
// not only when Settings is opened or a search falls back.
test("at start-up the app asks what's up and marks the Settings link if search is limited", async () => {
  const h = load();
  await h.settle(10);
  assert.ok(h.calls.fetches.some((f) => f.url === "/api/status"), "asked once it had loaded");
  // The harness's default reply (a list) isn't a status: nothing is marked, nothing breaks.
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), false);
  const answer = (status) => { h.ctx.fetch = (url) => ok(url === "/api/status" ? status : []); };
  answer(STATUS());
  await h.run("checkServices()");
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), true, "Ollama off");
  answer(STATUS({ ollama: { state: "running", url: "u", model: "m", models: ["m"] },
    index: { highlights: 31, keyword: 31, vectors: 31, error: "" } }));
  await h.run("checkServices()");
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), false, "all well");
  answer(STATUS({ ollama: { state: "running", url: "u", model: "m", models: ["m"] },
    index: { highlights: 31, keyword: 31, vectors: 29, error: "" } }));
  await h.run("checkServices()");
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), true, "two not searchable by meaning");
  h.ctx.fetch = () => Promise.reject(new Error("offline"));
  await h.run("checkServices()");
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), true, "a failed check changes nothing");
});

test("an index made before the model's search prefixes asks for one Reindex (#116)", async () => {
  const h = await settings(STATUS({ index: { highlights: 3, keyword: 3, vectors: 3, error: "", outdated: true } }));
  const row = rows(h, "#st-search")[1];
  assert.match(row, /Built before MonalLab used the search prefixes this model expects\./);
  assert.match(row, /Reindex once \(with Ollama running\) for better results by meaning\./);
  const re = [...h.$$("#st-search button")].find((b) => b.textContent === "Reindex");
  assert.equal(re.className, "primary");
  assert.equal(h.$("#nav-settings-link").hasAttribute("data-degraded"), true);
});
