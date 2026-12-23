"""OpenAlex discovery + open-access PDF fetch.

All network access for discovery lives here, isolated behind small functions so
it is easy to port or replace later. Uses only the standard library. A generic
User-Agent is sent (no personal data); we deliberately do NOT include a mailto,
so nothing identifying leaves the machine.
"""
from __future__ import annotations

import json
import re
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from .. import __version__, config

API = "https://api.openalex.org/works"
USER_AGENT = f"MonalLab/{__version__} (local research tool)"

_STOPWORDS = {
    "the", "a", "an", "of", "on", "in", "for", "and", "to", "with",
    "is", "are", "via", "using", "from", "by",
}


class OpenAlexError(RuntimeError):
    pass


def _slug(title: str, authors: list[str], year: int | None) -> str:
    """Build a stable paper_id like 'vaswani2017attention'."""
    last = "anon"
    if authors:
        parts = re.sub(r"[^a-z0-9 ]", "", authors[0].lower()).split()
        if parts:
            last = parts[-1]
    yr = str(year) if year else "nd"
    words = re.findall(r"[a-z0-9]+", (title or "").lower())
    kw = next((w for w in words if w not in _STOPWORDS and len(w) > 2), "paper")
    return f"{last}{yr}{kw}"


def _abstract(work: dict[str, Any]) -> str:
    """Rebuild the abstract from OpenAlex's inverted index.

    OpenAlex ships abstracts as {word: [positions]}; invert it back to prose.
    """
    inverted = work.get("abstract_inverted_index") or {}
    if not inverted:
        return ""
    at: dict[int, str] = {}
    for word, positions in inverted.items():
        for pos in positions or []:
            if isinstance(pos, int):
                at[pos] = word
    return " ".join(at[i] for i in sorted(at))


def citation_key(title: str, authors: list[str], year: int | None) -> str:
    """Public name for the paper_id slug: it doubles as the BibTeX key (#59)."""
    return _slug(title, authors, year)


def _normalize(work: dict[str, Any]) -> dict[str, Any]:
    authors = [
        (a.get("author") or {}).get("display_name", "")
        for a in work.get("authorships", [])
    ]
    authors = [a for a in authors if a]
    doi = (work.get("doi") or "").replace("https://doi.org/", "")
    source = (work.get("primary_location") or {}).get("source") or {}
    venue = source.get("display_name") or ""
    best_oa = work.get("best_oa_location") or {}
    open_access = work.get("open_access") or {}
    rec = {
        "title": work.get("display_name") or "",
        "authors": authors,
        "year": work.get("publication_year"),
        "doi": doi,
        "venue": venue,
        "abstract": _abstract(work),
        "is_oa": bool(open_access.get("is_oa")),
        "pdf_url": best_oa.get("pdf_url") or "",
        "oa_url": open_access.get("oa_url") or best_oa.get("landing_page_url") or "",
    }
    rec["paper_id"] = _slug(rec["title"], rec["authors"], rec["year"])
    return rec


def search(
    query: str,
    limit: int = 5,
    oa_only: bool = True,
    venue: str | None = None,
    title_only: bool = False,
) -> list[dict[str, Any]]:
    """Query OpenAlex and return normalized records (metadata only).

    ``title_only`` matches against titles (``filter=title.search``) instead of
    the full-text ``search``. Use it when the title is known — e.g. parsed from
    a reference — since full-text search ranks long reference strings poorly.
    """
    per_page = min(max(limit, 1), 25)
    if venue:  # over-fetch, then filter venue client-side
        per_page = min(per_page * 3, 50)
    params = {"per-page": str(per_page)}
    filters = []
    if title_only:
        # Commas separate filters in OpenAlex syntax; strip filter punctuation.
        title = re.sub(r"\s+", " ", re.sub(r"[,:|!]+", " ", query)).strip()
        filters.append("title.search:" + title)
    else:
        params["search"] = query
    if oa_only:
        filters.append("is_oa:true")
    if filters:
        params["filter"] = ",".join(filters)
    url = f"{API}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(
        url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception as e:  # noqa: BLE001 (surface any network/parse issue plainly)
        raise OpenAlexError(f"OpenAlex request failed: {e}") from e

    recs = [_normalize(w) for w in data.get("results", [])]
    if venue:
        vl = venue.lower()
        recs = [r for r in recs if vl in (r["venue"] or "").lower()]
    return recs[:limit]


