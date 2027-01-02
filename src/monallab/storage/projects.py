"""Projects (#76): workspaces in one library, for a thesis, a survey, a grant.

A project is a folder, ``<root>/projects/<id>/``, holding ``project.json``

    {"schema_version": 1, "id": "survey-gnn", "name": "GNN survey",
     "created_at": "...", "papers": ["kipf2017semi", "velickovic2018graph"]}

and, as it is used, its own ``matrix.json``, ``claims.json``, ``credits.json``,
``experiments/`` and ``datasets/`` (core/project.py's ``workspace``). Papers
are held by reference: each paper (its PDF, sidecar and highlights) exists once
in ``literature/``, and any number of projects can list it.

The library folder itself is one more project, the main one (id ``""``; the
API calls it ``_main``): a project like the others, with a name you choose and
its own ``project.json`` at the top of the library, listing the papers it
holds. It differs in one thing: a paper that is in no other project is in the
main project, so nothing is ever out of sight (a paper fetched on the command
line, the papers of a deleted project). On first use its list is every paper
there is, so a library made before this keeps all its papers in view.

Things move between projects by ``copy_into``: papers are shared (one copy,
the same highlights), a table's columns and cells, claims, notes and the
experiment log are copied, and then change apart.
"""
from __future__ import annotations

import json
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..core.project import PROJECT_FILE, PROJECTS_DIR

SCHEMA_VERSION = 1
MAIN = ""            # the main project's id
MAIN_ALIAS = "_main"  # how URLs name it
MAIN_NAME = "Main project"
MAX_NAME = 120
_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,59}$")
_REF = re.compile(r"^[A-Za-z0-9_.:-]{1,200}$")


class ProjectError(ValueError):
    """Input that can't be stored, with a message fit for an API reply."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def slug(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")[:50].strip("-")
    return s or "project"


def _dir(project: Any, pid: str) -> Path:
    if not _ID.match(pid or ""):
        raise KeyError(pid)
    return project.root / PROJECTS_DIR / pid


def _clean_name(name: Any) -> str:
    n = " ".join(str(name or "").split())[:MAX_NAME]
    if not n:
        raise ProjectError("give the project a name")
    return n


def _norm(raw: Any, pid: str) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    papers = [p for p in dict.fromkeys(str(x) for x in raw.get("papers") or []) if _REF.match(p)]
    return {"schema_version": SCHEMA_VERSION, "id": pid,
            "name": " ".join(str(raw.get("name") or pid).split())[:MAX_NAME] or pid,
            "created_at": str(raw.get("created_at") or "")[:40] or _now(), "papers": papers,
            # The folder its experiments' code lives in (#264), relative to the
            # project's folder when inside it; "" until one is set.
            "code_dir": str(raw.get("code_dir") or "")[:1000]}


def main(project: Any) -> dict[str, Any]:
    """The main project's record; made on first use, holding every paper there is."""
    f = project.root / PROJECT_FILE
    try:
        raw = json.loads(f.read_text(encoding="utf-8"))
        item = _norm(raw, MAIN)
        item["name"] = " ".join(str(raw.get("name") or MAIN_NAME).split())[:MAX_NAME] or MAIN_NAME
        return item
    except (OSError, ValueError):
        pass
    every = [sc.stem for sc, _t in project.iter_sidecars()]
    return _write(project, {**_norm({"name": MAIN_NAME, "papers": every}, MAIN), "name": MAIN_NAME})


def _others(project: Any, but: str | None = None) -> set[str]:
    """The papers some project other than the main one (and ``but``) holds."""
    out: set[str] = set()
    for p in list_projects(project):
        if p["id"] != but:
            out.update(p["papers"])
    return out


def scope_of(project: Any, pid: str) -> set[str]:
    """The paper ids a project holds. The main project: its list, and every
    paper no other project holds."""
    if pid:
        item = get(project, pid)
        return set(item["papers"]) if item else set()
    pinned = set(main(project)["papers"])
    taken = _others(project)
    return pinned | {sc.stem for sc, _t in project.iter_sidecars() if sc.stem not in taken}


