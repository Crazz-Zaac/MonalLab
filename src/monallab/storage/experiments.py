"""Experiments and datasets (#158): the log of runs and the data they use,
linked to the literature they build on.

Stored as plain JSON, one file per item, beside ``matrix.json`` and
``claims.json`` so they are committed and synced like the rest:

* ``<root>/experiments/<id>.json``: a run or study — title, date, status
  (planned / running / done / dropped), the question it tests, settings
  (ordered key–value pairs), results (key–value pairs, and optionally a small
  table), notes, the datasets it uses, and links to papers, highlights and
  claims, and the folder its outputs (plots, images, videos) are written to.
* ``<root>/datasets/<id>.json``: name, where it comes from (URL, DOI or a path
  on disk), version or date, licence, size, notes, links, and optionally the
  Vision folder it is (by folder name).

``normalize_*`` makes anything on disk or from the browser valid, so a
hand-edited file never breaks the page. Links are kept by id and resolved on
read: a deleted paper or claim shows as missing.
"""
from __future__ import annotations

import csv
import io
import json
import re
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

from ..schemas import load_sidecar

SCHEMA_VERSION = 1
EXPERIMENTS_DIR = "experiments"
DATASETS_DIR = "datasets"
STATUSES = ("planned", "running", "done", "dropped")
LINK_KINDS = ("paper", "highlight", "claim")
LINK_ROLES = ("method", "tests", "baseline", "data", "related")
ROLE_LABEL = {"method": "Method from", "tests": "Tests", "baseline": "Baseline from",
              "data": "Data from", "related": "Related"}
MAX_TEXT = 8000
MAX_PAIRS = 200
MAX_TABLE = 200
_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,79}$")
_REF = re.compile(r"^[A-Za-z0-9_.:-]{1,200}$")


class ExperimentError(ValueError):
    """Input that can't be stored, with a message fit for an API reply."""


def _text(v: Any, limit: int = MAX_TEXT) -> str:
    return str(v if v is not None else "").strip()[:limit]


def _cell(v: Any) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return _text(v, 500)


def slug(title: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (title or "").lower()).strip("-")[:60].strip("-")
    return s or "untitled"


def _pairs(raw: Any) -> list[list[str]]:
    """[[key, value], ...] from a list of pairs, a list of {key, value}, or a dict."""
    if isinstance(raw, dict):
        raw = list(raw.items())
    out: list[list[str]] = []
    seen: set[str] = set()
    for item in raw or []:
        if isinstance(item, dict):
            k, v = item.get("key"), item.get("value")
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            k, v = item
        else:
            continue
        k = _text(k, 200)
        if not k or k in seen:
            continue
        seen.add(k)
        out.append([k, _cell(v)])
        if len(out) >= MAX_PAIRS:
            break
    return out


