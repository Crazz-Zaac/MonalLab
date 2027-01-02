/**
 * Experiments and datasets (#158), through the real index.html with a fake
 * server: the log, a new experiment edited and saved, settings and results,
 * links to papers and claims, comparing runs with differences marked,
 * datasets and what uses them, and the links shown on a paper and a claim.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const EXP = (id, title, status, settings, results, extra = {}) => ({ schema_version: 1, id, title, date: "2026-12-01",
  status, question: "", settings, results, table: null, notes: "", datasets: [], links: [], created_at: "x", updated_at: "x", ...extra });

async function app() {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  const db = {
    experiments: [EXP("resnet-18", "ResNet-18", "done", [["model", "resnet18"], ["top-k", "5"]], [["F1", "0.81"]]),
      EXP("resnet-50", "ResNet-50", "done", [["model", "resnet50"], ["top-k", "5"]], [["F1", "0.84"], ["latency", "4.1"]])],
    datasets: [{ id: "iris", name: "Iris", source: "https://archive.ics.uci.edu/dataset/53/iris", version: "2.2", licence: "CC BY 4.0",
      size: "", notes: "", vision_folder: "", links: [], created_at: "x", updated_at: "x" }],
  };
  const puts = [];
  const posts = [];
  const ok = (j) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
  h.ctx.fetch = (url, opts = {}) => {
    const m = url.match(/^\/api\/(experiments|datasets)(?:\/([^/?]+))?/);
    if (m && !["export", "import"].includes(m[2])) {
      const [, coll, id] = m;
      if (!id && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        const slug = String(body.title || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "new-experiment";
        const item = coll === "experiments" ? { ...EXP(slug, body.title, "planned", [], []), ...body, id: slug, updated_at: "2027-01-02T10:00:00Z" }
          : { ...db.datasets[0], id: "new-dataset", name: body.name };
        posts.push(body);
        db[coll].push(item);
        return ok(item);
      }
      if (!id) return ok({ [coll]: db[coll].map((x) => ({ ...x, used_by: [] })) });
      const item = db[coll].find((x) => x.id === decodeURIComponent(id));
      if (opts.method === "PUT") {
        const body = JSON.parse(opts.body);
        puts.push(body);
        Object.assign(item, body);
        return ok(item);
      }
      return ok({ ...item, resolved: [], cite_keys: [], used_by: coll === "datasets" ? [{ id: "resnet-18", title: "ResNet-18", status: "done", date: "" }] : [] });
    }
    if (url === "/api/claims") return ok({ claims: [{ id: "c-small", text: "Deeper networks need shortcuts", links: [] }] });
    return ok([]);
  };
  const lib = h.lex("lib");
  lib.papers.push({ paper_id: "he2016resnet", title: "Deep Residual Learning", authors: ["Kaiming He", "X. Zhang"], year: 2016 });
  lib.byId.set("he2016resnet", lib.papers.at(-1));
  return { h, db, puts, posts };
}

async function go(h, hash) {
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(10);
}

const cells = (h, sel) => [...h.document.querySelectorAll(sel)].map((tr) => [...tr.querySelectorAll("th, td")].map((c) => c.textContent));

test("the log lists experiments, and Compare needs two ticked", async () => {
  const { h } = await app();
  await go(h, "#/experiments");
  assert.equal(h.$("#ex-count").textContent, "2 experiments");
  assert.equal(h.$("#nav-experiments").textContent, "2");
  assert.deepEqual(cells(h, "#ex-body .ex-table tbody tr").map((r) => r.slice(1, 4)),
    [["ResNet-18", "2026-12-01", "Done"], ["ResNet-50", "2026-12-01", "Done"]]);
  const cmp = [...h.document.querySelectorAll("#ex-body .ex-bar button")].find((b) => b.textContent.startsWith("Compare"));
  assert.equal(cmp.disabled, true);
  const ticks = [...h.document.querySelectorAll("#ex-body .ex-table tbody input")];
  for (const t of ticks) { t.checked = true; t.dispatchEvent({ type: "change" }); }
  assert.equal(`${cmp.textContent} ${cmp.disabled}`, "Compare 2 false");
});

test("Compare puts settings and results side by side and marks what differs", async () => {
  const { h } = await app();
  await go(h, "#/experiments/compare?ids=resnet-18,resnet-50");
  const rows = cells(h, "#ex-body .ex-compare tbody tr");
  assert.deepEqual(rows.filter((r) => ["model", "top-k", "F1", "latency"].includes(r[0])),
    [["model", "resnet18", "resnet50"], ["top-k", "5", "5"], ["F1", "0.81", "0.84"], ["latency", "—", "4.1"]]);
  const diff = [...h.document.querySelectorAll("#ex-body .ex-compare tr.ex-diff")].map((tr) => tr.querySelector("th").textContent);
  assert.deepEqual(diff, ["model", "F1", "latency"]);
  assert.equal(h.$("#ex-body .ex-legend").textContent, "3 rows differ, marked. — means not recorded for that run.");
});

test("New experiment opens an unsaved draft: nothing is made until Create experiment", async () => {
  const { h, posts, puts } = await app();
  await go(h, "#/experiments");
  [...h.document.querySelectorAll("#ex-body .ex-bar button")].find((b) => b.textContent === "New experiment").click();
  await h.settle(10);
  assert.equal(h.win.location.hash, "#/experiments/new");
  await go(h, "#/experiments/new");
  assert.equal(posts.length, 0, "nothing made by opening it");
  assert.equal(h.$("#view-experiments").classList.contains("is-record"), true);
  const create = h.$("#ex-body .exr-save");
  assert.equal(create.textContent, "Create experiment");
  assert.equal(create.disabled, true, "not without a title");
  const title = h.$("#ex-body .exr-title");
  title.value = "LR sweep"; title.dispatchEvent({ type: "input" });
  assert.equal(create.disabled, false);
  assert.match(h.$("#ex-body .exr-editbar-state").textContent, /^New experiment · 1 unsaved change$/);
  const q = h.$("#ex-body .exr-area");
  q.value = "Does a 3B model do as well?"; q.dispatchEvent({ type: "input" });
  // Settings: type into the empty row, and it becomes a row.
  const kv = h.$("#ex-body .exr-kv");
  const k = [...kv.querySelectorAll(".exr-kv-row")].at(-1).querySelector(".exr-k");
  k.value = "model"; k.dispatchEvent({ type: "input" });
  const v = kv.querySelectorAll(".exr-kv-row")[0].querySelector(".exr-v");
  v.value = "resnet18"; v.dispatchEvent({ type: "input" });
  // Link a claim: the pickers start on nothing.
  h.$("#ex-body .ex-link-open").click();
  const linkBox = h.$("#ex-body .ex-link-add");
  assert.equal(linkBox.querySelector(".ex-paper-pick").value, "", "no paper picked for you");
  const kind = linkBox.querySelector(".ex-kind-pick");
  assert.equal(kind.value, "", "nothing chosen for you");
  kind.value = "claim";
  kind.dispatchEvent({ type: "change" });
  await h.settle(10);
  linkBox.querySelector(".ex-claim-pick").value = "c-small";
  linkBox.querySelector("button").click();
  assert.match(h.$("#ex-body .exr-editbar-state").textContent, /· 4 unsaved changes$/);
  assert.equal(posts.length + puts.length, 0, "still nothing saved");
  create.click();
  await h.settle(15);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].title, "LR sweep");
  assert.equal(posts[0].question, "Does a 3B model do as well?");
  assert.deepEqual(JSON.parse(JSON.stringify(posts[0].settings)), [["model", "resnet18"]]);
  assert.deepEqual(posts[0].links.map((l) => [l.kind, l.claim_id, l.role]), [["claim", "c-small", "tests"]]);
  assert.equal(h.win.location.hash, "#/experiments/lr-sweep");
  await go(h, "#/experiments/lr-sweep");
  assert.equal(h.$("#ex-body .exr-h1").textContent, "LR sweep", "then read, as a document");
  assert.equal(h.$("#ex-body .exr-edit").textContent, "Edit");
});

test("read, then Edit: changes are counted, Cancel asks before discarding them, Save writes once", async () => {
  const { h, puts } = await app();
  await go(h, "#/experiments/resnet-18");
  assert.equal(h.$("#ex-body .exr-h1").textContent, "ResNet-18");
  assert.deepEqual([...h.$$("#ex-body .exr-kv.read .exr-kv-row")].map((r) => r.textContent), ["modelresnet18", "top-k5", "F10.81"]);
  assert.equal(h.$("#ex-body .exr-part-h").textContent, "Settings");
  assert.deepEqual([...h.$$("#ex-body .exr-part-h")].map((x) => x.textContent), ["Settings", "Log"]);
  h.$("#ex-body .exr-edit").click();
  assert.match(h.$("#ex-body .exr-editbar-state").textContent, /^Editing “ResNet-18” · no changes yet$/);
  assert.equal(h.$("#ex-body .exr-save").disabled, true);
  const q = h.$("#ex-body .exr-area");
  q.value = "Is deeper better?"; q.dispatchEvent({ type: "input" });
  assert.match(h.$("#ex-body .exr-editbar-state").textContent, /· 1 unsaved change$/);
  let asked = 0;
  h.ctx.appConfirm = async () => { asked += 1; return false; };
  h.$("#ex-body .exr-cancel").click();
  await h.settle(5);
  assert.equal(asked, 1);
  assert.ok(h.$("#ex-body .exr-editbar"), "Stay: still editing");
  // Leaving for another page asks too; staying keeps the address.
  h.win.location.hash = "#/papers";
  await h.run("route()");
  await h.settle(5);
  assert.equal(asked, 2);
  assert.ok(h.$("#ex-body .exr-editbar"));
  h.ctx.appConfirm = async () => true;
  h.$("#ex-body .exr-save").click();
  await h.settle(10);
  assert.equal(puts.length, 1, "one save, on Save");
  assert.equal(puts[0].question, "Is deeper better?");
  await go(h, "#/experiments/resnet-18");
  assert.equal(h.$("#ex-body .exr-prose").textContent, "Is deeper better?");
});

test("a dataset lists the experiments that use it", async () => {
  const { h } = await app();
  await go(h, "#/datasets");
  assert.deepEqual(cells(h, "#ds-body .ex-table tbody tr")[0].slice(0, 4), ["Iris", "https://archive.ics.uci.edu/dataset/53/iris", "2.2", "CC BY 4.0"]);
  await go(h, "#/datasets/iris");
  assert.deepEqual([...h.document.querySelectorAll("#ds-body .ex-used")].map((a) => a.getAttribute("href")), ["#/experiments/resnet-18"]);
});

test("a paper's Info tab and a claim card show the experiments that use them", async () => {
  const { h } = await app();
  const uses = { experiments: [{ id: "resnet-18", title: "ResNet-18", status: "done", date: "", roles: ["method"] }],
    datasets: [{ id: "iris", name: "Iris", roles: ["data"] }] };
  const box = h.lex("usesLinks")(uses);
  assert.deepEqual([...box.querySelectorAll("a")].map((a) => `${a.textContent}|${a.getAttribute("href")}|${a.title}`),
    ["ResNet-18|#/experiments/resnet-18|Done experiment: Method from", "Iris|#/datasets/iris|Dataset"]);
  const state = h.lex("state");
  state.paper = { paper_id: "he2016resnet", title: "ResNet", authors: [], highlights: [], uses };
  h.lex("renderPaperInfo")();
  const dts = [...h.document.querySelectorAll("#paper-info dt")].map((d) => d.textContent);
  assert.equal(dts.includes("Experiments"), true);
  const cv = h.lex("clView");
  cv.data = { question: "", claims: [{ id: "c-small", text: "Deeper networks need shortcuts", links: [], uses }] };
  const card = h.lex("claimCard")(cv.data.claims[0], 0);
  assert.equal(card.querySelector(".cl-uses .cl-uses-label").textContent, "Tested in");
});

// #74: the folder a run writes its plots to, opened in Visualization.
function withOutputs(h, listing) {
  const base = h.ctx.fetch;
  const asked = [];
  h.ctx.fetch = (url, opts) => {
    const m = url.match(/^\/api\/experiments\/([^/]+)\/outputs$/);
    if (!m) return base(url, opts);
    asked.push(decodeURIComponent(m[1]));
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(listing(decodeURIComponent(m[1]))) });
  };
  return asked;
}

test("an experiment's outputs folder says what's in it and opens in Visualization", async () => {
  const { h, db } = await app();
  db.experiments[0].outputs = "runs/r18";
  const asked = withOutputs(h, (id) => ({ id, title: "ResNet-18", folder: "runs/r18", path: "/p/runs/r18", exists: true,
    files: [{ path: "loss.png", size: 1, mtime: 1 }, { path: "plots/acc.png", size: 1, mtime: 1 }], truncated: false }));
  await go(h, "#/experiments/resnet-18");
  assert.deepEqual(asked, ["resnet-18"]);
  assert.equal(h.$("#ex-body .ex-out-state").textContent, "2 files: plots, images, videos");
  const open = h.$("#ex-body .ex-out-row button");
  assert.equal(`${open.textContent} ${open.disabled}`, "Open in Visualization false");
  open.click();
  await h.settle(5);
  assert.equal(h.win.location.hash, "#/visualization/browse?experiments=resnet-18");
});

test("a missing outputs folder says so, and nothing opens", async () => {
  const { h, db } = await app();
  db.experiments[0].outputs = "runs/gone";
  withOutputs(h, (id) => ({ id, title: "ResNet-18", folder: "runs/gone", path: "/p/runs/gone", exists: false, files: [], truncated: false }));
  await go(h, "#/experiments/resnet-18");
  assert.equal(h.$("#ex-body .ex-out-state").textContent, "No folder at /p/runs/gone");
  assert.equal(h.$("#ex-body .ex-out-row button").disabled, true);
});

test("Compare offers the runs' plots side by side once two have an outputs folder", async () => {
  const { h, db } = await app();
  await go(h, "#/experiments/compare?ids=resnet-18,resnet-50");
  const plots = () => [...h.document.querySelectorAll("#ex-body .ex-bar button")].find((b) => b.textContent === "Compare their plots");
  assert.equal(plots().disabled, true);
  db.experiments[0].outputs = "runs/r18";
  db.experiments[1].outputs = "runs/r50";
  await go(h, "#/experiments/compare?ids=resnet-18,resnet-50");
  assert.deepEqual(cells(h, "#ex-body .ex-compare tbody tr").find((r) => r[0] === "Outputs folder"), ["Outputs folder", "runs/r18", "runs/r50"]);
  plots().click();
  assert.equal(h.win.location.hash, "#/visualization/compare?experiments=resnet-18,resnet-50&compare=1");
});

test("a new experiment's folder: in the code folder by default, or a folder or repo you have", async () => {
  const { h, posts } = await app();
  const base = h.ctx.fetch;
  const folders = [];
  h.ctx.fetch = (url, opts = {}) => {
    const ok = (json) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(json) });
    if (/\/code$/.test(url)) return ok({ code_dir: "code", path: "/home/r/code", exists: true });
    if (url.endsWith("/folder")) {
      const b = JSON.parse(opts.body || "{}");
      folders.push(b.path);
      return ok({ id: "theirs", title: "Theirs", status: "planned", date: "", question: "", settings: [], results: [], datasets: [],
        links: [], notes: "", folder: b.path || "code/experiments/theirs", outputs: (b.path || "code/experiments/theirs") + "/outputs" });
    }
    return base(url, opts);
  };
  await go(h, "#/experiments/new");
  const radios = () => [...h.$$("#ex-body .exr-folder-choice input")].filter((x) => x.type === "radio");
  assert.deepEqual(radios().map((r) => `${r.value}:${r.checked}`), ["code:true", "existing:false", "none:false"]);
  const title = h.$("#ex-body .exr-title");
  title.value = "Theirs"; title.dispatchEvent({ type: "input" });
  assert.equal(h.$("#ex-body .exr-folder-choice .code-opt-hint").textContent, "/home/r/code/experiments/theirs", "where it will be, as you type");
  const ex = radios()[1];
  radios()[0].checked = false;
  ex.checked = true;
  ex.dispatchEvent({ type: "change" });
  const path = h.$("#ex-body .exr-path");
  assert.equal(path.hidden, false);
  h.$("#ex-body .exr-save").click(); // no path yet
  await h.settle(5);
  assert.equal(posts.length, 0);
  assert.match(h.$("#status").textContent, /Give the path of the folder/);
  path.value = "/home/r/their-repo"; path.dispatchEvent({ type: "input" });
  h.$("#ex-body .exr-save").click();
  await h.settle(15);
  assert.equal(posts.length, 1);
  assert.deepEqual(folders, ["/home/r/their-repo"]);
  assert.match(h.$("#status").textContent, /Created “Theirs”, with its folder \/home\/r\/their-repo/);
});

test("linking papers, highlights or claims is optional: empty, one line and a button that opens the pickers", async () => {
  const { h } = await app();
  const exView = h.lex("exView");
  exView.kind = "experiment";
  const box = h.lex("exLinks")({ id: "solo", title: "Solo run", links: [], resolved: [] });
  assert.match(box.querySelector("legend").textContent, /Builds on optional/);
  assert.equal(box.querySelector(".ex-link-add").hidden, true);
  const open = box.querySelector(".ex-link-open");
  assert.equal(open.textContent, "Link a paper, highlight or claim…");
  open.click();
  assert.equal(box.querySelector(".ex-link-add").hidden, false);
  assert.equal(open.hidden, true, "the button gives way to the pickers");
  // Nothing chosen to begin with: what to link, then which one.
  const kind = box.querySelector(".ex-kind-pick");
  assert.equal(kind.value, "");
  assert.equal([...kind.querySelectorAll("option")][0].textContent, "Choose what to link…");
  assert.equal(box.querySelector(".ex-paper-pick").hidden, true, "no paper list until a kind is chosen");
  const cancel = [...box.querySelectorAll(".ex-link-acts button")].find((b) => b.textContent === "Cancel");
  cancel.click();
  assert.equal(box.querySelector(".ex-link-add").hidden, true);
  assert.equal(open.hidden, false);
  const linked = h.lex("exLinks")({ id: "x", title: "X", links: [{ kind: "claim", claim_id: "c1", role: "tests", paper_id: "", highlight_id: "" }], resolved: [] });
  assert.equal(!!linked.querySelector(".ex-link-add").hidden, false, "with links, the pickers show");
});
