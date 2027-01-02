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
  const ok = (j) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
  h.ctx.fetch = (url, opts = {}) => {
    const m = url.match(/^\/api\/(experiments|datasets)(?:\/([^/?]+))?/);
    if (m && !["export", "import"].includes(m[2])) {
      const [, coll, id] = m;
      if (!id && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        const item = coll === "experiments" ? EXP("new-experiment", body.title, "planned", [], [], { date: body.date })
          : { ...db.datasets[0], id: "new-dataset", name: body.name };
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
  return { h, db, puts };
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

test("a new experiment opens in the editor; edits save on their own", async () => {
  const { h, puts } = await app();
  await go(h, "#/experiments");
  [...h.document.querySelectorAll("#ex-body .ex-bar button")].find((b) => b.textContent === "New experiment").click();
  await h.settle(10);
  assert.equal(h.win.location.hash, "#/experiments/new-experiment");
  await go(h, "#/experiments/new-experiment");
  const q = h.$("#ex-body .ex-textarea");
  q.value = "Does a 3B model do as well?";
  q.dispatchEvent({ type: "input" });
  const add = [...h.document.querySelectorAll("#ex-body .ex-pairs")][0].querySelector(".ex-add");
  add.click();
  const [k, v] = [...h.document.querySelectorAll("#ex-body .ex-pairs")][0].querySelectorAll(".ex-input");
  k.value = "model"; k.dispatchEvent({ type: "input" });
  v.value = "resnet18"; v.dispatchEvent({ type: "input" });
  // Link a paper and a claim.
  const linkBox = h.$("#ex-body .ex-link-add");
  linkBox.querySelector("button").click();
  const kind = linkBox.querySelector("select");
  kind.value = "claim";
  kind.dispatchEvent({ type: "change" });
  await h.settle(10);
  linkBox.querySelector("button").click();
  await new Promise((r) => setTimeout(r, 700));
  await h.settle(10);
  const saved = JSON.parse(JSON.stringify(puts.at(-1)));
  assert.equal(saved.question, "Does a 3B model do as well?");
  assert.deepEqual(JSON.parse(JSON.stringify(saved.settings)), [["model", "resnet18"]]);
  assert.deepEqual(saved.links.map((l) => [l.kind, l.paper_id, l.claim_id, l.role]),
    [["paper", "he2016resnet", "", "method"], ["claim", "", "c-small", "tests"]]);
  assert.match(h.$("#ex-body .ex-save").textContent, /^Saved \d\d:\d\d$/, "saved, and when");
  assert.deepEqual([...h.document.querySelectorAll("#ex-body .ex-link .ex-link-what")].map((a) => a.textContent),
    ["He et al. (2016), Deep Residual Learning", "Claim: Deeper networks need shortcuts"]);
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
  const field = [...h.document.querySelectorAll("#ex-body .ex-field")].find((f) => f.querySelector(".ex-label").textContent === "Outputs folder");
  assert.equal(field.querySelector("input").value, "runs/r18");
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

test("#265: the action bar: Create its folder, then Open in VS Code; without the code command, a vscode:// link", async () => {
  const { h } = await app();
  let opened = false;
  h.ctx.fetch = (url, opts = {}) => {
    const ok = (json) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(json) });
    if (url.endsWith("/vscode")) return ok({ opened, path: "/home/r/code/experiments/lr sweep/lr-sweep.code-workspace" });
    if (url.endsWith("/folder")) return ok({ id: "lr-sweep", folder: "code/experiments/lr-sweep", outputs: "code/experiments/lr-sweep/outputs" });
    if (/\/code$/.test(url)) return ok({ code_dir: "code", path: "/home/r/code", exists: true });
    return ok([]);
  };
  const exView = h.lex("exView");
  const item = { id: "lr-sweep", title: "LR sweep", folder: "", outputs: "" };
  exView.item = item;
  exView.actBar = null;
  const box = h.lex("exFolderBox")(item);
  const bar = h.lex("exActBar")(item);
  await h.settle(5);
  const btn = (t) => [...bar.querySelectorAll("button")].find((b) => b.textContent === t);
  assert.deepEqual([...bar.querySelectorAll(".ex-actbar-acts button")].map((b) => b.textContent), ["Done", "Create its folder"]);
  btn("Create its folder").click();
  await h.settle(5);
  assert.equal(item.folder, "code/experiments/lr-sweep");
  assert.equal(item.outputs, "code/experiments/lr-sweep/outputs", "outputs follow when none was set");
  assert.equal(box.querySelector(".ex-folder-path").textContent, "code/experiments/lr-sweep");
  assert.deepEqual([...bar.querySelectorAll(".ex-actbar-acts button")].map((b) => b.textContent), ["Done", "Open in VS Code"]);
  btn("Open in VS Code").click();
  await h.settle(5);
  assert.equal(h.win.location.href, "vscode://file/home/r/code/experiments/lr%20sweep/lr-sweep.code-workspace");
  opened = true;
  h.win.location.href = "";
  btn("Open in VS Code").click();
  await h.settle(5);
  assert.equal(h.win.location.href, "", "the code command opened it: no link");
  assert.match(h.$("#status").textContent, /Opening it in VS Code/);
});

test("a new experiment is a draft until it has a title of its own: then Create experiment names it and makes its folder", async () => {
  const { h } = await app();
  const sent = [];
  h.ctx.fetch = (url, opts = {}) => {
    const m = opts.method || "GET";
    sent.push(`${m} ${url}${opts.body ? " " + opts.body : ""}`);
    const ok = (json) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(json) });
    if (m === "PUT") return ok({ id: "new-experiment-2", updated_at: "x" });
    if (url.endsWith("/folder")) return ok({ id: "new-experiment-2", folder: "code/experiments/new-experiment-2", outputs: "" });
    if (/\/code$/.test(url)) return ok({ code_dir: "code", path: "/home/r/code", exists: true });
    return ok([]);
  };
  const exView = h.lex("exView");
  const item = { id: "new-experiment", title: "New experiment", folder: "", outputs: "", links: [], settings: [], results: [], datasets: [] };
  Object.assign(exView, { item, kind: "experiment", actBar: null, codeDir: "" });
  h.lex("exFolderBox")(item);
  const bar = h.lex("exActBar")(item);
  await h.settle(5);
  const create = () => [...bar.querySelectorAll("button")].find((b) => b.textContent === "Create experiment");
  assert.equal(create().disabled, true, "not under the title it was made with");
  assert.equal(create().title, "Give it a title of its own first");
  item.title = "New experiment 2";
  bar.redraw();
  assert.equal(create().disabled, false, "a title someone chose, even this one");
  create().click();
  await h.settle(8);
  assert.ok(sent.some((x) => x.startsWith("PUT /api/experiments/new-experiment ") && !x.includes("_typing")));
  assert.equal(item.id, "new-experiment-2");
  assert.equal(item.folder, "code/experiments/new-experiment-2");
  assert.match(h.$("#status").textContent, /“New experiment 2” created, with its folder/);
  assert.deepEqual([...bar.querySelectorAll(".ex-actbar-acts button")].map((b) => b.textContent), ["Done", "Open in VS Code"]);
});


test("#74: a paper is linked to an experiment from its Info tab, with what the run does with it", async () => {
  const { h } = await app();
  const sent = [];
  const runs = { "resnet-18": { id: "resnet-18", title: "ResNet-18", links: [{ kind: "claim", claim_id: "c-small", role: "tests" }],
    resolved: [], cite_keys: [] } };
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    sent.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null });
    const ok = (json) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(json) });
    if (url === "/api/experiments") return ok({ experiments: [{ id: "resnet-18", title: "ResNet-18" }, { id: "old", title: "Old run" }] });
    if (url === "/api/experiments/resnet-18" && method === "GET") return ok(runs["resnet-18"]);
    if (url === "/api/experiments/resnet-18" && method === "PUT") return ok({ id: "resnet-18" });
    if (url.startsWith("/api/uses")) return ok({ experiments: [{ id: "resnet-18", title: "ResNet-18", status: "done", roles: ["baseline"] }], datasets: [] });
    return ok([]);
  };
  const state = h.lex("state");
  state.paper = { paper_id: "he2016resnet", title: "ResNet", authors: [], highlights: [],
    uses: { experiments: [{ id: "old", title: "Old run", status: "done", roles: ["method"] }], datasets: [] } };
  h.lex("renderPaperInfo")();
  const link = h.$("#paper-info .info-ex-link button");
  assert.equal(link.textContent, "Link to an experiment…");
  link.click();
  await h.settle(5);
  const sels = [...h.$$("#paper-info .info-ex-sel")];
  assert.deepEqual([...sels[0].querySelectorAll("option")].map((o) => o.value), ["resnet-18"], "not the ones it is already in");
  assert.deepEqual([...sels[1].querySelectorAll("option")].map((o) => o.textContent), ["Method from", "Baseline from", "Data from", "Related"]);
  sels[0].value = "resnet-18";
  sels[1].value = "baseline";
  [...h.$$("#paper-info .info-ex-link button")].find((b) => b.textContent === "Link").click();
  await h.settle(8);
  const put = sent.find((x) => x.method === "PUT");
  assert.deepEqual(put.body.links.map((l) => `${l.kind}:${l.paper_id || l.claim_id}:${l.role}`),
    ["claim:c-small:tests", "paper:he2016resnet:baseline"], "added to the experiment's links, the others kept");
  assert.equal(put.body.resolved, undefined);
  assert.deepEqual([...h.$$("#paper-info .info-uses a")].map((a) => a.textContent), ["ResNet-18"]);
});
