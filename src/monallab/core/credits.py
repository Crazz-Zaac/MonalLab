"""Credits for exported figures (#105): each paper's licence, and a per-project
list of every figure exported from MonalLab with its credit and licence.

A figure put in slides, a thesis or notes needs a credit, and whether it may
be reused at all depends on the paper's licence. The licence comes from
OpenAlex (``best_oa_location.license``, by DOI) or, for an arXiv paper, from
arXiv's own record; neither found, it is "unknown", which is flagged, as are
licences that restrict reuse (non-commercial, no derivatives, arXiv's
distribution-only licence).

The credits list is ``<root>/credits.json``: plain JSON meant to be committed
alongside ``matrix.json``, one entry per exported figure, refreshed when the
figure is exported again.
"""
from __future__ import annotations

import json
import re
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

CREDITS_FILE = "credits.json"
ARXIV_OAI = "https://export.arxiv.org/oai2"

# OpenAlex's licence ids and the Creative Commons / arXiv licence URLs, as one
# vocabulary: (id, label, url, level, note). "open": reuse with credit;
# "restricted": reuse is limited; "unknown": check before reusing.
_CC = "https://creativecommons.org/licenses"
LICENCES: dict[str, tuple[str, str, str, str]] = {
    "cc-by": ("CC BY", f"{_CC}/by/4.0/", "open", "Reuse with credit."),
    "cc-by-sa": ("CC BY-SA", f"{_CC}/by-sa/4.0/", "open",
                 "Reuse with credit; adaptations under the same licence."),
    "cc0": ("CC0", "https://creativecommons.org/publicdomain/zero/1.0/", "open",
            "Public domain dedication; credit is still good practice."),
    "public-domain": ("Public domain", "", "open", "Credit is still good practice."),
    "cc-by-nc": ("CC BY-NC", f"{_CC}/by-nc/4.0/", "restricted", "Non-commercial use only."),
    "cc-by-nc-sa": ("CC BY-NC-SA", f"{_CC}/by-nc-sa/4.0/", "restricted",
                    "Non-commercial use only; adaptations under the same licence."),
    "cc-by-nd": ("CC BY-ND", f"{_CC}/by-nd/4.0/", "restricted",
                 "No derivatives: a cropped or edited figure may count as an adaptation."),
    "cc-by-nc-nd": ("CC BY-NC-ND", f"{_CC}/by-nc-nd/4.0/", "restricted",
                    "Non-commercial use only, and no derivatives: a cropped figure may count "
                    "as an adaptation."),
    "arxiv": ("arXiv licence", "https://arxiv.org/licenses/nonexclusive-distrib/1.0/",
              "restricted", "Lets arXiv distribute the paper; reusing a figure needs the "
                            "authors' (or publisher's) permission beyond fair use."),
    "publisher-specific-oa": ("Publisher's open-access terms", "", "unknown",
                              "Free to read under the publisher's own terms: check them "
                              "before reusing a figure."),
    "other-oa": ("Other open access", "", "unknown",
                 "Free to read; the reuse terms aren't known: check before reusing."),
    "implied-oa": ("Free to read", "", "unknown",
                   "Free to read; the reuse terms aren't known: check before reusing."),
    "unknown": ("Unknown licence", "", "unknown",
                "No licence found: assume all rights reserved and check before reusing."),
}


def describe(lic_id: str, url: str = "", source: str = "") -> dict[str, Any]:
    label, default_url, level, note = LICENCES.get(lic_id, LICENCES["unknown"])
    if lic_id not in LICENCES:
        lic_id = "unknown"
    return {"id": lic_id, "label": label, "url": url or default_url, "level": level,
            "note": note, "source": source}


def from_url(url: str) -> str:
    """A licence URL (as arXiv records it) -> an id of :data:`LICENCES`."""
    u = (url or "").lower()
    if "arxiv.org/licenses/nonexclusive" in u or "arxiv.org/licenses/assumed" in u:
        return "arxiv"
    if "publicdomain/zero" in u:
        return "cc0"
    if "publicdomain" in u:
        return "public-domain"
    m = re.search(r"creativecommons\.org/licenses/([a-z-]+)/", u)
    if m:
        return "cc-" + m.group(1) if f"cc-{m.group(1)}" in LICENCES else "unknown"
    return "unknown"


def _arxiv_licence(arxiv_id: str) -> str:
    """The licence URL arXiv records for a paper ("" when it records none)."""
    from ..ingest import arxiv

    q = urllib.parse.urlencode({"verb": "GetRecord", "metadataPrefix": "arXiv",
                                "identifier": f"oai:arXiv.org:{arxiv_id}"})
    xml = arxiv._fetch(f"{ARXIV_OAI}?{q}").decode("utf-8", "replace")
    m = re.search(r"<license>\s*([^<\s]+)\s*</license>", xml)
    return m.group(1) if m else ""


