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
import unicodedata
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
# A 4-digit publication year, optionally with a disambiguating letter
# ("2019c"), but not part of an arXiv id ("2002.09405"), DOI or ISSN.
# The old ``\b2019\b`` missed "2019c." — such an entry never closed and
# swallowed the next one.
_YEAR = re.compile(r"(?<![\d.:/-])(19[5-9]\d|20[0-4]\d)([a-z]?)(?![\d]|\.\d)")
# A bare page number, alone on its line between entries.
_PAGE_NUMBER_LINE = re.compile(r"^\d{1,4}$")

# Springer's basic author–year style (#189): every entry opens with its
# authors as "Surname Initials" and the year in brackets, "Chiu B, Keogh E,
# Lonardi S (2003) …", "Fanaee Tork H, Bouguelia MR, et al (2020) …", and
# closes on a DOI or a page range rather than a full stop. The head is the
# reliable thing to split on: capitalised name tokens only (no lower-case
# word, no colon), then "(YYYY)" with an optional letter.
_NAME_TOKEN = r"(?:[A-ZÀ-Þ][A-Za-zÀ-ÿ’'.-]*,?|et\s+al\.?,?|and|&)"
_SPRINGER_HEAD = re.compile(
    r"^(?P<names>[A-ZÀ-Þ][A-Za-zÀ-ÿ’'-]+,?(?:\s+" + _NAME_TOKEN + r"){1,40})\s*"
    r"\((?P<year>(?:19|20)\d\d)(?P<letter>[a-z]?)\)\s"
)
# Springer's closing boilerplate, printed after the list.
_PUBLISHER_NOTE = re.compile(r"(?m)^[ \t]*Publisher[’']s Note\b")

MIN_ENTRIES = 3  # below this, a split is more likely a false positive than a parse
MAX_QUERY = 300  # a reference string longer than this adds noise, not signal
MIN_RAW = 25  # authors + title + year never fit in less; shorter is page furniture
_SENTENCE_END = re.compile(r"\.\s*$")
# A page number glued to the last entry on a page: "...i457–i466, 2018. 12"
_TRAILING_PAGENO = re.compile(r"(?<=\.)\s+\d{1,3}\s*$")
# Where a reference stops being authors + title and turns into the venue.
_VENUE_START = re.compile(
    r"\.\s+(?:In\s|In:\s|Proceedings|Proc\.|Advances in|arXiv|CoRR|Journal|Trans\.)"
)
# Accept a lookup only if it plausibly *is* this reference (see _verify).
MIN_TITLE_OVERLAP = 0.6  # with a matching first author or year
STRONG_TITLE_OVERLAP = 0.85  # on its own
SEARCH_CANDIDATES = 5
RESOLVE_CACHE_KIND = "res2"  # bumped: "res" entries were stored unverified


def _norm(text: str) -> str:
    """NFKC-normalise: PDF ligatures ("ﬁngerprints") become plain letters."""
    return unicodedata.normalize("NFKC", text or "")


def _strip_trailing_page_number(raw: str) -> str:
    return _TRAILING_PAGENO.sub("", raw)


def _tokens(text: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]{3,}", _norm(text).lower()))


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


