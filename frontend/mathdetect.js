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
  // "(3)", "(2.1)", "(A.1)", "(12b)". Subequation letters stop at h, so a
  // table's "(185s)" is not an equation number.
  const NUMBER = /^\(\s*((?:[A-Z]\.?)?\d+(?:\.\d+)*[a-h]?)\s*\)$/;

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
  function union(a, b) {
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x: round(x), y: round(y),
      w: round(Math.max(a.x + a.w, b.x + b.w) - x), h: round(Math.max(a.y + a.h, b.y + b.h) - y) };
  }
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

  const letters = (items) => items.reduce((n, it) => n + (it.str.match(/[A-Za-z]/g) || []).length, 0);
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
    // In a two-column paper an equation in each column can share a baseline;
    // each column is read on its own, with "the right margin" its own.
    const out = [];
    for (const col of columns(items, body)) {
      const inCol = items.filter((it) => {
        const cx = it.x + it.w / 2;
        return cx >= col.x0 && cx < col.x1;
      });
      out.push(...detectIn(inCol, body, size, col));
    }
    return out;
  }

  // The page's text columns: [{x0, x1}]. Two when prose sits on both sides
  // of the middle but (almost) never runs across it: a gutter. Line starts
  // alone can't tell, since PDF.js splits a line wherever the font changes.
  function columns(items, body) {
    const prose = items.filter((it) => it.font === body && it.str.trim().length >= 12);
    const crossing = prose.filter((it) => it.x < 0.48 && it.x + it.w > 0.52).length;
    const left = prose.filter((it) => it.x + it.w <= 0.52).length;
    const rightItems = prose.filter((it) => it.x >= 0.48);
    if (left >= 6 && rightItems.length >= 6 && crossing <= prose.length * 0.05) {
      // The right column's edge: the most common start among its items.
      const count = new Map();
      for (const it of rightItems) {
        const x = Math.round(it.x * 200) / 200;
        count.set(x, (count.get(x) || 0) + 1);
      }
      const edge = [...count].sort((a, b) => b[1] - a[1])[0][0];
      const mid = Math.min(edge, ...rightItems.map((it) => it.x)) - 0.01;
      return [{ x0: 0, x1: mid }, { x0: mid, x1: 1 }];
    }
    return [{ x0: 0, x1: 1 }];
  }

  function detectIn(items, body, size, col) {
    if (!items.length) return [];
    // An equation number sits in the right part of its column.
    const atRight = (it) => it.x > col.x0 + (col.x1 - col.x0) * 0.6;
    const allBands = withOrphanNumbers(withScriptBands(bands(items, size * 0.8), size), size);
    const margins = lineStarts(allBands, body);
    const out = [];
    const consider = (rest, numItem) => {
      const all = chars(rest);
      if (!all) return;
      const mathItems = rest.filter((it) => isMathItem(it, body));
      const math = chars(mathItems);
      if (!math) return;
      const frac = math / all;
      // Prose with a little inline maths has a low fraction and plenty of
      // body text; a displayed equation is the reverse, or is numbered.
      const prose = all - math;
      const display = (frac >= 0.5 && prose <= 40) || (numItem && frac >= 0.2 && prose <= 60);
      if (!display) return;
      // Unnumbered and starting exactly where lines of prose start: the end
      // of a paragraph that happens to be maths ("d_ff = 2048."), not a
      // display, which is indented or centred.
      const x0 = Math.min(...rest.map((it) => it.x));
      if (!numItem && margins.some((m) => Math.abs(x0 - m) < 0.008)) return;
      // A lone symbol or two is a label in a figure, not an equation.
      if (!numItem && all < 4) return;
      // Numbers in maths mode are a table row ("60.1  59.5  70.7 ± 0.5"), not
      // a display: an equation has variables or operators.
      const symbols = mathItems.map((it) => it.str).join("").replace(/[\d\s.,;:±()[\]%−-]/g, "");
      if (!numItem && symbols.length < 2) return;
      // Cells of a table row are set apart by wide gaps; an equation's parts
      // are not (fractions overlap, \\quad is about 0.02 of the page).
      if (!numItem && wideGaps(rest) >= 2) return;
      // Only script-sized text (footnote marks, stray subscripts): no display
      // equation is set without a single full-size symbol.
      if (!rest.some((it) => it.h >= size * 0.85)) return;
      out.push({
        // Little vertical padding: the descenders of the line above, caught
        // in the crop, are read by the OCR model as part of the equation.
        rect: pad(box(rest), size * 0.4, size * 0.15),
        number: numItem ? NUMBER.exec(numItem.str.trim())[1] : "",
        text: textOf(rest, size),
        size: mainSize(mathItems, rest, size),
        y: Math.min(...rest.map((it) => it.y)),
        n: all,
      });
    };
    for (const whole of allBands) {
      // A line of prose just above a tall display can fall within the gap and
      // join its band ("which can also be written as:"): drop such lines so
      // the crop holds the equation alone.
      const band = withoutProseLines(whole, body, size);
      if (!band.length) continue;
      const nums = marginNumbers(band, size, atRight);
      if (nums.length >= 2) {
        // Several numbered rows close enough to share a band (an align of
        // tall rows): one equation per number, each item going to the row
        // whose number sits nearest its baseline.
        const groups = nums.map(() => []);
        for (const it of band) {
          if (nums.includes(it)) continue;
          let k = 0;
          nums.forEach((n, i) => { if (Math.abs(n.y - it.y) < Math.abs(nums[k].y - it.y)) k = i; });
          groups[k].push(it);
        }
        nums.forEach((n, i) => consider(groups[i], n));
        continue;
      }
      // The number is the rightmost thing on the line: an "O(1)" inside a
      // table row is not an equation number.
      const right = band.reduce((a, b) => (b.x + b.w > a.x + a.w ? b : a));
      const numItem = NUMBER.test(right.str.trim()) && atRight(right) ? right : null;
      consider(band.filter((it) => it !== numItem), numItem);
    }
    out.sort((a, b) => a.y - b.y);
    // A big operator's limits or a tall fraction's far part can land in a
    // band of its own ("∑ ∑ |y|" above "max log P(y_t | x, y<t)"): fold such
    // a fragment into the equation it touches, so that equation's crop is
    // whole and the fragment is not offered as an equation of its own.
    const small = (e) => !e.number && e.n <= 8;
    for (const frag of out.filter(small)) {
      const host = out.find((o) => o !== frag && !o.merged && !small(o)
        && o.rect.x < frag.rect.x + frag.rect.w && frag.rect.x < o.rect.x + o.rect.w
        && Math.max(o.rect.y - (frag.rect.y + frag.rect.h), frag.rect.y - (o.rect.y + o.rect.h)) < size * 1.2);
      if (!host) continue;
      host.rect = union(host.rect, frag.rect);
      host.text = frag.y < host.y ? `${frag.text} ${host.text}` : `${host.text} ${frag.text}`;
      frag.merged = true;
    }
    const kept = out.filter((e) => !e.merged);
    for (const eq of kept) { delete eq.y; delete eq.n; }
    return kept;
  }

  // A band of script-size text only (the limits under a big operator, about
  // an em below its line) joins the band it sits under or over. Without
  // this, "x(j), y(j) ~ T_i" under a sum was cut out of the equation's crop.
  function withScriptBands(list, size) {
    const out = [];
    const span = (b) => [Math.min(...b.map((it) => it.x)), Math.max(...b.map((it) => it.x + it.w))];
    const overlaps = (a, b) => { const [a0, a1] = span(a), [b0, b1] = span(b); return a0 < b1 && b0 < a1; };
    const top = (b) => Math.min(...b.map((it) => it.y));
    const bottom = (b) => Math.max(...b.map((it) => it.y));
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const scripts = b.every((it) => it.h < size * 0.85);
      const prev = out[out.length - 1];
      const next = list[i + 1];
      if (scripts && prev && top(b) - bottom(prev) < size * 1.5 && overlaps(prev, b)) {
        prev.push(...b);           // limits below the line above
      } else if (scripts && next && top(next) - bottom(b) < size * 1.5 && overlaps(b, next)) {
        list[i + 1] = b.concat(next); // limits above the line below
      } else {
        out.push(b);
      }
    }
    return out;
  }

  // A tall row can sit more than a line above its own number, which then
  // opens the next band on a line of its own ("(9)" in DDPM, under a row of
  // \\Big brackets). Give such a number back to the band just above it.
  function withOrphanNumbers(list, size) {
    for (let i = 1; i < list.length; i++) {
      const first = bands(list[i], size * 0.5)[0];
      if (!first || !first.every((it) => NUMBER.test(it.str.trim()))) continue;
      const prev = list[i - 1];
      const gap = Math.min(...first.map((it) => it.y)) - Math.max(...prev.map((it) => it.y));
      if (gap < size * 1.5 && list[i].length > first.length) {
        list[i - 1] = prev.concat(first);
        list[i] = list[i].filter((it) => !first.includes(it));
      }
    }
    return list.filter((b) => b.length);
  }

  // Horizontal gaps wider than 0.035 of the page across the items' union.
  function wideGaps(items) {
    const spans = items.filter((it) => it.str.trim()).map((it) => [it.x, it.x + it.w])
      .sort((a, b) => a[0] - b[0]);
    let n = 0, end = spans.length ? spans[0][1] : 0;
    for (const [a, b] of spans.slice(1)) {
      if (a - end > 0.035) n++;
      end = Math.max(end, b);
    }
    return n;
  }

  // Equation numbers at the right margin: a "(n)" with nothing further right
  // on its own line.
  function marginNumbers(band, size, atRight) {
    return band.filter((it) => NUMBER.test(it.str.trim()) && atRight(it)
      && !band.some((o) => o !== it && o.x > it.x + it.w * 0.5 && Math.abs(o.y - it.y) < size * 0.3))
      .sort((a, b) => a.y - b.y);
  }

  function withoutProseLines(band, body, size) {
    // 0.5 em keeps sub- and superscripts (about 0.2-0.45 em off) with their
    // line; a fraction's numerator and denominator (~0.7 em) split off.
    const lines = bands(band, size * 0.5);
    if (lines.length < 2) return band;
    const keep = lines.filter((line) => {
      if (line.every((it) => NUMBER.test(it.str.trim()))) return true; // "(9)" on its own
      const math = chars(line.filter((it) => isMathItem(it, body)));
      // Prose is words: letters outside the maths fonts. Brackets, digits,
      // "=" and "log" are set in the body font in a Computer Modern paper,
      // and counting them as prose dropped U-Net's equation (1) itself.
      const prose = letters(line.filter((it) => !isMathItem(it, body)));
      // Mostly prose, or simply a lot of it: no display line carries 40
      // letters of prose, however much inline maths sits around them
      // ("..., with p(x|x) = N(x; mu(x, t), sigma I), we can write:").
      // A line with no maths at all ("order:" ending the paragraph above) is
      // never part of a display either.
      return !((prose >= 15 && math / (math + prose) < 0.25) || prose >= 40 || math === 0);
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
   * { text, number, numberX, maths, size }. `number` is a "(n)" inside the
   * region or level with it to the right (the margin number is usually left
   * out of a tight box); `numberX` is where that number starts when it is
   * inside the region, in its right half (null otherwise), so the crop can
   * stop short of it; `maths` is whether any maths font is inside.
   */
  function describe(items, rect) {
    const body = bodyFont(items);
    const inside = items.filter((it) => it.str.trim() && centreIn(it, rect));
    let numItem = inside.find((it) => NUMBER.test(it.str.trim()));
    const numberX = numItem && numItem.x >= rect.x + rect.w * 0.5 ? round(numItem.x) : null;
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
      numberX,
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
