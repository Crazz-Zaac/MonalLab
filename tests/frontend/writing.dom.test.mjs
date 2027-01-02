/**
 * Writing (#223) through the real index.html: start a manuscript from a
 * template, edit main.tex (a plain text box stands in for CodeMirror here),
 * save and compile, problems linked to their lines, unknown keys named, and
 * \cite and quoted highlights put in from the library.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const PAPERS = [
  { paper_id: "kipf2017semi", title: "Semi-supervised GCN", authors: ["Thomas N. Kipf", "Max Welling"], year: 2017, has_pdf: true, n_highlights: 1 },
];
const HLS = [{ paper_id: "kipf2017semi", title: "Semi-supervised GCN", id: "h_1", text: "Scales linearly in the edges & nodes.", page: 3, kind: "text" }];
const TEMPLATES = [{ id: "article", name: "Article", hint: "A plain LaTeX article" }, { id: "ieee", name: "IEEE conference", hint: "IEEEtran", available: false, needs: "ieeetran" }];

async function app({ exists = true, engine = "latexmk", compile = null, extra = {}, dirs = [], runSources = [],
  list = [{ id: "paper", title: "Small models", pdf: false }] } = {}) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  const sent = [], raw = [];
  const db = { "main.tex": "\\documentclass{article}\n\\begin{document}\nHello \\cite{kipf2017semi}.\n\\end{document}\n", "refs.bib": "" };
  Object.assign(db, extra);
  const mss = exists ? list.slice() : [];
  h.ctx.fetch = (url, opts = {}) => {
    const m = opts.method || "GET";
    raw.push(`${m} ${url}`);
    // Which manuscript (?m=) is checked in raw; sent reads as before without it.
    const bare = url.replace(/([?&])m=[^&]*(&|$)/, (x, a, b) => (b ? a : ""));
    sent.push(`${m} ${bare}${typeof opts.body === "string" ? " " + opts.body : ""}`);
    const path = url.split("?")[0];
    const want = decodeURIComponent((url.match(/[?&]m=([^&]*)/) || [, ""])[1]);
    if (path === "/api/writing" && m === "GET") {
      const cur = mss.find((x) => x.id === want) || mss[0];
      return ok({ exists: !!cur, id: cur ? cur.id : "", title: cur ? cur.title : "", manuscripts: mss.slice(),
        folder: "/lib/writing", pdf: false, engine, templates: TEMPLATES,
        engine_info: { name: engine, synctex: !!engine }, dirs: cur ? dirs : [], tex: "auto",
        tex_available: { pdflatex: true, xelatex: true, lualatex: false },
        files: cur ? Object.keys(db).map((p) => ({ path: p, kind: /\.png$/.test(p) ? "picture" : "text", size: 1, generated: p === "refs.bib" })) : [] });
    }
    if (path === "/api/writing" && m === "POST") {
      const t = JSON.parse(opts.body).title || "Untitled";
      const id = t.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      mss.unshift({ id, title: t, pdf: false });
      return ok({ exists: true, id });
    }
    if (path === "/api/writing" && m === "DELETE") { mss.splice(mss.findIndex((x) => x.id === want), 1); return ok({ kind: "writing" }); }
    if (path === "/api/writing/import") {
      if (/bad/.test(url)) return Promise.resolve({ ok: false, status: 422, json: () => Promise.resolve({ detail: "there's no .tex file in the .zip" }) });
      mss.unshift({ id: "structured-llm", title: "Structured LLM", pdf: false });
      return ok({ id: "structured-llm", files_in: 4, skipped: 2, notes: ["refs added to \\bibliography{…} in main.tex, so papers from your library can be cited"] });
    }
    if (path === "/api/writing/upload") { const p = decodeURIComponent(url.split("path=")[1]); db[p] = ""; return ok({ path: p }); }
    if (path === "/api/writing/history" && m === "GET") return ok({ versions: [
      { id: "20261230T200000000000Z", at: new Date(Date.now() - 60000).toISOString(), label: "", reason: "compile", files: 2, words: 120, changed: ["main.tex"], added: [], removed: [] },
      { id: "20261230T190000000000Z", at: new Date(Date.now() - 3600000).toISOString(), label: "Sent to Christel", reason: "manual", files: 1, words: 100, changed: ["main.tex"], added: ["main.tex"], removed: [] }] });
    if (path === "/api/writing/history" && m === "POST") return ok({ saved: true, version: {} });
    if (path === "/api/writing/history/file") return ok({ path: "main.tex", text: "\\documentclass{article}\n\\begin{document}\nOld line.\n\\end{document}\n" });
    if (path === "/api/writing/history/restore") return ok({ restored: ["main.tex"], from: "x" });
    if (path === "/api/writing/settings") return ok({ tex: JSON.parse(opts.body).tex });
    if (path === "/api/writing/count") return ok({ total: 1234, body: 1000, abstract: 150, captions: 84, sections: [{ title: "Intro", words: 600 }, { title: "Method", words: 400 }] });
    if (path === "/api/writing/outline") return ok({ labels: ["sec:intro"], missing: [{ key: "fig:gone", file: "main.tex", line: 4 }], outline: [
      { level: 2, kind: "section", title: "Introduction", file: "main.tex", line: 3, starred: false },
      { level: 2, kind: "section", title: "Method", file: "sections/method.tex", line: 1, starred: false },
      { level: 3, kind: "subsection", title: "Data", file: "sections/method.tex", line: 2, starred: false }] });
    if (path === "/api/writing/search") return ok({ more: false, matches: [
      { file: "main.tex", line: 5, col: 4, end: 9, text: "The small model" },
      { file: "sections/method.tex", line: 2, col: 0, end: 5, text: "small data" }] });
    if (path === "/api/writing/overview") return ok({ manuscripts: mss.map((x, i) => ({ ...x, edited: 1798650000 - i * 3600, class: "article", tex: "auto",
      pages: x.pdf ? 6 : 0, pdf_at: x.pdf ? 1798640000 : null, stale: false, status: x.pdf ? { ok: true, errors: 0, warnings: 0, missing: 0 } : null,
      words: 1200 - i * 100, cites: 3, files: 2, pictures: 1, versions: 2, named: i ? "" : "Sent to Christel" })) });
    if (path === "/api/writing/runs") return ok({ runs: [{ id: "gcn-baseline", title: "GCN baseline", date: "2026-12-30", status: "done", outputs: "runs/gcn", exists: true }] });
    if (path === "/api/writing/runs/gcn-baseline/figures") return ok({ id: "gcn-baseline", title: "GCN baseline", folder: "runs/gcn", exists: true, truncated: false, files: [
      { path: "plots/loss.png", size: 20480, mtime: Date.now() - 60000, ext: "png" },
      { path: "plots/confusion.pdf", size: 40960, mtime: Date.now() - 3600000, ext: "pdf" }] });
    if (path === "/api/writing/runs/import") { const b = JSON.parse(opts.body); return ok({ imported: b.paths.map((x) => "figures/" + x.split("/").pop()), notes: [] }); }
    if (path === "/api/writing/runs/sources") return ok({ figures: runSources });
    if (path === "/api/writing/runs/update") return ok({ updated: ["figures/plot.png"] });
    if (path === "/api/writing/title") { const t = JSON.parse(opts.body).title; mss.find((x) => x.id === want).title = t; return ok({ title: t }); }
    if (path === "/api/writing/duplicate") { mss.unshift({ id: want + "-copy", title: "copy", pdf: false }); return ok({ id: want + "-copy" }); }
    if (path === "/api/writing/folder") return ok({ path: decodeURIComponent(url.split("path=")[1]) });
    if (path === "/api/writing/rename") return ok({ path: JSON.parse(opts.body).dst });
    if (path === "/api/writing/file") {
      if (m === "PUT") { const b = JSON.parse(opts.body); db[b.path] = b.text; return ok({ saved: true }); }
      if (m === "DELETE") { delete db[decodeURIComponent(url.split("path=")[1])]; return ok({ kind: "writing" }); }
      const p = decodeURIComponent(url.split("path=")[1]);
      return ok({ path: p, text: db[p] });
    }
    if (path === "/api/writing/compile") return ok(compile || { ok: true, engine, errors: [], warnings: [], log: "", cited: [], missing: [] });
    if (url === "/api/papers?scope=all" || url === "/api/papers") return ok(PAPERS);
    if (url === "/api/highlights") return ok(HLS);
    if (url === "/api/projects") return ok({ active: "", library: { papers: 1 }, projects: [] });
    return ok([]);
  };
  h.ctx.pdfjsLib = { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.reject(new Error("no pdf here")) }) };
  await h.run("wr.loaded = Promise.resolve(false)"); // no CodeMirror here: the text box
  await h.run("refreshLibrary()");
  return { h, sent, raw, db, mss };
}
async function go(h, hash) {
  h.win.location.hash = hash;
  await h.run("route()");
  await h.settle(10);
}

test("Writing starts from a template, with the compiler found named", async () => {
  const { h, sent } = await app({ exists: false });
  await go(h, "#/writing/new");
  assert.equal(h.$("#wr-empty").hasAttribute("hidden"), false);
  assert.equal(h.$("#wr-body").hasAttribute("hidden"), true);
  assert.equal(h.$("#wr-acts").hasAttribute("hidden"), true, "nothing to compile yet");
  assert.deepEqual([...h.$$(".wr-template-h")].map((n) => n.textContent), ["Article", "IEEE conference"]);
  assert.match(h.$("#wr-engine").textContent, /latexmk, with SyncTeX/);
  assert.equal(h.$(".wr-template-warn").textContent, "Not in your LaTeX yet: needs the ieeetran package");
  h.$("#wr-new-title").value = "Small models";
  h.$$(".wr-template")[1].click();
  await h.settle(10);
  assert.ok(sent.includes('POST /api/writing {"template":"ieee","title":"Small models"}'));
  assert.equal(h.win.location.hash, "#/writing/small-models", "the new one opens, at its own address");
  await go(h, h.win.location.hash);
  assert.equal(h.$("#wr-body").hasAttribute("hidden"), false, "the manuscript opens");
  assert.equal(h.$("#nav-writing-list a").textContent, "Small models", "listed under Writing");
  assert.equal(h.$("#view-writing .wr-plain").value.startsWith("\\documentclass"), true);
});

test("Without LaTeX it says what to install, and still lets you write", async () => {
  const { h } = await app({ exists: false, engine: null });
  await go(h, "#/writing/new");
  assert.match(h.$("#wr-engine").textContent, /No LaTeX found on this computer: install Tectonic/);
});

test("Edits are saved, compiled, and problems go to their line", async () => {
  const compile = { ok: false, engine: "latexmk", log: "", cited: ["kipf2017semi", "nokey"], missing: ["nokey"],
    errors: [{ file: "main.tex", line: 3, message: "Undefined control sequence." }],
    warnings: [{ file: "main.tex", line: 3, message: "Citation `nokey' on page 1 undefined" }] };
  const { h, sent, db } = await app({ compile });
  await go(h, "#/writing/paper");
  assert.deepEqual([...h.$$("#wr-files .wr-f")].map((n) => n.textContent), ["main.tex", "refs.bibauto"]);
  assert.equal(h.$("#wr-file").textContent, "main.tex");
  const ta = h.$("#view-writing .wr-plain");
  ta.value = ta.value.replace("Hello", "Hello \\oops");
  ta.dispatchEvent(h.makeEvent("input"));
  assert.equal(h.$("#wr-state").textContent, "Editing…");
  await h.run("wrCompileNow()");
  await h.settle(10);
  assert.match(db["main.tex"], /Hello \\oops/, "saved before compiling");
  assert.ok(sent.lastIndexOf("POST /api/writing/compile") > sent.findIndex((s) => s.startsWith("PUT /api/writing/file")));
  assert.equal(h.$("#wr-state").textContent, "1 error");
  assert.equal(h.$("#wr-state").classList.contains("bad"), true);
  const probs = [...h.$$(".wr-prob")];
  assert.deepEqual(probs.map((b) => b.textContent), [
    "main.tex:3Undefined control sequence.",
    "main.tex:3Citation `nokey' on page 1 undefined: it isn't in your library",
  ], "the unknown key is said once, on its warning");
  assert.equal(probs[0].classList.contains("bad"), true);
  let went = 0;
  h.lex("wr").editor.go = (line) => { went = line; };
  probs[0].click();
  await h.settle(3);
  assert.equal(went, 3);
});

test("A clean compile says so, and names keys the library lacks", async () => {
  const { h } = await app({ compile: { ok: true, engine: "latexmk", log: "", errors: [], warnings: [], cited: ["x"], missing: ["x"] } });
  await go(h, "#/writing/paper");
  await h.run("wrCompileNow()");
  await h.settle(10);
  assert.equal(h.$("#wr-state").textContent, "Compiled · 1 key not in the library");
  assert.equal(h.$(".wr-prob").textContent, "refs\\cite{x}: not in the library");
});

test("Cite… and Highlight… put the library into the source", async () => {
  const { h } = await app();
  await go(h, "#/writing/paper");
  const ta = h.$("#view-writing .wr-plain");
  ta.value = "";
  h.$("#wr-cite").click();
  await h.settle(5);
  h.$("#nb-pick-list button").click();
  await h.settle(3);
  assert.equal(ta.value, "\\cite{kipf2017semi}");
  ta.value = "";
  h.$("#wr-quote").click();
  await h.settle(5);
  h.$("#nb-pick-list button").click();
  await h.settle(3);
  assert.equal(ta.value, "\\begin{quote}\nScales linearly in the edges \\& nodes.~\\cite[p.~3]{kipf2017semi}\n\\end{quote}\n");
  assert.equal(h.lex("nbPick").onPick, null, "Notes' own picker is left as it was");
});

const rows = (h) => [...h.$$("#wr-files .wr-row")].map((r) => r.textContent);

test("The files are a tree, folders first and folding, like Overleaf's", async () => {
  const { h } = await app({ extra: { "sections/intro.tex": "Hi", "figures/plot.png": "" }, dirs: ["figures", "sections", "sections/old"] });
  await go(h, "#/writing/paper");
  assert.deepEqual(rows(h), ["▾figures⋯", "plot.png⋯", "▾sections⋯", "▾old⋯", "intro.tex⋯", "main.tex⋯", "refs.bibauto"],
    "refs.bib, written by the library, has no menu");
  assert.equal(h.$(".wr-row.current").textContent, "main.tex⋯");
  assert.equal(h.$("#wr-files .wr-dir .wr-f").getAttribute("aria-expanded"), "true");
  h.$$("#wr-files .wr-dir .wr-f")[1].click(); // fold sections
  assert.deepEqual(rows(h), ["▾figures⋯", "plot.png⋯", "▸sections⋯", "main.tex⋯", "refs.bibauto"]);
  h.$$("#wr-files .wr-file-row .wr-f").find((b) => b.textContent.startsWith("plot")).click();
  assert.match(h.$("#view-writing .wr-plain").value, /\\includegraphics\[width=\\linewidth\]\{figures\/plot.png\}/, "a picture goes in as a figure");
  assert.equal(h.document.title, "Small models · MonalLab", "the tab names the manuscript");
});

test("A row's menu renames, deletes to the Trash, and adds into its folder", async () => {
  const { h, sent } = await app({ extra: { "sections/intro.tex": "Hi" }, dirs: ["sections"] });
  await go(h, "#/writing/paper");
  const more = (name) => [...h.$$("#wr-files .wr-row")].find((r) => r.textContent.startsWith(name)).querySelector(".wr-row-more");
  more("▾sections").click();
  assert.deepEqual([...h.$$(".nb-menu .nb-menu-label")].map((n) => n.textContent),
    ["New file here…", "New folder here…", "Add a diagram…", "Import diagrams from run…", "Rename or move…", "Delete"]);
  h.ctx.appPrompt = async () => "chapters";
  [...h.$$(".nb-menu .nb-menu-item")][4].click();
  await h.settle(10);
  assert.ok(sent.includes('POST /api/writing/rename {"src":"sections","dst":"chapters"}'));
  h.ctx.appConfirm = async () => true;
  more("intro.tex").click();
  [...h.$$(".nb-menu .nb-menu-item")].find((b) => b.textContent.startsWith("Delete")).click();
  await h.settle(10);
  assert.ok(sent.includes("DELETE /api/writing/file?path=sections%2Fintro.tex"));
  h.ctx.appPrompt = async () => "results";
  h.$("#wr-new-folder").click();
  await h.settle(10);
  assert.ok(sent.includes("POST /api/writing/folder?path=results"));
});

test("Deleting main.tex, or Start over, goes back to the templates", async () => {
  const { h, sent } = await app();
  await go(h, "#/writing/paper");
  h.ctx.appConfirm = async () => true;
  h.$("#wr-more").click();
  [...h.$$(".nb-menu .nb-menu-item")].find((b) => b.textContent.startsWith("Start over")).click();
  await h.settle(10);
  assert.ok(sent.includes("DELETE /api/writing"));
  assert.equal(h.win.location.hash, "#/writing/new");
  await go(h, h.win.location.hash);
  assert.equal(h.$("#wr-empty").hasAttribute("hidden"), false, "pick a template again");
});

test("A class this LaTeX lacks says what to install, and offers another template", async () => {
  const compile = { ok: false, engine: "latexmk", log: "", cited: [], missing: [], warnings: [],
    errors: [{ file: "main.tex", line: 1, message: "LaTeX Error: File `IEEEtran.cls' not found.", missing_class: "IEEEtran",
      hint: "IEEEtran.cls isn't installed with your LaTeX: it's in the CTAN package ieeetran." }] };
  const { h } = await app({ compile });
  await go(h, "#/writing/paper");
  await h.run("wrCompileNow()");
  await h.settle(10);
  assert.match(h.$(".wr-prob-hint").textContent, /CTAN package ieeetran/);
  assert.equal(h.$(".wr-prob-act").textContent, "Start over with another template…");
});

const shown = (h) => ["#wr-side", "#wr-src", "#wr-preview", "#wr-split-files", "#wr-split-main"].map((s) => !h.$(s).hasAttribute("hidden"));

const edges = (h) => ["#wr-split-files", "#wr-split-main"].map((s) => h.$(s).classList.contains("edge"));
const tabs = (h) => ["#wr-tab-files", "#wr-tab-pdf"].map((s) => h.$(s).getAttribute("aria-label"));

test("Files, source and PDF are each shown or hidden, one of source and PDF always stays", async () => {
  const { h } = await app();
  await go(h, "#/writing/paper");
  assert.deepEqual(shown(h), [true, true, true, true, true]);
  assert.deepEqual(tabs(h), ["Hide the files", "Hide the PDF"]);
  h.$("#wr-pane-files").click();
  assert.deepEqual(shown(h).slice(0, 3), [false, true, true]);
  assert.deepEqual(edges(h), [true, false], "the divider stays as an edge, its tab to bring the files back");
  assert.deepEqual(tabs(h), ["Show the files", "Hide the PDF"]);
  assert.equal(h.$("#wr-pane-files").getAttribute("aria-pressed"), "false");
  h.$("#wr-tab-pdf").click();
  assert.deepEqual(shown(h).slice(0, 3), [false, true, false], "the source alone, full width");
  assert.deepEqual(tabs(h), ["Show the files", "Show the PDF"]);
  h.$("#wr-tab-pdf").click();
  assert.deepEqual(shown(h).slice(0, 3), [false, true, true], "the tab brings the PDF back");
  h.$("#wr-pane-src").click();
  assert.deepEqual(tabs(h)[1], "Show the source");
  h.$("#wr-pane-pdf").click();
  assert.deepEqual(shown(h).slice(0, 3), [false, true, false], "hiding the last one shows the other");
  h.$("#wr-tab-files").click();
  assert.deepEqual(shown(h).slice(0, 3), [true, true, false]);
  h.$("#wr-files-hide").click();
  assert.equal(h.$("#wr-side").hasAttribute("hidden"), true, "the Files panel's own « hides it");
  assert.match(h.ctx.localStorage.getItem("monallab.writing.layout"), /"files":false,"src":true,"pdf":false/, "kept for next time");
});

test("The PDF bar: zoom steps and fits, the page box, a clean rebuild", async () => {
  const { h, sent } = await app();
  await go(h, "#/writing/paper");
  assert.equal(h.$("#wr-pdfbar").classList.contains("off"), true, "nothing to zoom before a PDF");
  assert.equal(h.$("#wr-zoom").textContent, "Fit width");
  h.lex("wr").pages = [{ num: 1, scale: 2, wrap: h.$("#wr-pdf") }];
  await h.run("wrZoomBy(1)");
  assert.equal(h.$("#wr-zoom").textContent, "200%", "from fit width (150% now) up a step");
  await h.run("wrZoomBy(-1)");
  assert.equal(h.$("#wr-zoom").textContent, "150%");
  h.$("#wr-zoom").click();
  [...h.$$(".nb-menu .nb-menu-item")].find((b) => b.textContent.startsWith("Fit page")).click();
  assert.equal(h.$("#wr-zoom").textContent, "Fit page");
  assert.equal(h.ctx.localStorage.getItem("monallab.writing.zoom"), "page");
  h.$("#wr-compile-menu").click();
  [...h.$$(".nb-menu .nb-menu-item")].find((b) => b.textContent.startsWith("Clean build")).click();
  await h.settle(10);
  assert.ok(sent.includes("POST /api/writing/compile?clean=true"));
});

test("Problems and the Log are tabs over the PDF, with a badge when something goes wrong", async () => {
  const compile = { ok: false, engine: "latexmk", log: "This is pdfTeX… the whole log", cited: [], missing: [], warnings: [],
    errors: [{ file: "main.tex", line: 2, message: "Undefined control sequence." }] };
  const { h } = await app({ compile });
  await go(h, "#/writing/paper"); // compiles on opening: there's no PDF yet
  await h.settle(10);
  assert.equal(h.$("#wr-badge").textContent, "1");
  assert.equal(h.$("#wr-badge").classList.contains("bad"), true, "red for an error");
  assert.equal(h.$("#wr-ptab-problems").getAttribute("aria-selected"), "true", "no PDF: the problems open by themselves");
  assert.equal(h.$("#wr-pdf").hasAttribute("hidden"), true);
  assert.equal(h.$(".wr-prob").textContent, "main.tex:2Undefined control sequence.");
  assert.equal(h.$("#wr-state").classList.contains("link"), true, "the state in the bar links to them too");
  h.$("#wr-ptab-log").click();
  assert.equal(h.$("#wr-log").textContent, "This is pdfTeX… the whole log");
  assert.equal(h.$("#wr-logview").hasAttribute("hidden"), false);
  assert.equal(h.$("#wr-pdfbar").classList.contains("tab-other"), true, "zoom and pages only with the PDF");
  h.$("#wr-ptab-pdf").click();
  assert.equal(h.$("#wr-pdf").hasAttribute("hidden"), false);
  assert.equal(h.$("#wr-problems").hasAttribute("hidden"), true);
});

test("Warnings get an amber badge and leave the PDF in view", async () => {
  const compile = { ok: true, engine: "latexmk", log: "", cited: ["x"], missing: ["x"], errors: [],
    warnings: [{ file: "main.tex", line: 3, message: "Citation `x' on page 1 undefined" }] };
  const { h } = await app({ compile });
  await go(h, "#/writing/paper");
  h.lex("wr").pages = [{ num: 1, scale: 1, wrap: h.$("#wr-pdf") }];
  await h.run("wrCompileNow()");
  await h.settle(10);
  assert.equal(h.$("#wr-badge").textContent, "1");
  assert.equal(h.$("#wr-badge").classList.contains("bad"), false);
  assert.equal(h.$("#wr-ptab-pdf").getAttribute("aria-selected"), "true");
});

test("Click the title to rename the manuscript; each one has a ⋯ in the menu", async () => {
  const { h, raw } = await app();
  await go(h, "#/writing/paper");
  h.$("#wr-h").click();
  assert.equal(h.$("#wr-h-edit").hasAttribute("hidden"), false);
  assert.equal(h.$("#wr-h-edit").value, "Small models");
  h.$("#wr-h-edit").value = "Small models, big answers";
  h.$("#wr-h-edit").dispatchEvent(h.makeEvent("keydown", { key: "Enter" }));
  await h.settle(10);
  assert.ok(raw.includes("POST /api/writing/title?m=paper"));
  assert.equal(h.$("#wr-h-edit").hasAttribute("hidden"), true);
  h.$("#nav-writing-list .nav-ms-more").click();
  assert.deepEqual([...h.$$(".nb-menu .nb-menu-label")].map((n) => n.textContent),
    ["Rename…", "Duplicate", "Export as zip", "Download the PDF", "Delete…"]);
  [...h.$$(".nb-menu .nb-menu-item")][1].click();
  await h.settle(10);
  assert.ok(raw.includes("POST /api/writing/duplicate?m=paper"));
});

test("The dividers resize with the keyboard, and double-click puts them back", async () => {
  const { h } = await app();
  await go(h, "#/writing/paper");
  const split = h.$("#wr-split-main");
  split.dispatchEvent(h.makeEvent("keydown", { key: "ArrowRight" }));
  assert.equal(split.getAttribute("aria-valuenow"), "53");
  assert.match(h.$("#wr-src").getAttribute("style"), /flex: 0\.530 1 0/);
  assert.match(h.$("#wr-preview").getAttribute("style"), /flex: 0\.470 1 0/);
  split.dispatchEvent(h.makeEvent("dblclick"));
  assert.equal(split.getAttribute("aria-valuenow"), "50");
  const files = h.$("#wr-split-files");
  for (let i = 0; i < 30; i++) files.dispatchEvent(h.makeEvent("keydown", { key: "ArrowRight" }));
  assert.equal(files.getAttribute("aria-valuenow"), "480", "no wider than 480px");
  assert.match(h.$("#wr-side").getAttribute("style"), /flex: 0 0 480px/);
});


test("A project has several manuscripts: New writing, each at its own address, ?m= on every request", async () => {
  const { h, raw } = await app({ list: [{ id: "paper", title: "Small models", pdf: true }, { id: "thesis", title: "My thesis", pdf: false }] });
  await go(h, "#/writing/thesis");
  assert.deepEqual([...h.$$("#nav-writing-list a")].map((a) => a.textContent), ["Small models", "My thesis"]);
  assert.equal(h.$('#nav-writing-list a[aria-current="page"]').textContent, "My thesis");
  assert.equal(h.$("#nav-writing").textContent, "2");
  assert.equal(h.$("#wr-h").textContent, "My thesis");
  await h.run("wrCompileNow()");
  await h.settle(10);
  assert.ok(raw.includes("POST /api/writing/compile?m=thesis"), "the request names the manuscript");
  assert.ok(raw.some((r) => r.startsWith("GET /api/writing/file?m=thesis&path=main.tex")));
  await go(h, "#/writing/new");
  assert.equal(h.$("#wr-empty").hasAttribute("hidden"), false);
  assert.equal(h.$("#wr-empty-h").textContent, "A new manuscript");
  assert.equal(h.$("#wr-cancel").hasAttribute("hidden"), false, "a way back to the others");
  assert.equal(h.$("#nav-writing-new").getAttribute("aria-current"), "page");
  h.$("#nav-writing-fold").click();
  assert.equal(h.$("#nav-writing-group").hasAttribute("hidden"), true, "the list folds like Notes'");
});

test("Double-clicking a line shows its place in the PDF; the compile menu turns compiling as you type off", async () => {
  const { h, raw } = await app();
  await go(h, "#/writing/paper");
  h.lex("wr").pages = [{ num: 1, scale: 1, wrap: h.$("#wr-pdf") }];
  h.$("#view-writing .wr-plain").dispatchEvent(h.makeEvent("dblclick"));
  await h.settle(10);
  assert.ok(raw.some((r) => r.startsWith("GET /api/writing/synctex/pdf?m=paper&path=main.tex&line=")));
  h.$("#wr-compile-menu").click();
  const items = [...h.$$(".nb-menu .nb-menu-item")];
  assert.match(items[0].textContent, /^✓ Compile as you type/);
  items[0].click();
  assert.equal(h.lex("wr").auto, false);
  assert.equal(h.ctx.localStorage.getItem("monallab.writing.auto"), "0");
});


test("A .zip imports as a new manuscript, picked or dropped, and says what it changed", async () => {
  const { h, raw } = await app();
  await go(h, "#/writing/new");
  assert.equal(h.$(".wr-import-h").textContent, "Import a .zip");
  h.$("#wr-new-title").value = "";
  await h.run(`wrImportZip({ name: "Structured.zip", type: "application/zip" })`);
  await h.settle(10);
  assert.ok(raw.includes("POST /api/writing/import?title=&filename=Structured.zip"));
  assert.equal(h.win.location.hash, "#/writing/structured-llm", "opens the new one");
  assert.match(h.$("#status").textContent, /^Imported 4 files \(2 build files left out\)\. refs added to/);
  await go(h, "#/writing/new");
  await h.run(`wrImportZip({ name: "bad.zip", type: "application/zip" })`);
  await h.settle(10);
  assert.match(h.$("#status").textContent, /Couldn't import it: there's no .tex file in the .zip/);
  await h.run(`wrImportZip({ name: "notes.txt", type: "text/plain" })`);
  assert.equal(h.$("#status").textContent, "That isn't a .zip file.");
});

test("LaTeX suggestions: commands with their braces, environments with their \\end, labels, pictures, files, packages", async () => {
  const { h } = await app({ extra: { "sections/intro.tex": "", "figures/plot.png": "" } });
  await go(h, "#/writing/paper");
  h.$("#view-writing .wr-plain").value = "\\newcommand{\\model}{GCN}\n\\begin{figure}\\label{fig:plot}\n";
  h.lex("wr").labels = ["sec:intro"];
  const hints = async (before, forced = false) => JSON.parse(await h.run(`JSON.stringify(wrHintsFor(${JSON.stringify(before)}, ${forced}))`));
  let r = await hints("See \\subs");
  assert.equal(r.start, 4, "from the backslash");
  assert.deepEqual(r.items.map((i) => i.label), ["\\subsection", "\\subsubsection"]);
  assert.deepEqual([r.items[0].text, r.items[0].cursor], ["\\subsection{}", 12], "the cursor inside the braces");
  r = await hints("\\mod");
  assert.equal(r.items[0].label, "\\model", "your own \\newcommand");
  r = await hints("\\begin{ite");
  assert.equal(r.items[0].label, "itemize");
  assert.equal(r.items[0].text, "itemize}\n  \\item \n\\end{itemize}", "comes with its \\end");
  assert.equal(r.env, true);
  r = await hints("\\ref{");
  assert.deepEqual(r.items.map((i) => i.text), ["sec:intro", "fig:plot"], "from the last compile and this file");
  r = await hints("\\includegraphics[width=\\linewidth]{fig");
  assert.deepEqual(r.items.map((i) => i.text), ["figures/plot.png"]);
  r = await hints("\\input{sec");
  assert.deepEqual(r.items.map((i) => i.text), ["sections/intro"]);
  r = await hints("\\usepackage{amsmath,boo");
  assert.deepEqual(r.items.map((i) => i.text), ["booktabs"]);
  assert.equal(await h.run(`wrHintsFor("plain words", false)`), null, "nothing in plain text");
  assert.equal(await h.run(`wrHintsFor("\\\\cdot", false)`), null, "nothing once typed in full");
  assert.equal(await h.run(`wrOpenEnv("\\\\begin{figure}\\\\begin{tabular}{ll}a\\\\end{tabular}")`), "figure");
});


// A drag's data as the browser hands it over: types, getData, and files.
const dragData = (data = {}, files = []) => ({
  types: [...Object.keys(data), ...(files.length ? ["Files"] : [])],
  getData: (t) => data[t] || "", setData() {}, files, items: [], dropEffect: "", effectAllowed: "",
});
const INTERNAL = "application/x-monallab-writing";

test("Drag a file onto a folder (or the top) to move it; drop files from the computer to add them", async () => {
  const { h, raw, sent } = await app({ extra: { "figures/plot.png": "", "notes.tex": "" }, dirs: ["figures", "sections"] });
  await go(h, "#/writing/paper");
  const row = (name) => [...h.$$("#wr-files .wr-row")].find((r) => r.textContent.startsWith(name));
  assert.equal(row("notes.tex").getAttribute("draggable"), "true");
  assert.equal(row("refs.bib").hasAttribute("draggable"), false, "the library's refs.bib stays put");
  const target = row("▾sections").querySelector(".wr-f");
  const over = h.makeEvent("dragover", { target, dataTransfer: dragData({ [INTERNAL]: "x" }) });
  h.$("#wr-files").dispatchEvent(over);
  assert.equal(over.defaultPrevented, true);
  assert.equal(row("▾sections").classList.contains("drop-in"), true, "where it would land is marked");
  const drop = (t, dt) => { h.$("#wr-files").dispatchEvent(h.makeEvent("drop", { target: t, dataTransfer: dt })); return h.settle(10); };
  await drop(target, dragData({ [INTERNAL]: JSON.stringify({ path: "notes.tex", kind: "text" }) }));
  assert.ok(sent.includes('POST /api/writing/rename {"src":"notes.tex","dst":"sections/notes.tex"}'));
  await drop(h.$("#wr-files"), dragData({ [INTERNAL]: JSON.stringify({ path: "figures/plot.png", kind: "picture" }) }));
  assert.ok(sent.includes('POST /api/writing/rename {"src":"figures/plot.png","dst":"plot.png"}'), "the empty space is the top");
  await drop(target, dragData({ [INTERNAL]: JSON.stringify({ path: "sections", kind: "folder" }) }));
  assert.ok(!sent.some((x) => x.includes('"dst":"sections/sections"')), "a folder never into itself");
  await drop(target, dragData({}, [{ name: "My Plot (final).png" }, { name: "intro.tex" }]));
  assert.ok(raw.some((x) => x.startsWith("POST /api/writing/upload?m=paper&path=sections%2FMy-Plot-final-.png")), "a name LaTeX reads");
  assert.ok(raw.some((x) => x.startsWith("POST /api/writing/upload?m=paper&path=sections%2Fintro.tex")));
  assert.match(h.$("#status").textContent, /^2 files added to sections\//);
});

test("Dropped on the source: a picture as a figure, a .tex as \\input, on lines of their own", async () => {
  const { h, raw } = await app({ extra: { "figures/plot.png": "", "sections/intro.tex": "" } });
  await go(h, "#/writing/paper");
  const ta = h.$("#view-writing .wr-plain");
  ta.value = "";
  const drop = (dt) => { ta.dispatchEvent(h.makeEvent("drop", { dataTransfer: dt })); return h.settle(10); };
  await drop(dragData({ [INTERNAL]: JSON.stringify({ path: "figures/plot.png", kind: "picture" }) }));
  assert.match(ta.value, /\\includegraphics\[width=\\linewidth\]\{figures\/plot.png\}/);
  ta.value = "";
  await drop(dragData({ [INTERNAL]: JSON.stringify({ path: "sections/intro.tex", kind: "text" }) }));
  assert.equal(ta.value, "\\input{sections/intro}\n");
  ta.value = "";
  await drop(dragData({}, [{ name: "loss curve.png" }]));
  assert.ok(raw.some((x) => x.startsWith("POST /api/writing/upload?m=paper&path=figures%2Floss-curve.png")), "pictures from the computer go to figures/");
  assert.match(ta.value, /\{figures\/loss-curve.png\}/);
  const plain = h.makeEvent("drop", { dataTransfer: dragData({ "text/plain": "words" }) });
  ta.dispatchEvent(plain);
  assert.equal(plain.defaultPrevented, false, "dragged text: the editor's own drop");
});

test("QA: Ctrl+K finds manuscripts and notes; the shortcuts list has Writing's keys; exports say what they download", async () => {
  const { h } = await app({ list: [{ id: "untitled", title: "Fisrt paper", pdf: true }, { id: "second-paper", title: "Second paper", pdf: false }] });
  await go(h, "#/writing/untitled");
  await h.run("loadWritings()");
  h.lex("nb").notes = [{ name: "first-draft", title: "First draft", kind: "md" }];
  h.lex("cmdk").q = "paper";
  const groups = h.run("cmdkResults()");
  const g = groups.find(([name]) => name === "Notes and writing");
  assert.deepEqual(Array.from(g[1], (i) => i.title), ["Fisrt paper", "Second paper"], "found by title, whatever the address");
  g[1][0].run();
  assert.equal(h.win.location.hash, "#/writing/untitled");
  h.lex("cmdk").q = "draft";
  assert.deepEqual(Array.from(h.run("cmdkResults()").find(([n]) => n === "Notes and writing")[1], (i) => i.title), ["First draft"]);
  h.lex("cmdk").q = ">writing";
  assert.ok(h.run("cmdkResults()").find(([n]) => n === "Actions")[1].some((i) => i.title === "New writing (a template or a .zip)"));
  const keys = [...h.$$("#view-settings .st-keys dd")].map((d) => d.textContent).join(" | ");
  assert.match(keys, /Writing: compile now/);
  assert.match(keys, /notes, manuscripts/);
  await go(h, "#/writing/untitled");
  h.$("#nav-writing-list .nav-ms-more").click();
  [...h.$$(".nb-menu .nb-menu-item")].find((b) => b.textContent.startsWith("Export as zip")).click();
  assert.equal(h.$("#status").textContent, "Downloading untitled.zip: the source of “Fisrt paper”, without build files.");
});

test("QA: a \\\\cite after a word gets a tie; a quoted highlight goes on lines of its own", async () => {
  const { h } = await app();
  await go(h, "#/writing/paper");
  h.lex("wr").editor.kind = "cm";
  const lines = ["As shown", "More."];
  let cur = { line: 0, ch: 8 }, out = "";
  h.lex("wr").editor.cm = { getCursor: () => cur, getLine: (i) => lines[i], getValue: () => lines.join("\n"), setCursor: (c) => { cur = c; }, replaceRange() {} };
  h.lex("wr").editor.insert = (t) => { out += t; };
  assert.equal(h.run("wrTie()"), "~");
  cur = { line: 0, ch: 3 };
  assert.equal(h.run("wrTie()"), "", "after a space: no tie");
  cur = { line: 0, ch: 4 };
  h.run(`wrInsertBlock("\\\\begin{quote}x\\\\end{quote}\\n")`);
  assert.deepEqual(JSON.parse(JSON.stringify([cur, out])), [{ line: 0, ch: 8 }, "\n\\begin{quote}x\\end{quote}"], "after the line, not inside the sentence");
});


test("#253 History: versions newest first; compare one with now; restore asks, then restores", async () => {
  const { h, raw } = await app();
  await go(h, "#/writing/paper");
  h.$("#wr-ptab-history").click();
  await h.settle(10);
  const items = [...h.$$(".wr-hist-item")];
  assert.equal(items.length, 2);
  assert.match(items[0].textContent, /^Compiled1 min ago · \+20 words/);
  assert.match(items[1].textContent, /^“Sent to Christel”/);
  items[1].click();
  await h.settle(10);
  assert.ok(raw.some((x) => x.startsWith("GET /api/writing/history/file?m=paper&v=20261230T190000000000Z&path=main.tex")));
  const lines = [...h.$$("#wr-diff .wr-d")].map((d) => d.className.replace("wr-d ", "") + ":" + d.textContent);
  assert.ok(lines.includes("del:Old line."), "what's gone since");
  assert.ok(lines.includes("add:Hello \\cite{kipf2017semi}."), "what's new since");
  assert.equal(h.$("#wr-hist-stat").textContent, "Since then: 1 line added, 1 removed");
  let asked = 0;
  h.ctx.appConfirm = async () => { asked++; return true; };
  h.$("#wr-hist-restore-file").click();
  await h.settle(10);
  assert.equal(asked, 1);
  assert.ok(raw.includes("POST /api/writing/history/restore?m=paper&v=20261230T190000000000Z&path=main.tex"));
  h.ctx.appPrompt = async () => "Before the rewrite";
  h.$("#wr-hist-save").click();
  await h.settle(10);
  assert.ok(raw.includes("POST /api/writing/history?m=paper"));
});

test("#253 the line diff folds long unchanged stretches", async () => {
  const { h } = await app();
  await go(h, "#/writing/paper");
  const ops = h.run(`wrDiff("a\\nb\\nc", "a\\nB\\nc\\nd")`).map((o) => o.t + o.s).join(" ");
  assert.equal(ops, "=a -b +B =c +d");
});

test("#253 the compiler is chosen in Compile's menu; spell check is on and can be turned off; words and pages in the bar", async () => {
  const { h, raw } = await app();
  await go(h, "#/writing/paper");
  await h.settle(10);
  assert.equal(h.$("#wr-count").textContent, "1,234 words");
  h.$("#wr-count").click();
  const labels = [...h.$$(".nb-menu .nb-menu-label")].map((n) => n.textContent);
  assert.deepEqual(labels, ["1,234 words in all", "Intro", "Method"]);
  h.$("#wr-count").click();
  h.$("#wr-compile-menu").click();
  const items = [...h.$$(".nb-menu .nb-menu-item")];
  assert.deepEqual(items.slice(2).map((b) => b.querySelector(".nb-menu-label").textContent),
    ["✓ Compiler: Default", "Compiler: pdfLaTeX", "Compiler: XeLaTeX", "Compiler: LuaLaTeX"]);
  assert.equal(items[5].disabled, true, "LuaLaTeX isn't installed here");
  items[4].click();
  await h.settle(10);
  assert.ok(raw.includes("POST /api/writing/settings?m=paper"));
  assert.ok(raw.includes("POST /api/writing/compile?m=paper&clean=true"), "compiled again with it");
  h.$("#wr-more").click();
  const spell = [...h.$$(".nb-menu .nb-menu-item")].filter((b) => /Spell check/.test(b.textContent));
  assert.deepEqual(spell.map((b) => b.querySelector(".nb-menu-label").textContent),
    ["✓ Spell check: English (US)", "Spell check: English (UK)", "Spell check: Off"]);
  spell[2].click();
  assert.equal(h.ctx.localStorage.getItem("monallab.writing.spell"), "off");
});

test("Spell check reads only the words: not commands, keys, labels, maths, comments, acronyms", async () => {
  const { h } = await app();
  await go(h, "#/writing/paper");
  const words = (line, ctx) => JSON.parse(h.run(`JSON.stringify(wrSpellTokens(${JSON.stringify(line)}, ${JSON.stringify(ctx || {})}))`));
  let r = words("We tset \\textbf{bold} GCNs on $x^2 + abc$ data~\\cite{kipf2017semi} (see \\ref{fig:plot}). % no checkin here");
  assert.deepEqual(r.toks.map((t) => t.word), ["We", "tset", "bold", "on", "data", "see"]);
  assert.deepEqual([r.toks[1].start, r.toks[1].end], [3, 7], "where it is, for the wavy line");
  r = words("\\begin{equation} loss = \\sum");
  assert.deepEqual(r.toks, [], "inside maths");
  assert.equal(r.ctx.env, true, "and the next line is too");
  r = words("still maths \\end{equation} but tihs isn't", r.ctx);
  assert.deepEqual(r.toks.map((t) => t.word), ["but", "tihs", "isn't"]);
  r = words("\\begin{tabular}{llc} Cell one \\\\ 100\\% sure \\usepackage{amsmath} GPT4o");
  assert.deepEqual(r.toks.map((t) => t.word), ["Cell", "one", "sure"]);
});

test("Outline and Search share the side panel with Files; \\\\refs without a \\\\label are listed and marked", async () => {
  const compile = { ok: true, engine: "latexmk", log: "", cited: [], missing: [], errors: [], labels: ["sec:intro"],
    warnings: [{ file: "main.tex", line: 4, message: "Reference `fig:gone' on page 1 undefined" }],
    refs_missing: [{ key: "fig:gone", file: "main.tex", line: 4 }] };
  const { h, raw } = await app({ compile, extra: { "sections/method.tex": "" } });
  await go(h, "#/writing/paper");
  h.$("#wr-stab-outline").click();
  await h.settle(10);
  assert.equal(h.$("#wr-files").hasAttribute("hidden"), true);
  assert.equal(h.$("#wr-side-tools").hasAttribute("hidden"), true, "the file buttons only with Files");
  assert.deepEqual([...h.$$("#wr-outline .wr-ol")].map((b) => b.textContent), ["Introduction", "Methodmethod.tex", "Datamethod.tex"]);
  let went = null;
  h.lex("wr").editor.go = (l) => { went = l; };
  h.$$("#wr-outline .wr-ol")[0].click();
  await h.settle(5);
  assert.equal(went, 3);
  await h.run("wrCompileNow()");
  await h.settle(10);
  assert.deepEqual([...h.$$(".wr-prob")].map((b) => b.textContent), ["main.tex:4\\ref{fig:gone}: no \\label{fig:gone} anywhere"],
    "said once, where the \\\\ref is");
  h.$("#wr-stab-search").click();
  h.$("#wr-find-q").value = "small";
  await h.run("wrFind()");
  await h.settle(5);
  assert.ok(raw.includes("GET /api/writing/search?m=paper&q=small&case=false&regex=false"));
  assert.equal(h.$("#wr-find-n").textContent, "2 matches in 2 files");
  assert.deepEqual([...h.$$(".wr-find-file")].map((d) => d.textContent), ["main.tex", "sections/method.tex"]);
  assert.equal(h.$(".wr-find-hit mark").textContent, "small");
  h.$("#wr-find-case").click();
  await h.settle(5);
  assert.ok(raw.some((x) => x.includes("q=small&case=true&regex=false")));
});


test("Writing's home: a card per manuscript with its facts and one status line; a filter, a sort, New and Import", async () => {
  const { h } = await app({ list: [{ id: "untitled", title: "Fisrt paper", pdf: true }, { id: "second-paper", title: "Second paper", pdf: false }] });
  await go(h, "#/writing");
  assert.equal(h.$("#wr-home").hasAttribute("hidden"), false);
  assert.equal(h.$("#wr-body").hasAttribute("hidden"), true, "nothing open on the home page");
  assert.equal(h.$("#wr-h").textContent, "Writing");
  assert.equal(h.$("#wr-home-sum").textContent, "2 manuscripts · 2,300 words in all");
  const cards = [...h.$$(".wr-card")];
  assert.deepEqual(cards.map((c) => c.querySelector(".wr-card-t").textContent), ["Fisrt paper", "Second paper"]);
  assert.equal(cards[0].querySelector(".wr-card-link").getAttribute("href"), "#/writing/untitled");
  assert.deepEqual([...cards[0].querySelectorAll(".wr-card-meta")].map((x) => x.textContent).slice(0, 2),
    ["article", "1,200 words · 6 pages · 3 citations"]);
  assert.match(cards[0].querySelector(".wr-card-state").textContent, /^Compiled /);
  assert.equal(cards[1].querySelector(".wr-card-state").textContent, "Not compiled yet");
  assert.match(cards[0].textContent, /“Sent to Christel” · 2 versions/);
  h.$("#wr-home-q").value = "second";
  h.$("#wr-home-q").dispatchEvent(h.makeEvent("input"));
  assert.deepEqual([...h.$$(".wr-card-t")].map((c) => c.textContent), ["Second paper"]);
  h.$("#wr-home-q").value = "";
  h.$("#wr-home-sort").value = "title";
  h.$("#wr-home-sort").dispatchEvent(h.makeEvent("change"));
  assert.deepEqual([...h.$$(".wr-card-t")].map((c) => c.textContent), ["Fisrt paper", "Second paper"]);
  h.$("#wr-home-new").click();
  assert.equal(h.win.location.hash, "#/writing/new");
  await go(h, "#/writing/nope");
  assert.equal(h.win.location.hash, "#/writing", "an address with no manuscript: the list, not another one");
});


test("#242 Import diagrams from run: pick some or all of a run's plots, into a folder; newer ones come in with Update", async () => {
  const { h, raw, sent } = await app({ extra: { "figures/plot.png": "" }, dirs: ["figures"],
    runSources: [{ file: "figures/plot.png", experiment: "gcn-baseline", title: "GCN baseline", path: "plots/plot.png", state: "changed" }] });
  await go(h, "#/writing/paper");
  await h.settle(10);
  const row = [...h.$$("#wr-files .wr-row")].find((r) => r.textContent.startsWith("plot.png"));
  assert.equal(row.querySelector(".wr-f-run").textContent, "newer", "a picture with a newer version in its run");
  row.querySelector(".wr-row-more").click();
  assert.equal(h.$(".nb-menu .nb-menu-label").textContent, "Update from the run");
  h.$(".nb-menu .nb-menu-item").click();
  await h.settle(10);
  assert.ok(sent.includes('POST /api/writing/runs/update {"files":["figures/plot.png"]}'));
  await h.run(`wrOpenRuns("figures")`);
  await h.settle(10);
  assert.equal(h.$("#wr-runs").hasAttribute("open"), true);
  assert.deepEqual([...h.$$(".wr-run-name")].map((n) => n.textContent), ["plots/loss.png", "plots/confusion.pdf"]);
  assert.equal(h.$$(".wr-run-thumb img").length, 1, "a picture of the PNG; the PDF says PDF");
  assert.equal(h.$(".wr-run-kind").textContent, "PDF");
  assert.equal(h.$("#wr-runs-ok").disabled, true, "nothing chosen yet");
  h.$("#wr-runs-all").checked = true;
  h.$("#wr-runs-all").dispatchEvent(h.makeEvent("change"));
  assert.equal(h.$("#wr-runs-count").textContent, "2 of 2 chosen");
  assert.equal(h.$("#wr-runs-ok").textContent, "Import 2 diagrams");
  h.$("#wr-runs-ok").click();
  await h.settle(10);
  assert.ok(raw.includes("POST /api/writing/runs/import?m=paper"));
  assert.ok(sent.some((x) => x.includes('"experiment":"gcn-baseline","paths":["plots/loss.png","plots/confusion.pdf"],"dest":"figures"')));
  assert.equal(h.$("#wr-runs").hasAttribute("open"), false);
  assert.match(h.$("#status").textContent, /^2 diagrams from the run in figures\//);
});