def references_text(pdf_path: Path, max_tail_pages: int = 80) -> str:
    """Return the text after the last References heading, or "" if not found.

    Walks pages from the back and stops at the first page containing a
    references heading, so we extract a handful of pages instead of all of them.
    The limit is generous: a thesis or report can put ten or more pages of
    appendices after its references (a 73-page thesis had its list on page 58,
    out of reach of the old 12). The text stops at the first appendix heading
    after the list.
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
    return _before_appendix(full[last.end():]) if last else ""


# An appendix after the references: "Appendix B", "Appendices", or a lettered
# heading such as "A Supplementary figures": a short line with no year and no
# closing full stop, unlike any line of a reference.
_APPENDIX = re.compile(
    r"(?m)^[ \t]*(?:(?i:appendix|appendices)\b[^\n]{0,60}"
    r"|[A-H][ \t]+[A-Z][a-z]+(?:[ \t]+[\w()/-]+){0,6})[ \t]*$"
)


# How a reference's last line ends: a full stop, a DOI or URL, or page numbers.
_ENDS_ENTRY = re.compile(r"(?:[.)\]]|\d|doi:\s*\S+|https?://\S+)\s*$", re.I)


def _before_appendix(text: str) -> str:
    """Cut the references block at the first appendix heading after its start.

    The heading must follow the end of a reference, so a title that wraps onto
    a line of its own ("LitLLM:" / "A Toolkit for Scientific …") is not one.
    """
    for m in _APPENDIX.finditer(text):
        line = m.group(0).strip()
        if _YEAR.search(line) or line.endswith("."):
            continue
        before = text[: m.start()].rstrip().splitlines()
        if not before or not _ENDS_ENTRY.search(before[-1]):
            continue
        # Only once there is a list before it: never cut the list itself off.
        if len(text[: m.start()].strip()) >= 200:
            return text[: m.start()]
    return text


# --- 2. splitting into entries (pure) ----------------------------------------


def _lead_surname(raw: str) -> str:
    """The first author's surname, lower-cased.

    Used for author–year keys and to check a lookup against the reference.
    Handles both name orders a bibliography uses by taking the first author
    (up to the first comma, " and ", or a full stop that ends a word rather
    than an initial) and keeping its last word of two or more letters:
    "Kipf, T. N., & Welling" -> kipf; "Emmanuel Abbe. Community..." -> abbe;
    "David K. Duvenaud, Dougal..." -> duvenaud (the "K." initial is skipped).
    """
    head = re.split(r",|\s+and\s+|&|(?<=[a-z]{2})\.\s", _norm(raw).strip(), maxsplit=1)[0]
    words = re.findall(r"[A-Za-zÀ-ÿ’'-]{2,}", head)
    # Springer writes "Yeh CM": initials after the surname, without full
    # stops. A last word of 2-3 capitals after a name is those, not the name.
    if len(words) > 1 and re.fullmatch(r"[A-Z]{2,3}", words[-1]):
        words = words[:-1]
    return words[-1].lower() if words else "ref"


def _last_year(raw: str) -> re.Match[str] | None:
    """The publication year: the *last* year-like token, since venue names
    ("Proceedings of the 2014 conference …") and arXiv ids come before it."""
    last = None
    for last in _YEAR.finditer(raw):  # noqa: B007 — we want the final match
        pass
    return last


def _authors_and_year(raw: str) -> tuple[list[str], int | None]:
    year_match = _last_year(raw)
    year = int(year_match.group(1)) if year_match else None
    # Only the first author is parsed reliably; the old capitalised-word scrape
    # returned first names and title words ("Albert", "Emergence", "Science").
    lead = _lead_surname(raw)
    return ([] if lead == "ref" else [lead]), year


def _entry(key: str, raw: str) -> BibEntry:
    raw = _strip_trailing_page_number(dehyphenate(_norm(raw)))
    authors, year = _authors_and_year(raw)
    return BibEntry(key=key, raw=raw, year=year, authors=authors)


# How far a numbered list may skip (an entry whose marker extraction mangled).
_MAX_SKIP = 3


def _in_sequence(matches: list[re.Match[str]]) -> list[re.Match[str]]:
    """Keep the markers that continue the list's numbering (1, 2, 3, …).

    A number at the start of a line that doesn't come next is text, not a new
    entry: a numbered list in an appendix ("1. Model correct", "4. …") after
    reference 51, or "2. Auflage" inside an entry. Kept, those started bogus
    entries that overwrote the real 1–4.
    """
    kept: list[re.Match[str]] = []
    last = 0
    for m in matches:
        n = int(m.group(1))
        if not kept or last < n <= last + _MAX_SKIP:
            kept.append(m)
            last = n
    return kept


def _split_on(marker: re.Pattern[str], text: str) -> list[BibEntry]:
    matches = _in_sequence(list(marker.finditer(text)))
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
        ym = _last_year(e.raw)
        # Keep the letter: "Maron 2019b" and "Maron 2019c" are different works.
        e.key = f"{_lead_surname(e.raw)}{ym.group(1) + ym.group(2) if ym else ''}"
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


def _springer_head(line: str) -> re.Match[str] | None:
    """A Springer-style head at the start of `line`, if it has one: the names
    must include initials ("Chiu B", "Kipf T.N."), so a title line such as
    "Data Mining (2019) …" doesn't count."""
    m = _SPRINGER_HEAD.match(line + " ")
    if m and re.search(r"(?:^|\s)(?:[A-Z]{1,3}|(?:[A-Z]\.){1,3}),?(?:\s|$)", m.group("names")):
        return m
    return None


