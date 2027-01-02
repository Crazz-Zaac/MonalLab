/**
 * Projects (#76) through the real index.html: every project alike, the main
 * one too (it keeps papers no other project holds, so it can't be deleted);
 * switching keeps the choice in a cookie and reloads; a new project can start
 * with things from another; Import brings papers (shared), the table, claims,
 * notes and experiments; Copy to project sends one thing.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const P = (id, title) => ({ paper_id: id, title, authors: ["A. Author"], year: 2019, tier: "open_access", has_pdf: true, n_highlights: 0 });
const ALL = [P("kipf2017semi", "Semi-supervised GCN"), P("he2016resnet", "Deep Residual Learning"), P("weber2019essential", "Benchmarking")];
const CONTENTS = { id: "", papers: ALL, notes: [{ name: "plan", title: "Plan", kind: "md" }],
  experiments: [{ id: "run", title: "Run" }], datasets: [], columns: 2, claims: 1 };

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
      return ok({ active, papers_total: 3, projects: [
        { id: "", main: true, name: "Main project", created_at: "x", papers: 3, notes: 1, updated_at: "" },
        { id: "survey", main: false, name: "GNN survey", created_at: "x", papers: members.length, notes: 3, updated_at: "" },
        { id: "thesis", main: false, name: "Thesis", created_at: "x", papers: 0, notes: 0, updated_at: "" }] });
    }
    if (url === "/api/projects" && m === "POST") return ok({ id: "grant", name: body.name, papers: [] });
    if (/\/contents$/.test(url)) return ok(CONTENTS);
    if (/\/import$/.test(url)) {
      members = [...members, ...(body.papers || [])];
      return ok({ papers: (body.papers || []).length, columns: body.matrix ? 2 : 0, cells: 0, claims: body.claims ? 1 : 0,
        notes: body.notes ? 1 : 0, experiments: body.experiments ? 1 : 0, datasets: 0 });
    }
    if (url.startsWith("/api/projects/") && m === "PATCH") {
      members = [...members.filter((x) => !(body.remove || []).includes(x)), ...(body.add || [])];
      return ok({ id: active, name: body.name || "GNN survey", papers: members });
    }
    if (url.startsWith("/api/projects/") && m === "DELETE") return ok({ kind: "project" });
    if (url === "/api/papers?scope=all") return ok(ALL);
    if (url === "/api/papers") return ok(active ? ALL.filter((p) => members.includes(p.paper_id)) : ALL);
    return ok([]);
  };
  await h.run("loadProjects()");
  await h.run("refreshLibrary()");
  await h.settle(5);
  return { h, sent, reloads: () => reloaded };
}
const cards = (h) => [...h.$$("#proj-cards .proj-card")].map((c) =>
  `${c.getAttribute("aria-current") === "true" ? "*" : "-"} ${c.textContent}`);
const menu = (h) => [...h.$$(".nb-menu .nb-menu-item")].map((b) => `${b.querySelector(".nb-menu-label").textContent}${b.disabled ? " (off)" : ""}`);

test("the switcher at the top of the menu shows the project's initials and name", async () => {
  const { h } = await app();
  assert.equal(h.$("#proj-mono").textContent, "GS");
  assert.match(h.$("#proj-mono").getAttribute("style"), /--pc: var\(--swatch-/);
  assert.equal(h.$("#proj-tile-label").textContent, "GNN survey");
  assert.equal(h.$("#proj-tile").getAttribute("aria-label"), "Project: GNN survey. Projects");
  assert.equal(h.$("#navsec-lit").textContent, "Literature", "the switcher names the project; the menu its sections");
  assert.match(h.$("#proj-tile").title, /\(1 paper · 3 notes\)/);
  assert.equal(h.$("#papers-fromlib").hasAttribute("hidden"), false, "other projects to import from");
});

test("the main project looks like the others: initials, its name, a card in the same grid", async () => {
  const { h } = await app({ active: "" });
  assert.equal(h.$("#proj-mono").textContent, "MP");
  assert.equal(h.$("#proj-tile-label").textContent, "Main project");
  h.$("#proj-tile").click();
  assert.deepEqual(cards(h), [
    "* MPMain project3 papers · 1 noteIn useMain⋯",
    "- GSGNN survey1 paper · 3 notes⋯",
    "- THThesis0 papers · 0 notes⋯",
    "- ＋ New project"]);
});

test("every project is renamed from its ⋯; the main one can't be deleted, the others can", async () => {
  const { h, sent } = await app();
  h.$("#proj-tile").click();
  const more = (i) => [...h.$$("#proj-cards .proj-card-more")][i];
  more(0).click();
  assert.deepEqual(menu(h), ["Rename…", "Code folder…", "Import from another project…", "Delete… (off)"]);
  more(2).click();
  assert.deepEqual(menu(h), ["Rename…", "Code folder…", "Import from another project…", "Delete…"]);
  h.ctx.appConfirm = async () => true;
  [...h.$$(".nb-menu .nb-menu-item")][3].click();
  await h.settle(10);
  assert.ok(sent.includes("DELETE /api/projects/thesis"));
  h.ctx.appPrompt = async () => "PhD";
  more(0).click();
  [...h.$$(".nb-menu .nb-menu-item")][0].click();
  await h.settle(10);
  assert.ok(sent.includes('PATCH /api/projects/_main {"name":"PhD"}'));
});

test("opening another project keeps it in a cookie and reloads, on Papers", async () => {
  const { h, reloads } = await app();
  h.$("#proj-tile").click();
  [...h.$$("#proj-cards .proj-card-open")].find((b) => b.textContent.includes("Thesis")).click();
  assert.match(h.document.cookie || "", /monal_project=thesis/);
  assert.equal(h.win.location.hash, "#/papers");
  assert.equal(reloads(), 1);
  assert.equal(h.$("#proj-panel").hasAttribute("open"), false);
});

test("a new project is named, and can start with papers and the table from another", async () => {
  const { h, sent, reloads } = await app({ active: "" });
  await h.run("openNewProject()");
  assert.equal(h.$("#proj-new").hasAttribute("open"), true);
  assert.equal(h.$("#proj-new-kinds").hasAttribute("hidden"), true, "an empty project by default");
  h.$("#proj-new-name").value = "Grant proposal";
  h.$("#proj-new-src").value = "";
  await h.run("projNewSource()");
  const ticks = [...h.$$("#proj-new-kinds input")].map((c) => `${c.value}:${c.checked}`);
  assert.deepEqual(ticks, ["papers:true", "matrix:true", "claims:false", "notes:false", "experiments:false"]);
  await h.run("createProjectFromForm()");
  await h.settle(5);
  assert.ok(sent.includes('POST /api/projects {"name":"Grant proposal","source":"_main","bring":{"papers":"all","matrix":true,"claims":false,"notes":null,"experiments":null}}'));
  assert.match(h.document.cookie || "", /monal_project=grant/);
  assert.equal(reloads(), 1);
});

test("#264: a new project asks where its code lives: made inside it as a Git repo by default", async () => {
  const { h, sent } = await app({ active: "" });
  await h.run("openNewProject()");
  const radio = (v) => [...h.$$("#proj-new-code .code-opt input")].find((r) => r.value === v);
  const opts = [...h.$$("#proj-new-code .code-opt")].map((l) => l.querySelector(".code-opt-label").textContent);
  assert.deepEqual(opts, ["Create a folder for it", "Use a folder or repo I have", "Later"]);
  assert.equal(radio("create").checked, true);
  assert.equal(h.$("#proj-new-code .code-git input").checked, true, "a Git repo by default");
  assert.equal(h.$("#proj-new-code .code-path").hidden, true, "no path to type for a new folder");
  h.$("#proj-new-name").value = "Grant proposal";
  await h.run("createProjectFromForm()");
  await h.settle(5);
  assert.ok(sent.includes('PUT /api/projects/grant/code {"mode":"create","path":"","git":true}'), sent.join("\n"));
});

test("#264: an existing folder is checked before the project is made; Later sets nothing", async () => {
  const { h, sent } = await app({ active: "" });
  const base = h.ctx.fetch;
  h.ctx.fetch = (url, opts) => (/\/code\?mode=existing/.test(url)
    ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, detail: "there is no folder /nope" }) })
    : base(url, opts));
  await h.run("openNewProject()");
  h.$("#proj-new-name").value = "Grant proposal";
  const radio = (v) => [...h.$$("#proj-new-code .code-opt input")].find((r) => r.value === v);
  const ex = radio("existing");
  radio("create").checked = false; // a radio group, as the browser keeps it
  ex.checked = true;
  ex.dispatchEvent(h.makeEvent("change"));
  assert.equal(h.$("#proj-new-code .code-path").hidden, false);
  h.$("#proj-new-code .code-path").value = "/nope";
  await h.run("createProjectFromForm()");
  await h.settle(5);
  assert.equal(h.$("#proj-new-code .code-err").textContent, "There is no folder /nope.");
  assert.equal(sent.some((x) => x.startsWith("POST /api/projects")), false, "no project made");
  const later = radio("none");
  ex.checked = false;
  later.checked = true;
  later.dispatchEvent(h.makeEvent("change"));
  await h.run("createProjectFromForm()");
  await h.settle(5);
  assert.ok(sent.some((x) => x.startsWith("POST /api/projects ")));
  assert.equal(sent.some((x) => x.startsWith("PUT /api/projects/grant/code")), false, "nothing set");
});

test("Import from another project: some papers, or everything of a kind", async () => {
  const { h, sent } = await app();
  await h.run("openProjectAdd()");
  await h.settle(5);
  assert.deepEqual([...h.$$("#proj-add-src option")].map((o) => o.textContent), ["Main project (3 papers · 1 note)", "Thesis (0 papers · 0 notes)"]);
  const labels = () => [...h.$$("#proj-add-list label")].map((l) => l.querySelector("input").value);
  assert.deepEqual(labels(), ["he2016resnet", "weber2019essential"], "not the ones it has");
  assert.equal(h.$("#proj-add-ok").disabled, true);
  const box = h.$("#proj-add-list input");
  box.checked = true;
  box.dispatchEvent(h.makeEvent("change"));
  assert.equal(h.$("#proj-add-ok").textContent, "Import 1 paper");
  const notes = [...h.$$("#proj-add-kinds input")].find((c) => c.value === "notes");
  notes.checked = true;
  notes.dispatchEvent(h.makeEvent("change"));
  h.$("#proj-add-form").dispatchEvent(h.makeEvent("submit"));
  await h.settle(10);
  assert.ok(sent.includes('POST /api/projects/survey/import {"source":"_main","papers":["he2016resnet"],"matrix":false,"claims":false,"notes":"all","experiments":null}'));
  assert.equal(h.$("#status").textContent, "Into GNN survey: 1 paper, 1 note.");
});

test("Copy to project sends one paper, picked from the other projects", async () => {
  const { h, sent } = await app();
  h.win.location.hash = "#/papers";
  await h.run("route()");
  await h.settle(5);
  h.$("#papers-rows .row-menu-btn").click();
  [...h.$$("#papers-rows .row-menu button")].find((b) => b.textContent === "Copy to project…").click();
  await h.settle(3);
  assert.deepEqual([...h.$$("#proj-pick-list .proj-card-name")].map((x) => x.textContent), ["Main project", "Thesis"]);
  [...h.$$("#proj-pick-list button")][1].click();
  await h.settle(10);
  assert.ok(sent.includes('POST /api/projects/thesis/import {"source":"survey","papers":["kipf2017semi"]}'));
  assert.match(h.$("#status").textContent, /copied to Thesis: 1 paper/);
});

test("a paper's menu takes it out of the project, not out of the library", async () => {
  const { h, sent } = await app();
  h.win.location.hash = "#/papers";
  await h.run("route()");
  await h.settle(5);
  h.$("#papers-rows .row-menu-btn").click();
  [...h.$$("#papers-rows .row-menu button")].find((b) => b.textContent === "Remove from GNN survey").click();
  await h.settle(10);
  assert.ok(sent.includes('PATCH /api/projects/survey {"add":[],"remove":["kipf2017semi"]}'));
  assert.equal(sent.some((x) => x.startsWith("DELETE /api/papers")), false);
  assert.match(h.$("#status").textContent, /out of GNN survey/);
});

test("deleting the project in use asks first, then goes to the main project", async () => {
  const { h, sent, reloads } = await app();
  const del = h.run("deleteProject()");
  await h.settle(3);
  assert.equal(h.$("#app-dialog-title").textContent, "Delete the project “GNN survey”?");
  assert.match(h.$("#app-dialog-msg").textContent, /those in no other project go to the main project/);
  h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit"));
  await del;
  await h.settle(5);
  assert.ok(sent.includes("DELETE /api/projects/survey"));
  assert.match(h.document.cookie || "", /monal_project=(;|$)/);
  assert.equal(reloads(), 1);
});
