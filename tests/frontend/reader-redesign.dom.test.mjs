/**
 * The reader redesign (patch 2), through the real index.html: no top bar (its
 * theme and Reindex buttons sit at the foot of the menu, messages arrive as a
 * toast), highlight cards as margin notes led by their page, and the notes on
 * the page being read marked as such.
 *
 * Assertions compare strings, numbers and booleans only, never elements.
 */
import { strict as assert } from "node:assert";
import { test, mock } from "node:test";
import { load } from "./harness.mjs";

const HLS = [
  { id: "h1", page: 2, color: "yellow", text: "hyperbolic space embeds trees with low distortion", tags: ["result"], note: "for the intro" },
  { id: "h2", page: 5, color: "green", text: "the output of a hyperbolic GNN", tags: [] },
  { id: "h3", color: "blue", text: "no page known", tags: [] },
];

async function reader() {
  const h = load();
  await h.settle(5);
  h.ctx.location = h.win.location;
  h.run(`state.paperId = "liu2019"; state.paper = { paper_id: "liu2019", highlights: ${JSON.stringify(HLS)}, claims: [] };
    state.pages = [1, 2, 3, 4, 5, 6].map(() => ({ div: document.createElement("div") }));`);
  h.run("renderHighlights()");
  return h;
}
const cards = (h) => [...h.$$("#highlights .hl")];
const clean = (t) => t.replace(/\s+/g, " ").trim();

test("there is no top bar; Settings ends the menu, after a rule, with Trash and the theme inside it", async () => {
  const h = load();
  await h.settle(5);
  assert.equal(h.$(".topbar"), null);
  assert.equal(h.$(".strip-foot"), null, "no foot to scroll past");
  assert.ok(h.$(".navmenu .nav-end #nav-settings-link"), "Settings is the menu's last link");
  assert.ok(h.$("#view-settings #nav-trash-link"), "the trash opens from Settings");
  assert.ok(h.$("#view-settings #st-theme"), "the theme is picked in Settings");
  assert.equal(h.$("#theme"), null);
  assert.ok(h.$(".nav-top #nav-toggle"), "Collapse sits beside the mark");
  h.run('setTheme("night")');
  assert.equal(h.document.documentElement.getAttribute("data-theme"), "night");
  h.ctx.location = h.win.location;
  h.ctx.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ entries: [], days: 30 }) });
  h.win.location.hash = "#/trash";
  await h.run("route()");
  await h.settle(5);
  assert.equal(h.$("#nav-settings-link").getAttribute("aria-current"), "true", "the trash is inside Settings");
});

test("messages are a toast: an error is marked, the next message clears the mark", async () => {
  const h = load();
  await h.settle(5);
  const s = h.$("#status");
  assert.equal(s.getAttribute("role"), "status");
  assert.ok(s.className.includes("toast"));
  h.run('setStatus("could not save cell: offline", "error")');
  assert.equal(s.textContent, "could not save cell: offline");
  assert.equal(s.getAttribute("data-kind"), "error");
  h.run('setStatus("Saved.")');
  assert.equal(s.getAttribute("data-kind"), null);
  h.run('setStatus("")');
  assert.equal(s.textContent, "");
});

test("each highlight is a margin note led by its page, in the highlight's colour", async () => {
  const h = await reader();
  assert.deepEqual(cards(h).map((c) => c.querySelector(".hl-page").textContent), ["p. 2", "p. 5", "p. ?"]);
  assert.equal(cards(h)[0].firstChild.className, "hl-page");
  assert.ok(cards(h)[0].style.getPropertyValue("--hl-c"), "the colour is a token on the card");
  assert.equal(clean(cards(h)[0].querySelector(".htext").textContent), "hyperbolic space embeds trees with low distortion");
  assert.equal(cards(h)[0].querySelector(".hnote").textContent, "for the intro");
  // The page is no longer repeated in the button row.
  assert.equal(/p\.\s?2/.test(cards(h)[0].querySelector(".hmeta").textContent), false);
});

