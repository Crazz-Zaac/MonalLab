/**
 * Citation styles (#156): Copy citation, Copy bibliography and a citation
 * card's Copy citation format in the style chosen in Settings (APA by
 * default), through the server. Without it, Copy citation keeps the simple
 * form it had.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
const fail = (status, detail) => Promise.resolve({ ok: false, status, statusText: "Err", json: () => Promise.resolve({ detail }) });

const PAPERS = [
  { paper_id: "weber2019", title: "Essential guidelines", authors: ["Lukas M. Weber"], year: 2019,
    venue: "Genome Biology", has_pdf: true, n_highlights: 0, status: "" },
  { paper_id: "abbe2017", title: "Community detection", authors: ["Emmanuel Abbe"], year: 2017,
    venue: "JMLR", has_pdf: false, n_highlights: 0, status: "" },
];
const STYLES = { default: "apa", folder: "/home/rabin/research/styles", styles: [
  { id: "apa", title: "APA Style 7th edition", bundled: true },
  { id: "ieee", title: "IEEE Reference Guide version 11.29.2023", bundled: true },
  { id: "project:my-journal", title: "My Journal", bundled: false },
] };

async function app({ cite = null } = {}) {
  const h = load();
  await h.settle(5);
  const lib = h.lex("lib");
  lib.papers = PAPERS.map((p) => ({ ...p }));
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  const posted = [];
  h.ctx.fetch = (url, opts = {}) => {
    if (url === "/api/cite-styles") return ok(STYLES);
    if (url === "/api/cite") {
      const body = JSON.parse(opts.body);
      posted.push(body);
      if (cite) return cite(body);
      const one = (t) => ({ text: t, html: `<i>${t}</i>` });
      const entries = (body.paper_ids || []).map((id) => one(`${body.style}: ${id}`))
        .concat((body.works || []).map((w) => one(`${body.style}: ${w.title}`)));
      return ok({ style: body.style, entries, text: entries.map((e) => e.text).join("\n"),
        html: entries.map((e) => `<p>${e.html}</p>`).join("") });
    }
    return ok([]);
  };
  return { h, posted };
}

test("Copy citation formats the paper in the chosen style, APA by default", async () => {
  const { h, posted } = await app();
  await h.lex("copyPaperCitation")(PAPERS[0]);
  await h.settle(5);
  assert.deepEqual(posted, [{ paper_ids: ["weber2019"], style: "apa" }]);
  assert.deepEqual(h.calls.clipboard, ["apa: weber2019"]);
  assert.equal(h.$("#status").textContent, "Citation copied in APA style (change the style in Settings)");
  h.lex("setCiteStyle")("ieee");
  await h.lex("copyPaperCitation")(PAPERS[0]);
  await h.settle(5);
  assert.equal(posted.at(-1).style, "ieee");
  assert.equal(h.$("#status").textContent, "Citation copied in IEEE style (change the style in Settings)");
});

test("without the server's formatting, Copy citation keeps its simple form", async () => {
  const { h } = await app({ cite: () => fail(503, "citation styles need citeproc-py") });
  await h.lex("copyPaperCitation")(PAPERS[0]);
  await h.settle(5);
  assert.deepEqual(h.calls.clipboard, ["Lukas M. Weber (2019). Essential guidelines. Genome Biology."]);
});

test("a project style that was removed falls back to APA, once", async () => {
  const { h, posted } = await app({ cite: (b) => (b.style === "apa"
    ? ok({ style: "apa", entries: [{ text: "apa", html: "apa" }], text: "apa", html: "<p>apa</p>" })
    : fail(404, "no citation style 'project:gone'")) });
  h.lex("setCiteStyle")("project:gone");
  await h.lex("copyPaperCitation")(PAPERS[0]);
  await h.settle(5);
  assert.deepEqual(posted.map((b) => b.style), ["project:gone", "apa"]);
  assert.equal(h.run("citeStyle()"), "apa");
});

test("Copy bibliography formats the papers shown, as a reference list", async () => {
  const { h, posted } = await app();
  h.run("papersView.rows = lib.papers.slice()");
  h.$("#papers-copybib").click();
  await h.settle(5);
  assert.deepEqual(posted, [{ paper_ids: ["weber2019", "abbe2017"], bibliography: true, style: "apa" }]);
  assert.deepEqual(h.calls.clipboard, ["apa: weber2019\napa: abbe2017"]);
  assert.match(h.$("#status").textContent, /^Bibliography of 2 papers copied in APA style/);
});

test("a citation card's Copy citation formats the work it found", async () => {
  const { h, posted } = await app();
  const box = h.document.createElement("div");
  h.lex("citeActions")(box, { found: true, title: "Matrix Profile I", authors: ["Chin-Chia Michael Yeh"], year: 2016,
    venue: "ICDM", doi: "10.1109/ICDM.2016.0179", in_library: true }, { key: "yeh2016", raw: "Yeh CM (2016) …" });
  [...box.querySelectorAll("button")].find((b) => b.textContent === "Copy citation").click();
  await h.settle(5);
  assert.deepEqual(posted, [{ works: [{ title: "Matrix Profile I", authors: ["Chin-Chia Michael Yeh"], year: 2016,
    venue: "ICDM", doi: "10.1109/ICDM.2016.0179" }], style: "apa" }]);
  assert.deepEqual(h.calls.clipboard, ["apa: Matrix Profile I"]);
});

test("Settings lists the styles, your own marked, and remembers the choice", async () => {
  const { h, posted } = await app();
  await h.lex("renderCiteSettings")();
  await h.settle(5);
  const opts = h.$$("#st-style option").map((o) => `${o.value}=${o.textContent}`);
  assert.deepEqual(opts, ["apa=APA Style 7th edition", "ieee=IEEE Reference Guide version 11.29.2023",
    "project:my-journal=My Journal (your style)"]);
  assert.equal(h.$("#st-cite .st-path").textContent, "/home/rabin/research/styles");
  assert.equal(posted[0].cached_only, true, "the preview never asks OpenAlex");
  const pick = h.$("#st-style");
  pick.value = "ieee";
  pick.dispatchEvent({ type: "change" });
  await h.settle(5);
  assert.equal(posted.at(-1).style, "ieee", "the example shows it at once");
  assert.equal(h.run("citeStyle()"), "apa", "kept only with the page's Save");
  h.$("#st-save").click();
  await h.settle(5);
  assert.equal(h.run("citeStyle()"), "ieee");
  assert.equal(h.$("#status").textContent, "Settings saved.");
});
