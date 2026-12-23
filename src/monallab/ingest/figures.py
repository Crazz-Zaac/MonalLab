"""Figure and table extraction for the per-paper gallery (#63).

The issue proposes "PDF image objects + caption heuristics". Measured against
the real library, image objects are the wrong primary signal: dwivedi2020 has
**29** figure/table captions and **3** embedded images, because most scientific
figures are vector art drawn with PDF operators, not raster XObjects. Captions
are what can actually be found.

So extraction is caption-driven:

1. Find "Figure 3: …" / "Table 2: …" in the page text — reliable, and it gives
   the label, the caption and the page in one go.
2. Derive the region from the **text-free band** next to the caption. A figure
   is a hole in the text: no lines are laid out where the artwork sits. The
   band above a figure caption (below a table caption, following the usual
   convention) is therefore the figure itself.

Regions are fractions of the page, like highlight rectangles, so they survive
zoom and can be stored as an area highlight unchanged.
"""
from __future__ import annotations

import re
import unicodedata
from pathlib import Path
from typing import Any

from ..core.text import dehyphenate
from .citations import _cache_path, _read_cache, _write_cache

# "Figure 3:", "Fig. 3.", "Table 2 :" at the start of a line; and the Springer /
# BMC / Nature style with only a space after the number ("Fig. 2 Summary of…",
# the label set in bold). Without punctuation the caption must start with a
# capital, so body text that begins a line with "Figure 2 shows…" is not taken
# for one; set in two fonts, the label and caption can also come out with no
# space between them ("Fig. 2Summary"). Supplementary labels ("Figure S1") count.
_CAPTION = re.compile(
    r"^[ \t]*(figure|fig\.?|table)[ \t]*(S?\d{1,3})"
    r"(?:[ \t]*[:.|\u2013-][ \t]*|[ \t]+(?=(?-i:[A-Z(]))|(?=(?-i:[A-Z][a-z]{2})))(.*)$",
    re.M | re.I,
)
MIN_BAND = 0.06   # a band thinner than ~6% of the page is not a figure
MAX_BAND = 0.80   # nor is one that swallows the whole page
MAX_CAPTION = 400
MAX_FIGURES = 120
# A caption runs over several lines. Its continuation lines start at the same
# left edge (within this fraction of the page width) and follow within this
# multiple of the caption's own line height — which is what separates them from
# the next column's text, from the artwork's own labels, and from the heading
# below. Both measured against the library, where captions are two to three
# lines and the following heading sits ~3 line-heights away.
SAME_COLUMN = 0.012
LINE_GAP = 1.5
MAX_CAPTION_LINES = 8
# Bumped whenever extraction changes what it returns for an unchanged PDF, so a
# cache written by an older build is rebuilt instead of served. v1 captured only
# a caption's first line, which was usually cut mid-word.
CACHE_VERSION = 3  # v3: captions with only a space after the number


def _kind(word: str) -> str:
    return "table" if word.lower().startswith("table") else "figure"


def _clean(text: str) -> str:
    return dehyphenate(unicodedata.normalize("NFKC", text or "")).strip()[:MAX_CAPTION]


def band_above(lines: list[tuple[float, float]], top: float) -> tuple[float, float] | None:
    """The text-free gap directly above `top`.

    `lines` are (top, bottom) pairs in fractional page coordinates, y growing
    downward. Returns (from_y, to_y) or None when there is no real gap — which
    is the honest answer for a caption with text packed right above it.
    """
    above = [b for (_t, b) in lines if b <= top + 1e-6]
    ceiling = max(above) if above else 0.0
    height = top - ceiling
    if height < MIN_BAND or height > MAX_BAND:
        return None
    return (ceiling, top)


def band_below(lines: list[tuple[float, float]], bottom: float) -> tuple[float, float] | None:
    """The text-free gap directly below `bottom` (table captions sit on top)."""
    below = [t for (t, _b) in lines if t >= bottom - 1e-6]
    floor = min(below) if below else 1.0
    height = floor - bottom
    if height < MIN_BAND or height > MAX_BAND:
        return None
    return (bottom, floor)


def _caption_text(first: str, tail: str) -> str:
    """Join a caption's first line to its continuation.

    Joined with a newline on purpose: the first line often ends mid-word with a
    hyphen, and dehyphenate() needs that hyphen to sit against a line break to
    remove it.
    """
    return _clean(first + ("\n" + tail if tail else ""))