def get(project: Any, pid: str) -> dict[str, Any] | None:
    if pid == MAIN:
        return main(project)
    try:
        f = _dir(project, pid) / PROJECT_FILE
    except KeyError:
        return None
    try:
        return _norm(json.loads(f.read_text(encoding="utf-8")), pid)
    except (OSError, ValueError):
        return None


def _write(project: Any, item: dict[str, Any]) -> dict[str, Any]:
    d = project.root if item["id"] == MAIN else _dir(project, item["id"])
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / (PROJECT_FILE + ".tmp")
    tmp.write_text(json.dumps(item, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(d / PROJECT_FILE)
    return item


def list_projects(project: Any) -> list[dict[str, Any]]:
    base = project.root / PROJECTS_DIR
    out = []
    if base.is_dir():
        for d in sorted(base.iterdir()):
            item = get(project, d.name) if d.is_dir() else None
            if item:
                out.append(item)
    return sorted(out, key=lambda p: p["name"].lower())


def papers(project: Any, pid: str) -> list[str]:
    if pid == MAIN:
        return sorted(scope_of(project, MAIN))
    item = get(project, pid)
    return item["papers"] if item else []


def create(project: Any, name: Any, paper_ids: list[str] | None = None) -> dict[str, Any]:
    name = _clean_name(name)
    main(project)  # the main project keeps what it has
    base, n = slug(name), 1
    pid = base
    while (project.root / PROJECTS_DIR / pid).exists():
        n += 1
        pid = f"{base[:55]}-{n}"
    _write(project, _norm({"name": name, "papers": []}, pid))
    return update(project, pid, add=paper_ids or [])


def _pin(project: Any, paper_ids: list[str]) -> None:
    """Papers the main project holds only because no other project does stay
    in it when another project takes them too."""
    m = main(project)
    now = scope_of(project, MAIN)
    keep = [p for p in paper_ids if p in now and p not in m["papers"]]
    if keep:
        m["papers"] = [*m["papers"], *keep]
        _write(project, m)


def update(project: Any, pid: str, *, name: Any = None, add: list[str] | None = None,
           remove: list[str] | None = None, fresh: bool = False) -> dict[str, Any]:
    """Rename, take papers in (shared), let papers go. ``fresh``: papers just
    added to the library, which belong only here."""
    item = get(project, pid)
    if item is None:
        raise KeyError(pid)
    if name is not None:
        item["name"] = _clean_name(name)
    if add:
        add = [p for p in add if _REF.match(p)]
        if pid != MAIN and not fresh:
            _pin(project, add)
        item["papers"] = list(dict.fromkeys([*item["papers"], *add]))
    if remove:
        gone = set(remove)
        if pid == MAIN:
            alone = gone - _others(project)
            if alone:
                raise ProjectError("a paper in no other project stays in the main project: "
                                   "copy it to another project first, or delete it")
        item["papers"] = [p for p in item["papers"] if p not in gone]
    return _write(project, item)


def include(project: Any, paper_ids: list[str], *, fresh: bool = True) -> None:
    """Papers added while a project is open join it, and only it (``fresh``);
    a paper already in the library, added to another project, stays where it was too."""
    if not paper_ids:
        return
    if project.active:
        update(project, project.active, add=list(paper_ids), fresh=fresh)
    elif not fresh or any(p in _others(project) for p in paper_ids):
        update(project, MAIN, add=list(paper_ids))


def _activity(ws: Path) -> tuple[int, str]:
    """A workspace's notes and when anything in it was last changed: its notes,
    table, claims, credits, experiments, datasets, project.json."""
    notes = ws / "notes" if (ws / "notes").is_dir() else ws / "notebook"
    mine = [*notes.glob("*.md"), *notes.glob("*.ink.json")] if notes.is_dir() else []
    n = len(mine)
    paths = [ws / PROJECT_FILE, ws / "matrix.json", ws / "claims.json", ws / "credits.json"]
    for sub in ("experiments", "datasets"):
        if (ws / sub).is_dir():
            paths += list((ws / sub).glob("*.json"))
    paths += mine
    stamps = [p.stat().st_mtime for p in paths if p.is_file()]
    if not stamps:
        return n, ""
    return n, datetime.fromtimestamp(max(stamps), timezone.utc).isoformat(timespec="seconds")


def summary(project: Any) -> dict[str, Any]:
    """The projects, the main one first, with their papers and notes and when
    each was last worked on, and which one is active."""
    on_disk = {sc.stem for sc, _t in project.iter_sidecars()}
    m = main(project)
    n, when = _activity(project.root)
    out = [{"id": MAIN, "main": True, "name": m["name"], "created_at": m["created_at"],
            "papers": len(scope_of(project, MAIN) & on_disk), "notes": n, "updated_at": when}]
    for p in list_projects(project):
        n, when = _activity(project.root / PROJECTS_DIR / p["id"])
        out.append({"id": p["id"], "main": False, "name": p["name"], "created_at": p["created_at"],
                    "papers": sum(1 for x in p["papers"] if x in on_disk), "notes": n,
                    "updated_at": when})
    return {"active": project.active, "projects": out, "papers_total": len(on_disk)}


def folder(project: Any, pid: str) -> Path:
    d = _dir(project, pid)
    if not (d / PROJECT_FILE).is_file():
        raise KeyError(pid)
    return d


def move_out(project: Any, pid: str, dest: Path) -> None:
    """Move a project's folder (to the trash); its papers stay in the library,
    and those in no other project are in the main project from then on."""
    shutil.move(str(folder(project, pid)), str(dest))


# --- moving things between projects ---------------------------------------------

def workspace_of(project: Any, pid: str) -> Path:
    return project.root if pid == MAIN else folder(project, pid)


def contents(project: Any, pid: str) -> dict[str, Any]:
    """What a project holds that can be brought to another: its papers, notes,
    experiments, datasets, and how big its table and Argument map are."""
    from ..schemas import load_sidecar
    from . import claims, experiments, matrix, notes

    get(project, pid) or (_ for _ in ()).throw(KeyError(pid))
    keep = scope_of(project, pid)
    pp = []
    for sc, _t in project.iter_sidecars():
        if sc.stem in keep:
            try:
                paper = load_sidecar(sc)
            except Exception:  # noqa: BLE001 - a broken sidecar is left out
                continue
            pp.append({"paper_id": sc.stem, "title": paper.title or sc.stem, "year": paper.year,
                       "authors": paper.authors[:3]})
    with project.using(pid):
        mx = matrix.load(project)
        cl = claims.load(project)
        return {"id": pid, "papers": sorted(pp, key=lambda p: p["title"].lower()),
                "notes": [{"name": n["name"], "title": n["title"], "kind": n["kind"]}
                          for n in notes.list_notes(project)],
                "experiments": [{"id": e["id"], "title": e["title"]}
                                for e in experiments.list_items(project, "experiment")],
                "datasets": [{"id": d["id"], "name": d["name"]}
                             for d in experiments.list_items(project, "dataset")],
                "columns": len(mx.get("columns") or []), "claims": len(cl.get("claims") or [])}


def _pick(asked: Any, have: list[str]) -> list[str]:
    """"all", a list (of those there are), or nothing."""
    if asked == "all" or asked is True:
        return list(have)
    if isinstance(asked, list):
        want = {str(x) for x in asked}
        return [h for h in have if h in want]
    return []


def copy_into(project: Any, src: str, dest: str, what: dict[str, Any]) -> dict[str, int]:
    """Bring things from project ``src`` into ``dest``: ``papers`` (shared),
    ``matrix`` (columns, and the cells of the papers both now hold), ``claims``,
    ``notes`` and ``experiments`` (copies, with the datasets they use; outputs
    folders are linked, not copied). Each is "all", a list of ids, or left out."""
    from . import claims, experiments, matrix, notes

    if src == dest:
        raise ProjectError("pick another project to bring things from")
    if get(project, src) is None or get(project, dest) is None:
        raise KeyError(src if get(project, src) is None else dest)
    done = {"papers": 0, "columns": 0, "cells": 0, "claims": 0, "notes": 0, "experiments": 0,
            "datasets": 0}
    have = sorted(scope_of(project, src))
    paper_ids = _pick(what.get("papers"), have)
    if paper_ids:
        before = scope_of(project, dest)
        update(project, dest, add=paper_ids)
        done["papers"] = len(set(paper_ids) - before)
    if what.get("matrix"):
        with project.using(src):
            sm = matrix.load(project)
        with project.using(dest):
            dm = matrix.load(project)
            by_name = {c["name"].lower(): c["id"] for c in dm["columns"]}
            ids = {c["id"] for c in dm["columns"]}
            remap: dict[str, str] = {}
            for col in sm["columns"]:
                if col["name"].lower() in by_name:
                    remap[col["id"]] = by_name[col["name"].lower()]
                    continue
                cid, n = col["id"], 2
                while cid in ids:
                    cid, n = f"{col['id']}-{n}", n + 1
                ids.add(cid)
                dm["columns"].append({**col, "id": cid})
                remap[col["id"]] = cid
                done["columns"] += 1
            holds = scope_of(project, dest)
            for pid, row in (sm.get("cells") or {}).items():
                if pid not in holds:
                    continue
                mine = dm["cells"].setdefault(pid, {})
                for cid, val in row.items():
                    if cid in remap and not str(mine.get(remap[cid], "")).strip():
                        mine[remap[cid]] = val
                        done["cells"] += 1
            matrix.save(project, dm)
    if what.get("claims"):
        with project.using(src):
            sc = claims.load(project)
        with project.using(dest):
            dc = claims.load(project)
            mine = {c["id"] for c in dc["claims"]}
            only = None if what["claims"] in ("all", True) else set(what["claims"])
            for c in sc["claims"]:
                if only is not None and c["id"] not in only:
                    continue
                cid = c["id"] if c["id"] not in mine else claims.new_id()
                dc["claims"].append({**c, "id": cid})
                done["claims"] += 1
            if not dc.get("question") and sc.get("question"):
                dc["question"] = sc["question"]
            claims.save(project, dc)
    with project.using(src):
        src_notes = [n["name"] for n in notes.list_notes(project)]
        src_exps = [e["id"] for e in experiments.list_items(project, "experiment")]
    for name in _pick(what.get("notes"), src_notes):
        with project.using(src):
            note = notes.get(project, name)
            pics = notes.pictures(note.get("text") or "") if note["kind"] == "md" else [
                i["src"] for pg in note["pages"] for i in pg["items"] if i.get("t") == "image"]
            files = {}
            for rel in pics:
                try:
                    files[rel] = notes.asset_path(project, rel.split("/", 1)[1]).read_bytes()
                except (KeyError, OSError):
                    continue
                if rel.endswith(".svg"):  # a sketch's PNG twin, for LaTeX
                    try:
                        twin = rel[:-4] + ".png"
                        files[twin] = notes.asset_path(project, twin.split("/", 1)[1]).read_bytes()
                    except (KeyError, OSError):
                        pass
        with project.using(dest):
            d = notes.folder(project) / notes.ASSETS_DIR
            for rel, data in files.items():
                f = d / rel.split("/", 1)[1]
                if not f.exists():
                    d.mkdir(parents=True, exist_ok=True)
                    f.write_bytes(data)
            made = notes.create(project, note["title"], note["kind"])
            if note["kind"] == "ink":
                notes.save(project, made["name"], pages=note["pages"])
            else:
                notes.save(project, made["name"], note["text"])
        done["notes"] += 1
    for eid in _pick(what.get("experiments"), src_exps):
        with project.using(src):
            item = experiments.get(project, "experiment", eid)
            used = [experiments.get(project, "dataset", x) for x in item.get("datasets") or []]
        with project.using(dest):
            for ds in (x for x in used if x):
                if experiments.get(project, "dataset", ds["id"]) is None:
                    experiments._write(project, "dataset", ds)
                    done["datasets"] += 1
            new_id, n = item["id"], 2
            while experiments.get(project, "experiment", new_id) is not None:
                new_id, n = f"{item['id']}-{n}", n + 1
            experiments._write(project, "experiment", {**item, "id": new_id})
        done["experiments"] += 1
    return done