def _split_springer(text: str) -> list[BibEntry]:
    """Split a list whose entries all open with a Springer-style head (#189).

    These entries close on a DOI or a page range, often with a full stop in the
    middle ("… 3(1):1–27. https://doi." / "org/10.1080/…"), so the
    sentence-end rule of the plain author–year split cuts them in the wrong
    places. Here an entry runs from one head to the next, and nothing else
    splits it. Used only when most entries open this way.
    """
    raw_lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    lines: list[str] = []
    for ln in raw_lines:
        # A head broken inside its year: "Asoh H (2" + "019) Enumerating …".
        broken = lines and re.search(r"\((?:1|2|19|20|20\d|19\d)$", lines[-1])
        if broken and re.match(r"\d{1,3}\)", ln):
            lines[-1] += ln
        else:
            lines.append(ln)
    out: list[BibEntry] = []
    buf: list[str] = []

    def flush() -> None:
        # A DOI or URL broken across lines joins without a space:
        # "https://doi." + "org/10.1080/…", "…5829-" + "2".
        joined = ""
        for part in buf:
            url_cut = re.search(r"(?:https?:/?|doi)\S*[-/.]$", joined)
            range_cut = re.search(r"\d–$", joined) and re.match(r"\d", part)  # "716–" + "723"
            glue = url_cut or range_cut or not joined
            joined = joined + part if glue else f"{joined} {part}"
        raw = dehyphenate(joined)
        buf.clear()
        if len(raw) < MIN_RAW:
            return
        e = _entry("", raw)
        head = _springer_head(e.raw)
        if not head:
            return  # text before the first head: not a reference
        e.year = int(head.group("year"))
        e.authors = [_lead_surname(head.group("names"))]
        e.key = f"{e.authors[0]}{head.group('year')}{head.group('letter')}"
        out.append(e)

    heads = 0
    for ln in lines:
        if _springer_head(ln):
            heads += 1
            flush()
        buf.append(ln)
    flush()
    return out if heads >= MIN_ENTRIES else []


def _springer_if_most(text: str) -> list[BibEntry]:
    """The Springer split, when most of the list is in that style: at least
    half the entries the plain split would find open with a Springer head."""
    entries = _split_springer(text)
    if not entries:
        return []
    plain = _split_author_year(text)
    return entries if len(entries) * 2 >= len(plain) else []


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


def _drop_running_headers(text: str) -> str:
    """Remove page furniture that extraction interleaves with references.

    Running headers ("Dwivedi, Joshi, Luu, … and Bresson", "Benchmarking
    Graph Neural Networks") and bare page numbers otherwise get glued onto the
    next entry ("41 Dwivedi, … Bresson Dominique Beaini, …"), giving it the
    wrong first author. A header repeats on every page; a reference line does
    not, and almost every reference line carries a year or ends a sentence.
    """
    lines = text.splitlines()
    shape = [re.sub(r"\d+", "#", ln.strip()) for ln in lines]
    counts: dict[str, int] = {}
    for sh in shape:
        if sh:
            counts[sh] = counts.get(sh, 0) + 1
    kept = []
    after_page_number = False
    for ln, sh in zip(lines, shape):
        stripped = ln.strip()
        # A number alone on its line that finishes a DOI or URL broken at a
        # dash or slash ("…/s10994-005-5829-" / "2", "…/anthology/D07-" /
        # "1043") is part of the reference, not a page number.
        ends_url = kept and re.search(r"(?:doi|https?:)\S*[-/]$", kept[-1].strip())
        if ends_url and re.fullmatch(r"\d{1,6}", stripped):
            kept.append(ln)
            after_page_number = False
            continue
        if _PAGE_NUMBER_LINE.match(stripped):
            after_page_number = True
            continue
        # A page's running header, printed once here, right after the page
        # number: "Practical exploration of … matrix profile 37", "38 F. Nilsson
        # et al.". It starts or ends with the page number and has no year.
        header_like = (after_page_number and len(stripped) <= 90 and not _YEAR.search(stripped)
                       and re.search(r"^\d{1,4}\s|\s\d{1,4}$", stripped))
        after_page_number = False
        if header_like:
            continue
        if (
            counts.get(sh, 0) >= 2
            and len(stripped) <= 90
            and not _YEAR.search(stripped)
            and not re.search(r"[.?!]$", stripped)
        ):
            continue
        kept.append(ln)
    return "\n".join(kept)


