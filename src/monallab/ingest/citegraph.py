"""References and citing papers per paper, plus co-citation suggestions (#61).

Following references backwards and citations forwards is how related work gets
found. OpenAlex has both; this layer resolves them for a library paper, marks
which neighbours you already own, and caches everything under ``.monal/`` so the
panel keeps working offline after the first fetch.

Privacy: no ``mailto`` is sent unless the user sets MONAL_OPENALEX_MAILTO
themselves (see config). An email address is identifying, and discovery
requests are meant to leave nothing behind.
"""
from __future__ import annotations

from typing import Any

from ..schemas import load_sidecar
from .citations import _cache_path, _read_cache, _write_cache

# Enough for a review's reference list: at most four requests of 50 ids, once
# per paper (cached). Was 60, which cut long lists short (#176 follow-up).
MAX_REFERENCES = 200
OLD_MAX_REFERENCES = 60  # caches written before the limit went up
MAX_CITING = 25
MAX_SUGGESTIONS = 25


def _library(project: Any) -> dict[str, Any]:
    """Index the library by DOI and by paper_id, for "do I already own this?".

    DOI is the reliable key; the slug is a fallback for papers imported without
    one (a slug collision is possible but harmless here — it only decides a
    badge, never what gets written).
    """
    by_doi: dict[str, str] = {}
    ids: set[str] = set()
    papers: list[Any] = []
    for sidecar, _tier in project.iter_sidecars():
        try:
            paper = load_sidecar(sidecar)
        except Exception:  # noqa: BLE001
            continue
        papers.append(paper)
        ids.add(paper.paper_id)
        if paper.doi:
            by_doi[paper.doi.lower().replace("https://doi.org/", "")] = paper.paper_id
    return {"by_doi": by_doi, "ids": ids, "papers": papers}


def _mark(records: list[dict[str, Any]], lib: dict[str, Any]) -> list[dict[str, Any]]:
    for rec in records:
        doi = (rec.get("doi") or "").lower().replace("https://doi.org/", "")
        owned = (doi and doi in lib["by_doi"]) or rec.get("paper_id") in lib["ids"]
        rec["in_library"] = bool(owned)
    return records


def _resolve_work(project: Any, paper: Any, *, allow_network: bool) -> dict[str, Any] | None:
    """The paper's OpenAlex record (id + referenced_works), cached by DOI."""
    if not paper.doi:
        return None
    path = _cache_path(project, "work", paper.doi.lower())
    cached = _read_cache(path)
    if cached is not None:
        # A list cached under a lower limit and full to it was probably cut
        # short: online, fetch it again with the current limit. If that fails,
        # the cached list still serves.
        kept = cached.get("max", OLD_MAX_REFERENCES) if cached else MAX_REFERENCES
        full = len(cached.get("referenced_works", [])) >= kept if cached else False
        cut = full and kept < MAX_REFERENCES
        if not (cut and allow_network):
            return cached or None
    if not allow_network:
        return None

    from . import openalex

    try:
        work = openalex.work_by_doi(paper.doi)  # may raise OpenAlexError
    except openalex.OpenAlexError:
        if cached:
            return cached
        raise
    slim = {} if not work else {
        "openalex_id": openalex.short_id(work.get("id")),
        "referenced_works": [
            openalex.short_id(w) for w in (work.get("referenced_works") or [])
        ][:MAX_REFERENCES],
        "cited_by_count": work.get("cited_by_count") or 0,
        "max": MAX_REFERENCES,
    }
    _write_cache(path, slim)
    return slim or None


def _refs_token(work: dict[str, Any]) -> str:
    """Cache key for a work's reference records. A list longer than the old
    limit gets its own key, so the 60 records cached before stay where an
    offline reader finds them, and are never mistaken for the longer list."""
    n = len(work.get("referenced_works", []))
    return work["openalex_id"] if n <= OLD_MAX_REFERENCES else f"{work['openalex_id']}-{n}"


def _neighbours(
    project: Any, kind: str, token: str, fetch: Any, *, allow_network: bool
) -> list[dict[str, Any]]:
    """Cached list of neighbour records; `fetch` is only called on a miss."""
    path = _cache_path(project, kind, token)
    cached = _read_cache(path)
    if cached is not None:
        return cached.get("records", [])
    if not allow_network:
        return []
    records = fetch()
    _write_cache(path, {"records": records})
    return records