def licence(project: Any, paper: Any, *, allow_network: bool = True) -> dict[str, Any]:
    """The paper's licence: OpenAlex by DOI, then arXiv; cached (a miss too).

    Offline and not cached, it is "unknown" with ``offline`` set, and not cached,
    so it is looked up when the network is back.
    """
    from ..ingest import arxiv as arxiv_mod
    from ..ingest import openalex
    from ..ingest.citations import _cache_path, _read_cache, _write_cache

    doi = (getattr(paper, "doi", "") or "").strip().lower().removeprefix("https://doi.org/")
    arxiv_id = (getattr(paper, "arxiv_id", "") or "").split("v")[0]
    if not arxiv_id:
        m = re.search(r"10\.48550/arxiv\.(\d{4}\.\d{4,5})", doi)
        arxiv_id = m.group(1) if m else ""
    token = f"{doi}|{arxiv_id}"
    if token == "|":
        return describe("unknown")
    path = _cache_path(project, "licence", token)
    cached = _read_cache(path)
    if cached is not None:
        return describe(cached.get("id", "unknown"), cached.get("url", ""),
                        cached.get("source", ""))
    if not allow_network:
        return {**describe("unknown"), "offline": True}

    found = {"id": "unknown", "url": "", "source": ""}
    failed = False
    if doi:
        try:
            work = openalex.work_by_doi(doi) or {}
            lic = ((work.get("best_oa_location") or {}).get("license") or "").lower()
            if lic and lic in LICENCES and lic != "unknown":
                found = {"id": lic, "url": "", "source": "OpenAlex"}
        except openalex.OpenAlexError:
            failed = True
    if arxiv_id and LICENCES[found["id"]][2] != "open":
        try:
            url = _arxiv_licence(arxiv_id)
            if url:
                found = {"id": from_url(url), "url": url, "source": "arXiv"}
            elif found["id"] == "unknown":
                found = {"id": "arxiv", "url": "", "source": "arXiv"}  # arXiv's default
        except arxiv_mod.ArxivError:
            failed = True
    if failed and found["id"] == "unknown":
        return {**describe("unknown"), "offline": True}  # try again next time
    _write_cache(path, found)
    return describe(found["id"], found["url"], found["source"])


# --- the credits list ---------------------------------------------------------------

def _path(project: Any) -> Path:
    return project.workspace / CREDITS_FILE


def load(project: Any) -> list[dict[str, Any]]:
    try:
        data = json.loads(_path(project).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    items = data.get("credits") if isinstance(data, dict) else None
    return [c for c in items or [] if isinstance(c, dict) and c.get("paper_id") and c.get("figure")]


def _save(project: Any, items: list[dict[str, Any]]) -> None:
    p = _path(project)
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"schema_version": 1, "credits": items}, indent=2,
                              ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(p)


def record(project: Any, paper: Any, figure: str, page: int, label: str, how: str,
           lic: dict[str, Any], credit: str) -> dict[str, Any]:
    """Add (or refresh) the entry for a figure exported from a paper."""
    items = load(project)
    old = next((c for c in items if c["paper_id"] == paper.paper_id and c["figure"] == figure), {})
    entry = {
        "paper_id": paper.paper_id, "figure": figure, "label": label, "page": page,
        "title": paper.title, "authors": list(paper.authors or []), "year": paper.year,
        "doi": paper.doi or "", "arxiv_id": getattr(paper, "arxiv_id", "") or "",
        "licence": {k: lic.get(k, "") for k in ("id", "label", "url", "level", "source")},
        "credit": credit,
        "ways": sorted(set(old.get("ways") or []) | {how}),
        "exported_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    items = [c for c in items if not (c["paper_id"] == paper.paper_id and c["figure"] == figure)]
    items.append(entry)
    items.sort(key=lambda c: (c["paper_id"], c.get("page") or 0, c["figure"]))
    _save(project, items)
    return entry


def remove(project: Any, paper_id: str, figure: str) -> bool:
    items = load(project)
    kept = [c for c in items if not (c["paper_id"] == paper_id and c["figure"] == figure)]
    if len(kept) == len(items):
        return False
    _save(project, kept)
    return True


def _source_url(c: dict[str, Any]) -> str:
    if c.get("doi"):
        return "https://doi.org/" + c["doi"]
    if c.get("arxiv_id"):
        return "https://arxiv.org/abs/" + c["arxiv_id"]
    return ""


def to_markdown(items: list[dict[str, Any]]) -> str:
    out = ["# Figure credits", ""]
    if not items:
        out.append("No figures exported yet.")
    for c in items:
        lic = c.get("licence") or {}
        line = f"- {c['credit']}"
        if lic.get("url") and lic.get("url") not in line:
            line += f" <{lic['url']}>"
        # The credit the reader made already says so for a flagged licence:
        # say it once, in bold.
        if lic.get("level") != "open":
            line = re.sub(r"\s*Check before reuse\.?\s*$", "", line, flags=re.I)
            line += " **Check before reuse.**"
        out.append(line)
    return "\n".join(out) + "\n"


_TEX = {"\\": r"\textbackslash{}", "&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#", "_": r"\_",
        "{": r"\{", "}": r"\}", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}"}


def _tex(s: str) -> str:
    return "".join(_TEX.get(ch, ch) for ch in s)


def to_latex(items: list[dict[str, Any]]) -> str:
    out = ["% Figure credits, from MonalLab. \\cite keys are the papers' ids,",
           "% as in its .bib export.",
           "\\begin{itemize}"]
    for c in items:
        lic = c.get("licence") or {}
        url = _source_url(c)
        bits = [f"{_tex(c.get('label') or 'Figure')} (p.~{c.get('page') or '?'}) "
                f"from \\cite{{{c['paper_id']}}}"]
        if url:
            bits.append(f"\\url{{{url}}}")
        lic_text = f"Licence: {_tex(lic.get('label') or 'unknown')}"
        if lic.get("url"):
            lic_text += f" (\\url{{{lic['url']}}})"
        if lic.get("level") != "open":
            lic_text += " --- check before reuse"
        bits.append(lic_text)
        out.append("  \\item " + ". ".join(bits) + ".")
    if not items:
        out.append("  \\item No figures exported yet.")
    out.append("\\end{itemize}")
    return "\n".join(out) + "\n"
