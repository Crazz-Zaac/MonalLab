/**
 * The review pages in the redesign (patch 4), through the real index.html:
 * citation-style bylines, and an Argument map that says how to begin when it
 * is empty. (Home is the Papers page now: papers-home.dom.test.mjs.)
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const clean = (t) => t.replace(/\s+/g, " ").trim();
const P = (id, extra) => ({ paper_id: id, title: id.toUpperCase(), authors: ["Qi Liu", "Douwe Kiela"], year: 2019,
  has_pdf: true, tier: "open_access", n_highlights: 0, ...extra });

async function home(papers) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.ctx.fetch = (url) => Promise.resolve({ ok: true, status: 200, statusText: "OK",
    json: () => Promise.resolve(url.startsWith("/api/recent") ? { papers } : []) });
  const lib = h.lex("lib");
  lib.papers = papers;
  lib.byId = new Map(papers.map((p) => [p.paper_id, p]));
  lib.highlights = [];
  h.win.location.hash = "#/home";
  await h.run("route()");
  await h.settle(10);
  return h;
}

test("bylines read like citations: Liu et al. (2019)", async () => {
  const h = await home([P("a", { n_highlights: 2 })]);
  assert.equal(h.run('byline({ authors: ["Qi Liu", "Douwe Kiela"], year: 2019 })'), "Liu et al. (2019)");
  assert.equal(h.run('byline({ authors: ["Thomas Kipf"] })'), "Kipf");
});

test("an empty Argument map says what it is for and how to begin", async () => {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.ctx.fetch = () => Promise.resolve({ ok: true, status: 200, statusText: "OK",
    json: () => Promise.resolve({ schema_version: 1, question: "", claims: [], candidates: [] }) });
  h.win.location.hash = "#/claims";
  await h.run("route()");
  await h.settle(10);
  assert.equal(h.$(".cl-empty-h").textContent, "No claims yet");
  const steps = [...h.$$(".cl-empty-steps li")].map((li) => li.textContent);
  assert.equal(steps.length, 3);
  assert.match(steps[1], /tag a highlight “claim” while reading/);
});