test("the notes on the page being read are marked, and the mark follows the page", async () => {
  const h = await reader();
  const here = () => cards(h).filter((c) => c.hasAttribute("data-here")).map((c) => c.dataset.hid);
  h.run("setCurrentPage(2)");
  assert.deepEqual(here(), ["h1"]);
  h.run("setCurrentPage(5)");
  assert.deepEqual(here(), ["h2"]);
  h.run("setCurrentPage(3)");
  assert.deepEqual(here(), []);
});

test("a message clears itself; one offering Undo, like an error, stays up longer", async () => {
  const h = load();
  await h.settle(5);
  const s = h.$("#status");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    h.run('setStatus("Saved.")');
    mock.timers.tick(6900);
    assert.equal(s.textContent, "Saved.");
    mock.timers.tick(200);
    assert.equal(s.textContent, "", "gone after about 7 s");

    h.run('setStatus("Moved to trash."); const b = document.createElement("button"); b.textContent = "Undo"; $("#status").append(" ", b);');
    // In steps: a timer set while one tick runs waits for the next tick.
    for (let t = 0; t < 14900; t += 100) mock.timers.tick(100);
    assert.equal(s.querySelector("button")?.textContent, "Undo", "still there to be clicked");
    mock.timers.tick(200);
    assert.equal(s.textContent, "", "gone after about 15 s");

    h.run('setStatus("could not save: offline", "error")');
    mock.timers.tick(14900);
    assert.equal(s.getAttribute("data-kind"), "error");
    mock.timers.tick(200);
    assert.equal(s.textContent, "");
    assert.equal(s.getAttribute("data-kind"), null);
  } finally {
    mock.timers.reset();
  }
});

test("with the drawing tools open, the message sits above their pill, not over it", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../../frontend/style.css", import.meta.url), "utf8");
  // CSS draws it from the page's own state: the reader shown and #ink-bar open.
  assert.match(css, /:root:has\(#view-reader:not\(\[hidden\]\) #ink-bar:not\(\[hidden\]\)\) \.toast \{ inset-block-end: var\(--toast-clear, 86px\); \}/);
});

test("the clearance follows the pill's real height (taller with a sideways scrollbar)", async () => {
  const h = load();
  await h.settle(5);
  const bar = h.$("#ink-bar");
  const ro = h.calls.resizeObservers.find((o) => o.elements.includes(bar));
  assert.ok(ro, "the pill is watched");
  const clear = () => h.document.documentElement.style.getPropertyValue("--toast-clear");
  bar.offsetHeight = 0; // hidden: nothing to measure, the CSS fallback stands
  ro.cb([{ target: bar }]);
  assert.equal(clear(), "");
  bar.offsetHeight = 54;
  ro.cb([{ target: bar }]);
  assert.equal(clear(), "86px", "20 px off the foot, a 12 px gap");
  bar.offsetHeight = 69; // a narrow page: the pill scrolls sideways
  ro.cb([{ target: bar }]);
  assert.equal(clear(), "101px");
});

// With the colour and width menu open above the pill, a message clears the
// menu too ("Pen mark erased" sat on the colours), and drops back when it closes.
test("the clearance includes the colour menu while it is open", async () => {
  const h = load();
  await h.settle(5);
  const bar = h.$("#ink-bar"), menu = h.$("#ink-menu");
  const ro = h.calls.resizeObservers.find((o) => o.elements.includes(bar));
  assert.ok(ro.elements.includes(menu), "the menu is watched too");
  const clear = () => h.document.documentElement.style.getPropertyValue("--toast-clear");
  bar.offsetHeight = 54;
  menu.offsetHeight = 180;
  menu.hidden = true;
  ro.cb([{ target: menu }]);
  assert.equal(clear(), "86px", "menu closed: just above the pill");
  menu.hidden = false;
  ro.cb([{ target: menu }]);
  assert.equal(clear(), `${54 + 32 + 180 + 12}px`, "menu open: above the menu, 12 px over the pill");
  menu.hidden = true;
  ro.cb([{ target: menu }]);
  assert.equal(clear(), "86px", "and back when it closes");
});
