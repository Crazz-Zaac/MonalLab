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

# "Figure 3:", "Fig. 3.", "Table 2 :" at the start of a line.
_CAPTION = re.compile(
    r"^[ \t]*(figure|fig\.?|table)[ \t]*(\d{1,3})[ \t]*[:.\u2013-][ \t]*(.*)$",
    re.I | re.M,
)
MIN_BAND = 0.06   # a band thinner than ~6% of the page is not a figure
MAX_BAND = 0.80   # nor is one that swallows the whole page
MAX_CAPTION = 400
MAX_FIGURES = 120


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


def figures_from_lines(
    page_no: int, lines: list[tuple[float, float, str]]
) -> list[dict[str, Any]]:
    """Captions on one page, each with its region when one can be found.

    Everything comes from the *positioned* lines. An earlier version matched
    captions found in page.extract_text() against separately collected
    positions, and the two renderings disagreed often enough that only 9 of 44
    real captions got a region. One source of truth fixes that.
    """
    bands = [(t, b) for (t, b, _x) in lines]
    out: list[dict[str, Any]] = []
    for top, bottom, text in lines:
        m = _CAPTION.match(text.strip())
        if not m:
            continue
        kind = _kind(m.group(1))
        # Figure captions sit below the artwork, table captions above it.
        found = band_below(bands, bottom) if kind == "table" else band_above(bands, top)
        out.append({
            "kind": kind,
            "label": f"{kind.title()} {m.group(2)}",
            "caption": _clean(m.group(3)),
            "page": page_no,
            "region": ({"x": 0.0, "w": 1.0, "y": found[0], "h": found[1] - found[0]}
                       if found else None),
        })
    return out


# --- pypdf glue ---------------------------------------------------------------


def _page_lines(page: Any) -> list[tuple[float, float, str]]:
    """Positioned text lines on a page, as (top, bottom, text).

    Coordinates are fractions of the page with y growing downward, matching the
    highlight rectangles, so a region can be stored as an area highlight as-is.
    """
    try:
        height = float(page.mediabox.height) or 1.0
    except Exception:  # noqa: BLE001
        height = 1.0
    rows: dict[float, list[tuple[float, str]]] = {}

    def visitor(text, cm, tm, font_dict, font_size, _rows=rows):
        if not text or not text.strip():
            return
        try:
            y = float(tm[5])
            size = abs(float(font_size) * float(tm[0] or 1)) or 10.0
        except Exception:  # noqa: BLE001
            return
        _rows.setdefault(round(y, 1), []).append((size, text))

    try:
        page.extract_text(visitor_text=visitor)
    except Exception:  # noqa: BLE001
        return []

    lines: list[tuple[float, float, str]] = []
    for y, frags in rows.items():
        size = max(s for s, _t in frags)
        # PDF y grows upward from the bottom; flip it and add the glyph height.
        top = max(0.0, min(1.0, (height - y - size) / height))
        bottom = max(0.0, min(1.0, (height - y) / height))
        lines.append((top, bottom, "".join(t for _s, t in frags)))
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
    if cached and cached.get("stamp") == stamp:
        return {"figures": cached["figures"]}
    built = build(pdf_path)
    _write_cache(path, {"stamp": stamp, **built})
    return built
