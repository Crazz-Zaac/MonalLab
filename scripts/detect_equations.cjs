#!/usr/bin/env node
/**
 * Run the reader's equation detection (frontend/mathdetect.js) on PDFs, with
 * the PDF.js the frontend vendors, and print what it finds as JSON.
 *
 *     node scripts/detect_equations.cjs paper.pdf [more.pdf ...] [--max-pages N]
 *
 * Prints one JSON object: { "<pdf path>": { pages, eqs: [...] }, ... }, each
 * equation as mathdetect.detect() returns it plus its page number and the
 * page's size in points. Used by scripts/eval_equations.py; it measures the
 * same code the browser runs, not a copy.
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const pdfjsLib = require(path.join(root, "frontend/vendor/pdfjs/pdf.min.js"));
pdfjsLib.GlobalWorkerOptions.workerSrc = path.join(root, "frontend/vendor/pdfjs/pdf.worker.min.js");
const MathDetect = require(path.join(root, "frontend/mathdetect.js"));

async function detectFile(file, maxPages) {
  const data = new Uint8Array(fs.readFileSync(file));
  // isEvalSupported: false, as for any untrusted PDF; verbosity 0 silences
  // font warnings that don't affect text extraction.
  const doc = await pdfjsLib.getDocument({ data, isEvalSupported: false, verbosity: 0 }).promise;
  const out = { pages: doc.numPages, eqs: [] };
  try {
    for (let n = 1; n <= Math.min(doc.numPages, maxPages); n++) {
      const page = await doc.getPage(n);
      await page.getOperatorList(); // resolves the page's fonts, as app.js does
      const viewport = page.getViewport({ scale: 1 });
      const fontOf = (name) => {
        try { return page.commonObjs.get(name).name || ""; } catch (e) { return ""; }
      };
      const items = MathDetect.fromPdfjs(await page.getTextContent(), viewport, fontOf);
      for (const eq of MathDetect.detect(items)) {
        out.eqs.push({ page: n, ...eq, width: viewport.width, height: viewport.height });
      }
    }
  } finally {
    await doc.destroy();
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  let maxPages = 40;
  const files = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--max-pages") maxPages = Number(args[++i]);
    else files.push(args[i]);
  }
  if (!files.length) {
    console.error("usage: node scripts/detect_equations.cjs paper.pdf [...] [--max-pages N]");
    process.exit(2);
  }
  const result = {};
  for (const f of files) result[f] = await detectFile(f, maxPages);
  process.stdout.write(JSON.stringify(result));
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : String(e));
  process.exit(1);
});
