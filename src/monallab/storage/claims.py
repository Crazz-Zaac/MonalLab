"""Claims: the literature organised by idea, not by paper (#102).

A review is written claim by claim: which papers support an idea, which
challenge it, which extend it, why their findings differ, and what gap is
left, leading to the research question. The Matrix (#60) is one row per paper;
this is one card per claim, with evidence (a highlight, or a whole paper)
linked to it by its relation.

Stored at ``<root>/claims.json`` beside ``matrix.json``: plain, diffable JSON
meant to be committed and hand-editable, so ``normalize`` makes anything on
disk valid. Evidence is stored by id and resolved against the library on read,
so a deleted highlight shows as missing rather than breaking the view.
"""
from __future__ import annotations

import json
import re
import secrets
import time
from typing import Any

from ..core.text import dehyphenate
from ..schemas import load_sidecar

SCHEMA_VERSION = 1
CLAIMS_FILE = "claims.json"
RELATIONS = ("supports", "challenges", "extends")
RELATION_LABEL = {"supports": "Supports", "challenges": "Challenges", "extends": "Extends"}
MAX_TEXT = 4000
_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")


def path(project: Any):
    return project.workspace / CLAIMS_FILE


def empty() -> dict[str, Any]:
    return {"schema_version": SCHEMA_VERSION, "question": "", "claims": []}


def _text(v: Any, limit: int = MAX_TEXT) -> str:
    return str(v or "").strip()[:limit]


def new_id() -> str:
    return "c-" + secrets.token_hex(4)


def _clean_link(raw: Any) -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    pid = _text(raw.get("paper_id"), 200)
    rel = _text(raw.get("relation")).lower()
    if not pid or rel not in RELATIONS:
        return None
    hid = _text(raw.get("highlight_id"), 80)
    if hid and not _ID.match(hid):
        hid = ""
    note = _text(raw.get("note"), 1000)
    return {"paper_id": pid, "highlight_id": hid, "relation": rel, "note": note}


def normalize(data: Any) -> dict[str, Any]:
    """Coerce anything on disk (or from a client) into valid claims."""
    if not isinstance(data, dict):
        return empty()
    seen: set[str] = set()
    claims = []
    for raw in data.get("claims") or []:
        if not isinstance(raw, dict):
            continue
        text = _text(raw.get("text"), 1000)
        cid = _text(raw.get("id"), 80)
        if not cid or not _ID.match(cid) or cid in seen:
            cid = new_id()
        seen.add(cid)
        links, keys = [], set()
        for ln in raw.get("links") or []:
            link = _clean_link(ln)
            if not link:
                continue
            key = (link["paper_id"], link["highlight_id"])
            if key in keys:  # one piece of evidence, one relation per claim
                continue
            keys.add(key)
            links.append(link)
        src = raw.get("from") if isinstance(raw.get("from"), dict) else None
        claims.append({
            "id": cid,
            "text": text,
            "differ": _text(raw.get("differ")),
            "gap": _text(raw.get("gap")),
            "links": links,
            # The highlight a claim was promoted from, if any.
            "from": {"paper_id": _text(src.get("paper_id"), 200),
                     "highlight_id": _text(src.get("highlight_id"), 80)} if src else None,
        })
    question = _text(data.get("question"))
    return {"schema_version": SCHEMA_VERSION, "question": question, "claims": claims}


def _read(project: Any) -> tuple[dict[str, Any], str]:
    """The document on disk, and why it couldn't be read ("" when it could)."""
    try:
        return normalize(json.loads(path(project).read_text(encoding="utf-8"))), ""
    except FileNotFoundError:
        return empty(), ""
    except (OSError, ValueError) as e:
        # A corrupt file (a slip while editing it by hand) must not take the
        # view down; the view says so, and saving keeps the file (see save).
        return empty(), f"{CLAIMS_FILE} could not be read ({e})"


def load(project: Any) -> dict[str, Any]:
    return _read(project)[0]


