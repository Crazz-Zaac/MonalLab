"""Bibliography parsing and citation resolution for the reader's hover cards.

Three separable pieces, deliberately kept independent so each can be replaced:

1. **Find the references section** in a PDF (``references_text``). Reads pages
   from the back so a long paper doesn't cost a full text extraction.
2. **Split it into entries** (``parse_entries``) — pure string work, unit-tested
   without any PDF. Numeric styles (``[12]``, ``12.``) are detected reliably;
   author–year falls back to a hanging-indent heuristic. This is the piece a
   real layout model (GROBID) would replace later.
3. **Resolve an entry to metadata** (``resolve``) via the OpenAlex client, with
   every answer cached on disk under ``.monal/`` so a citation is looked up at
   most once and cards keep working offline afterwards.

Nothing here raises on a failed lookup: the reader must never block on the
network, so a miss degrades to the raw bibliography string.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .. import config
from ..core.text import dehyphenate

# "References", "Bibliography", optionally numbered ("6 References") and
# optionally letter-spaced ("R E F E R E N C E S"), alone on its own line.
_HEADING = re.compile(
    r"(?mi)^[ \t]*(?:\d+\.?[ \t]+)?"
    r"(?:references?(?:[ \t]+cited)?|bibliography|r\s?e\s?f\s?e\s?r\s?e\s?n\s?c\s?e\s?s)"
    r"[ \t]*:?[ \t]*$"
)
# Entry markers: "[12] ..." or "12. ..." at the start of a line.
_BRACKET_MARKER = re.compile(r"(?m)^[ \t]*\[(\d{1,3})\][ \t]*")
_DOTTED_MARKER = re.compile(r"(?m)^[ \t]*(\d{1,3})\.[ \t]+(?=[A-Z\"'(])")
# A 4-digit year that looks like a publication year.
_YEAR = re.compile(r"\b(19[5-9]\d|20[0-4]\d)\b")

MIN_ENTRIES = 3  # below this, a split is more likely a false positive than a parse
MAX_QUERY = 300  # a reference string longer than this adds noise, not signal
MIN_RAW = 25  # authors + title + year never fit in less; shorter is page furniture
_SENTENCE_END = re.compile(r"\.\s*$")


@dataclass
class BibEntry:
    """One parsed bibliography entry.

    ``key`` is what an in-text marker resolves to: the number for numeric
    styles, or ``surnameYEAR`` (e.g. ``kipf2017``) for author–year styles.

    There is deliberately no parsed ``title``: guessing which segment of a
    reference is the title is unreliable (author lists written out in full read
    exactly like titles), and we don't need it. Lookups search the whole raw
    string, which OpenAlex ranks well, and the card shows the *resolved* title.
    """

    key: str
    raw: str
    year: int | None = None
    authors: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)

    def query(self) -> str:
        """The string to look this entry up with."""
        return self.raw[:MAX_QUERY]


# --- 1. locating the references section --------------------------------------


def _page_text(page: Any) -> str:
    try:
        return page.extract_text() or ""
    except Exception:  # noqa: BLE001 — a single unreadable page must not stop us
        return ""


def references_text(pdf_path: Path, max_tail_pages: int = 12) -> str:
    """Return the text after the last References heading, or "" if not found.

    Walks pages from the back and stops at the first page containing a
    references heading, so we extract a handful of pages instead of all of them.
    """
    from pypdf import PdfReader

    try:
        reader = PdfReader(str(pdf_path))
        n = len(reader.pages)
    except Exception:  # noqa: BLE001 — unreadable/encrypted PDF: no bibliography
        return ""

    chunks: list[str] = []
    for i in range(n - 1, max(-1, n - 1 - max_tail_pages), -1):
        text = _page_text(reader.pages[i])
        chunks.append(text)
        if _HEADING.search(text):
            break
    full = "\n".join(reversed(chunks))

    last = None
    for last in _HEADING.finditer(full):  # noqa: B007 — we want the final match
        pass
    return full[last.end():] if last else ""


# --- 2. splitting into entries (pure) ----------------------------------------


def _lead_surname(raw: str) -> str:
    """The first author's surname, for an author–year key.

    Handles both orders a bibliography uses, by taking the words before the
    first comma or period and keeping the last one:
    "Kipf, T. N., & Welling" -> Kipf; "Emmanuel Abbe. Community..." -> Abbe;
    "Radhakrishna Achanta, Appu Shaji..." -> Achanta.
    """
    head = re.split(r"[,.]", raw.strip(), maxsplit=1)[0]
    words = re.findall(r"[A-Za-z’'-]{2,}", head)
    return words[-1].lower() if words else "ref"


def _authors_and_year(raw: str) -> tuple[list[str], int | None]:
    year_match = _YEAR.search(raw)
    year = int(year_match.group(1)) if year_match else None
    head = raw[: year_match.start()] if year_match else raw[:120]
    surnames = re.findall(r"\b([A-Z][a-z]{2,})\b", head)
    return surnames[:8], year


def _entry(key: str, raw: str) -> BibEntry:
    raw = dehyphenate(raw)
    authors, year = _authors_and_year(raw)
    return BibEntry(key=key, raw=raw, year=year, authors=authors)


def _split_on(marker: re.Pattern[str], text: str) -> list[BibEntry]:
    matches = list(marker.finditer(text))
    if len(matches) < MIN_ENTRIES:
        return []
    out: list[BibEntry] = []
    for i, m in enumerate(matches):
        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        body = text[m.end(): end].strip()
        if body:
            out.append(_entry(m.group(1), body))
    return out


def _split_author_year(text: str) -> list[BibEntry]:
    """Split an unmarked (author–year) bibliography into entries.

    These lists have no markers, and in extracted text they have no blank lines
    or usable indentation either, so entry *starts* can't be recognised by name
    shape — real bibliographies use both "Kipf, T. N." and "Emmanuel Abbe."
    order. Entry *ends* are more regular: a reference carries a year and closes
    on a full stop. So we accumulate lines and close once the entry has a year
    and the line ends a sentence.

    Requiring only that the year appear *somewhere* in the entry (rather than at
    the very end) matters: references often trail the year with an ISSN, DOI or
    page range — "… November 2012. ISSN 0162-8828." — and anchoring on the year
    merged those entries into the next one.
    """
    out: list[BibEntry] = []
    buf: list[str] = []

    def flush() -> None:
        raw = dehyphenate(" ".join(buf))
        buf.clear()
        # Page numbers and running headers land between entries; they are far
        # too short to be references, so drop them rather than emit a card.
        if len(raw) < MIN_RAW:
            return
        e = _entry("", raw)
        e.key = f"{_lead_surname(raw)}{e.year or ''}"
        out.append(e)

    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        buf.append(stripped)
        if _SENTENCE_END.search(stripped) and _YEAR.search(" ".join(buf)):
            flush()
    flush()  # a trailing entry that never closed
    return out


def _plausible(entries: list[BibEntry]) -> bool:
    """Reject a parse that clearly isn't a bibliography.

    A wrong parse is worse than none: it would hang cards off text that isn't a
    citation. Real references carry a year and have some substance, so require
    most entries to look that way.
    """
    if len(entries) < MIN_ENTRIES:
        return False
    with_year = sum(1 for e in entries if e.year)
    long_enough = sum(1 for e in entries if len(e.raw) >= 30)
    return with_year >= len(entries) * 0.6 and long_enough >= len(entries) * 0.6


def parse_entries(refs_text: str) -> dict[str, Any]:
    """Parse a references block into ``{"style": ..., "entries": [...]}``.

    ``style`` is "numeric", "author-year" or "none". Numeric styles are tried
    first because their markers are unambiguous; the unmarked split is the
    fallback, and anything implausible comes back as "none".
    """
    if refs_text.strip():
        for style, entries in (
            ("numeric", _split_on(_BRACKET_MARKER, refs_text)),
            ("numeric", _split_on(_DOTTED_MARKER, refs_text)),
            ("author-year", _split_author_year(refs_text)),
        ):
            if _plausible(entries):
                return {"style": style, "entries": [e.as_dict() for e in entries]}
    return {"style": "none", "entries": []}


def parse_pdf(pdf_path: Path) -> dict[str, Any]:
    """references_text + parse_entries for a PDF on disk."""
    return parse_entries(references_text(pdf_path))


# --- 3. resolving an entry to metadata (cached) ------------------------------


def _cache_dir(project: Any) -> Path:
    return project.root / config.INDEX_DIR / "citecache"


def _cache_path(project: Any, kind: str, token: str) -> Path:
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()[:20]
    return _cache_dir(project) / f"{kind}-{digest}.json"


def _read_cache(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 — a corrupt cache entry is just a miss
        return None


def _write_cache(path: Path, payload: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass  # cache is an optimisation; never fail the request over it


def bibliography(project: Any, paper_id: str, pdf_path: Path) -> dict[str, Any]:
    """Parsed bibliography for a paper, cached against the PDF's mtime."""
    path = _cache_path(project, "bib", paper_id)
    try:
        stamp = pdf_path.stat().st_mtime_ns
    except OSError:
        return {"style": "none", "entries": []}

    cached = _read_cache(path)
    if cached and cached.get("stamp") == stamp:
        return {k: cached[k] for k in ("style", "entries")}

    parsed = parse_pdf(pdf_path)
    _write_cache(path, {"stamp": stamp, **parsed})
    return parsed


