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
  assert.deepEqual(actions, ["Open", "Copy as quote", "Copy as citation", "Note ✎"]);
  assert.equal(card.querySelector("a.open").getAttribute("aria-label"), "Open at page 7");
  assert.equal(/p\.\s?7/.test(card.querySelector(".hlc-meta").textContent), false, "the page is not repeated");
});
