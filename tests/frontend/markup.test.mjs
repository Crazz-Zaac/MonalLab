/**
 * Static checks across frontend/, which catch the mistakes that are easy to
 * make while adding a panel: an element the code reaches for that the markup
 * does not have, or a class the markup uses that has no style.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (name) => readFileSync(root + "frontend/" + name, "utf8");

test("every element app.js reaches for exists in index.html", () => {
  const js = read("app.js");
  const ids = new Set([...read("index.html").matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  const used = new Set([
    ...[...js.matchAll(/\$\("#([A-Za-z0-9_-]+)"\)/g)].map((m) => m[1]),
    ...[...js.matchAll(/querySelectorAll?\("#([A-Za-z0-9_-]+)/g)].map((m) => m[1]),
  ]);

  assert.deepEqual([...used].filter((id) => !ids.has(id)), []);
});

test("every panel tab has a panel, and both are in PANEL_TABS", () => {
  const html = read("index.html");
  const js = read("app.js");
  // The reader's panel tabs; Papers' Library / Suggested tabs are checked below.
  const tabs = [...html.matchAll(/role="tab" id="([^"]+)" aria-controls="([^"]+)"/g)]
    .filter(([, tab]) => !tab.startsWith("ptab-"));

  assert.ok(tabs.length >= 5, `expected the reader's tabs, found ${tabs.length}`);
  for (const [, tab, panel] of tabs) {
    assert.ok(html.includes(`id="${panel}"`), `${tab} points at a missing panel`);
    assert.ok(js.includes(`["#${tab}", "#${panel}"]`),
      `${tab} is not listed in PANEL_TABS, so the arrow keys would skip it`);
  }
});

test("classes created by app.js are styled", () => {
  const js = read("app.js");
  const css = read("style.css");
  const classes = new Set();
  for (const m of js.matchAll(/el\("[a-z]+",\s*"([^"]+)"/g)) {
    for (const c of m[1].split(/\s+/)) classes.add(c);
  }
  const unstyled = [...classes].filter((c) => !css.includes("." + c));

  // bp-title predates this check; it is listed so the test stays meaningful
  // rather than being loosened.
  assert.deepEqual(unstyled, ["bp-title"]);
});

test("Papers' Library and Suggested tabs each control a panel, and the code knows both", () => {
  const html = read("index.html");
  const js = read("app.js");
  const tabs = [...html.matchAll(/role="tab" id="(ptab-[^"]+)" aria-controls="([^"]+)"[^>]*data-tab="([^"]+)"/gs)];
  assert.deepEqual(tabs.map((t) => t[3]), ["library", "suggested"]);
  for (const [, tab, panel, name] of tabs) {
    assert.ok(html.includes(`id="${panel}" aria-labelledby="${tab}"`), `${tab} points at a missing panel`);
    assert.ok(html.includes(`class="ptab-acts" data-tab="${name}"`), `${name} has no toolbar of its own`);
  }
  assert.ok(js.includes('const PAPER_TABS = ["library", "suggested"];'));
});
