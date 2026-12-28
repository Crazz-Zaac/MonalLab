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
        { id: "survey", name: "GNN survey", created_at: "x", papers: members.length },
        { id: "thesis", name: "Thesis", created_at: "x", papers: 0 }] });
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
const items = (h) => [...h.$$("#proj-menu button")].map((b) => `${b.getAttribute("aria-checked") || "-"} ${b.textContent}`);

test("the heading names the project in use; its menu lists the library and every project", async () => {
  const { h } = await app();
  assert.equal(h.$("#proj-name").textContent, "GNN survey");
  h.$("#proj-btn").click();
  assert.equal(h.$("#proj-menu").hasAttribute("hidden"), false);
  assert.equal(h.$("#proj-btn").getAttribute("aria-expanded"), "true");
  assert.deepEqual(items(h), ["false Whole library3", "true GNN survey1", "false Thesis0",
    "- New project…", "- Rename this project…", "- Delete this project…"]);
  assert.equal(h.$("#papers-fromlib").hasAttribute("hidden"), false, "a project takes papers from the library");
});

test("choosing another project keeps it in a cookie and reloads, on Home", async () => {
  const { h, reloads } = await app();
  h.$("#proj-btn").click();
  [...h.$$("#proj-menu button")].find((b) => b.textContent.startsWith("Thesis")).click();
  assert.match(h.document.cookie || "", /monal_project=thesis/);
  assert.equal(h.win.location.hash, "#/home");
  assert.equal(reloads(), 1);
  assert.equal(h.$("#proj-menu").hasAttribute("hidden"), true);
});

test("the whole library has no project actions and no Add from library", async () => {
  const { h } = await app({ active: "" });
  assert.equal(h.$("#proj-name").textContent, "Whole library");
  assert.equal(h.$("#papers-fromlib").hasAttribute("hidden"), true);
  h.$("#proj-btn").click();
  assert.deepEqual(items(h).slice(-1), ["- New project…"]);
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