def download_pdf(url: str, dest: Path) -> None:
    """Download a PDF to dest. Raises if the response is not actually a PDF.

    The bytes are written to disk and never executed; callers treat downloaded
    PDFs as untrusted data.
    """
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            ctype = resp.headers.get("Content-Type", "")
            data = resp.read()
    except Exception as e:  # noqa: BLE001
        raise OpenAlexError(str(e)) from e
    if not data[:5].startswith(b"%PDF") and "pdf" not in ctype.lower():
        raise OpenAlexError(f"response was not a PDF (Content-Type: {ctype or 'unknown'})")
    dest.write_bytes(data)


# --- citation graph (#61) ----------------------------------------------------
# OpenAlex exposes references backwards (referenced_works) and citations
# forwards (filter=cites:). Both are read-only metadata lookups.

MAX_IDS_PER_REQUEST = 50  # OpenAlex's documented ceiling for an OR filter


def _params_with_contact(params: dict[str, str]) -> dict[str, str]:
    """Add the polite-pool mailto *only* if the user opted in via config."""
    if config.OPENALEX_MAILTO:
        params = {**params, "mailto": config.OPENALEX_MAILTO}
    return params


def _get_json(params: dict[str, str], path: str = "") -> dict[str, Any]:
    url = f"{API}{path}?{urllib.parse.urlencode(_params_with_contact(params))}"
    req = urllib.request.Request(
        url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:  # noqa: BLE001
        raise OpenAlexError(f"OpenAlex request failed: {e}") from e


def short_id(work_id: str) -> str:
    """"https://openalex.org/W123" -> "W123"; already-short ids pass through."""
    return str(work_id or "").rstrip("/").rsplit("/", 1)[-1]


def work_by_doi(doi: str) -> dict[str, Any] | None:
    """The full work record for a DOI, or None when OpenAlex has no match."""
    doi = (doi or "").strip().replace("https://doi.org/", "")
    if not doi:
        return None
    try:
        work = _get_json({}, path=f"/https://doi.org/{urllib.parse.quote(doi, safe='/.')}")
    except OpenAlexError:
        raise
    return work if work.get("id") else None


def works_by_ids(ids: list[str]) -> list[dict[str, Any]]:
    """Normalized records for OpenAlex ids, batched to stay polite."""
    shorts = [short_id(i) for i in ids if i]
    out: list[dict[str, Any]] = []
    for start in range(0, len(shorts), MAX_IDS_PER_REQUEST):
        chunk = shorts[start: start + MAX_IDS_PER_REQUEST]
        data = _get_json({
            "filter": "openalex_id:" + "|".join(chunk),
            "per-page": str(len(chunk)),
        })
        for work in data.get("results", []):
            rec = _normalize(work)
            rec["openalex_id"] = short_id(work.get("id"))
            rec["cited_by_count"] = work.get("cited_by_count") or 0
            out.append(rec)
    return out


def citing_works(work_id: str, limit: int = 25) -> list[dict[str, Any]]:
    """Works that cite this one, most-cited first."""
    wid = short_id(work_id)
    if not wid:
        return []
    data = _get_json({
        "filter": f"cites:{wid}",
        "per-page": str(min(max(limit, 1), 50)),
        "sort": "cited_by_count:desc",
    })
    out = []
    for work in data.get("results", []):
        rec = _normalize(work)
        rec["openalex_id"] = short_id(work.get("id"))
        rec["cited_by_count"] = work.get("cited_by_count") or 0
        out.append(rec)
    return out
