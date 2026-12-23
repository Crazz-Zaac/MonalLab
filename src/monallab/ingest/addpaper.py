"""Adding a paper from the app (#143): find it on OpenAlex, or bring its PDF.

Three ways in, one place:

* ``classify`` reads whatever was typed or pasted: a title or author, a DOI or
  doi.org link, an arXiv id or link, an OpenAlex id, a Google Scholar link
  (whose ``q=`` is the search), or BibTeX / CSL-JSON (imported as before, #59).
* ``find`` looks it up on OpenAlex and marks results already in the library.
  Adding one goes through ``/api/citations/add`` with its OpenAlex id (#113),
  which also fetches its PDF.
* ``stage`` / ``identify`` take an uploaded PDF: it is kept under
  ``.monal/uploads/`` until you confirm, and its DOI, arXiv id and title are
  read from the file itself. Nothing is sent anywhere by these two; looking the
  details up on OpenAlex is a separate, explicit step (for a private paper,
  only on request).

Google Scholar has no API, and scraping it is against its terms; its
"Cite → BibTeX" export, or a link carrying the title, is how it comes in.
"""

from __future__ import annotations

import re
import secrets
import time
import urllib.parse
from pathlib import Path
from typing import Any

from .. import config
from . import arxiv, openalex

# A DOI as it appears in text or a link; trailing punctuation is not part of it.
_DOI = re.compile(r"\b(10\.\d{4,9}/[^\s\"<>{}]+)", re.I)
_OPENALEX = re.compile(r"^(?:https?://(?:api\.)?openalex\.org/(?:works/)?)?(W\d{3,})$", re.I)
_ARXIV_BARE = re.compile(r"^((?:\d{4}\.\d{4,5})|(?:[a-z-]+/\d{7}))(?:v\d+)?$", re.I)
_SCHOLAR = re.compile(r"^https?://scholar\.google\.[a-z.]+/", re.I)
_ARXIV_URL = re.compile(
    r"arxiv\.org/(?:abs|pdf|html)/((?:\d{4}\.\d{4,5})|(?:[a-z-]+/\d{7}))(?:v\d+)?", re.I)

MAX_PDF_BYTES = 200 * 1024 * 1024
UPLOAD_TTL = 24 * 3600  # an upload never confirmed is cleared after a day
_TOKEN = re.compile(r"^[0-9a-f]{16}$")
MAX_TITLE = 300


class AddError(ValueError):
    """What was given can't be used; the message says why, for the person."""


def _clean_doi(doi: str) -> str:
    return doi.rstrip(".,;:)]}'\"").strip()


def classify(text: str) -> dict[str, str]:
    """What kind of thing was pasted, and the value to look up."""
    t = (text or "").strip()
    if not t:
        return {"kind": "empty", "value": ""}
    if t.startswith("@") or t.startswith("[{") or t.startswith('{"'):
        return {"kind": "bibtex", "value": t}
    if _SCHOLAR.match(t):
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(t).query)
        q = (qs.get("q") or qs.get("as_q") or [""])[0].strip()
        # A "cluster=" or "cites=" link names no paper we can look up.
        if not q:
            return {"kind": "scholar", "value": ""}
        return {"kind": "text", "value": q, "via": "scholar"}
    m = _DOI.search(t)
    if m and (len(t) < 200 or t.lower().startswith(("http", "doi", "10."))):
        doi = _clean_doi(m.group(1))
        return {"kind": "doi", "value": doi}
    m = _ARXIV_URL.search(t) or arxiv._ID_MARKED.search(t)
    if m and len(t) < 120:
        return {"kind": "arxiv", "value": m.group(1)}
    m = _OPENALEX.match(t)
    if m:
        return {"kind": "openalex", "value": m.group(1).upper()}
    m = _ARXIV_BARE.match(t)
    if m:
        return {"kind": "arxiv", "value": m.group(1)}
    return {"kind": "text", "value": re.sub(r"\s+", " ", t)[:500]}