def _table(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    cols = [_text(c, 200) for c in raw.get("columns") or [] if _text(c, 200)][:50]
    if not cols:
        return None
    rows = []
    for r in raw.get("rows") or []:
        if isinstance(r, (list, tuple)):
            cells = [_cell(c) for c in list(r)[: len(cols)]]
            rows.append(cells + [""] * (len(cols) - len(cells)))
        if len(rows) >= MAX_TABLE:
            break
    return {"columns": cols, "rows": rows}


def _links(raw: Any) -> list[dict[str, str]]:
    out, seen = [], set()
    for item in raw or []:
        if not isinstance(item, dict):
            continue
        kind = _text(item.get("kind")).lower()
        if kind not in LINK_KINDS:
            continue
        link = {"kind": kind, "paper_id": "", "highlight_id": "", "claim_id": "",
                "role": _text(item.get("role")).lower(), "note": _text(item.get("note"), 1000)}
        if link["role"] not in LINK_ROLES:
            link["role"] = "tests" if kind == "claim" else "related"
        if kind in ("paper", "highlight"):
            link["paper_id"] = _text(item.get("paper_id"), 200)
            if not _REF.match(link["paper_id"]):
                continue
        if kind == "highlight":
            link["highlight_id"] = _text(item.get("highlight_id"), 80)
            if not _REF.match(link["highlight_id"]):
                continue
        if kind == "claim":
            link["claim_id"] = _text(item.get("claim_id"), 80)
            if not _REF.match(link["claim_id"]):
                continue
        key = (kind, link["paper_id"], link["highlight_id"], link["claim_id"])
        if key in seen:
            continue
        seen.add(key)
        out.append(link)
    return out


def _date(v: Any) -> str:
    s = _text(v, 40)
    try:
        return date.fromisoformat(s[:10]).isoformat() if s else ""
    except ValueError:
        return ""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def normalize_experiment(raw: Any, eid: str) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    status = _text(raw.get("status")).lower()
    return {
        "schema_version": SCHEMA_VERSION, "id": eid,
        "title": _text(raw.get("title"), 300) or "Untitled experiment",
        "date": _date(raw.get("date")),
        "status": status if status in STATUSES else "planned",
        "question": _text(raw.get("question"), 2000),
        "settings": _pairs(raw.get("settings")),
        "results": _pairs(raw.get("results")),
        "table": _table(raw.get("table")),
        "notes": _text(raw.get("notes")),
        "outputs": _text(raw.get("outputs"), 1000),
        # Its own folder in the project's code folder (#265): experiments/<id>,
        # as a path (relative to the library unless outside it); "" until made.
        "folder": _text(raw.get("folder"), 1000),
        "datasets": [d for d in dict.fromkeys(_text(x, 80) for x in raw.get("datasets") or [])
                     if _ID.match(d)],
        "links": _links(raw.get("links")),
        "created_at": _text(raw.get("created_at"), 40) or _now(),
        "updated_at": _text(raw.get("updated_at"), 40) or _now(),
    }


def normalize_dataset(raw: Any, did: str) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    return {
        "schema_version": SCHEMA_VERSION, "id": did,
        "name": _text(raw.get("name"), 300) or "Untitled dataset",
        "source": _text(raw.get("source"), 1000),
        "version": _text(raw.get("version"), 200),
        "licence": _text(raw.get("licence"), 200),
        "size": _text(raw.get("size"), 200),
        "notes": _text(raw.get("notes")),
        "vision_folder": _text(raw.get("vision_folder"), 300),
        "links": _links(raw.get("links")),
        "created_at": _text(raw.get("created_at"), 40) or _now(),
        "updated_at": _text(raw.get("updated_at"), 40) or _now(),
    }


# --- files --------------------------------------------------------------------------

def _dir(project: Any, kind: str) -> Path:
    return project.workspace / (EXPERIMENTS_DIR if kind == "experiment" else DATASETS_DIR)


def _norm(kind: str, raw: Any, iid: str) -> dict[str, Any]:
    return normalize_experiment(raw, iid) if kind == "experiment" else normalize_dataset(raw, iid)


def list_items(project: Any, kind: str) -> list[dict[str, Any]]:
    d = _dir(project, kind)
    out = []
    for p in sorted(d.glob("*.json")) if d.is_dir() else []:
        if not _ID.match(p.stem):
            continue
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue  # a broken file is skipped, not fatal
        out.append(_norm(kind, raw, p.stem))
    if kind == "experiment":
        out.sort(key=lambda e: (e["date"] or "9999", e["created_at"]), reverse=True)
    else:
        out.sort(key=lambda d: d["name"].lower())
    return out


def get(project: Any, kind: str, iid: str) -> dict[str, Any] | None:
    if not _ID.match(iid or ""):
        return None
    p = _dir(project, kind) / f"{iid}.json"
    try:
        return _norm(kind, json.loads(p.read_text(encoding="utf-8")), iid)
    except (OSError, ValueError):
        return None


def _write(project: Any, kind: str, item: dict[str, Any]) -> None:
    d = _dir(project, kind)
    d.mkdir(parents=True, exist_ok=True)
    p = d / f"{item['id']}.json"
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(item, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(p)


def create(project: Any, kind: str, raw: Any) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    base = slug(_text(raw.get("title") if kind == "experiment" else raw.get("name"), 300))
    iid, n = base, 2
    while (_dir(project, kind) / f"{iid}.json").exists():
        iid = f"{base}-{n}"
        n += 1
    item = _norm(kind, {**raw, "created_at": _now(), "updated_at": _now()}, iid)
    _write(project, kind, item)
    return item


_DEFAULT_TITLES = frozenset({"", "new experiment", "new dataset", "untitled", "untitled experiment",
                             "untitled dataset"})
_PLACEHOLDER = re.compile(r"^(new-experiment|new-dataset|untitled|untitled-experiment|"
                          r"untitled-dataset)(-\d+)?$")


def update(project: Any, kind: str, iid: str, raw: Any) -> dict[str, Any]:
    """Save an edit. An item still under the id it was created with ("New
    experiment" -> new-experiment) takes the id of its first real title, so
    its file is named for it; after that the id stays, as links use it."""
    old = get(project, kind, iid)
    if old is None:
        raise KeyError(iid)
    raw = raw if isinstance(raw, dict) else {}
    new_id = iid
    # "_typing": the title is still being typed (the page says so), so it doesn't
    # name the file yet: "Lear" would become the id of "Learning rate sweep".
    old_label = old.get("title") if kind == "experiment" else old.get("name")
    named = slug(_text(old_label, 300)) == iid and \
        " ".join(str(old_label or "").lower().split()) not in _DEFAULT_TITLES
    if _PLACEHOLDER.match(iid) and not named and not raw.get("_typing"):
        label = _text(raw.get("title") if kind == "experiment" else raw.get("name"), 300)
        base = slug(label)
        # Any title but the one it was made with names it: "New experiment 2" too
        # (its slug looks like a placeholder, but it is a title someone chose).
        if base != iid and " ".join(label.lower().split()) not in _DEFAULT_TITLES:
            new_id, n = base, 2
            while (_dir(project, kind) / f"{new_id}.json").exists():
                new_id = f"{base}-{n}"
                n += 1
    item = _norm(kind, {**raw, "created_at": old["created_at"], "updated_at": _now()}, new_id)
    _write(project, kind, item)
    if new_id != iid:
        (_dir(project, kind) / f"{iid}.json").unlink(missing_ok=True)
        if kind == "dataset":  # experiments that use it follow the new id
            for e in list_items(project, "experiment"):
                if iid in e["datasets"]:
                    _write(project, "experiment", {**e, "datasets": [
                        new_id if d == iid else d for d in e["datasets"]]})
    return item


def delete(project: Any, kind: str, iid: str) -> bool:
    if not _ID.match(iid or ""):
        return False
    p = _dir(project, kind) / f"{iid}.json"
    if not p.exists():
        return False
    p.unlink()
    if kind == "dataset":  # experiments that used it no longer do
        for e in list_items(project, "experiment"):
            if iid in e["datasets"]:
                _write(project, "experiment", {**e, "datasets": [d for d in e["datasets"]
                                                                 if d != iid]})
    return True


# --- links, resolved ------------------------------------------------------------------

def _library(project: Any) -> dict[str, Any]:
    out = {}
    for sc, _tier in project.iter_sidecars():
        try:
            p = load_sidecar(sc)
        except Exception:  # noqa: BLE001 — a broken sidecar is just missing here
            continue
        out[p.paper_id] = p
    return out


def _claims(project: Any) -> dict[str, str]:
    from . import claims

    return {c["id"]: c.get("text", "") for c in claims.load(project).get("claims", [])}


def resolve(project: Any, links: list[dict[str, str]], lib: dict[str, Any] | None = None,
            cl: dict[str, str] | None = None) -> list[dict[str, Any]]:
    """Each link with what it points at (title, highlight text, claim), or missing."""
    lib = _library(project) if lib is None else lib
    cl = _claims(project) if cl is None else cl
    out = []
    for link in links:
        r = {**link, "missing": False, "label": "", "detail": ""}
        if link["kind"] in ("paper", "highlight"):
            p = lib.get(link["paper_id"])
            if p is None:
                r.update(missing=True, label=link["paper_id"])
            else:
                first = (p.authors[0].split()[-1] if p.authors else p.paper_id)
                r["label"] = f"{first}{' et al.' if len(p.authors) > 1 else ''}" \
                             f"{f' ({p.year})' if p.year else ''}"
                r["detail"] = p.title
                if link["kind"] == "highlight":
                    h = next((h for h in p.highlights if h.id == link["highlight_id"]), None)
                    if h is None:
                        r["missing"] = True
                    else:
                        r["detail"] = (h.text or h.note or "")[:300]
                        r["page"] = h.page
        else:
            text = cl.get(link["claim_id"])
            r.update(missing=text is None, label="Claim", detail=text or link["claim_id"])
        out.append(r)
    return out


def papers_of(project: Any, item: dict[str, Any]) -> list[dict[str, str]]:
    """The papers an experiment or dataset is linked to (directly, or through one
    of their highlights), once each, in link order, with a short label and the
    title; papers no longer in the library are left out."""
    lib = _library(project)
    out, seen = [], set()
    for link in item.get("links") or []:
        pid = link.get("paper_id") or ""
        if link.get("kind") not in ("paper", "highlight") or pid in seen or pid not in lib:
            continue
        seen.add(pid)
        p = lib[pid]
        first = p.authors[0].split()[-1] if p.authors else p.paper_id
        out.append({"id": pid, "title": p.title or pid,
                    "label": f"{first}{' et al.' if len(p.authors) > 1 else ''}"
                             f"{f' ({p.year})' if p.year else ''}"})
    return out


def uses(project: Any, *, paper_id: str = "", claim_id: str = "") -> dict[str, list]:
    """The experiments and datasets that link to a paper (or one of its
    highlights) or to a claim: for the paper's Info tab and the claim card."""
    def hit(links: list[dict[str, str]]) -> list[dict[str, str]]:
        return [link for link in links
                if (paper_id and link["paper_id"] == paper_id)
                or (claim_id and link["claim_id"] == claim_id)]

    out: dict[str, list] = {"experiments": [], "datasets": []}
    for e in list_items(project, "experiment"):
        h = hit(e["links"])
        if h:
            out["experiments"].append({"id": e["id"], "title": e["title"], "status": e["status"],
                                       "date": e["date"], "roles": sorted({x["role"] for x in h})})
    for d in list_items(project, "dataset"):
        h = hit(d["links"])
        if h:
            out["datasets"].append({"id": d["id"], "name": d["name"],
                                    "roles": sorted({x["role"] for x in h})})
    return out


def uses_by_claim(project: Any) -> dict[str, dict[str, list]]:
    """``uses`` for every claim at once: {claim_id: {experiments, datasets}}."""
    out: dict[str, dict[str, list]] = {}
    for kind, key in (("experiment", "experiments"), ("dataset", "datasets")):
        for item in list_items(project, kind):
            for cid in dict.fromkeys(link["claim_id"] for link in item["links"]
                                     if link["claim_id"]):
                entry = {"id": item["id"], "roles": sorted({link["role"] for link in item["links"]
                                                            if link["claim_id"] == cid})}
                if kind == "experiment":
                    entry.update(title=item["title"], status=item["status"], date=item["date"])
                else:
                    entry["name"] = item["name"]
                out.setdefault(cid, {"experiments": [], "datasets": []})[key].append(entry)
    return out


def used_by(project: Any, dataset_id: str) -> list[dict[str, str]]:
    return [{"id": e["id"], "title": e["title"], "status": e["status"], "date": e["date"]}
            for e in list_items(project, "experiment") if dataset_id in e["datasets"]]


def cite_keys(item: dict[str, Any]) -> list[str]:
    """The papers an experiment or dataset builds on: their keys, once each."""
    return list(dict.fromkeys(link["paper_id"] for link in item["links"] if link["paper_id"]))


# --- import from a script, export ----------------------------------------------------

def parse_import(text: str, filename: str = "") -> dict[str, Any]:
    """A run written by a script, as JSON or CSV, as experiment fields.

    JSON: an object with any of title, date, status, question, settings,
    results, table, notes, datasets (``settings``/``results`` as objects or
    [key, value] pairs); top-level numbers or strings not otherwise named are
    taken as results. CSV: two columns ``key,value`` (rows under a
    ``section`` column of ``setting``/``result`` go there; otherwise results),
    or any other header, taken as the results table.
    """
    text = (text or "").lstrip("\ufeff")
    is_json = filename.lower().endswith(".json") or text.lstrip()[:1] in "{["
    if is_json:
        try:
            data = json.loads(text)
        except ValueError as e:
            raise ExperimentError(f"not valid JSON: {e}") from e
        if not isinstance(data, dict):
            raise ExperimentError("the JSON must be an object, e.g. {\"settings\": {...}, "
                                  "\"results\": {...}}")
        known = {"title", "date", "status", "question", "settings", "results", "table", "notes",
                 "datasets", "links", "id", "schema_version", "created_at", "updated_at"}
        extra = {k: v for k, v in data.items()
                 if k not in known and isinstance(v, (int, float, str, bool))}
        fields = {k: v for k, v in data.items() if k in known - {"id", "schema_version"}}
        if extra:
            fields["results"] = _pairs(fields.get("results")) + _pairs(extra)
        return fields
    rows = list(csv.reader(io.StringIO(text)))
    rows = [r for r in rows if any(c.strip() for c in r)]
    if not rows:
        raise ExperimentError("the CSV is empty")
    head = [c.strip().lower() for c in rows[0]]
    pairs_csv = head[:2] == ["key", "value"] or (
        len(head) == 3 and set(head) == {"section", "key", "value"})
    if pairs_csv:
        si, ki, vi = (head.index("section") if "section" in head else None,
                      head.index("key"), head.index("value"))
        settings, results = [], []
        for r in rows[1:]:
            if len(r) <= max(ki, vi):
                continue
            target = settings if si is not None and r[si].strip().lower().startswith("setting") \
                else results
            target.append([r[ki], r[vi]])
        return {"settings": settings, "results": results}
    return {"table": {"columns": rows[0], "rows": rows[1:]}}


def to_csv(items: list[dict[str, Any]]) -> str:
    """One row per experiment: its fields, then a column per setting and result."""
    skeys = list(dict.fromkeys(k for e in items for k, _ in e["settings"]))
    rkeys = list(dict.fromkeys(k for e in items for k, _ in e["results"]))
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(["id", "title", "date", "status", "question", "datasets", "sources"]
               + [f"setting: {k}" for k in skeys] + [f"result: {k}" for k in rkeys])
    for e in items:
        s, r = dict(e["settings"]), dict(e["results"])
        w.writerow([e["id"], e["title"], e["date"], e["status"], e["question"],
                    "; ".join(e["datasets"]), "; ".join(cite_keys(e))]
                   + [s.get(k, "") for k in skeys] + [r.get(k, "") for k in rkeys])
    return buf.getvalue()


def _md_cell(s: str) -> str:
    return str(s).replace("|", "\\|").replace("\n", " ")


def to_markdown(items: list[dict[str, Any]], datasets: dict[str, dict[str, Any]],
                resolved: dict[str, list[dict[str, Any]]]) -> str:
    """The log as Markdown, with pandoc citations ``[@key]`` for the sources."""
    out = ["# Experiment log", ""]
    for e in items:
        out += [f"## {e['title']}", ""]
        meta = [f"**Status:** {e['status']}"] + ([f"**Date:** {e['date']}"] if e["date"] else [])
        out += ["  \n".join(meta), ""]
        if e["question"]:
            out += [f"**Question:** {e['question']}", ""]
        for name, pairs in (("Settings", e["settings"]), ("Results", e["results"])):
            if pairs:
                out += [f"### {name}", "", "| Key | Value |", "|---|---|"]
                out += [f"| {_md_cell(k)} | {_md_cell(v)} |" for k, v in pairs] + [""]
        t = e.get("table")
        if t:
            out += ["| " + " | ".join(_md_cell(c) for c in t["columns"]) + " |",
                    "|" + "---|" * len(t["columns"])]
            out += ["| " + " | ".join(_md_cell(c) for c in r) + " |" for r in t["rows"]] + [""]
        if e["datasets"]:
            names = [datasets[d]["name"] if d in datasets else f"{d} (missing)"
                     for d in e["datasets"]]
            out += ["**Datasets:** " + ", ".join(names), ""]
        links = resolved.get(e["id"], [])
        if links:
            out += ["**Sources:**", ""]
            for link in links:
                role = ROLE_LABEL.get(link["role"], link["role"])
                if link["kind"] == "claim":
                    out.append(f"- {role}: claim \u201c{link['detail']}\u201d")
                else:
                    quote = link["detail"][:120]
                    what = f"\u201c{quote}\u201d " if link["kind"] == "highlight" else ""
                    out.append(f"- {role}: {what}[@{link['paper_id']}]")
            out.append("")
        if e["notes"]:
            out += [e["notes"], ""]
    if not items:
        out.append("No experiments logged yet.")
    return "\n".join(out).rstrip() + "\n"


# --- outputs: the folder a run writes its plots to ------------------------------------

# What Visualization shows (its EXT and VEXT), so the list holds nothing it can't open.
OUTPUT_IMAGES = frozenset("jpg jpeg png gif webp bmp svg tif tiff avif ico heic heif jfif".split())
OUTPUT_VIDEOS = frozenset("mp4 m4v mov webm mkv ogv avi wmv mpg mpeg mts m2ts 3gp flv asf".split())
OUTPUT_EXT = OUTPUT_IMAGES | OUTPUT_VIDEOS
MAX_OUTPUTS = 2000
# Entries a listing may look at. The folder can be any path and Visualization
# lists it again every few seconds: pointed at a big tree (a home folder),
# a listing would otherwise walk all of it each time.
MAX_SCANNED = 50000


def folder_dir(project: Any, item: dict[str, Any]) -> Path | None:
    """The experiment's own folder (#265), as stored; None when it has none."""
    raw = (item.get("folder") or "").strip()
    if not raw:
        return None
    p = Path(raw).expanduser()
    return (p if p.is_absolute() else project.root / p).resolve()


def outputs_dir(project: Any, item: dict[str, Any]) -> Path | None:
    """The experiment's outputs folder: as typed, ``~`` expanded, relative to the
    project folder unless absolute. None when no folder is set."""
    raw = (item.get("outputs") or "").strip()
    if not raw:
        return None
    p = Path(raw).expanduser()
    return (p if p.is_absolute() else project.root / p).resolve()


def _is_output(name: str) -> bool:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return not name.startswith(".") and ext in OUTPUT_EXT


def list_outputs(project: Any, item: dict[str, Any], limit: int = MAX_OUTPUTS) -> dict[str, Any]:
    """The plots, images and videos under the outputs folder (subfolders
    included; hidden ones, Visualization's trash among them, left out), sorted
    by path, with size and modification time (ms) so a reader can tell what
    changed. Symlinks are not followed out of the folder."""
    import os

    d = outputs_dir(project, item)
    out: dict[str, Any] = {"folder": item.get("outputs") or "", "path": str(d) if d else "",
                           "exists": bool(d and d.is_dir()), "files": [], "truncated": False}
    if not out["exists"]:
        return out
    files = []
    scanned = 0
    for top, dirs, names in os.walk(d, followlinks=False):
        dirs[:] = sorted(x for x in dirs if not x.startswith("."))
        scanned += len(dirs) + len(names)
        if scanned > MAX_SCANNED:
            out["truncated"] = True
            break
        for name in sorted(names):
            if not _is_output(name):
                continue
            fp = Path(top) / name
            try:
                st = fp.stat()
            except OSError:
                continue
            if not fp.is_file() or not fp.resolve().is_relative_to(d):
                continue
            files.append({"path": fp.relative_to(d).as_posix(), "size": st.st_size,
                          "mtime": int(st.st_mtime * 1000)})
            if len(files) >= limit:
                out["truncated"] = True
                break
        if out["truncated"]:
            break
    out["files"] = sorted(files, key=lambda f: f["path"])
    return out


def output_file(project: Any, item: dict[str, Any], rel: str) -> Path:
    """One file of the outputs folder, by its path in it; KeyError for anything
    outside the folder, hidden, of another kind, or missing."""
    d = outputs_dir(project, item)
    if d is None or not rel or rel.startswith(("/", "\\")) or "\\" in rel:
        raise KeyError(rel)
    parts = rel.split("/")
    if any(p in ("", ".", "..") or p.startswith(".") for p in parts) or not _is_output(parts[-1]):
        raise KeyError(rel)
    fp = (d / rel).resolve()
    if not fp.is_relative_to(d) or not fp.is_file():
        raise KeyError(rel)
    return fp
