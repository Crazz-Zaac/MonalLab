/**
 * Projects (#76) through the real index.html: the menu's heading names the
 * project in use and lists the others; switching keeps the choice in a cookie
 * and reloads; a project gets papers from the library and lets them go.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const P = (id, title) => ({ paper_id: id, title, authors: ["A. Author"], year: 2019, tier: "open_access", has_pdf: true, n_highlights: 0 });
const LIB = [P("kipf2017semi", "Semi-supervised GCN"), P("he2016resnet", "Deep Residual Learning"), P("weber2019essential", "Benchmarking")];

async function app({ active = "survey", inProject = ["kipf2017semi"] } = {}) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  let reloaded = 0;
  h.win.location.reload = () => { reloaded += 1; };
  const sent = [];
  let members = inProject.slice();
  h.ctx.fetch = (url, opts = {}) => {
    const m = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    sent.push(`${m} ${url}${body ? " " + JSON.stringify(body) : ""}`);
    if (url === "/api/projects" && m === "GET") {
      return ok({ active, library: { papers: 3 }, projects: [
        { id: "survey", name: "GNN survey", created_at: "x", papers: members.length, notes: 3, updated_at: "" },
        { id: "thesis", name: "Thesis", created_at: "x", papers: 0, notes: 0, updated_at: "" }] });
    }
    if (url === "/api/projects" && m === "POST") return ok({ id: "grant", name: body.name, papers: [] });
    if (url.startsWith("/api/projects/") && m === "PATCH") {
      members = [...members.filter((x) => !(body.remove || []).includes(x)), ...(body.add || [])];
      return ok({ id: active, name: body.name || "GNN survey", papers: members });
    }
    if (url.startsWith("/api/projects/") && m === "DELETE") return ok({ kind: "project" });
    if (url === "/api/papers?scope=all") return ok(LIB);
    if (url === "/api/papers") return ok(active ? LIB.filter((p) => members.includes(p.paper_id)) : LIB);
    return ok([]);
  };
  await h.run("loadProjects()");
  await h.run("refreshLibrary()");
  await h.settle(5);
  return { h, sent, reloads: () => reloaded };
}
const cards = (h) => [...h.$$("#proj-panel .proj-card")].map((c) =>
  `${c.getAttribute("aria-current") === "true" ? "*" : "-"} ${c.textContent}`);

test("the strip shows the project's initials; the menu's first heading names it, with no box of its own", async () => {
  const { h } = await app();
  assert.equal(h.$("#proj-mono").textContent, "GS");
  assert.match(h.$("#proj-mono").getAttribute("style"), /--pc: var\(--swatch-/);
  assert.equal(h.$("#proj-tile-label").textContent, "GNN survey");
  assert.equal(h.$("#proj-tile").getAttribute("aria-label"), "Project: GNN survey. Projects");
  assert.equal(h.$("#navsec-lit").textContent, "GNN survey");
  assert.equal(h.$("#navsec-lit").title, "1 paper · 3 notes");
  assert.match(h.$("#navsec-lit").getAttribute("style"), /--pc: var\(--swatch-/);
  assert.equal(h.$("#proj-btn"), null);
  assert.equal(h.$("#papers-fromlib").hasAttribute("hidden"), false, "a project takes papers from the library");
});

test("the Projects panel shows a card for the library and each project, the one in use marked", async () => {
  const { h } = await app();
  h.$("#proj-tile").click();
  assert.equal(h.$("#proj-panel").hasAttribute("open"), true);
  assert.deepEqual(cards(h), [
    "- Whole library3 papers · 0 notesEvery paper you've added. Projects take theirs from here.",
    "* GSGNN survey1 paper · 3 notesIn use⋯",
    "- THThesis0 papers · 0 notes⋯",
    "- ＋ New project"]);
});

test("any project, in use or not, is renamed or deleted from its ⋯; the library has none", async () => {
  const { h, sent } = await app();
  h.$("#proj-tile").click();
  assert.equal(h.$$("#proj-lib .proj-card-more").length, 0);
  const thesis = [...h.$$("#proj-cards .proj-card")].find((c) => c.textContent.includes("Thesis"));
  thesis.querySelector(".proj-card-more").click();
  assert.deepEqual([...h.$$(".nb-menu .nb-menu-label")].map((x) => x.textContent), ["Rename…", "Delete…"]);
  h.ctx.appConfirm = async () => true;
  [...h.$$(".nb-menu .nb-menu-item")][1].click();
  await h.settle(10);
  assert.equal(sent.some((x) => /DELETE \/api\/projects\/thesis/.test(x)), true);
});

test("opening another project keeps it in a cookie and reloads, on Home", async () => {
  const { h, reloads } = await app();
  h.$("#proj-tile").click();
  [...h.$$("#proj-cards .proj-card-open")].find((b) => b.textContent.includes("Thesis")).click();
  assert.match(h.document.cookie || "", /monal_project=thesis/);
  assert.equal(h.win.location.hash, "#/home");
  assert.equal(reloads(), 1);
  assert.equal(h.$("#proj-panel").hasAttribute("open"), false);
});

test("the whole library has a library tile, no project actions and no Add from library", async () => {
  const { h } = await app({ active: "" });
  assert.equal(h.$("#navsec-lit").textContent, "Library");
  assert.equal(h.$("#proj-tile-label").textContent, "Library");
  assert.equal(h.$("#papers-fromlib").hasAttribute("hidden"), true);
  h.$("#proj-tile").click();
  assert.equal(cards(h)[0].startsWith("* Whole library"), true);
  assert.equal(cards(h).some((c) => c.includes("Rename")), false);
});

test("Add from library lists the library's other papers and adds the ticked ones", async () => {
  const { h, sent } = await app();
  await h.run("openProjectAdd()");
  await h.settle(5);
  const labels = () => [...h.$$("#proj-add-list label")].map((l) => l.querySelector("input").value);
  assert.deepEqual(labels(), ["he2016resnet", "weber2019essential"], "not the ones it has");
  h.$("#proj-add-q").value = "resid";
  h.$("#proj-add-q").dispatchEvent(h.makeEvent("input"));
  assert.deepEqual(labels(), ["he2016resnet"]);
  assert.equal(h.$("#proj-add-ok").disabled, true);
  const box = h.$("#proj-add-list input");
  box.checked = true;
  box.dispatchEvent(h.makeEvent("change"));
  assert.equal(h.$("#proj-add-ok").textContent, "Add 1 paper");
  h.$("#proj-add-form").dispatchEvent(h.makeEvent("submit"));
  await h.settle(10);
  assert.ok(sent.includes('PATCH /api/projects/survey {"add":["he2016resnet"],"remove":[]}'));
  assert.deepEqual(h.lex("lib").papers.map((p) => p.paper_id), ["kipf2017semi", "he2016resnet"]);
  assert.equal(h.$("#status").textContent, "1 paper added to GNN survey.");
});

test("a paper's menu takes it out of the project, not out of the library", async () => {
  const { h, sent } = await app();
  h.win.location.hash = "#/papers";
  await h.run("route()");
  await h.settle(5);
  h.$("#papers-rows .row-menu-btn").click();
  const out = [...h.$$("#papers-rows .row-menu button")].find((b) => b.textContent === "Remove from GNN survey");
  out.click();
  await h.settle(10);
  assert.ok(sent.includes('PATCH /api/projects/survey {"add":[],"remove":["kipf2017semi"]}'));
  assert.equal(sent.some((x) => x.startsWith("DELETE /api/papers")), false);
  assert.match(h.$("#status").textContent, /out of GNN survey; it is still in the library/);
  assert.match(h.$("#papers-rows .empty").textContent, /No papers in GNN survey yet/);
});

test("a new project is named in the app's dialog, then opened", async () => {
  const { h, sent, reloads } = await app({ active: "" });
  const made = h.run("newProject()");
  await h.settle(3);
  assert.equal(h.$("#app-dialog-title").textContent, "New project");
  h.$("#app-dialog-input").value = "Grant proposal";
  h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit"));
  await made;
  await h.settle(5);
  assert.ok(sent.includes('POST /api/projects {"name":"Grant proposal"}'));
  assert.match(h.document.cookie || "", /monal_project=grant/);
  assert.equal(reloads(), 1);
});

test("deleting the project asks first, then goes back to the whole library", async () => {
  const { h, sent, reloads } = await app();
  const del = h.run("deleteProject()");
  await h.settle(3);
  assert.equal(h.$("#app-dialog-title").textContent, "Delete the project “GNN survey”?");
  assert.match(h.$("#app-dialog-msg").textContent, /Its papers stay in the library\./);
  h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit"));
  await del;
  await h.settle(5);
  assert.ok(sent.includes("DELETE /api/projects/survey"));
  assert.match(h.document.cookie || "", /monal_project=(;|$)/);
  assert.equal(reloads(), 1);
});