def caption_tail(lines: list[tuple[float, float, float, str]], start: int) -> str:
    """The rest of the caption that begins on line `start`.

    A caption wraps, and the first line alone is usually cut mid-word
    ("...proposed GNN benchmark-"). The continuation is found by layout, not by
    reading order: following lines are kept while they start at the caption's
    own left edge and follow closely enough to be the same paragraph. That is
    what excludes the facing column (a different left edge), labels inside the
    artwork, and the section heading below (a wider gap), all of which can sit
    between two lines of one caption once the page is sorted top to bottom.
    """
    top, bottom, left, _text = lines[start]
    height = max(bottom - top, 1e-4)
    parts: list[str] = []
    prev_bottom = bottom
    for next_top, next_bottom, next_left, next_text in lines[start + 1:]:
        if next_top - prev_bottom > LINE_GAP * height:
            break  # a new paragraph, not this caption's next line
        if abs(next_left - left) > SAME_COLUMN:
            continue  # another column, or the artwork's own text
        if _CAPTION.match(next_text.strip()):
            break  # the next caption starts here
        parts.append(next_text.strip())
        prev_bottom = next_bottom
        if len(parts) >= MAX_CAPTION_LINES:
            break
    return "\n".join(parts)


def figures_from_lines(
    page_no: int, lines: list[tuple[float, float, float, str]]
) -> list[dict[str, Any]]:
    """Captions on one page, each with its region when one can be found.

    Everything comes from the *positioned* lines, as (top, bottom, left, text).
    An earlier version matched captions found in page.extract_text() against
    separately collected positions, and the two renderings disagreed often
    enough that only 9 of 44 real captions got a region. One source of truth
    fixes that.
    """
    bands = [(t, b) for (t, b, _x, _s) in lines]
    out: list[dict[str, Any]] = []
    for i, (top, bottom, _left, text) in enumerate(lines):
        m = _CAPTION.match(text.strip())
        if not m:
            continue
        kind = _kind(m.group(1))
        # Figure captions sit below the artwork, table captions above it.
        found = band_below(bands, bottom) if kind == "table" else band_above(bands, top)
        out.append({
            "kind": kind,
            "label": f"{kind.title()} {m.group(2)}",
            "caption": _caption_text(m.group(3), caption_tail(lines, i)),
            "page": page_no,
            "region": ({"x": 0.0, "w": 1.0, "y": found[0], "h": found[1] - found[0]}
                       if found else None),
        })
    return out


# --- pypdf glue ---------------------------------------------------------------


def _page_lines(page: Any) -> list[tuple[float, float, float, str]]:
    """Positioned text lines on a page, as (top, bottom, left, text).

    Coordinates are fractions of the page with y growing downward, matching the
    highlight rectangles, so a region can be stored as an area highlight as-is.
    `left` is what tells one column from another, which is how a caption's
    continuation lines are told apart from the facing column's body text.
    """
    try:
        height = float(page.mediabox.height) or 1.0
        width = float(page.mediabox.width) or 1.0
    except Exception:  # noqa: BLE001
        height = width = 1.0
    rows: dict[float, list[tuple[float, float, str]]] = {}

    def visitor(text, cm, tm, font_dict, font_size, _rows=rows):
        if not text or not text.strip():
            return
        try:
            y = float(tm[5])
            x = float(tm[4])
            size = abs(float(font_size) * float(tm[0] or 1)) or 10.0
        except Exception:  # noqa: BLE001
            return
        _rows.setdefault(round(y, 1), []).append((x, size, text))

    try:
        page.extract_text(visitor_text=visitor)
    except Exception:  # noqa: BLE001
        return []

    lines: list[tuple[float, float, float, str]] = []
    for y, frags in rows.items():
        size = max(s for _x, s, _t in frags)
        # PDF y grows upward from the bottom; flip it and add the glyph height.
        top = max(0.0, min(1.0, (height - y - size) / height))
        bottom = max(0.0, min(1.0, (height - y) / height))
        left = max(0.0, min(1.0, min(x for x, _s, _t in frags) / width))
        lines.append((top, bottom, left, "".join(t for _x, _s, t in frags)))
    lines.sort()
    return lines


def build(pdf_path: Path, max_pages: int = 80) -> dict[str, Any]:
    """Every figure/table caption in a PDF, with regions where findable."""
    from pypdf import PdfReader

    try:
        reader = PdfReader(str(pdf_path))
    except Exception:  # noqa: BLE001
        return {"figures": []}

    found: list[dict[str, Any]] = []
    for i, page in enumerate(reader.pages[:max_pages], start=1):
        try:
            text = page.extract_text() or ""
        except Exception:  # noqa: BLE001
            continue
        if not _CAPTION.search(text):
            continue  # no captions here, so skip the costlier line pass
        found.extend(figures_from_lines(i, _page_lines(page)))
        if len(found) >= MAX_FIGURES:
            break
    return {"figures": found[:MAX_FIGURES]}


def figures(project: Any, paper_id: str, pdf_path: Path) -> dict[str, Any]:
    """Cached against the PDF's mtime — extraction walks every page."""
    path = _cache_path(project, "figs", paper_id)
    try:
        stamp = pdf_path.stat().st_mtime_ns
    except OSError:
        return {"figures": []}
    cached = _read_cache(path)
    if cached and cached.get("stamp") == stamp and cached.get("v") == CACHE_VERSION:
        return {"figures": cached["figures"]}
    built = build(pdf_path)
    _write_cache(path, {"stamp": stamp, "v": CACHE_VERSION, **built})
    return built