def records_by_ids(
    project: Any, ids: list[str], *, allow_network: bool
) -> list[dict[str, Any]]:
    """Work records for OpenAlex ids, cached one per id.

    Caching the *set* instead (keyed by the joined ids) looked simpler but was
    wrong: the set depends on how many suggestions were asked for, so changing
    the limit missed the cache entirely and returned nothing offline. Per-id
    entries are reused whatever combination is requested next.
    """
    from . import openalex

    found: dict[str, dict[str, Any]] = {}
    missing: list[str] = []
    for wid in ids:
        cached = _read_cache(_cache_path(project, "rec", wid))
        if cached:
            found[wid] = cached
        else:
            missing.append(wid)

    if missing and allow_network:
        for rec in openalex.works_by_ids(missing):
            wid = rec.get("openalex_id", "")
            if wid:
                found[wid] = rec
                _write_cache(_cache_path(project, "rec", wid), rec)
    return [found[wid] for wid in ids if wid in found]


def graph(project: Any, paper_id: str, *, allow_network: bool = True) -> dict[str, Any]:
    """References and citing papers for one library paper.

    Never raises: a lookup failure comes back as an ``error`` string so the
    panel can explain itself instead of the reader breaking.
    """
    from . import openalex

    lib = _library(project)
    paper = next((p for p in lib["papers"] if p.paper_id == paper_id), None)
    if paper is None:
        return {"paper_id": paper_id, "error": "unknown paper",
                "references": [], "cited_by": []}
    if not paper.doi:
        return {"paper_id": paper_id, "openalex_id": "",
                "error": "no DOI on this paper, so OpenAlex can't be asked",
                "references": [], "cited_by": []}

    try:
        work = _resolve_work(project, paper, allow_network=allow_network)
        if work is None:
            return {"paper_id": paper_id, "openalex_id": "",
                    "error": "not found in OpenAlex" if allow_network else "not cached",
                    "references": [], "cited_by": []}
        wid = work["openalex_id"]
        refs = _neighbours(
            project, "refs", _refs_token(work),
            lambda: openalex.works_by_ids(work["referenced_works"]),
            allow_network=allow_network)
        if not refs and not allow_network and _refs_token(work) != wid:
            refs = _neighbours(project, "refs", wid, list, allow_network=False)  # the old 60
        citing = _neighbours(
            project, "cites", wid,
            lambda: openalex.citing_works(wid, limit=MAX_CITING),
            allow_network=allow_network)
    except openalex.OpenAlexError as e:
        # Transient: not cached, so it retries once back online. error_kind
        # lets the page say so plainly and offer Retry; error keeps the detail.
        return {"paper_id": paper_id, "openalex_id": "", "error": str(e),
                "error_kind": "offline", "references": [], "cited_by": []}

    return {
        "paper_id": paper_id,
        "openalex_id": wid,
        "error": "",
        "references": _mark(sorted(
            refs, key=lambda r: -(r.get("cited_by_count") or 0)), lib),
        "cited_by": _mark(citing, lib),
    }


def suggestions(
    project: Any, limit: int = MAX_SUGGESTIONS, *, allow_network: bool = False
) -> list[dict[str, Any]]:
    """Papers your library cites but doesn't contain, most co-cited first.

    Co-citation is the cheap, honest signal here: if several papers you already
    keep all cite the same work, it is probably worth reading. Defaults to
    cache-only so opening the panel never triggers a burst of lookups.
    """
    lib = _library(project)
    counts: dict[str, int] = {}
    via: dict[str, list[str]] = {}
    for paper in lib["papers"]:
        try:
            work = _resolve_work(project, paper, allow_network=allow_network)
        except Exception:  # noqa: BLE001 — one paper's failure is not fatal
            continue
        if not work:
            continue
        for ref in work.get("referenced_works", []):
            counts[ref] = counts.get(ref, 0) + 1
            via.setdefault(ref, []).append(paper.paper_id)

    ranked = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    # Only multiply-cited works are interesting; a single citation is just a
    # reference, which the per-paper view already shows.
    wanted = [wid for wid, n in ranked if n >= 2][: max(0, limit) * 2]
    if not wanted:
        return []

    try:
        records = records_by_ids(project, wanted, allow_network=allow_network)
    except Exception:  # noqa: BLE001 — offline is not an error here
        records = []
    wanted_set = set(wanted)
    out = []
    for rec in _mark(list(records), lib):
        if rec.get("in_library"):
            continue  # you already have it; that is not a suggestion
        wid = rec.get("openalex_id", "")
        # Enforce "multiply cited" here too, not just in what we asked for: a
        # cache built when the library was larger can hold singly-cited works.
        if wid not in wanted_set:
            continue
        rec["cited_by_library"] = counts.get(wid, 0)
        rec["via"] = via.get(wid, [])
        out.append(rec)
    out.sort(key=lambda r: (-r["cited_by_library"], -(r.get("cited_by_count") or 0)))
    return out[:limit]
