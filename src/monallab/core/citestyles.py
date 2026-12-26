"""Format references in a citation style: APA, Vancouver, IEEE, … (#156).

Styles are Citation Style Language (CSL) files: six bundled under
``data/csl`` (CC BY-SA 3.0, credited there), plus any ``.csl`` the user puts
in ``<project>/styles/``. They are rendered with citeproc-py (BSD-2-Clause);
citeproc-js, which Citation.js uses, is CPAL/AGPL, and MonalLab keeps AGPL
code out. Everything runs offline: the styles are vendored and citeproc-py
carries its own locales.
"""
from __future__ import annotations

import html
import re
import warnings
from functools import lru_cache
from pathlib import Path
from typing import Any

BUNDLED_DIR = Path(__file__).resolve().parent.parent / "data" / "csl"
DEFAULT_STYLE = "apa"
# The bundled styles, in the order a picker shows them.
BUNDLED = ["apa", "vancouver", "ieee", "chicago-author-date",
           "harvard-cite-them-right", "nature"]
_PARTICLES = {"van", "von", "der", "den", "de", "del", "della", "di", "da", "du",
              "le", "la", "dos", "das"}
_CONFERENCE = re.compile(
    r"conference|proceedings|workshop|symposium|neural information processing systems"
    r"|\b(?:iclr|neurips|nips|icml|cvpr|iccv|eccv|kdd|aaai|ijcai|acl|emnlp|naacl|sigir|www)\b",
    re.I)


class StyleError(ValueError):
    """An unknown style, or a .csl file that can't be read."""


class CiteprocMissing(RuntimeError):
    """citeproc-py isn't installed (it comes with the `web` extra)."""


def _style_title(path: Path) -> str:
    try:
        head = path.read_text(encoding="utf-8", errors="replace")[:4000]
    except OSError:
        return path.stem
    m = re.search(r"<title>([^<]+)</title>", head)
    return html.unescape(m.group(1)).strip() if m else path.stem


def _user_dir(project: Any) -> Path:
    return Path(project.root) / "styles"


def list_styles(project: Any) -> list[dict[str, Any]]:
    """The styles to choose from: the bundled ones, then the project's own."""
    out = [{"id": sid, "title": _style_title(BUNDLED_DIR / f"{sid}.csl"), "bundled": True}
           for sid in BUNDLED]
    d = _user_dir(project)
    if d.is_dir():
        for p in sorted(d.glob("*.csl")):
            out.append({"id": f"project:{p.stem}", "title": _style_title(p), "bundled": False})
    return out


def _style_path(project: Any, style_id: str) -> Path:
    if style_id in BUNDLED:
        return BUNDLED_DIR / f"{style_id}.csl"
    if style_id.startswith("project:"):
        stem = style_id.split(":", 1)[1]
        if re.fullmatch(r"[\w.-]{1,120}", stem):
            p = _user_dir(project) / f"{stem}.csl"
            if p.is_file():
                return p
    raise StyleError(f"no citation style {style_id!r}")


@lru_cache(maxsize=16)
def _load(path: str, mtime: float) -> Any:  # mtime: a changed file is read again
    try:
        from citeproc import CitationStylesStyle
    except ImportError as e:  # pragma: no cover - depends on the install
        raise CiteprocMissing(
            "citation styles need citeproc-py: pip install 'monallab[web]'") from e
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            return CitationStylesStyle(path, validate=False)
    except Exception as e:  # noqa: BLE001 - lxml or citeproc on a broken file
        raise StyleError(f"can't read the style {Path(path).name}: {e}") from e


# --- a library paper (or a looked-up work) as CSL data ------------------------------

def _name(raw: str) -> dict[str, str]:
    """"Thomas N. Kipf", "Kipf, Thomas N.", "Ludwig van der Maaten" -> CSL name."""
    raw = re.sub(r"\s+", " ", raw or "").strip()
    # "Anne‐Laure" with U+2010 (Crossref and OpenAlex use it): citeproc only
    # splits initials at an ASCII hyphen, and would give "A." for "A.-L.".
    raw = raw.replace("\u2010", "-").replace("\u2011", "-")
    if "," in raw:
        family, given = (s.strip() for s in raw.split(",", 1))
        return {"family": family, "given": given} if given else {"literal": family}
    parts = raw.split(" ")
    if len(parts) == 1:
        return {"literal": raw}
    i = len(parts) - 1
    while i > 1 and parts[i - 1].lower() in _PARTICLES:  # "van der Maaten"
        i -= 1
    return {"family": " ".join(parts[i:]), "given": " ".join(parts[:i])}


