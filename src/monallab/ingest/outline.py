"""Section outline for a paper (#65).

Long papers need structural navigation, and many PDFs ship no bookmarks. Two
sources, in order of trust:

1. **Embedded bookmarks** — the author's own outline. Used whenever present.
2. **Heading detection** from the text layer, for the majority of arXiv PDFs
   that have none: headings are set in a larger font than body text, so the
   body size is found first and anything meaningfully larger is a candidate.

The heuristic half is kept pure (``headings_from_runs``) and the pypdf glue
thin, so the guessing can be tested on plain data rather than through a PDF.
Results are cached under ``.monal/`` against the PDF's mtime, like the
bibliography, because extracting text from every page is not free.
"""
from __future__ import annotations

import re
from collections import Counter
from pathlib import Path
from typing import Any

from ..core.text import dehyphenate
from .citations import _cache_path, _read_cache, _write_cache

# "3 Experiments", "3.1 Setup", "IV. Results", "A Appendix"
_NUMBERED = re.compile(r"^(\d+(?:\.\d+)*\.?|[IVXLC]+\.|[A-Z]\.?)\s+\S")
# Section names that appear even when unnumbered.
_KNOWN = re.compile(
    r"^(abstract|introduction|related work|background|preliminaries|method(s|ology)?|"
    r"approach|model|experiments?|evaluation|results?|analysis|ablations?|discussion|"
    r"conclusions?|limitations?|future work|acknowledge?ments?|references|bibliography|"
    r"appendix|appendices|supplementary.*)\s*$", re.I)
# Lines that look like prose or page furniture rather than a heading.
_ENDS_SENTENCE = re.compile(r"[.;:,]$")

MIN_HEADING_RATIO = 1.12  # a heading is set at least this much larger than body
MAX_HEADING_CHARS = 90
MIN_HEADING_CHARS = 3
MAX_SECTIONS = 80


def _level_of(title: str) -> int:
    """Nesting depth from the section number, so 3.1 sits under 3."""
    m = re.match(r"^(\d+(?:\.\d+)*)", title)
    if not m:
        return 1
    return min(m.group(1).count(".") + 1, 4)


def _looks_like_heading(text: str) -> bool:
    text = text.strip()
    if not (MIN_HEADING_CHARS <= len(text) <= MAX_HEADING_CHARS):
        return False
    if _ENDS_SENTENCE.search(text):
        return False  # prose, or a wrapped body line
    if _KNOWN.match(text) or _NUMBERED.match(text):
        return True
    # Otherwise require it to read like a title: mostly capitalised words.
    words = [w for w in re.findall(r"[A-Za-z][A-Za-z'-]*", text) if len(w) > 2]
    if len(words) < 2:
        return False
    capitalised = sum(1 for w in words if w[0].isupper())
    return capitalised >= max(2, int(len(words) * 0.6))


def headings_from_runs(
    runs: list[tuple[int, float, str]], exclude: str = ""
) -> list[dict[str, Any]]:
    """Pick headings out of ``(page, font_size, line_text)`` runs.

    Pure, so the heuristic can be tested without a PDF. The body font size is
    the one that most *characters* are set in — weighting by character count
    rather than line count stops a handful of large headings being mistaken for
    the body on a sparse page.
    """
    sizes: Counter[float] = Counter()
    for _page, size, text in runs:
        if size > 0 and text.strip():
            sizes[round(size, 1)] += len(text.strip())
    if not sizes:
        return []
    body = sizes.most_common(1)[0][0]
    threshold = body * MIN_HEADING_RATIO

    out: list[dict[str, Any]] = []
    seen: set[tuple[int, str]] = set()
    # The paper's own title is the largest text on page 1, so it is detected as
    # a heading; it is not a section, so drop it when we know what it is.
    skip = " ".join(exclude.lower().split())
    for page, size, text in runs:
        title = dehyphenate(text).strip()
        if size < threshold or not _looks_like_heading(title):
            continue
        if skip and " ".join(title.lower().split()) == skip:
            continue
        key = (page, title.lower())
        if key in seen:
            continue
        seen.add(key)
        out.append({"title": title, "page": page, "level": _level_of(title)})
    return out[:MAX_SECTIONS]


# --- pypdf glue --------------------------------------------------------------


def _runs_from_pdf(reader: Any, max_pages: int = 60) -> list[tuple[int, float, str]]:
    """Collect (page, size, line) runs, grouping text fragments into lines.

    pypdf hands the visitor one fragment at a time; fragments on the same
    baseline belong to one line, so they are joined by their y position.
    """
    runs: list[tuple[int, float, str]] = []
    for index, page in enumerate(reader.pages[:max_pages], start=1):
        lines: dict[tuple[float, float], list[tuple[float, str]]] = {}

        def visitor(text, cm, tm, font_dict, font_size, _lines=lines):
            if not text or not text.strip():
                return
            try:
                size = abs(float(font_size) * float(tm[0] or 1))
                x, y = float(tm[4]), float(tm[5])
            except Exception:  # noqa: BLE001 — skip a fragment we can't place
                return
            _lines.setdefault((round(-y, 1), round(size, 1)), []).append((x, text))

        try:
            page.extract_text(visitor_text=visitor)
        except Exception:  # noqa: BLE001 — one unreadable page must not stop us
            continue
        for (_y, size), frags in sorted(lines.items()):
            text = "".join(t for _x, t in sorted(frags))
            if text.strip():
                runs.append((index, size, text))
    return runs


def from_bookmarks(reader: Any) -> list[dict[str, Any]]:
    """The PDF's own outline, flattened with nesting preserved."""
    out: list[dict[str, Any]] = []

    def walk(items: Any, level: int) -> None:
        for item in items or []:
            if isinstance(item, list):
                walk(item, level + 1)
                continue
            title = " ".join(str(getattr(item, "title", "") or "").split())
            if not title:
                continue
            try:
                page = reader.get_destination_page_number(item) + 1
            except Exception:  # noqa: BLE001 — a dangling destination
                continue
            out.append({"title": title, "page": page, "level": level})

    try:
        walk(reader.outline, 1)
    except Exception:  # noqa: BLE001 — no or malformed outline
        return []
    return out[:MAX_SECTIONS]


def build(pdf_path: Path, title: str = "") -> dict[str, Any]:
    """Outline for a PDF: bookmarks if it has them, else detected headings."""
    from pypdf import PdfReader

    try:
        reader = PdfReader(str(pdf_path))
    except Exception:  # noqa: BLE001 — unreadable/encrypted
        return {"source": "none", "sections": []}

    sections = from_bookmarks(reader)
    if sections:
        return {"source": "bookmarks", "sections": sections}
    sections = headings_from_runs(_runs_from_pdf(reader), exclude=title)
    return {"source": "headings" if sections else "none", "sections": sections}


def outline(project: Any, paper_id: str, pdf_path: Path, title: str = "") -> dict[str, Any]:
    """Cached outline, keyed on the PDF's mtime (extraction is not free)."""
    path = _cache_path(project, "outline", paper_id)
    try:
        stamp = pdf_path.stat().st_mtime_ns
    except OSError:
        return {"source": "none", "sections": []}

    cached = _read_cache(path)
    if cached and cached.get("stamp") == stamp:
        return {k: cached[k] for k in ("source", "sections")}

    built = build(pdf_path, title=title)
    _write_cache(path, {"stamp": stamp, **built})
    return built
