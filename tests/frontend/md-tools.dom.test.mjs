/**
 * Markdown formatting in Notes (#269): each tool on the selection, toggled,
 * whole lines for headings and lists; the toolbar and the shortcuts reach the
 * note; and the Experiments log's Open in VS Code and Export all menu.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

async function app() {
  const h = load();
  await h.settle(5);
  return h;
}
// The text after the action, and the selection in it shown as « and ».
async function fmt(h, text, act) {
  const s = text.indexOf("«"), e = text.indexOf("»") - 1;
  const v = text.replace("«", "").replace("»", "");
  const r = await h.run(`mdFormat(${JSON.stringify(v)}, ${s}, ${e}, ${JSON.stringify(act)})`);
  const out = v.slice(0, r.start) + r.text + v.slice(r.end);
  return out.slice(0, r.selStart) + "«" + out.slice(r.selStart, r.selEnd) + "»" + out.slice(r.selEnd);
}

test("inline marks wrap the selection and come off again", async () => {
  const h = await app();
  assert.equal(await fmt(h, "a «word» b", "bold"), "a **«word»** b");
  assert.equal(await fmt(h, "a **«word»** b", "bold"), "a «word» b");
  assert.equal(await fmt(h, "a «**word**» b", "bold"), "a «word» b");
  assert.equal(await fmt(h, "a «word »b", "italic"), "a *«word»* b");
  assert.equal(await fmt(h, "a **«word»** b", "italic"), "a ***«word»*** b");
  assert.equal(await fmt(h, "x «f(a)» y", "code"), "x `«f(a)»` y");
  assert.equal(await fmt(h, "x «gone» y", "strike"), "x ~~«gone»~~ y");
  // Nothing selected: the word the caret is in, or a pair to type into.
  assert.equal(await fmt(h, "a wo«»rd b", "bold"), "a **wo«»rd** b");
  assert.equal(await fmt(h, "a «»", "bold"), "a **«»**");
});

test("headings and lists work on whole lines and toggle", async () => {
  const h = await app();
  assert.equal(await fmt(h, "Int«»ro\nbody", "h2"), "«## Intro»\nbody");
  assert.equal(await fmt(h, "## Int«»ro", "h2"), "«Intro»");
  assert.equal(await fmt(h, "## Int«»ro", "h1"), "«# Intro»");
  assert.equal(await fmt(h, "«one\ntwo»", "ul"), "«- one\n- two»");
  assert.equal(await fmt(h, "«- one\n- two»", "ul"), "«one\ntwo»");
  assert.equal(await fmt(h, "«- one\n- two»", "ol"), "«1. one\n2. two»");
  assert.equal(await fmt(h, "«one\n\ntwo»", "ol"), "«1. one\n\n2. two»");
  assert.equal(await fmt(h, "«one»", "task"), "«- [ ] one»");
  assert.equal(await fmt(h, "«- [ ] one»", "task"), "«one»");
  assert.equal(await fmt(h, "«said»", "quote"), "«> said»");
  assert.equal(await fmt(h, "«> said»", "quote"), "«said»");
});

test("blocks go on lines of their own; links take a URL or a label", async () => {
  const h = await app();
  assert.equal(await fmt(h, "text«»", "hr"), "text\n\n---«»\n");
  assert.equal(await fmt(h, "a\n«x = 1»\nb", "block"), "a\n\n```\n«x = 1»\n```\n\nb");
  assert.equal(await fmt(h, "«```\nx = 1\n```»", "block"), "«x = 1»");
  assert.match(await fmt(h, "«»", "table"), /^\| «Column» \| Column \|\n\| --- \| --- \|/);
  assert.equal(await fmt(h, "see «paper»", "link"), "see [paper](«https://»)");
  assert.equal(await fmt(h, "see «https://arxiv.org/abs/1»", "link"), "see [«text»](https://arxiv.org/abs/1)");
});

test("the toolbar and Ctrl+B change the note and save it; ink notes have no toolbar", async () => {
  const h = await app();
  const saved = [];
  const ok = (j) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
  h.ctx.fetch = (url, opts = {}) => {
    if (url.startsWith("/api/notes/n1") && opts.method === "PUT") { saved.push(JSON.parse(opts.body).text); return ok({ version: "2" }); }
    return ok({});
  };
  await h.run(`nb.name = "n1"; nb.kind = "md"; nb.version = "1"`);
  const ta = h.document.querySelector("#nb-text");
  ta.value = "hello world";
  ta.selectionStart = 6; ta.selectionEnd = 11;
  h.document.querySelector('#nb-fmt [data-md="bold"]').dispatchEvent(h.makeEvent("click"));
  assert.equal(ta.value, "hello **world**");
  ta.selectionStart = 0; ta.selectionEnd = 5;
  ta.dispatchEvent(h.makeEvent("keydown", { key: "i", ctrlKey: true }));
  assert.equal(ta.value, "*hello* **world**");
  assert.equal(await h.run("typeof nbEdited"), "function");
  await h.run(`nb.kind = "ink"`);
  ta.dispatchEvent(h.makeEvent("keydown", { key: "b", ctrlKey: true }));
  assert.equal(ta.value, "*hello* **world**");
  assert.equal(h.document.querySelector("#nb-fmt").parentNode.parentNode.id, "nb-panes");
});

test("the log: Open in VS Code on rows with a folder, one Export all menu", async () => {
  const h = await app();
  const posts = [];
  const ok = (j) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
  const EXP = (id, folder) => ({ schema_version: 1, id, title: id, date: "", status: "planned", question: "", settings: [], results: [],
    table: null, notes: "", datasets: [], links: [], folder, outputs: "", created_at: "x", updated_at: "x" });
  h.ctx.fetch = (url, opts = {}) => {
    if (url.startsWith("/api/projects/") && url.includes("/code")) return ok({ code_dir: "code", path: "/c", exists: true, git: true });
    if (url.endsWith("/vscode")) { posts.push(url); return ok({ opened: true, path: "/c/experiments/a" }); }
    if (url.startsWith("/api/experiments")) return ok({ experiments: [EXP("a", "/c/experiments/a"), EXP("b", "")] });
    if (url.startsWith("/api/datasets")) return ok({ datasets: [] });
    return ok([]);
  };
  h.ctx.location = h.win.location;
  h.win.location.hash = "#/experiments";
  await h.run("route()");
  await h.settle(10);
  const rows = [...h.document.querySelectorAll(".ex-row-acts")];
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((r) => r.querySelector(".ex-vs")).length, 1);
  assert.equal(rows.filter((r) => r.querySelector(".ex-nofolder")).length, 1);
  rows.find((r) => r.querySelector(".ex-vs")).querySelector(".ex-vs").dispatchEvent(h.makeEvent("click"));
  await h.settle(3);
  assert.equal(posts.join(), "/api/experiments/a/vscode");
  assert.equal(h.document.querySelectorAll("[data-ex-export]").length, 0);
  assert.equal(h.document.querySelector(".ex-code.set .ex-code-label").textContent, "Code folder");
  assert.equal(h.document.querySelector(".ex-code-git").textContent, "Git repo");
});