def parse_entries(refs_text: str, prefer: str = "") -> dict[str, Any]:
    """Parse a references block into ``{"style": ..., "entries": [...]}``.

    ``style`` is "numeric", "author-year" or "none". Numeric styles are tried
    first because their markers are unambiguous; the unmarked split is the
    fallback, and anything implausible comes back as "none". ``prefer`` (the
    style the reader says the paper uses) is tried first instead; the others
    still follow, so a wrong hint costs nothing.
    """
    refs_text = _drop_running_headers(_norm(refs_text))
    note = _PUBLISHER_NOTE.search(refs_text)
    if note:
        refs_text = refs_text[: note.start()]
    if refs_text.strip():
        tries = [
            ("numeric", lambda: _split_on(_BRACKET_MARKER, refs_text)),
            ("numeric", lambda: _split_on(_DOTTED_MARKER, refs_text)),
            ("author-year", lambda: _springer_if_most(refs_text)),
            ("author-year", lambda: _split_author_year(refs_text)),
        ]
        tries.sort(key=lambda t: t[0] != prefer)  # stable: the hinted style's first
        for style, split in tries:
            entries = split()
            if _plausible(entries):
                return {"style": style, "entries": [e.as_dict() for e in entries]}
    return {"style": "none", "entries": []}


def parse_pdf(pdf_path: Path, prefer: str = "") -> dict[str, Any]:
    """references_text + parse_entries for a PDF on disk."""
    return parse_entries(references_text(pdf_path), prefer)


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


# Bump whenever parsing changes what it returns: cached parses carry this and
# are re-done when it differs. (Keyed on the PDF's mtime alone, fixes to the
# parser never reached papers parsed before them.)
# v4: Springer author–year heads (#189). v3: lists further from the end, numbering in sequence.
BIB_PARSER_VERSION = 4


def bibliography(project: Any, paper_id: str, pdf_path: Path, prefer: str = "") -> dict[str, Any]:
    """Parsed bibliography for a paper, cached against the PDF's mtime, the
    parser version and the style the reader said it uses (``prefer``)."""
    path = _cache_path(project, "bib", paper_id)
    try:
        stamp = pdf_path.stat().st_mtime_ns
    except OSError:
        return {"style": "none", "entries": []}

    cached = _read_cache(path)
    if (cached and cached.get("stamp") == stamp and cached.get("parser") == BIB_PARSER_VERSION
            and cached.get("prefer", "") == prefer):
        return {k: cached[k] for k in ("style", "entries")}

    parsed = parse_pdf(pdf_path, prefer)
    _write_cache(path, {"stamp": stamp, "parser": BIB_PARSER_VERSION, "prefer": prefer, **parsed})
    return parsed


# End of the author list: a full stop after a surname (two lower-case letters
# or a closing parenthesis), not after an initial like "K.".
_AUTHORS_END = re.compile(r"(?:(?<=[a-z\u00df-\u00ff]{2})|(?<=\)))\.\s+(?=[A-Z0-9\"“‘'])")
_TITLE_END = re.compile(r"[.?!](?=\s+[A-Z(]|\s*$)")
# ACM style puts the year between the author list and the title:
# "A. Andoni and P. Indyk. 2006. Near-optimal hashing …". Left in place, the
# first segment after the authors is just "2006" — too short to be a title, so
# every reference in such a paper lost its title and fell back to full-text
# search, which ranks reference strings poorly.
_LEADING_YEAR = re.compile(r"^(?:19[5-9]\d|20[0-4]\d)[a-z]?\s*\.\s+")


def extract_title(raw: str) -> str | None:
    """Best-effort title from "Authors. Title. Venue, year." references.

    Not stored on ``BibEntry`` (see its docstring): it is only a search hint.
    A wrong guess costs nothing, because every hit is still checked by
    ``_verify`` against the whole raw string.
    """
    raw = _norm(raw)
    m = _AUTHORS_END.search(raw)
    if not m:
        return None
    rest = _LEADING_YEAR.sub("", raw[m.end():])
    # Stop at the venue when it is named. _TITLE_END needs a capital after the
    # full stop, which lower-case venues ("arXiv", "bioRxiv") don't give, so the
    # title would otherwise run on into "… systems. arXiv preprint arXiv:…".
    venue = _VENUE_START.search(rest)
    if venue:
        rest = rest[: venue.start() + 1]  # keep the stop for _TITLE_END to anchor on
    e = _TITLE_END.search(rest)
    title = (rest[: e.start() + (1 if rest[e.start()] in "?!" else 0)] if e else rest).strip()
    title = re.sub(r"([’”'\"])(?=\w)", r"\1 ", title)  # "‘small-world’networks"
    title = re.sub(r"[“”‘’\"]", "", title).strip()
    return title if len(title) >= 12 else None


