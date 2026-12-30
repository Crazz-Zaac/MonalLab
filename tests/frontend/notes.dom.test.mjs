/**
 * Notes (#75) through the real index.html, with the vendored marked
 * and KaTeX: notes listed and opened, Markdown shown with citations, math and
 * pictures, nothing unsafe let through, and highlights, citations, figures
 * and plots put in with links back to where they came from.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { load } from "./harness.mjs";

const vendor = (p) => readFileSync(new URL(`../../frontend/vendor/${p}`, import.meta.url), "utf8");
const MARKED = vendor("marked/marked.umd.js");
const KATEX = vendor("katex/katex.min.js");
const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const PAPERS = [
  { paper_id: "kipf2017semi", title: "Semi-supervised GCN", authors: ["Thomas N. Kipf", "Max Welling"], year: 2017, has_pdf: true, n_highlights: 1 },
  { paper_id: "he2016resnet", title: "Deep Residual Learning", authors: ["Kaiming He", "X. Zhang", "S. Ren"], year: 2016, has_pdf: true, n_highlights: 0 },
];
const HLS = [{ paper_id: "kipf2017semi", title: "Semi-supervised GCN", id: "h_0003", text: "Scales linearly in the edges.", page: 3, kind: "text" }];

async function app({ notes = { "related-work": "# Related work\n\nGCNs [@kipf2017semi].\n" }, pandoc = true } = {}) {
  const h = load();
  await h.settle(5);
  vm.runInContext(MARKED, h.ctx);
  try { vm.runInContext(KATEX, h.ctx); } catch (e) { /* math falls back to code */ }
  h.ctx.location = h.win.location;
  const sent = [];
  const db = { ...notes };
  let assets = 0;
  h.ctx.fetch = (url, opts = {}) => {
    const m = opts.method || "GET";
    sent.push(`${m} ${url}${typeof opts.body === "string" ? " " + opts.body : ""}`);
    if (url === "/api/notes" && m === "GET") {
      return ok({ pandoc, folder: "/lib/notes", notes: Object.keys(db).map((n) => ({ name: n,
        title: (db[n].match(/^# (.+)$/m) || [, n])[1], updated_at: new Date().toISOString(), cites: 1 })) });
    }
    if (url === "/api/notes" && m === "POST") {
      const t = JSON.parse(opts.body).title, n = t.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      db[n] = `# ${t}\n\n`;
      return ok({ name: n, title: t });
    }
    const one = url.match(/^\/api\/notes\/([^/?]+)$/);
    if (one) {
      const n = decodeURIComponent(one[1]);
      if (m === "PUT") { db[n] = JSON.parse(opts.body).text; return ok({ name: n, title: (db[n].match(/^# (.+)$/m) || [, n])[1] }); }
      if (m === "DELETE") { delete db[n]; return ok({ kind: "note" }); }
      return ok({ name: n, text: db[n], title: n });
    }
    if (url.startsWith("/api/note-assets")) { assets += 1; return ok({ path: `assets/plot-${assets}.png` }); }
    if (url === "/api/papers?scope=all" || url === "/api/papers") return ok(PAPERS);
    if (url === "/api/highlights") return ok(HLS);
    if (url === "/api/projects") return ok({ active: "", library: { papers: 2 }, projects: [] });
    return ok([]);
  };
  await h.run("refreshLibrary()");
  return { h, sent, db };
}
async function go(h, hash) {
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(10);
}
const html = (h, md) => h.run(`nbToHtml(${JSON.stringify(md)})`);

test("Notes lists the project's notes and opens the one in use, shown beside its Markdown", async () => {
  const { h } = await app();
  await go(h, "#/notes");
  assert.equal(h.$("#nav-notes-list a").textContent, "Related work", "listed under Notes in the menu");
  assert.equal(h.$("#nav-notes-list a").getAttribute("aria-current"), "page");
  assert.equal(h.$("#nb-text").value, "# Related work\n\nGCNs [@kipf2017semi].\n");
  assert.match(h.lex("nb").html, /<h1>Related work<\/h1>/);
  assert.match(h.lex("nb").html, /\(Kipf &amp; Welling, 2017\)/);
  assert.equal(h.$("#nav-notes").textContent, "1");
  assert.equal(h.document.title, "Notes · MonalLab");
});

test("citations read like citations: groups, locators, author-less years and papers not in the library", async () => {
  const { h } = await app();
  await h.run("nbPapers()");
  assert.match(html(h, "[@kipf2017semi, p. 3]"), /\(Kipf &amp; Welling, 2017, p\. 3\)/);
  assert.match(html(h, "[see @kipf2017semi; @he2016resnet, ch. 2]"), /\(see Kipf &amp; Welling, 2017; He et al\., 2016, ch\. 2\)/);
  assert.match(html(h, "Kipf says [-@kipf2017semi]"), /\(2017\)/);
  const miss = html(h, "[@nobody2020x]");
  assert.match(miss, /class="nb-cite missing"/);
  assert.match(miss, /@nobody2020x\?/);
  // A citation that links back to a highlight opens it.
  assert.match(html(h, "> — [@kipf2017semi, p. 3](#/paper/kipf2017semi?hl=h_0003)"),
    /<a class="nb-cite" href="#\/paper\/kipf2017semi\?hl=h_0003"[^>]*>\(Kipf &amp; Welling, 2017, p\. 3\)<\/a>/);
  // Code is left as written.
  assert.match(html(h, "`[@kipf2017semi]`"), /<code>\[@kipf2017semi\]<\/code>/);
});

test("math, pictures, and nothing unsafe: raw HTML is text, script links are dropped", async () => {
  const { h } = await app();
  await h.run("nbPapers()");
  const math = html(h, "Energy $E = mc^2$ and $$\\int_0^1 x\\,dx$$");
  assert.match(math, /katex/, "KaTeX renders it");
  assert.doesNotMatch(html(h, "costs $5 and $10"), /katex/, "prices are not math");
  const pic = html(h, "![Figure 1: loss [@kipf2017semi, p. 4]](assets/kipf-figure-1.png)");
  assert.match(pic, /^<figure><img src="\/api\/note-assets\/kipf-figure-1\.png" alt="Figure 1: loss"/);
  assert.match(pic, /<figcaption>Figure 1: loss <a class="nb-cite" href="#\/paper\/kipf2017semi"[^>]*>\(Kipf &amp; Welling, 2017, p\. 4\)<\/a><\/figcaption>/);
  assert.match(html(h, "![x](../../etc/passwd)"), /\[picture: \.\.\/\.\.\/etc\/passwd\]/);
  const bad = html(h, '<script>alert(1)</script> <img src=x onerror=alert(1)> [click](javascript:alert(1))');
  assert.doesNotMatch(bad, /<script|<img src=x|href="javascript/);
  assert.match(bad, /&lt;script&gt;/);
  assert.match(bad, /click/);
});

test("typing saves the note; Ctrl S saves at once", async () => {
  const { h, db } = await app();
  await go(h, "#/notes/related-work");
  h.$("#nb-text").value = "# Related work\n\nMore.\n";
  h.$("#nb-text").dispatchEvent(h.makeEvent("input"));
  assert.equal(h.$("#nb-bar .nb-save").textContent, "…");
  await h.run("nbSaveNow()");
  assert.equal(db["related-work"], "# Related work\n\nMore.\n");
  assert.equal(h.$("#nb-bar .nb-save").textContent, "Saved");
});

test("Insert puts in a citation or a highlight that links back to it", async () => {
  const { h, db } = await app();
  await go(h, "#/notes/related-work");
  await h.run('openNbPick("highlight")');
  await h.settle(5);
  assert.equal(h.$("#nb-pick-title").textContent, "Insert a highlight");
  h.$("#nb-pick-list button").click();
  assert.match(h.$("#nb-text").value,
    /\n\n> Scales linearly in the edges\.\n> — \[@kipf2017semi, p\. 3\]\(#\/paper\/kipf2017semi\?hl=h_0003\)\n\n$/);
  await h.run('openNbPick("cite")');
  h.$("#nb-pick-q").value = "residual";
  h.$("#nb-pick-q").dispatchEvent(h.makeEvent("input"));
  assert.equal(h.$$("#nb-pick-list button").length, 1);
  h.$("#nb-pick-list button").click();
  assert.match(h.$("#nb-text").value, /\[@he2016resnet\]$/);
  await h.run("nbSaveNow()");
  assert.match(db["related-work"], /\[@he2016resnet\]/);
});

test("a highlight sent from elsewhere goes to the end of the note in use", async () => {
  const { h, db } = await app();
  h.ctx.localStorage.setItem("monal-nb-last:", "related-work");
  await h.run(`highlightToNotes(${JSON.stringify(HLS[0])})`);
  await h.settle(5);
  assert.equal(db["related-work"], "# Related work\n\nGCNs [@kipf2017semi].\n\n"
    + "> Scales linearly in the edges.\n> — [@kipf2017semi, p. 3](#/paper/kipf2017semi?hl=h_0003)\n");
  assert.equal(h.$("#status").textContent, "The highlight added to “Related work” in Notes.");
});

test("with no note yet, the first thing sent starts one called Notes", async () => {
  const { h, db } = await app({ notes: {} });
  await h.run(`highlightToNotes(${JSON.stringify(HLS[0])})`);
  await h.settle(5);
  assert.match(db.notes, /^# Notes\n\n> Scales linearly/);
});

test("an annotated plot from Visualization arrives with where it came from", async () => {
  const { h, db } = await app();
  h.ctx.localStorage.setItem("monal-nb-last:", "related-work");
  const frame = {};
  h.$("#vision-frame").contentWindow = frame;
  h.windowListeners.get("message").forEach((fn) => fn({ data: { monalNotebook: { path: "assets/loss.png", name: "loss.png",
    file: "LR 0.01/loss.png", annotations: 2, experiment: { id: "lr-0-01", title: "LR 0.01" } } }, source: frame, origin: h.win.location.origin }));
  await h.settle(10);
  assert.match(db["related-work"],
    /!\[loss\.png\]\(assets\/loss\.png\)\n— From the outputs of \[LR 0\.01\]\(#\/experiments\/lr-0-01\): LR 0\.01\/loss\.png, 2 annotations\n$/);
});

test("the head: the title, then Insert, Export and ⋯; Export offers PDF, Word, LaTeX, .md, .bib", async () => {
  const { h } = await app({ pandoc: false });
  await go(h, "#/notes/related-work");
  assert.equal(h.$("#nb-bar .nb-title").textContent, "Related work");
  assert.deepEqual([...h.$$("#nb-bar .nb-head-btn")].map((b) => b.textContent), ["Insert", "Export", "⋯"]);
  const open = (cls) => {
    h.$(`#nb-bar .${cls}`).click();
    return [...h.$$("#nb-bar .nb-menu .nb-menu-item")].map((b) => `${b.querySelector(".nb-menu-label").textContent}${b.disabled ? " (off)" : ""}`);
  };
  assert.deepEqual(open("nb-insert"), ["Citation…", "Highlight…", "Sketch…"]);
  assert.deepEqual(open("nb-export"), ["PDF", "Word (.docx)", "LaTeX (.zip)", "Markdown (.md)", "BibTeX (.bib)"].map((x) => (/Word|LaTeX/.test(x) ? x + " (off)" : x)));
  assert.match([...h.$$("#nb-bar .nb-menu .nb-menu-hint")][1].textContent, /Needs pandoc/);
  assert.deepEqual(open("nb-more"), ["Copy the folder's path", "Copy to project… (off)", "Delete note"]);
  assert.equal([...h.$$("#nb-bar .nb-menu .nb-menu-hint")][0].textContent, "/lib/notes");
  assert.equal(h.$$("#nb-bar .nb-menu").length, 1, "one menu at a time");
});

test("Word export asks for the citation style in use; PDF prints the note with its references", async () => {
  const { h, sent } = await app();
  await go(h, "#/notes/related-work");
  const clicked = [];
  h.ctx.nbDownload = (fmt) => clicked.push(fmt);
  h.$("#nb-bar .nb-export").click();
  [...h.$$("#nb-bar .nb-menu-item")][1].click();
  assert.deepEqual(clicked, ["docx"]);
  const printed = [];
  h.ctx.printHtml = (title, body) => { printed.push({ title, body }); return true; };
  await h.run("exportNotePdf()");
  assert.equal(printed[0].title, "Related work");
  assert.match(printed[0].body, /\(Kipf &amp; Welling, 2017\)/);
  assert.equal(sent.some((x) => x.startsWith("POST /api/cite")), true, "the references are formatted");
});

test("a new note is named in the app's dialog and opened", async () => {
  const { h, db } = await app({ notes: {} });
  await go(h, "#/notes");
  assert.equal(h.$("#nb-empty").hasAttribute("hidden"), false);
  const made = h.run("newNote()");
  await h.settle(3);
  h.$("#app-dialog-input").value = "Methods draft";
  h.$("#app-dialog-form").dispatchEvent(h.makeEvent("submit"));
  await made;
  await h.settle(5);
  assert.equal(h.win.location.hash, "#/notes/methods-draft");
  assert.equal(db["methods-draft"], "# Methods draft\n\n");
});

test("The notes and New note are a group under Notes, folding away with its chevron", async () => {
  const { h } = await app();
  await go(h, "#/notes");
  assert.equal(h.$("#nav-notes-group #nav-notes-list a").textContent, "Related work", "inside Notes' group");
  assert.equal(h.$("#nav-notes-group #nb-new").textContent.trim(), "New note");
  const fold = h.$("#nav-notes-fold");
  assert.equal(fold.getAttribute("aria-expanded"), "true");
  fold.click();
  assert.equal(h.$("#nav-notes-group").hasAttribute("hidden"), true);
  assert.equal(fold.getAttribute("aria-expanded"), "false");
  assert.equal(h.ctx.localStorage.getItem("monallab.nav.notesFolded"), "1", "kept folded next time");
  fold.click();
  assert.equal(h.$("#nav-notes-group").hasAttribute("hidden"), false);
});
