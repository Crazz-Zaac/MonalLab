"""Equations as LaTeX for one paper (#64): the project-level half.

Two sources, cheapest first:

1. **arXiv source** (``arxiv_source``): exact, no model. Fetched once when the
   user first asks for an equation, then cached per arXiv version under
   ``.monal/equations/``. Each equation is placed on a PDF page by finding the
   prose just before it.
2. **OCR** (``llm.latexocr``): for anything else, one cropped region at a time,
   cached per (paper, page, bbox) under ``.monal/equations/`` and invalidated
   when the PDF changes.

Matching a region the user selected to a source equation uses the equation
number printed beside it when there is one, and otherwise compares the text
PDF.js extracted from the region with each equation's symbols.
"""
from __future__ import annotations

import difflib
import json
import re
from pathlib import Path
from typing import Any

from .. import config
from . import arxiv, arxiv_source

#: Bump when parsing changes what it returns, so old caches are redone.
PARSER_VERSION = 1
MIN_TEXT_SCORE = 0.6
SAME_PAGE_BONUS = 0.03
AMBIGUOUS_MARGIN = 0.02  # tuned on 118 equations from 11 papers: 96 right, 0 wrong
SHORT_NEEDLE = 24  # chars of squashed prose; see place_on_pages


def _dir(project: Any) -> Path:
    return project.root / config.INDEX_DIR / "equations"