_SMALL = {"a", "an", "and", "as", "at", "by", "for", "in", "of", "on", "or", "the", "to"}

# Acronyms a lower-case venue may start with: "ieee transactions on …" is
# "IEEE Transactions on …", not "Ieee Transactions on …".
_ACRONYMS = {w.lower(): w for w in (
    "IEEE", "ACM", "SIAM", "PLOS", "BMC", "JMLR", "AAAI", "IJCAI", "ICML", "ICLR",
    "CVPR", "ICCV", "ECCV", "KDD", "SIGIR", "SIGKDD", "SIGMOD", "VLDB", "WWW", "ACL",
    "EMNLP", "NAACL", "NeurIPS", "NIPS", "AISTATS", "UAI", "COLT", "IJCNN", "ICASSP")}


def _venue_case(venue: str) -> str:
    """"neural information processing systems" -> "Neural Information Processing
    Systems". The styles print a venue as given, and OpenAlex has some in lower
    case; a venue with any capital ("Genome biology", "IEEE Access") is kept."""
    if venue != venue.lower():
        return venue
    words = venue.split(" ")
    return " ".join(_ACRONYMS[w] if w in _ACRONYMS
                    else w if (i and w in _SMALL) else w[:1].upper() + w[1:]
                    for i, w in enumerate(words))


def csl_item(item_id: str, rec: dict[str, Any]) -> dict[str, Any]:
    """A paper's fields (title, authors, year, venue, doi) as a CSL-JSON item."""
    venue = _venue_case(re.sub(r"\s+", " ", rec.get("venue") or "").strip())
    arxiv = bool(re.search(r"\barxiv\b", venue, re.I))
    if venue and _CONFERENCE.search(venue):
        kind = "paper-conference"
    elif venue and not arxiv:
        kind = "article-journal"
    else:
        kind = "article"  # a preprint, or nothing known
    out: dict[str, Any] = {"id": item_id, "type": kind, "title": (rec.get("title") or "").strip()}
    authors = [a for a in (rec.get("authors") or []) if isinstance(a, str) and a.strip()]
    if authors:
        out["author"] = [_name(a) for a in authors]
    if isinstance(rec.get("year"), int):
        out["issued"] = {"date-parts": [[rec["year"]]]}
    if arxiv:
        # A preprint server is the publisher, not a journal: APA gives
        # "Title. arXiv. https://doi.org/…", where a container gave "In arXiv".
        out["publisher"] = "arXiv"
    elif venue:
        out["container-title"] = venue
    doi = (rec.get("doi") or "").strip().removeprefix("https://doi.org/")
    if doi:
        out["DOI"] = doi
    for key in ("volume", "issue", "page"):
        if rec.get(key):
            out[key] = str(rec[key])
    # OpenAlex often gives a proceedings paper its year as the volume ("CVPR",
    # volume "2016"): the styles then print "CVPR, 2016, 770–778" as if it were
    # a volume. A journal may number volumes by year, so only for a conference.
    if kind == "paper-conference" and out.get("volume") == str(rec.get("year")):
        del out["volume"]
    return out


# --- volume, issue and pages, which the library doesn't keep ---------------------

def biblio(project: Any, doi: str, *, allow_network: bool = True) -> dict[str, str]:
    """A DOI's volume, issue and pages from OpenAlex, cached. Without them the
    styles call a journal article "in press" (Harvard) or "ahead of print"
    (Chicago). {} when unknown, offline and not cached, or not found."""
    from ..ingest import openalex
    from ..ingest.citations import _cache_path, _read_cache, _write_cache

    doi = (doi or "").strip().lower().removeprefix("https://doi.org/")
    if not doi:
        return {}
    path = _cache_path(project, "biblio", doi)
    cached = _read_cache(path)
    if cached is not None:
        return {k: v for k, v in cached.items() if isinstance(v, str) and v}
    if not allow_network:
        return {}
    try:
        work = openalex.work_by_doi(doi)
    except openalex.OpenAlexError:
        return {}  # not cached: asked again next time, once back online
    b = (work or {}).get("biblio") or {}
    first, last = (b.get("first_page") or "").strip(), (b.get("last_page") or "").strip()
    out = {
        "volume": (b.get("volume") or "").strip(),
        "issue": (b.get("issue") or "").strip(),
        "page": f"{first}–{last}" if first and last and last != first else first,
    }
    out = {k: v for k, v in out.items() if v}
    _write_cache(path, out)  # a miss too: it won't be asked again
    return out


