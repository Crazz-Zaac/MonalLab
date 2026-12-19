"use strict";
// Finding equations on a PDF page from PDF.js font information (#64).
//
// No model: TeX and its descendants typeset maths in dedicated fonts (CMMI,
// CMSY, CMEX, the AMS MSAM/MSBM, Latin Modern Math, STIX/XITS Math, Cambria
// Math, ...), and PDF.js reports the font of every text item. A displayed
// equation is a group of nearby baselines (a fraction's numerator and
// denominator sit on their own) whose characters are mostly maths, often with
// its number "(n)" at the right margin.
//
// Pure functions over plain data, no DOM: app.js feeds them PDF.js text
// items, and the tests feed them items recorded from real papers.
//
// An item is { str, x, y, w, h, font }: x/y is the baseline start in page
// fractions (y grows downward), w its width and h its font size, also as
// fractions of the page height, and font the embedded font's name.

const MathDetect = (() => {
  // Fonts used only for mathematics.
  const MATH_FONT = new RegExp(
    "CMMI|CMSY|CMEX|CMBSY|CMMIB|MSAM|MSBM|EUFM|EUSM|EUEX|RSFS|BBOLD|DSROM|"
    + "LMMathItalic|LMMathSymbols|LMMathExtension|LatinModernMath|"
    + "STIXMath|STIXTwoMath|STIX-?Two-?Math|XITSMath|CambriaMath|Cambria\\s?Math|"
    + "TeXGyre\\w*Math|NewCMMath|NewCM\\w*Math|LibertinusMath|FiraMath|AsanaMath|"
    + "MathJax|txmi|txsy|txex|pxmi|pxsy|pxex|rtxmi|rtxsy|ntxmi|ntxsy|zxmi|"
    + "MTMI|MTSY|MTEX|Symbol(?:MT)?$|EulerMath|Euler",
    "i");
  // Computer Modern / Latin Modern roman: maths when the body text is set in
  // something else (Times, say), body text when it is not.
  const CM_ROMAN = /^(?:[A-Z]{6}\+)?(?:CMR|CMBX|CMTI|SFRM|LMRoman)\d*/i;
  const NUMBER = /^\(\s*([A-Z]?\d+(?:\.\d+)*[a-z]?)\s*\)$/;

  const fontName = (name) => String(name || "").replace(/^[A-Z]{6}\+/, "");

  function bodyFont(items) {
    const count = new Map();
    for (const it of items) {
      const n = it.str.replace(/\s+/g, "").length;
      if (n) count.set(it.font, (count.get(it.font) || 0) + n);
    }
    let best = "", most = -1;
    for (const [f, n] of count) if (n > most) { best = f; most = n; }
    return best;
  }

  function isMathItem(it, body) {
    const f = fontName(it.font);
    if (MATH_FONT.test(f)) return true;
    // CM roman counts as maths only in a paper whose body is not CM.
    return CM_ROMAN.test(f) && !CM_ROMAN.test(fontName(body));
  }

  // The body text size: the most common item height, weighted by characters.
  function bodySize(items) {
    const count = new Map();
    for (const it of items) {
      const n = it.str.replace(/\s+/g, "").length;
      if (!n || !(it.h > 0)) continue;
      const k = Math.round(it.h * 2000) / 2000;
      count.set(k, (count.get(k) || 0) + n);
    }
    let best = 0, most = -1;
    for (const [h, n] of count) if (n > most) { best = h; most = n; }
    return best || 0.0125;
  }

  // Group items into bands: runs of baselines closer than `gap`. A fraction's
  // numerator and denominator join the line between them; consecutive lines
  // of prose, a full line apart, do not.
  function bands(items, gap) {
    const sorted = items.filter((it) => it.str.trim()).sort((a, b) => a.y - b.y || a.x - b.x);
    const out = [];
    let cur = null;
    for (const it of sorted) {
      if (cur && it.y - cur.lastY <= gap) {
        cur.items.push(it);
        cur.lastY = it.y;
      } else {
        cur = { items: [it], lastY: it.y };
        out.push(cur);
      }
    }
    return out.map((b) => b.items);
  }

  function box(items) {
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (const it of items) {
      x0 = Math.min(x0, it.x);
      x1 = Math.max(x1, it.x + it.w);
      // Glyphs rise ~0.8 em above the baseline and descend ~0.25 em below.
      y0 = Math.min(y0, it.y - it.h * 0.8);
      y1 = Math.max(y1, it.y + it.h * 0.25);
    }
    return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
  }

  const round = (v) => Math.round(v * 1e5) / 1e5;
  function pad(r, px, py) {
    const x = Math.max(0, r.x - px), y = Math.max(0, r.y - py);
    return {
      x: round(x), y: round(y),
      w: round(Math.min(1, r.x + r.w + px) - x),
      h: round(Math.min(1, r.y + r.h + py) - y),
    };
  }

  // The size the OCR crop is scaled by: the median of the full-size maths
  // glyphs. Sub- and superscripts are left out, or a line like
  // "head_i = Attention(QW_i^Q, ...)" would measure 7 pt and be rendered half
  // again too large.
  function mainSize(mathItems, items, body) {
    const full = mathItems.map((it) => it.h).filter((h) => h >= body * 0.85).sort((a, b) => a - b);
    if (full.length) return full[Math.floor(full.length / 2)];
    const any = items.map((it) => it.h).filter((h) => h > 0).sort((a, b) => a - b);
    return any.length ? any[any.length - 1] : body;
  }

  const chars = (items) => items.reduce((n, it) => n + it.str.replace(/\s+/g, "").length, 0);

  /**
   * Displayed equations on a page, top to bottom.
   * Each: { rect, number, text, size } with rect in page fractions (padded),
   * number the printed "(n)" without brackets (or ""), text the extracted
   * text of the equation, size the median maths font size (page fraction).
   */
  function detect(items) {
    if (!items || !items.length) return [];
    const body = bodyFont(items);
    const size = bodySize(items);
    const allBands = bands(items, size * 0.8);
    const margins = lineStarts(allBands, body);
    const out = [];
    for (const whole of allBands) {
      // A line of prose just above a tall display can fall within the gap and
      // join its band ("which can also be written as:"): drop such lines so
      // the crop holds the equation alone.
      const band = withoutProseLines(whole, body, size);
      if (!band.length) continue;
      // The number is the rightmost thing on the line: an "O(1)" inside a
      // table row is not an equation number.
      const right = band.reduce((a, b) => (b.x + b.w > a.x + a.w ? b : a));
      const numItem = NUMBER.test(right.str.trim()) && right.x > 0.6 ? right : null;
      const rest = band.filter((it) => it !== numItem);
      const all = chars(rest);
      if (!all) continue;
      const mathItems = rest.filter((it) => isMathItem(it, body));
      const math = chars(mathItems);
      if (!math) continue;
      const frac = math / all;
      // Prose with a little inline maths has a low fraction and plenty of
      // body text; a displayed equation is the reverse, or is numbered.
      const prose = all - math;
      const display = (frac >= 0.5 && prose <= 40) || (numItem && frac >= 0.2 && prose <= 60);
      if (!display) continue;
      // Unnumbered and starting exactly where lines of prose start: the end
      // of a paragraph that happens to be maths ("d_ff = 2048."), not a
      // display, which is indented or centred.
      const x0 = Math.min(...rest.map((it) => it.x));
      if (!numItem && margins.some((m) => Math.abs(x0 - m) < 0.008)) continue;
      // A lone symbol or two is a label in a figure, not an equation.
      if (!numItem && all < 4) continue;
      // Only script-sized text (footnote marks, stray subscripts): no display
      // equation is set without a single full-size symbol.
      if (!rest.some((it) => it.h >= size * 0.85)) continue;
      out.push({
        rect: pad(box(rest), size * 0.4, size * 0.35),
        number: numItem ? NUMBER.exec(numItem.str.trim())[1] : "",
        text: textOf(rest, size),
        size: mainSize(mathItems, rest, size),
      });
    }
    return out;
  }

  function withoutProseLines(band, body, size) {
    // 0.5 em keeps sub- and superscripts (about 0.2-0.45 em off) with their
    // line; a fraction's numerator and denominator (~0.7 em) split off.
    const lines = bands(band, size * 0.5);
    if (lines.length < 2) return band;
    const keep = lines.filter((line) => {
      const n = chars(line);
      const math = chars(line.filter((it) => isMathItem(it, body)));
      return !(n - math >= 15 && math / n < 0.25);
    });
    return keep.flat();
  }

  // Where lines of prose begin: the left edge of each text column, found as
  // the x at which several prose-heavy lines start.
  function lineStarts(allBands, body) {
    const count = new Map();
    for (const band of allBands) {
      const prose = band.filter((it) => it.font === body);
      if (chars(prose) < 20) continue;
      const x = Math.round(Math.min(...band.map((it) => it.x)) * 500) / 500;
      count.set(x, (count.get(x) || 0) + 1);
    }
    return [...count].filter(([, n]) => n >= 3).map(([x]) => x);
  }

  // Reading-order text: line by line (a fraction's parts belong to the line
  // around them), left to right within a line.
  function textOf(items, size) {
    const lines = bands(items, (size || bodySize(items)) * 0.8);
    return lines.map((line) => [...line].sort((a, b) => a.x - b.x).map((it) => it.str).join(" "))
      .join(" ").replace(/\s+/g, " ").trim();
  }

  const centreIn = (it, r) => {
    const cx = it.x + it.w / 2, cy = it.y - it.h * 0.3;
    return cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h;
  };

  /**
   * What PDF.js knows about a region the user drew or selected:
   * { text, number, maths, size }. `number` is a "(n)" inside the region or
   * level with it to the right (the margin number is usually left out of a
   * tight box); `maths` is whether any maths font is inside.
   */
  function describe(items, rect) {
    const body = bodyFont(items);
    const inside = items.filter((it) => it.str.trim() && centreIn(it, rect));
    let numItem = inside.find((it) => NUMBER.test(it.str.trim()));
    if (!numItem) {
      numItem = items.find((it) => NUMBER.test(it.str.trim()) && it.x >= rect.x + rect.w * 0.5
        && it.y - it.h * 0.3 >= rect.y && it.y - it.h * 0.3 <= rect.y + rect.h);
    }
    const rest = inside.filter((it) => it !== numItem);
    const mathItems = rest.filter((it) => isMathItem(it, body));
    const size = bodySize(items);
    return {
      text: textOf(rest, size),
      number: numItem ? NUMBER.exec(numItem.str.trim())[1] : "",
      maths: mathItems.length > 0,
      size: rest.length ? mainSize(mathItems, rest, size) : size,
    };
  }

  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  /**
   * PDF.js text content -> items. `viewport` is the page at scale 1 (so
   * rotation is handled by PDF.js), `fontOf(fontName)` the embedded font's
   * name, which PDF.js keeps in page.commonObjs once the page's fonts load.
   */
  function fromPdfjs(textContent, viewport, fontOf) {
    const out = [];
    for (const it of (textContent && textContent.items) || []) {
      if (!it.str || !it.transform) continue;
      const [a, b, c, d, e, f] = it.transform;
      const [vx, vy] = viewport.convertToViewportPoint(e, f);
      const size = Math.hypot(c, d) || Math.hypot(a, b);
      out.push({
        str: it.str,
        x: vx / viewport.width,
        y: vy / viewport.height,
        w: (it.width || 0) / viewport.width,
        h: size / viewport.height,
        font: fontOf(it.fontName) || "",
      });
    }
    return out;
  }

  return {
    detect, describe, overlaps, fromPdfjs, bodyFont,
    isMathFont: (f) => MATH_FONT.test(fontName(f)),
  };
})();

if (typeof module !== "undefined") module.exports = MathDetect;
