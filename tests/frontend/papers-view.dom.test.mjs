/**
 * The Papers view and its place in the menu, driven through the real
 * index.html: an open paper belongs to Papers, "Resume" leads back to it,
 * filters combine, headers sort, and a row's actions sit behind "⋯".
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPERS = [
  { paper_id: "a", title: "Alpha", authors: ["A. One"], year: 2017, venue: "ICLR", status: "to-read", n_highlights: 1, has_pdf: true },
  { paper_id: "b", title: "Beta", authors: ["B. Two"], year: 2019, venue: "", status: "to-read", n_highlights: 5, has_pdf: false },
  { paper_id: "c", title: "Gamma", authors: [], year: null, venue: "", status: "skimmed", n_highlights: 3, has_pdf: false },
];

async function app() {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location; // app.js uses the bare globals
  h.ctx.history = { replaceState: (_s, _t, url) => { h.win.location.hash = url; } };
  h.reply({ json: PAPERS });
  await h.lex("refreshLibrary")();
  h.lex("showView")("papers");
  h.lex("renderPapers")();
  return h;
}

const titles = (h) => [...h.$$("#papers-rows .ptitle")].map((a) => a.textContent);
const route = (h, qs) => {
  h.lex("readPapersRoute")(new URLSearchParams(qs));
  h.lex("renderPapers")();
};

test("an open paper marks Papers in the menu; the reader has no entry of its own", async () => {
  const h = await app();
  const papers = h.$('.navlink[data-view="papers"]');
  assert.equal(h.$$('.navlink[data-view="reader"]').length, 0);
  assert.equal(papers.getAttribute("aria-current"), "page");
  h.lex("showView")("reader");
  assert.equal(papers.getAttribute("aria-current"), "true");
  h.lex("showView")("home");
  assert.equal(papers.getAttribute("aria-current"), null);
});

test("Resume leads to the last paper read; hidden when there is none or it is open", async () => {
  const h = await app();
  const link = h.$("#nav-reader");
  assert.equal(link.hidden, true, "nothing read yet");

  h.lex("rememberReading")("b", 4);
  h.lex("showView")("home");
  assert.equal(link.hidden, false);
  assert.equal(link.href, "#/paper/b");
  assert.equal(h.$("#nav-reader-title").textContent, "Beta");
  assert.equal(link.textContent.replace(/\s+/g, " ").trim(), "Resume: Beta");
  assert.equal(link.title, "Resume reading: Beta");

  h.lex("showView")("reader");
  assert.equal(link.hidden, true, "already reading");

  h.lex("showView")("papers");
  h.reply({ json: PAPERS.filter((p) => p.paper_id !== "b") });
  await h.lex("refreshLibrary")();
  assert.equal(link.hidden, true, "that paper was deleted");
});

test("status and the second filter combine, and both come from the address", async () => {
  const h = await app();
  route(h, "show=to-read&has=nopdf");
  assert.deepEqual(titles(h), ["Beta"]);
  assert.equal(h.$("#papers-count").textContent, "1 of 3 · last opened first");

  route(h, "show=nopdf"); // Home's tile, and older bookmarks
  assert.deepEqual(titles(h), ["Beta", "Gamma"]);

  [...h.$$("#papers-chips .chip")].find((b) => b.textContent.startsWith("Skimmed")).click();
  assert.deepEqual(titles(h), ["Gamma"]);
  assert.equal(h.win.location.hash, "#/papers?show=skimmed&has=nopdf");
});

test("a header sorts by its column, and reverses on a second click", async () => {
  const h = await app();
  const th = h.$('.ptable th[data-sort="highlights"]');
  th.querySelector("button").click();
  assert.deepEqual(titles(h), ["Beta", "Gamma", "Alpha"]);
  assert.equal(th.getAttribute("aria-sort"), "descending");
  th.querySelector("button").click();
  assert.deepEqual(titles(h), ["Alpha", "Gamma", "Beta"]);
  assert.equal(th.getAttribute("aria-sort"), "ascending");
  assert.equal(h.$$(".ptable th[aria-sort]").length, 1);
});

test("year, venue and a missing PDF show under the title", async () => {
  const h = await app();
  assert.deepEqual([...h.$$("#papers-rows .pauthors")].map((d) => d.textContent.trim()),
    ["A. One (2017). ICLR", "B. Two (2019) No PDF", "Unknown authors No PDF"]);
});

test("one ⋯ menu is open at a time; Escape closes it and returns focus", async () => {
  const h = await app();
  const [first, second] = [...h.$$("#papers-rows .row-menu-btn")];
  first.click();
  second.click();
  assert.equal(h.$$(".row-menu").length, 1);
  assert.equal(first.getAttribute("aria-expanded"), "false");
  assert.equal(second.getAttribute("aria-expanded"), "true");

  h.document.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  assert.equal(h.$$(".row-menu").length, 0);
  assert.equal(h.document.activeElement === second, true);
});

test("a paper with no sections clears the previous paper's section from the breadcrumb", async () => {
  const h = await app();
  const state = h.lex("state");
  state.paperId = "a";
  state.currentPage = 1;
  h.reply({ json: { source: "bookmarks", sections: [{ title: "Intro", page: 1, level: 1 }] } });
  await h.lex("loadOutline")("a");
  assert.equal(h.$("#cur-section").textContent, "Intro");

  state.paperId = "b";
  h.reply({ json: { source: "none", sections: [] } });
  const loading = h.lex("loadOutline")("b");
  assert.equal(h.$("#cur-section").hidden, true, "cleared at once, not when the outline lands");
  await loading;
  assert.equal(h.$("#cur-section").textContent, "");
});