def _record(work: dict[str, Any]) -> dict[str, Any]:
    rec = openalex._normalize(work)
    rec["openalex_id"] = openalex.short_id(work.get("id"))
    rec["cited_by_count"] = work.get("cited_by_count") or 0
    rec["has_free_pdf"] = bool(rec.get("pdf_url") or rec.get("oa_url") or rec.get("is_oa"))
    return rec


def library_index(project: Any) -> dict[str, Any]:
    """What the library already has, by id, DOI and arXiv id."""
    from ..schemas import load_sidecar

    ids: set[str] = set()
    dois: dict[str, str] = {}
    arx: dict[str, str] = {}
    for sc, _tier in project.iter_sidecars():
        ids.add(sc.stem)
        try:
            paper = load_sidecar(sc)
        except Exception:  # noqa: BLE001 (a broken sidecar is not a match)
            continue
        if paper.doi:
            dois[paper.doi.lower()] = sc.stem
        aid, _v = arxiv.extract_id(paper)
        if aid:
            arx[aid.lower()] = sc.stem
    return {"ids": ids, "doi": dois, "arxiv": arx}


def in_library(rec: dict[str, Any], idx: dict[str, Any]) -> str:
    """The paper_id of the library's copy of this record, or ""."""
    doi = (rec.get("doi") or "").lower()
    if doi and doi in idx["doi"]:
        return idx["doi"][doi]
    m = arxiv._ID_MARKED.search(doi)  # an arXiv DOI: 10.48550/arxiv.2003.00982
    if m and m.group(1).lower() in idx["arxiv"]:
        return idx["arxiv"][m.group(1).lower()]
    if rec.get("paper_id") in idx["ids"]:
        return rec["paper_id"]
    return ""


def find(project: Any, text: str, limit: int = 8) -> dict[str, Any]:
    """Look up what was pasted on OpenAlex. Raises OpenAlexError when offline."""
    what = classify(text)
    kind, value = what["kind"], what["value"]
    if kind == "empty":
        raise AddError("type a title, author, DOI or arXiv id")
    if kind == "bibtex":
        raise AddError("that is BibTeX: import it rather than search for it")
    if kind == "scholar":
        raise AddError("that Google Scholar link doesn't include the title. On Scholar, use "
                       "Cite → BibTeX and paste that, or paste the title")
    works: list[dict[str, Any]] = []
    if kind == "doi":
        w = openalex.work_by_doi(value)
        works = [w] if w else []
    elif kind == "arxiv":
        # arXiv registers a DOI for every paper; OpenAlex knows it by that.
        w = openalex.work_by_doi(f"10.48550/arXiv.{value}")
        works = [w] if w else []
    elif kind == "openalex":
        data = openalex._get_json({"filter": f"openalex_id:{value}", "per-page": "1"})
        works = data.get("results", [])
    else:
        per_page = str(min(max(limit, 1), 25))
        works = openalex._get_json({"search": value, "per-page": per_page}).get("results", [])
    idx = library_index(project)
    results = []
    for w in works[:limit]:
        rec = _record(w)
        rec["in_library"] = in_library(rec, idx)
        results.append(rec)
    return {"kind": kind, "value": value, "via": what.get("via", ""), "results": results}


# --- an uploaded PDF -------------------------------------------------------------


def uploads_dir(project: Any) -> Path:
    return project.root / config.INDEX_DIR / "uploads"


def _sweep(folder: Path) -> None:
    now = time.time()
    for p in folder.glob("*.pdf"):
        try:
            if now - p.stat().st_mtime > UPLOAD_TTL:
                p.unlink()
        except OSError:
            pass