def resolve(project: Any, query: str, *, allow_network: bool = True) -> dict[str, Any]:
    """Resolve a reference string to OpenAlex metadata.

    Returns ``{"found": bool, ...metadata}``. A definitive "no match" is cached
    so we don't ask again; a *network failure* is not, so the lookup retries
    once the machine is back online. Never raises.
    """
    query = (query or "").strip()
    if not query:
        return {"found": False, "error": "empty query"}

    path = _cache_path(project, "res", query)
    cached = _read_cache(path)
    if cached is not None:
        return {**cached, "cached": True}

    if not allow_network:
        return {"found": False, "error": "not cached", "cached": False}

    from . import openalex

    try:
        hits = openalex.search(query, limit=1, oa_only=False)
    except openalex.OpenAlexError as e:
        # Transient: do not cache, so it can succeed later.
        return {"found": False, "error": str(e), "cached": False}

    payload: dict[str, Any] = {"found": False} if not hits else {"found": True, **hits[0]}
    _write_cache(path, payload)
    return {**payload, "cached": False}


# --- BibTeX for the card's "Copy BibTeX" ------------------------------------
# Minimal on purpose; #59 owns full BibTeX/Zotero export and will generalise it.

_BIBTEX_ESCAPE = {"&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#", "_": r"\_"}


def _bibtex_value(value: str) -> str:
    return "".join(_BIBTEX_ESCAPE.get(ch, ch) for ch in value)


def to_bibtex(rec: dict[str, Any]) -> str:
    """A single BibTeX entry for a resolved record."""
    key = rec.get("paper_id") or "unknown"
    fields: list[tuple[str, str]] = []
    if rec.get("title"):
        fields.append(("title", rec["title"]))
    if rec.get("authors"):
        fields.append(("author", " and ".join(rec["authors"])))
    if rec.get("year"):
        fields.append(("year", str(rec["year"])))
    if rec.get("venue"):
        fields.append(("journal", rec["venue"]))
    if rec.get("doi"):
        fields.append(("doi", rec["doi"]))
    if rec.get("oa_url"):
        fields.append(("url", rec["oa_url"]))
    body = ",\n".join(f"  {name} = {{{_bibtex_value(val)}}}" for name, val in fields)
    return f"@article{{{key},\n{body}\n}}\n"
