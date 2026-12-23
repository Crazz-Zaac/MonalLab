"""arXiv version tracking and highlight migration (#66).

arXiv papers get revised. Two problems follow: you may be reading or citing a
superseded version, and re-downloading the PDF would strand the highlights you
made on the old one.

Checking is **manual**: nothing here runs on a timer or on page load, because a
reading tool should not make network requests the user didn't ask for.

The migration is the careful part. A revision re-flows the text, so a
highlight's stored rectangles — fractions of a *page* — may now point at
different words. The rule is therefore:

* text found on the same page  -> keep the geometry (same layout, almost surely)
* text found on another page   -> move it, and drop the geometry, because a
  stale rectangle draws a highlight over the wrong sentence, which is worse
  than drawing none
* text not found               -> change nothing and report it

Nothing is ever deleted. An unmatched highlight stays exactly as it was and is
listed for review, so "none are silently lost" holds literally.
"""
from __future__ import annotations

import re
import unicodedata
import urllib.parse
import urllib.request
from typing import Any

from .. import __version__
from ..core.text import dehyphenate

API = "https://export.arxiv.org/api/query"  # http 301s; arXiv requires TLS
PDF = "https://arxiv.org/pdf"
USER_AGENT = f"MonalLab/{__version__} (local research tool)"

# 2003.00982 / 2003.00982v5 (new style) and math/0211159 (old style).
#
# Two patterns, tried in order, because a loose one is actively dangerous: an
# ACM DOI like 10.1145/3308558.3313488 contains "8558.33134", which matched as
# an arXiv id and would send us querying arXiv for a paper that isn't there.
# A marked id needs no boundary (the "arxiv." prefix is the evidence); a bare
# one must not sit inside a longer number.
_ID_MARKED = re.compile(
    r"arxiv[:.\s/]*((?:\d{4}\.\d{4,5})|(?:[a-z-]+/\d{7}))(?:v(\d+))?", re.I)
_ID_BARE = re.compile(
    r"(?<![\w.])((?:\d{4}\.\d{4,5})|(?:[a-z-]+/\d{7}))(?:v(\d+))?(?!\d)", re.I)
_ABS = re.compile(r"arxiv\.org/abs/((?:\d{4}\.\d{4,5})|(?:[a-z-]+/\d{7}))(?:v(\d+))?", re.I)
# A distinctive opening slice is enough to find a passage after a re-flow.
MATCH_WINDOW = 60
MIN_MATCH_CHARS = 18


class ArxivError(RuntimeError):
    pass


def extract_id(paper: Any) -> tuple[str, int | None]:
    """Find a paper's arXiv id and version from whatever it already carries.

    An arXiv DOI (10.48550/arxiv.2003.00982) is the most reliable source, and
    the one OpenAlex hands us.
    """
    stored = getattr(paper, "arxiv_id", "") or ""
    if stored:
        return stored, getattr(paper, "arxiv_version", None)
    for field in (getattr(paper, "doi", ""), getattr(paper, "venue", ""),
                  getattr(paper, "source_pdf", "")):
        if not field:
            continue
        text = str(field)
        m = _ID_MARKED.search(text) or _ID_BARE.search(text)
        if m:
            return m.group(1), int(m.group(2)) if m.group(2) else None
    return "", None


def _fetch(url: str, timeout: int = 30) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()
    except Exception as e:  # noqa: BLE001
        raise ArxivError(f"arXiv request failed: {e}") from e


def latest(arxiv_id: str) -> dict[str, Any]:
    """The newest version of an arXiv paper. Raises ArxivError on failure.

    The Atom entry's <id> carries the current version, e.g.
    http://arxiv.org/abs/2003.00982v5.
    """
    arxiv_id = (arxiv_id or "").strip()
    if not arxiv_id:
        raise ArxivError("no arXiv id")
    url = f"{API}?{urllib.parse.urlencode({'id_list': arxiv_id, 'max_results': '1'})}"
    body = _fetch(url).decode("utf-8", errors="replace")
    entry = re.search(r"<entry>(.*?)</entry>", body, re.S)
    if not entry:
        raise ArxivError(f"no arXiv entry for {arxiv_id}")
    block = entry.group(1)
    abs_m = _ABS.search(block)
    version = int(abs_m.group(2)) if abs_m and abs_m.group(2) else 1
    updated = re.search(r"<updated>(.*?)</updated>", block, re.S)
    title = re.search(r"<title>(.*?)</title>", block, re.S)
    return {
        "arxiv_id": abs_m.group(1) if abs_m else arxiv_id,
        "version": version,
        "updated": (updated.group(1).strip() if updated else ""),
        "title": " ".join(title.group(1).split()) if title else "",
    }