def with_biblio(project: Any, rec: dict[str, Any], *, allow_network: bool = True) -> dict[str, Any]:
    """`rec` with volume, issue and pages filled in where it lacks them."""
    if rec.get("doi") and not (rec.get("volume") or rec.get("page")):
        return {**biblio(project, rec["doi"], allow_network=allow_network), **{
            k: v for k, v in rec.items() if v not in (None, "")}}
    return rec


# --- rendering -------------------------------------------------------------------------

_NUMBER = re.compile(r"^\s*(?:\[\d+\]|\d+\.)\s*")
# The only markup citeproc-py's HTML formatter writes: these, once escaped,
# are put back; everything else stays text.
_FORMATTER_TAG = re.compile(
    r"&lt;/?(?:i|b|l|u|sup|sub)&gt;"
    r"|&lt;span style=&quot;font-variant:small-caps;&quot;&gt;|&lt;/span&gt;")


def _safe_html(s: str) -> str:
    """citeproc-py's HTML formatter doesn't escape the fields it formats: a
    title such as "A <img src=x onerror=…> study" (an OpenAlex record, a BibTeX
    import) came out as markup, and the page shows this HTML. Escape it all,
    then put back only the formatter's own tags. Unescaped first, so what the
    style itself escaped ("&amp;") isn't escaped twice."""
    escaped = html.escape(html.unescape(s), quote=True)
    return _FORMATTER_TAG.sub(lambda m: html.unescape(m.group(0)), escaped)


def _tidy(s: str, html_out: bool) -> str:
    s = re.sub(r"\s+", " ", s).strip()
    if html_out:
        s = _safe_html(s)
        s = s.replace(".</i>.", ".</i>")  # "<i>et al.</i>." (a citeproc-py quirk)
    return s


def _render(style: Any, items: list[dict[str, Any]]) -> dict[str, list[str]]:
    from citeproc import Citation, CitationItem, CitationStylesBibliography, formatter
    from citeproc.source.json import CiteProcJSON

    out: dict[str, list[str]] = {}
    for name, fmt in (("text", formatter.plain), ("html", formatter.html)):
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            bib = CitationStylesBibliography(style, CiteProcJSON(items), fmt)
            for it in items:
                bib.register(Citation([CitationItem(it["id"])]))
            out[name] = [str(e) for e in bib.bibliography()]
    return out


def format_one(project: Any, style_id: str, item: dict[str, Any]) -> dict[str, str]:
    """One reference, as copied on its own: no [n] or "1." in front."""
    path = _style_path(project, style_id)
    style = _load(str(path), path.stat().st_mtime)
    r = _render(style, [item])
    out = {}
    for k in ("text", "html"):
        s = r[k][0] if r[k] else ""
        num = _NUMBER.match(s)
        out[k] = _tidy(s[num.end():] if num else s, k == "html")
    return out


@lru_cache(maxsize=32)
def _numbered(path: str, mtime: float) -> bool:
    """Does the style number its reference list ([1], 1.)? Read from the
    file: the bibliography's layout uses the citation-number variable."""
    text = Path(path).read_text(encoding="utf-8", errors="replace")
    bib = text[text.find("<bibliography"):]
    return 'variable="citation-number"' in bib


def _author_date_key(item: dict[str, Any]) -> tuple:
    a = (item.get("author") or [{}])[0]
    name = a.get("family") or a.get("literal") or item.get("title") or ""
    year = ((item.get("issued") or {}).get("date-parts") or [[9999]])[0][0]
    return (name.lower(), year, (item.get("title") or "").lower())


def format_bibliography(
    project: Any, style_id: str, items: list[dict[str, Any]]
) -> list[dict[str, str]]:
    """A reference list in the style's order: a numbered style (Vancouver,
    IEEE, Nature) in the order given, numbered, with a space after the number;
    an author-date style (APA, Chicago, Harvard) by first author, then year.
    citeproc-py doesn't apply a style's sort, so the author-date order is
    done here."""
    path = _style_path(project, style_id)
    mtime = path.stat().st_mtime
    style = _load(str(path), mtime)
    if not _numbered(str(path), mtime):
        items = sorted(items, key=_author_date_key)
    r = _render(style, items)
    out = []
    for text, markup in zip(r["text"], r["html"]):
        pair = {}
        for k, s in (("text", text), ("html", markup)):
            num = _NUMBER.match(s)
            if num:
                s = num.group(0).strip() + " " + s[num.end():]
            pair[k] = _tidy(s, k == "html")
        out.append(pair)
    return out