def _read(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 — a corrupt cache entry is just a miss
        return None


def _write(path: Path, payload: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        pass  # a cache is an optimisation; never fail the request over it


def _stamp(pdf: Path | None) -> int | None:
    try:
        return pdf.stat().st_mtime_ns if pdf else None
    except OSError:
        return None


# --- placing source equations on PDF pages -----------------------------------


def _squash(text: str) -> str:
    return arxiv._squash(text)


def place_on_pages(equations: list[dict[str, Any]], pages: dict[int, str]) -> None:
    """Set ``page`` on each display equation, in place.

    The prose just before an equation is located on a page (as for highlight
    migration). Equations appear in page order, so a found page also bounds
    the ones around it, and an unplaced equation inherits its predecessor's.
    """
    squashed = {n: _squash(t) for n, t in pages.items()}
    last = min(pages) if pages else None
    for eq in equations:
        if not eq["display"]:
            continue
        page = None
        before = _squash(eq.get("before", ""))
        after = _squash(eq.get("after", ""))
        # Long needles first; the short ones catch prose that straddles a page
        # break. Searching forward from the last page keeps them from
        # matching an earlier repeat of the same words.
        short = SHORT_NEEDLE
        for needle in (before[-arxiv.MATCH_WINDOW:], after[: arxiv.MATCH_WINDOW],
                       before[-short:], after[:short]):
            if len(needle) < arxiv.MIN_MATCH_CHARS:
                continue
            # Search forward from the last placed page first: document order.
            ordered = sorted(squashed, key=lambda n: (n < (last or 0), n))
            page = next((n for n in ordered if needle in squashed[n]), None)
            if page is not None:
                break
        if page is None:
            page = last
        eq["page"] = page
        if page is not None:
            last = page


# --- arXiv source, cached ----------------------------------------------------


def source_equations(
    project: Any, paper_id: str, paper: Any, pdf: Path | None, *, allow_network: bool = True,
) -> dict[str, Any]:
    """The paper's equations from its arXiv source.

    Returns ``{"source": "arxiv"|"none", "arxiv_id", "version", "equations",
    "macros", "reason"}``. ``source`` is "none" (with a ``reason``) when the
    paper is not on arXiv or its e-print has no LaTeX. Raises ArxivError only
    for a failed download, so the caller can tell "offline" from "no source".
    """
    arxiv_id, version = arxiv.extract_id(paper)
    if not arxiv_id:
        return {"source": "none", "reason": "not an arXiv paper", "equations": [], "macros": {}}

    path = _dir(project) / f"{paper_id}.source.json"
    key = {"arxiv_id": arxiv_id, "version": version, "parser": PARSER_VERSION}
    cached = _read(path)
    if cached and all(cached.get(k) == v for k, v in key.items()):
        result = cached
    else:
        if not allow_network:
            return {"source": "none", "reason": "not fetched yet", "equations": [], "macros": {}}
        files = arxiv_source.unpack(arxiv_source.fetch_eprint(arxiv_id, version))
        parsed = arxiv_source.parse_source(files) if files else {"equations": [], "macros": {}}
        result = {
            **key,
            "source": "arxiv" if parsed["equations"] else "none",
            "reason": "" if parsed["equations"] else (
                "the arXiv e-print has no LaTeX source" if not files
                else "no equations found in the LaTeX source"),
            "equations": parsed["equations"],
            "macros": parsed["macros"],
            "pdf_stamp": None,
        }

    # Page placement depends on the PDF, which can change independently.
    stamp = _stamp(pdf)
    if result["equations"] and result.get("pdf_stamp") != stamp:
        pages = arxiv.page_texts(pdf) if stamp is not None else {}
        place_on_pages(result["equations"], pages)
        result["pdf_stamp"] = stamp
        _write(path, result)
    elif result is not cached:
        _write(path, result)
    keys = ("source", "reason", "arxiv_id", "version", "equations", "macros")
    return {k: result[k] for k in keys}


# --- matching a selected region to a source equation -------------------------

_NUMBER_IN_TEXT = re.compile(r"\(\s*((?:[A-Z]\.?)?\d+(?:\.\d+)*[a-h]?)\s*\)\s*$")


def _symbols(latex: str) -> str:
    """The letters and digits an equation would print, for comparison.

    Command names (``\\frac``, ``\\mathrm``) don't print, so they are removed;
    their arguments do. A few commands print a word: those are kept.
    """
    t = re.sub(r"\\(?:operatorname\*?|mathrm|text[a-z]*|mathbf|mathit|mathsf|mathcal|mathbb)",
               "", latex)
    t = re.sub(r"\\(sin|cos|tan|tanh|log|exp|max|min|arg|sup|inf|lim|det|softmax)\b", r"\1", t)
    t = re.sub(r"\\[A-Za-z]+", "", t)
    return _squash(t)


def match(
    equations: list[dict[str, Any]], *, page: int | None, number: str = "", text: str = "",
) -> dict[str, Any]:
    """The source equation for a region the user selected on ``page``.

    ``number`` is the ``(n)`` printed beside the region, if the client found
    one; ``text`` is what PDF.js extracted from the region (garbled maths is
    fine: only its letters and digits are compared).
    """
    def near(eq: dict[str, Any]) -> bool:
        return page is None or eq.get("page") is None or abs(eq["page"] - page) <= 1

    number = (number or "").strip().strip("()")
    if not number:
        m = _NUMBER_IN_TEXT.search(text or "")
        number = m.group(1) if m else ""
    if number:
        for eq in equations:
            if number in eq.get("numbers", []) and near(eq):
                row = next((r for r in eq.get("rows", []) if r["number"] == number), None)
                return {"equation": eq, "row": row, "by": "number", "score": 1.0}

    want = _symbols(_NUMBER_IN_TEXT.sub("", text or ""))
    if len(want) < 3:
        return {"equation": None, "row": None, "by": "", "score": 0.0}
    # Each equation's best score (over itself and its rows). An equation on
    # the selected page gets a small edge over one on the next page.
    scored: list[tuple[float, float, dict[str, Any], dict[str, Any] | None]] = []
    for eq in equations:
        if not eq.get("display") or not near(eq):
            continue
        bonus = SAME_PAGE_BONUS if page is not None and eq.get("page") == page else 0.0
        top: tuple[float, dict[str, Any] | None] = (0.0, None)
        for latex, row in [(eq["latex"], None)] + [(r["latex"], r) for r in eq.get("rows", [])]:
            got = _symbols(latex)
            if got:
                score = difflib.SequenceMatcher(None, want, got, autojunk=False).ratio()
                if score > top[0]:
                    top = (score, row)
        if top[0]:
            scored.append((top[0] + bonus, top[0], eq, top[1]))
    scored.sort(key=lambda t: t[0], reverse=True)
    if not scored or scored[0][1] < MIN_TEXT_SCORE:
        return {"equation": None, "row": None, "by": "",
                "score": round(scored[0][1], 3) if scored else 0.0}
    # Papers repeat themselves ("where z = g(eps, x)" in two equations): when a
    # different equation scores about as well, the text cannot tell them
    # apart, and no answer is better than a confident wrong one.
    if len(scored) > 1 and scored[0][0] - scored[1][0] < AMBIGUOUS_MARGIN:
        return {"equation": None, "row": None, "by": "", "score": round(scored[0][1], 3),
                "ambiguous": True}
    _adj, best_score, best, best_row = scored[0]
    return {"equation": best, "row": best_row, "by": "text", "score": round(best_score, 3)}


# --- OCR results, cached per (paper, page, bbox) -----------------------------


def bbox_key(page: int, bbox: dict[str, float]) -> str:
    """Region key: page plus the box as page fractions, to 4 places."""
    return f"{page}:" + ",".join(f"{float(bbox[k]):.4f}" for k in ("x", "y", "w", "h"))


def cached_ocr(project: Any, paper_id: str, pdf: Path | None, key: str) -> dict[str, Any] | None:
    data = _read(_dir(project) / f"{paper_id}.ocr.json")
    if not data or data.get("pdf_stamp") != _stamp(pdf):
        return None
    return (data.get("regions") or {}).get(key)


def store_ocr(
    project: Any, paper_id: str, pdf: Path | None, key: str, result: dict[str, Any],
) -> None:
    path = _dir(project) / f"{paper_id}.ocr.json"
    stamp = _stamp(pdf)
    data = _read(path)
    if not data or data.get("pdf_stamp") != stamp:
        data = {"pdf_stamp": stamp, "regions": {}}
    data["regions"][key] = {k: result[k] for k in ("latex", "warning") if k in result}
    _write(path, data)
