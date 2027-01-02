/**
 * The reader's Notes tab: your own note on the paper (kept as a note in Notes,
 * "reading-<paper>"), the other notes that cite it, and a highlight's To note.
 * Also the tab opened last, the panel's width and two notes of one title.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { load } from "./harness.mjs";

const PAPER = { paper_id: "dwivedi2020", title: "Benchmarking Graph Neural Networks", authors: ["Vijay Prakash Dwivedi"],
  year: 2020, has_pdf: true, n_highlights: 1,
  highlights: [{ id: "h_0001", page: 3, text: "a collection of 12 graph\ndatasets", tags: [], created_at: "2026-12-20" }] };

// A small notes server: the list (with the keys each note cites), one note, create, save.
function server(h, notes) {
  const sent = [];
  let clock = 0;
  const bump = (n) => { n.version = String(++clock); };
  for (const n of Object.values(notes)) if (!n.version) bump(n);
  h.ctx.fetch = (url, opts = {}) => {
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    sent.push({ url, method, body });
    const ok = (json) => Promise.resolve({ ok: true, status: 200, statusText: "OK", json: () => Promise.resolve(json) });
    const m = url.match(/^\/api\/notes\/([^?]+)$/);
    if (url === "/api/notes" && method === "GET") {
      return ok({ notes: Object.values(notes).map((n) => ({ name: n.name, kind: "md", title: n.title, version: n.version,
        updated_at: "2027-01-02T10:00:00Z", keys: [...n.text.matchAll(/@([a-z0-9]+)/g)].map((x) => x[1]) })) });
    }
    if (url === "/api/notes" && method === "POST") {
      notes[body.name] = { name: body.name, title: body.title, text: `# ${body.title}\n\n` };
      bump(notes[body.name]);
      return ok({ name: body.name, title: body.title, version: notes[body.name].version });
    }
    if (m && method === "PUT") {
      const n = notes[m[1]];
      if (body.base && body.base !== n.version) {
        return Promise.resolve({ ok: false, status: 409, statusText: "Conflict", json: () => Promise.resolve({ detail: "changed elsewhere" }) });
      }
      n.text = body.text;
      bump(n);
      return ok({ name: m[1], version: n.version });
    }
    if (m) return ok({ ...notes[decodeURIComponent(m[1])], kind: "md", updated_at: "2027-01-02T10:00:00Z" });
    return ok([]);
  };
  return sent;
}

async function reader(notes) {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  const lib = h.lex("lib");
  lib.papers = [{ ...PAPER }];
  lib.byId = new Map(lib.papers.map((p) => [p.paper_id, p]));
  const sent = server(h, notes);
  const state = h.lex("state");
  state.paperId = PAPER.paper_id;
  state.paper = JSON.parse(JSON.stringify(PAPER));
  h.lex("renderHighlights")();
  await h.lex("rnLoad")();
  return { h, sent, notes };
}

test("Notes opens first: your note on the paper, made on the first word and saved as a note that cites it", async () => {
  const { h, sent, notes } = await reader({
    "related-work": { name: "related-work", title: "Related work", text: "# Related work\n\nBenchmarks [@dwivedi2020].\n" },
    "other": { name: "other", title: "Other", text: "# Other\n\nNothing [@fan2019].\n" },
  });
  assert.equal(h.$("#tab-notes").getAttribute("aria-selected"), "true");
  assert.equal(h.$("#tabpanel-notes").hidden, false);
  assert.equal(h.$("#rn-text").value, "");
  assert.equal(h.$("#rn-open").hidden, true, "nothing to open yet");
  // The notes that cite it, and only those.
  assert.deepEqual([...h.$$("#rn-others a .nav-sub-label")].map((x) => x.textContent), ["Related work"]);
  assert.equal(h.$("#rn-others h3").textContent, "Another note cites it");
  assert.equal(h.$("#rn-count").textContent, "1");

  h.$("#rn-text").value = "Twelve datasets, not eleven.";
  h.$("#rn-text").dispatchEvent(h.makeEvent("input"));
  assert.equal(h.$("#rn-state").textContent, "Editing…");
  await h.lex("rnSaveNow")();
  const made = sent.find((x) => x.method === "POST");
  assert.deepEqual(made.body, { title: "Notes on Benchmarking Graph Neural Networks", name: "reading-dwivedi2020" });
  assert.equal(notes["reading-dwivedi2020"].text,
    "# Notes on Benchmarking Graph Neural Networks\n\n*On [@dwivedi2020].*\n\nTwelve datasets, not eleven.");
  assert.equal(h.$("#rn-state").textContent, "Saved");
  assert.equal(h.ctx.localStorage.getItem("monal-nb-last:"), "reading-dwivedi2020", "#74: the note in use, where plots sent to Notes go");
  assert.equal(h.$("#rn-open").hidden, false);
  assert.equal(h.$("#rn-open").getAttribute("href"), "#/notes/reading-dwivedi2020");
  assert.equal(h.$("#rn-count").textContent, "2");

  // Opened again, the heading and the citation stay out of the box.
  sent.length = 0;
  await h.lex("rnLoad")();
  assert.equal(h.$("#rn-text").value, "Twelve datasets, not eleven.");
  h.$("#rn-text").value += " Check the splits.";
  h.$("#rn-text").dispatchEvent(h.makeEvent("input"));
  await h.lex("rnSaveNow")();
  assert.equal(sent.filter((x) => x.method === "POST").length, 0, "made once");
  assert.match(notes["reading-dwivedi2020"].text, /^# Notes on .*\n\n\*On \[@dwivedi2020\]\.\*\n\nTwelve datasets, not eleven\. Check the splits\.$/);
});

test("a note you wrote yourself under that name keeps all its text in the box", async () => {
  const { h } = await reader({
    "reading-dwivedi2020": { name: "reading-dwivedi2020", title: "Mine", text: "# Mine\n\nAll of it.\n" },
  });
  assert.equal(h.$("#rn-text").value, "# Mine\n\nAll of it.\n");
});

test("a highlight's To note quotes it at the end of your note, with its page; the card's words say what they do", async () => {
  const { h, notes } = await reader({});
  const card = h.$('#highlights .hl[data-hid="h_0001"]');
  const words = [...card.querySelectorAll(".hmeta button")].map((b) => b.textContent);
  assert.deepEqual(words.slice(0, 3), ["Add note", "+ claim", "To note"]);
  h.run('selectTab("#tab-hl")');
  h.$("#rn-text").value = "First thought.";
  card.querySelector(".hl-tonote-btn").click();
  assert.equal(h.$("#tab-notes").getAttribute("aria-selected"), "true");
  assert.equal(h.$("#rn-text").value, "First thought.\n\n> a collection of 12 graph datasets [@dwivedi2020, p. 3]\n\n");
  await h.lex("rnSaveNow")();
  assert.match(notes["reading-dwivedi2020"].text, /> a collection of 12 graph datasets \[@dwivedi2020, p\. 3\]/);
});

test("the tab you choose opens next time; the panel's width follows its edge and is kept", async () => {
  const { h } = await reader({});
  h.$("#tab-hl").click();
  assert.equal(h.ctx.localStorage.getItem("monal-reader-tab"), "#tab-hl");
  assert.equal(h.lex("rememberedReaderTab")(), "#tab-hl");
  h.ctx.localStorage.setItem("monal-reader-tab", "#tab-nonsense");
  assert.equal(h.lex("rememberedReaderTab")(), "#tab-notes");

  h.lex("setReaderPanelWidth")(480);
  assert.equal(h.document.documentElement.style.getPropertyValue("--rd-panel-w"), "480px");
  assert.equal(h.ctx.localStorage.getItem("monal-reader-panel-w"), "480");
  h.lex("setReaderPanelWidth")(5000);
  assert.equal(h.$("#panel-resize").getAttribute("aria-valuenow"), "720", "no wider than 720");
  h.$("#panel-resize").dispatchEvent(h.makeEvent("dblclick"));
  assert.equal(h.$("#panel-resize").getAttribute("aria-valuenow"), "360", "double-click: the usual width");
  assert.equal(h.document.documentElement.style.getPropertyValue("--rd-panel-w"), "");
});

test("two notes of one title in the menu show when each was edited", async () => {
  const h = load();
  await h.settle(5);
  const nb = h.lex("nb");
  nb.notes = [
    { name: "first-draft", kind: "md", title: "First draft", updated_at: "2026-12-01T10:00:00Z" },
    { name: "first-draft-2", kind: "md", title: "First draft", updated_at: "2026-12-20T10:00:00Z" },
    { name: "plan", kind: "md", title: "Plan", updated_at: "2026-12-20T10:00:00Z" },
  ];
  h.lex("renderNoteList")();
  const when = [...h.$$("#nav-notes-list .nav-note")].map((a) => (a.querySelector(".nav-sub-when") || {}).textContent || "");
  assert.equal(when[0] !== "" && when[1] !== "" && when[0] !== when[1], true);
  assert.equal(when[2], "");
});

// ---- the same note in the reader and in Notes ------------------------------------

const edit = (h, text) => {
  h.$("#rn-text").value = text;
  h.$("#rn-text").dispatchEvent(h.makeEvent("input"));
};
const saved = (notes, name, text, bump = true) => {
  notes[name].text = text;
  if (bump) notes[name].version = String(Number(notes[name].version) + 100);
};

test("written in Notes while the paper stayed open: the reader's box takes that version", async () => {
  const { h, notes } = await reader({});
  edit(h, "From the reader.");
  await h.lex("rnSaveNow")();
  saved(notes, "reading-dwivedi2020", "# Notes on Benchmarking Graph Neural Networks\n\n*On [@dwivedi2020].*\n\nEdited in Notes.");
  await h.lex("rnRefresh")();
  assert.equal(h.$("#rn-text").value, "Edited in Notes.");
  assert.equal(h.$("#rn-state").textContent, "Updated from Notes");
  // Then typed here: saved over the version it now has, not refused.
  edit(h, "Edited in Notes. And here.");
  await h.lex("rnSaveNow")();
  assert.match(notes["reading-dwivedi2020"].text, /Edited in Notes\. And here\.$/);
});

test("a save from the reader over a newer version is refused; that version shows, and Use mine puts yours back", async () => {
  const { h, notes } = await reader({});
  edit(h, "First.");
  await h.lex("rnSaveNow")();
  saved(notes, "reading-dwivedi2020", "# Notes on Benchmarking Graph Neural Networks\n\n*On [@dwivedi2020].*\n\nFrom Notes.");
  edit(h, "First. Mine.");
  await h.lex("rnSaveNow")();
  assert.match(notes["reading-dwivedi2020"].text, /From Notes\.$/, "nothing overwritten");
  assert.equal(h.$("#rn-text").value, "From Notes.");
  assert.match(h.$("#rn-state").textContent, /^Changed in Notes meanwhile/);
  h.$("#rn-state button").click();
  assert.equal(h.$("#rn-text").value, "First. Mine.");
  await h.lex("rnSaveNow")();
  assert.match(notes["reading-dwivedi2020"].text, /First\. Mine\.$/, "your choice, saved over it");
});

test("Notes shows what the reader wrote in the note it has open", async () => {
  const { h, notes } = await reader({
    "reading-dwivedi2020": { name: "reading-dwivedi2020", title: "Notes on Benchmarking Graph Neural Networks",
      text: "# Notes on Benchmarking Graph Neural Networks\n\n*On [@dwivedi2020].*\n\nOld." },
  });
  const nb = h.lex("nb");
  Object.assign(nb, { name: "reading-dwivedi2020", kind: "md", text: notes["reading-dwivedi2020"].text,
    version: notes["reading-dwivedi2020"].version });
  h.$("#nb-text").value = nb.text;
  // Written from the reader's box: the open note follows at once.
  edit(h, "New from the reader.");
  await h.lex("rnSaveNow")();
  assert.match(h.$("#nb-text").value, /New from the reader\.$/);
  assert.equal(nb.version, notes["reading-dwivedi2020"].version);
  // Written from elsewhere (another window): taken when Notes is shown again.
  saved(notes, "reading-dwivedi2020", "# Notes on Benchmarking Graph Neural Networks\n\n*On [@dwivedi2020].*\n\nOther window.");
  assert.equal(await h.lex("nbTakeSaved")("reading-dwivedi2020"), true);
  assert.match(h.$("#nb-text").value, /Other window\.$/);
  // A save from Notes over a newer version is refused too, and offers yours back.
  saved(notes, "reading-dwivedi2020", "# Notes on Benchmarking Graph Neural Networks\n\n*On [@dwivedi2020].*\n\nNewest.");
  nb.text = nb.text + " Typed in Notes.";
  await h.lex("nbSaveNow")();
  assert.match(notes["reading-dwivedi2020"].text, /Newest\.$/);
  assert.match(h.$("#nb-text").value, /Newest\.$/);
});
