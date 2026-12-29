/**
 * Fixes from the December review, through the real index.html: a link's page
 * survives the reader settling, Esc closes the topmost layer, Page sorts by
 * progress (last opened stays the default and says so), Suggested hides the
 * library's filters, unknown addresses say so, and search starts on keywords
 * when Ollama is off.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load, withRenderedPages } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const P = (id, n) => ({ paper_id: id, title: id.toUpperCase(), authors: ["A. B"], year: 2020, status: "", n_highlights: n, has_pdf: true, tier: "open_access" });

async function papers(reading = {}) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.ctx.localStorage.setItem("monal-reading", JSON.stringify(reading));
  h.ctx.fetch = (url) => {
    if (url === "/api/papers") return ok([P("a", 1), P("b", 2), P("c", 0)]);
    if (url.startsWith("/api/suggested")) return ok([{ title: "X" }]);
    if (url === "/api/status") return ok({ ollama: { state: "stopped" }, index: { highlights: 0, keyword: 0, vectors: 0 }, trash_days: 30 });
    return ok([]);
  };
  await h.run("refreshLibrary()");
  return h;
}
const go = async (h, hash) => { h.win.location.hash = hash; await h.run("route()"); await h.settle(10); };

test("a link's page holds while the reader re-fits, until you scroll yourself", async () => {
  const h = load();
  await h.settle(5);
  const state = h.lex("state");
  state.pdfDoc = h.pdf;
  withRenderedPages(h, 5);
  h.run('currentView = "reader"');
  state.currentPage = 1;
  state.pendingPage = 4;
  h.run("applyScale(1.3)");
  assert.equal(state.currentPage, 4, "the re-fit keeps the page the link asked for");
  h.$("#pages").dispatchEvent({ type: "wheel", preventDefault() {} });
  assert.equal(state.pendingPage, null, "scrolling yourself lets go");
  h.run("gotoPage(2, true)");
  assert.equal(JSON.stringify(state.pages[1].div.scrollCalls.at(-1)), JSON.stringify({ behavior: "auto", block: "start" }));
});

test("Esc closes the topmost layer: More's menu first, then the paper's pane", async () => {
  const h = await papers();
  await go(h, "#/papers");
  h.$("#papers-more").click();
  assert.equal(h.$("#papers-more-menu").hasAttribute("hidden"), false);
  const before = h.lex("papersView").detail;
  const esc = () => h.document.dispatchEvent({ type: "keydown", key: "Escape", target: h.document.body, preventDefault() {} });
  esc();
  assert.equal(h.$("#papers-more-menu").hasAttribute("hidden"), true);
  assert.equal(h.lex("papersView").detail, before, "the pane stays");
  esc();
  assert.equal(h.lex("papersView").detail, null);
});

test("Page sorts by how far you've read; last opened is the default and says so", async () => {
  const h = await papers({ a: { page: 2, pages: 10, t: 3 }, b: { page: 9, pages: 10, t: 1 } });
  await go(h, "#/papers");
  const order = () => [...h.$$("#papers-rows tr[data-pid]")].map((tr) => tr.dataset.pid).join(" ");
  assert.equal(order(), "a b c");
  assert.equal(h.$("#papers-count").textContent, "3 of 3 · last opened first");
  h.$('th[data-sort="progress"] button').click();
  assert.equal(order(), "b a c");
  h.$("#papers-count .ph-sort-reset").click();
  assert.equal(order(), "a b c");
});

test("Suggested hides the library's status filters and count", async () => {
  const h = await papers();
  await go(h, "#/papers/suggested");
  for (const sel of ["#papers-chips", ".ph-has", "#papers-count"]) assert.equal(h.$(sel).hasAttribute("hidden"), true, sel);
  await go(h, "#/papers");
  for (const sel of ["#papers-chips", ".ph-has", "#papers-count"]) assert.equal(h.$(sel).hasAttribute("hidden"), false, sel);
});

test("an unknown address says so and shows Papers; #/home quietly", async () => {
  const h = await papers();
  await go(h, "#/nope");
  assert.match(h.$("#status").textContent, /There's no page at #\/nope/);
  h.run('setStatus("")');
  await go(h, "#/home");
  assert.equal(h.$("#status").textContent, "");
});

test("with Ollama off, Highlights starts on keyword search, unless you chose", async () => {
  const h = await papers();
  await h.run("checkServices()");
  assert.equal(h.lex("hlsView").mode, "keyword");
  assert.equal(h.$('input[name=hmode][value="keyword"]').checked, true);
});