def stage(project: Any, data: bytes) -> str:
    """Keep an uploaded PDF until it is confirmed; return its token."""
    if not data:
        raise AddError("the file is empty")
    if len(data) > MAX_PDF_BYTES:
        raise AddError(f"the file is over {MAX_PDF_BYTES // (1024 * 1024)} MB")
    if b"%PDF-" not in data[:1024]:
        raise AddError("that file is not a PDF")
    folder = uploads_dir(project)
    folder.mkdir(parents=True, exist_ok=True)
    _sweep(folder)
    token = secrets.token_hex(8)
    (folder / f"{token}.pdf").write_bytes(data)
    return token


def staged(project: Any, token: str) -> Path:
    """The staged upload for a token; AddError if it is unknown or gone."""
    if not _TOKEN.match(token or ""):
        raise AddError("unknown upload")
    path = uploads_dir(project) / f"{token}.pdf"
    if not path.exists():
        raise AddError("that upload has expired; choose the PDF again")
    return path


def _good_title(t: str) -> bool:
    t = (t or "").strip()
    low = t.lower()
    if len(t) < 12 or " " not in t:
        return False
    bad = ("untitled", "microsoft word", ".dvi", ".pdf", ".doc", ".tex", "arxiv:")
    return not any(b in low for b in bad)


def _largest_text(page: Any) -> str:
    """The first page's largest type, top half only: almost always the title."""
    rows: list[tuple[float, float, str]] = []

    def visitor(text, cm, tm, font_dict, font_size, _rows=rows):
        if not text or not text.strip():
            return
        try:
            size = abs(float(font_size) * float(tm[0] or 1)) or 0.0
            y = float(tm[5])
        except Exception:  # noqa: BLE001
            return
        _rows.append((y, size, text))

    try:
        page.extract_text(visitor_text=visitor)
        height = float(page.mediabox.height) or 1.0
    except Exception:  # noqa: BLE001
        return ""
    rows = [r for r in rows if r[0] > height * 0.45]  # the top half (PDF y grows up)
    words = [r for r in rows if len(r[2].split()) >= 2 or len(r[2].strip()) >= 8]
    if not words:
        return ""
    top = max(r[1] for r in words)
    lines: dict[float, list[str]] = {}
    for y, size, text in rows:
        if abs(size - top) <= 0.6:
            lines.setdefault(round(y, 1), []).append(text)
    ordered = [" ".join(" ".join(v).split()) for _y, v in sorted(lines.items(), reverse=True)]
    return " ".join(ordered)[:MAX_TITLE].strip()


def identify(path: Path) -> dict[str, Any]:
    """DOI, arXiv id and title read from the PDF itself (no network)."""
    from pypdf import PdfReader

    out: dict[str, Any] = {"doi": "", "arxiv": "", "title": "", "pages": 0}
    try:
        reader = PdfReader(str(path))
    except Exception:  # noqa: BLE001
        return out
    out["pages"] = len(reader.pages)
    meta: dict[str, Any] = {}
    try:
        meta = dict(reader.metadata or {})
    except Exception:  # noqa: BLE001
        meta = {}
    text = ""
    for page in reader.pages[:2]:
        try:
            text += (page.extract_text() or "") + "\n"
        except Exception:  # noqa: BLE001
            pass
    head = " ".join(str(meta.get(k, "")) for k in ("/doi", "/DOI", "/Subject", "/Keywords"))
    m = _DOI.search(head) or _DOI.search(text[:6000])
    if m:
        out["doi"] = _clean_doi(m.group(1))
    m = arxiv._ID_MARKED.search(text[:6000]) or arxiv._ID_MARKED.search(head)
    if m:
        out["arxiv"] = m.group(1)
    if not out["doi"] and out["arxiv"]:
        out["doi"] = f"10.48550/arXiv.{out['arxiv']}"
    title = str(meta.get("/Title", "") or "")
    if not _good_title(title) and reader.pages:
        title = _largest_text(reader.pages[0])
    out["title"] = " ".join(title.split())[:MAX_TITLE] if _good_title(title) else ""
    return out