def pdf_url(arxiv_id: str, version: int | None = None) -> str:
    return f"{PDF}/{arxiv_id}" + (f"v{version}" if version else "")


def check(paper: Any) -> dict[str, Any]:
    """Is there a newer version? Never raises; reports instead.

    Returns known=False when the paper isn't an arXiv paper at all, which is
    not a failure — most papers aren't.
    """
    arxiv_id, have = extract_id(paper)
    if not arxiv_id:
        return {"known": False, "arxiv_id": "", "have": None, "latest": None,
                "update_available": False, "error": ""}
    try:
        info = latest(arxiv_id)
    except ArxivError as e:
        return {"known": True, "arxiv_id": arxiv_id, "have": have, "latest": None,
                "update_available": False, "error": str(e)}
    return {
        "known": True,
        "arxiv_id": info["arxiv_id"],
        "have": have,
        "latest": info["version"],
        "updated": info.get("updated", ""),
        # Unknown local version counts as "newer exists" only above v1, so a
        # freshly fetched v1 paper isn't nagged about an update it already has.
        "update_available": bool(info["version"] > (have or 1)) if have else info["version"] > 1,
        "error": "",
    }


# --- highlight migration -----------------------------------------------------


def _squash(text: str) -> str:
    """Reduce text to lower-case letters and digits, for matching only.

    Highlights are selected in the browser through PDF.js, while the pages they
    are matched against are extracted here with pypdf, and the two disagree
    about whitespace and punctuation spacing — a stored "[ 32 ]" meets a "[32]"
    on the page. Three of fourteen real highlights failed to match for exactly
    that reason. Comparing only the alphanumerics removes the disagreement; a
    60-character window of them is still far too specific to match by accident.
    """
    # NFKC first: PDFs set "first" with an "ﬁ" ligature, which is not in a-z and
    # would be stripped, leaving "rst" — the one real highlight that still
    # failed to match after whitespace was dealt with.
    folded = unicodedata.normalize("NFKC", dehyphenate(text or "")).lower()
    return re.sub(r"[^a-z0-9]+", "", folded)


def _needle(text: str) -> str:
    """The slice of a highlight used to find it again."""
    squashed = _squash(text)
    return squashed[:MATCH_WINDOW] if len(squashed) >= MIN_MATCH_CHARS else squashed


def find_page(needle: str, pages: dict[int, str]) -> int | None:
    """Which page of the new PDF contains this passage, if any."""
    if len(needle) < MIN_MATCH_CHARS:
        return None
    for page in sorted(pages):
        if needle in pages[page]:
            return page
    return None


def migrate(highlights: list[Any], pages: dict[int, str]) -> dict[str, Any]:
    """Re-point highlights at a revised PDF, in place.

    `pages` maps page number -> normalised page text. Returns a report naming
    every highlight that moved or could not be found; nothing is deleted.
    """
    moved, kept, unmatched = [], [], []
    normalised = {n: _squash(t) for n, t in pages.items()}
    for h in highlights:
        source = getattr(h, "text", "") or getattr(h, "note", "")
        found = find_page(_needle(source), normalised)
        if found is None:
            unmatched.append({"id": h.id, "page": h.page,
                              "text": (source or "")[:120]})
            continue
        if h.page == found:
            kept.append(h.id)
            continue
        old_page = h.page
        h.page = found
        # The layout shifted, so the stored rectangles would now sit over the
        # wrong words. Dropping them loses the drawn overlay, not the highlight.
        h.rects = []
        moved.append({"id": h.id, "from": old_page, "to": found,
                      "text": (source or "")[:120]})
    return {"kept": kept, "moved": moved, "unmatched": unmatched,
            "total": len(highlights)}


def page_texts(pdf_path: Any, max_pages: int = 200) -> dict[int, str]:
    """Page number -> text, for matching. Unreadable pages are skipped."""
    from pypdf import PdfReader

    out: dict[int, str] = {}
    try:
        reader = PdfReader(str(pdf_path))
    except Exception:  # noqa: BLE001
        return out
    for i, page in enumerate(reader.pages[:max_pages], start=1):
        try:
            out[i] = page.extract_text() or ""
        except Exception:  # noqa: BLE001
            out[i] = ""
    return out
