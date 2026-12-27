/**
 * The design tokens (style.css): colours live only in the token blocks, every
 * theme defines the same tokens, the pairs people read pass WCAG AA contrast in
 * every theme, and the bundled fonts resolve. These guard the redesign's
 * foundation: a raw colour added to a rule, or a theme missing a token, fails
 * here rather than in one theme on one screen.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "frontend");
const css = readFileSync(join(root, "style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const COLOUR = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\boklch\(/;

// Declarations, with the selector of the rule they sit in.
function declarations(text) {
  const out = [];
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = rule.exec(text))) {
    for (const d of m[2].split(";")) {
      const i = d.indexOf(":");
      if (i > 0) out.push({ selector: m[1].trim(), prop: d.slice(0, i).trim(), value: d.slice(i + 1).trim() });
    }
  }
  return out;
}
const decls = declarations(css);

function themeTokens(selector) {
  const out = {};
  for (const d of decls) if (d.selector === selector && d.prop.startsWith("--")) out[d.prop] = d.value;
  return out;
}
const SHARED = themeTokens(":root");
const THEMES = {
  dark: themeTokens(':root, :root[data-theme="dark"]'),
  light: themeTokens(':root[data-theme="light"]'),
  night: themeTokens(':root[data-theme="night"]'),
};

test("raw colours appear only in token definitions", () => {
  const stray = decls.filter((d) => !d.prop.startsWith("--") && COLOUR.test(d.value))
    .map((d) => `${d.selector} { ${d.prop}: ${d.value} }`);
  assert.deepEqual(stray, []);
});

test("labels are in sentence case: no all-caps text", () => {
  const caps = decls.filter((d) => d.prop === "text-transform" && /uppercase/.test(d.value)).map((d) => d.selector);
  assert.deepEqual(caps, []);
});

test("font sizes come from the type scale", () => {
  const raw = decls.filter((d) => (d.prop === "font-size" || d.prop === "font") && /\d(px|rem|em)\b/.test(d.value)
    && !/^var\(--fs-/.test(d.value)).map((d) => `${d.selector} { ${d.prop}: ${d.value} }`);
  assert.deepEqual(raw, []);
  const steps = Object.keys(SHARED).filter((k) => k.startsWith("--fs-"));
  assert.deepEqual(steps, ["--fs-2xs", "--fs-xs", "--fs-s", "--fs-m", "--fs-base", "--fs-read", "--fs-l", "--fs-title", "--fs-xl", "--fs-2xl"]);
});

test("the old --accent is gone: selection and highlighting have their own tokens", () => {
  assert.equal(/var\(--accent/.test(css), false);
  assert.equal(SHARED["--mark"], "#ffd54a");
});

test("every theme defines the same tokens, and every token used is defined", () => {
  const names = (t) => Object.keys(t).sort();
  assert.deepEqual(names(THEMES.light), names(THEMES.dark));
  assert.deepEqual(names(THEMES.night), names(THEMES.dark));
  // The highlight colours are set by app.js from HL_SOLID (--swatch-<name>).
  const appJs = readFileSync(join(root, "app.js"), "utf8");
  const solid = appJs.match(/const HL_SOLID = \{([^}]*)\}/)[1];
  const swatches = [...solid.matchAll(/(\w+):/g)].map((m) => `--swatch-${m[1]}`);
  assert.deepEqual(swatches, ["--swatch-yellow", "--swatch-green", "--swatch-blue", "--swatch-pink", "--swatch-orange"]);
  const defined = new Set([...Object.keys(SHARED), ...Object.keys(THEMES.dark), ...swatches,
    ...decls.filter((d) => d.prop.startsWith("--")).map((d) => d.prop)]);
  const missing = [...css.matchAll(/var\((--[\w-]+)\s*\)/g)].map((m) => m[1]).filter((n) => !defined.has(n));
  assert.deepEqual([...new Set(missing)], []);
});

// WCAG relative luminance and contrast ratio for #rrggbb.
function lum(hex) {
  const n = hex.replace("#", "");
  const full = n.length === 3 ? [...n].map((c) => c + c).join("") : n;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

test("text people read passes AA (4.5:1) in every theme", () => {
  const PAIRS = [
    ["--text", "--bg"], ["--text", "--panel"], ["--text", "--panel-2"],
    ["--muted", "--panel"], ["--muted", "--bg"],
    ["--sel-text", "--panel"], ["--sel-text", "--bg"], ["--on-sel", "--sel"], ["--text", "--sel-dim"],
    ["--link", "--panel"], ["--notice", "--panel"], ["--danger-text", "--panel"], ["--warn", "--panel"],
  ];
  const fails = [];
  for (const [name, t] of Object.entries(THEMES)) {
    const get = (k) => t[k] || SHARED[k];
    for (const [fg, bg] of PAIRS) {
      const r = ratio(get(fg), get(bg));
      if (r < 4.5) fails.push(`${name}: ${fg} on ${bg} is ${r.toFixed(2)}`);
    }
  }
  assert.deepEqual(fails, []);
  assert.ok(ratio(SHARED["--on-mark"], SHARED["--mark"]) >= 4.5);
});

test("the bundled fonts resolve, and both pages load them", () => {
  for (const name of ["ibm-plex-sans", "stix-two-text"]) {
    const dir = join(root, "vendor", name);
    const face = readFileSync(join(dir, `${name}.css`), "utf8");
    const urls = [...face.matchAll(/url\(\.\/([^)]+)\)/g)].map((m) => m[1]);
    assert.ok(urls.length >= 2, name);
    for (const u of urls) assert.ok(existsSync(join(dir, u)), `${name}/${u}`);
    assert.ok(existsSync(join(dir, "LICENSE.txt")), `${name} licence`);
  }
  // The OFL travels with the font's own copyright line and Reserved Font Name,
  // not another font's: the first line of each licence names its owner.
  const owner = { "ibm-plex-sans": /IBM Corp\..*Reserved Font Name "Plex"/, "stix-two-text": /STIX Fonts Project/ };
  for (const [name, re] of Object.entries(owner)) {
    const first = readFileSync(join(root, "vendor", name, "LICENSE.txt"), "utf8").split("\n")[0];
    assert.match(first, re, `${name} licence names its owner`);
  }
  const index = readFileSync(join(root, "index.html"), "utf8");
  assert.ok(index.includes('href="vendor/ibm-plex-sans/ibm-plex-sans.css"'));
  assert.ok(index.includes('href="vendor/stix-two-text/stix-two-text.css"'));
  const vision = readFileSync(join(root, "vision", "index.html"), "utf8");
  assert.ok(vision.includes('href="../vendor/ibm-plex-sans/ibm-plex-sans.css"'));
  assert.equal(/vendor\/(inter|literata|instrument-sans|source-sans-3)\//.test(index + vision), false);
});