def search_query(raw: str) -> str:
    """Authors + title only: venue boilerplate ("In Advances in Neural
    Information Processing Systems …") swamps OpenAlex's relevance ranking."""
    raw = _norm(raw).strip()
    m = _VENUE_START.search(raw)
    head = raw[: m.start()] if m and m.start() > 20 else raw
    return head[:MAX_QUERY]


def _verify(raw: str, cand: dict[str, Any]) -> bool:
    """Is this OpenAlex hit really the referenced work?

    OpenAlex always returns *something*. Taking the top hit blindly sent a
    Duvenaud et al. reference to "Hyperbolic Graph Neural Networks" (shared
    words: graph, neural, networks, NeurIPS). Require most of the candidate's
    title to appear in the reference, plus a matching first author or year,
    unless the title match alone is near-total.
    """
    title = _tokens(cand.get("title") or "")
    if not title:
        return False
    overlap = len(title & _tokens(raw)) / len(title)
    if overlap >= STRONG_TITLE_OVERLAP:
        return True
    if overlap < MIN_TITLE_OVERLAP:
        return False
    lead = _lead_surname(raw)
    authors = [_norm(a).lower() for a in cand.get("authors") or []]
    author_ok = bool(authors) and lead != "ref" and lead in authors[0]
    year_m = _last_year(raw)
    year_ok = bool(year_m and cand.get("year")) and (
        abs(int(year_m.group(1)) - int(cand["year"])) <= 1
    )
    return author_ok or year_ok


def resolve(project: Any, query: str, *, allow_network: bool = True) -> dict[str, Any]:
    """Resolve a reference string to OpenAlex metadata.

    Returns ``{"found": bool, ...metadata}``. Only a *verified* hit counts as
    found (see ``_verify``); otherwise the card falls back to the raw string. A
    definitive "no match" is cached so we don't ask again; a *network failure*
    is not, so the lookup retries once the machine is back online. Never raises.
    """
    query = _strip_trailing_page_number(_norm(query).strip())
    if not query:
        return {"found": False, "error": "empty query"}

    path = _cache_path(project, RESOLVE_CACHE_KIND, query)
    cached = _read_cache(path)
    if cached is not None:
        return {**cached, "cached": True}

    if not allow_network:
        return {"found": False, "error": "not cached", "cached": False}

    from . import openalex

    # Title search first: OpenAlex's full-text search ranks whole reference
    # strings poorly (on a real paper it missed even Kipf & Welling's GCN),
    # while title matching finds most references. Full-text search is the
    # fallback for references whose title can't be parsed or isn't matched.
    attempts: list[tuple[str, bool]] = []
    title = extract_title(query)
    if title:
        attempts.append((title, True))
    attempts.append((search_query(query), False))

    best = None
    try:
        for q, title_only in attempts:
            hits = openalex.search(
                q, limit=SEARCH_CANDIDATES, oa_only=False, title_only=title_only
            )
            best = next((h for h in hits if _verify(query, h)), None)
            if best:
                break
    except openalex.OpenAlexError as e:
        # Transient: do not cache, so it can succeed later.
        return {"found": False, "error": str(e), "cached": False}

    payload: dict[str, Any] = {"found": True, **best} if best else {"found": False}
    _write_cache(path, payload)
    return {**payload, "cached": False}


# --- BibTeX for the card's "Copy BibTeX" ------------------------------------


def to_bibtex(rec: dict[str, Any]) -> str:
    """A single BibTeX entry for a resolved record.

    Thin wrapper over storage.bibtex, which owns the format (#59) — escaping,
    entry-type choice and title brace-protection live in one place.
    """
    from ..storage import bibtex

    return bibtex.to_bibtex(bibtex.record_to_paper(rec))