def save(project: Any, data: Any) -> dict[str, Any]:
    """Write the document; returns it, with ``kept`` naming a file set aside.

    The view shows an empty document when the file can't be read, so the next
    save would replace claims you can't see. An unreadable file is therefore
    moved aside first (``claims.json.unreadable-<time>``), never overwritten,
    and the write goes through a temporary file, so a crash can't leave half
    a document behind.
    """
    clean = normalize(data)
    target = path(project)
    kept = ""
    if target.exists() and _read(project)[1]:
        stamp = time.strftime("%Y%m%d-%H%M%S")
        aside = target.with_name(f"{CLAIMS_FILE}.unreadable-{stamp}")
        n = 1
        while aside.exists():
            n += 1
            aside = target.with_name(f"{CLAIMS_FILE}.unreadable-{stamp}-{n}")
        target.replace(aside)
        kept = aside.name
    tmp = target.with_name(f".{CLAIMS_FILE}.tmp")
    tmp.write_text(json.dumps(clean, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(target)
    return {**clean, "kept": kept} if kept else clean


def _library(project: Any) -> dict[str, Any]:
    """paper_id -> paper, for resolving evidence."""
    out = {}
    for sc, _tier in project.iter_sidecars():
        try:
            out[sc.stem] = load_sidecar(sc)
        except Exception:  # noqa: BLE001 (a broken sidecar is just not there)
            continue
    return out


def _cite(paper: Any) -> str:
    """"Weber et al. 2019": the short form used in cards and outlines."""
    authors = paper.authors or []
    who = authors[0].split()[-1] if authors else "Anon."
    if len(authors) == 2:
        who += " & " + authors[1].split()[-1]
    elif len(authors) > 2:
        who += " et al."
    return f"{who} {paper.year}" if paper.year else who


def build(project: Any) -> dict[str, Any]:
    """The claims with their evidence resolved against the library, plus the
    highlights tagged ``claim`` that aren't a claim yet (to promote)."""
    data, problem = _read(project)
    if problem:
        data["problem"] = problem
    lib = _library(project)
    promoted = {(c["from"]["paper_id"], c["from"]["highlight_id"])
                for c in data["claims"] if c["from"]}
    for claim in data["claims"]:
        for link in claim["links"]:
            paper = lib.get(link["paper_id"])
            link["missing"] = paper is None
            link["title"] = paper.title if paper else ""
            link["cite"] = _cite(paper) if paper else link["paper_id"]
            link["text"], link["page"] = "", None
            if paper and link["highlight_id"]:
                h = next((x for x in paper.highlights if x.id == link["highlight_id"]), None)
                if h is None:
                    link["missing"] = True
                else:
                    link["text"] = dehyphenate(h.text or h.note or "")
                    link["page"] = h.page
    candidates = []
    for pid, paper in lib.items():
        for h in paper.highlights:
            if h.in_lists and "claim" in (h.tags or []) and (pid, h.id) not in promoted:
                candidates.append({"paper_id": pid, "highlight_id": h.id, "page": h.page,
                                   "text": dehyphenate(h.text or h.note or ""),
                                   "cite": _cite(paper)})
    data["candidates"] = candidates
    return data


def for_paper(project: Any, paper_id: str) -> list[dict[str, Any]]:
    """The claims a paper is evidence for: one row per link, for the Reader."""
    out = []
    for c in load(project)["claims"]:
        for link in c["links"]:
            if link["paper_id"] == paper_id:
                out.append({"id": c["id"], "text": c["text"], "relation": link["relation"],
                            "highlight_id": link["highlight_id"]})
    return out


# --- the outline --------------------------------------------------------------------


def _grouped(claim: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {r: [] for r in RELATIONS}
    for link in claim["links"]:
        if not link.get("missing"):
            out[link["relation"]].append(link)
    return out


def _keys(links: list[dict[str, Any]]) -> list[str]:
    seen: list[str] = []
    for ln in links:
        if ln["paper_id"] not in seen:
            seen.append(ln["paper_id"])
    return seen


def to_markdown(built: dict[str, Any]) -> str:
    """One section per claim; papers cited by their BibTeX key (``[@key]``,
    as pandoc reads it), each piece of evidence with its passage."""
    lines = ["# Literature review outline", ""]
    for n, claim in enumerate(built["claims"], start=1):
        lines += [f"## {n}. {claim['text'] or 'Untitled claim'}", ""]
        for rel, links in _grouped(claim).items():
            if not links:
                continue
            keys = "; ".join(f"@{k}" for k in _keys(links))
            lines.append(f"**{RELATION_LABEL[rel]}** [{keys}]")
            for ln in links:
                what = f"“{ln['text']}” (p. {ln['page']})" if ln["text"] else ln["title"]
                lines.append(f"- {ln['cite']} [@{ln['paper_id']}]: {what}")
            lines.append("")
        if claim["differ"]:
            lines += [f"**Why findings differ.** {claim['differ']}", ""]
        if claim["gap"]:
            lines += [f"**Gap.** {claim['gap']}", ""]
    if built.get("question"):
        lines += ["## Research question", "", built["question"], ""]
    return "\n".join(lines).rstrip() + "\n"


_TEX = {"\\": r"\textbackslash{}", "&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#",
        "_": r"\_", "{": r"\{", "}": r"\}", "~": r"\textasciitilde{}", "^": r"\textasciicircum{}"}


def _tex(s: str) -> str:
    return "".join(_TEX.get(ch, ch) for ch in s)


def to_latex(built: dict[str, Any]) -> str:
    """\\section per claim; ``\\cite{keys}`` match the BibTeX export (#59)."""
    lines = ["% Literature review outline, from MonalLab claims", ""]
    for claim in built["claims"]:
        lines += [rf"\section{{{_tex(claim['text'] or 'Untitled claim')}}}", ""]
        for rel, links in _grouped(claim).items():
            if not links:
                continue
            lines.append(rf"\paragraph{{{RELATION_LABEL[rel]}}} \cite{{{','.join(_keys(links))}}}")
            lines.append(r"\begin{itemize}")
            for ln in links:
                if ln["text"]:
                    what = f"``{_tex(ln['text'])}'' (p.~{ln['page']})"
                else:
                    what = _tex(ln["title"])
                lines.append(rf"  \item {_tex(ln['cite'])} \cite{{{ln['paper_id']}}}: {what}")
            lines += [r"\end{itemize}", ""]
        if claim["differ"]:
            lines += [rf"\paragraph{{Why findings differ}} {_tex(claim['differ'])}", ""]
        if claim["gap"]:
            lines += [rf"\paragraph{{Gap}} {_tex(claim['gap'])}", ""]
    if built.get("question"):
        lines += [r"\section*{Research question}", _tex(built["question"]), ""]
    return "\n".join(lines).rstrip() + "\n"


EXPORTERS = {"md": to_markdown, "tex": to_latex}
MEDIA_TYPES = {"md": "text/markdown", "tex": "text/plain"}
