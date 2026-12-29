"""Projects (#76): workspaces in one library, for a thesis, a survey, a grant.

A project is a folder, ``<root>/projects/<id>/``, holding ``project.json``

    {"schema_version": 1, "id": "survey-gnn", "name": "GNN survey",
     "created_at": "...", "papers": ["kipf2017semi", "velickovic2018graph"]}

and, as it is used, its own ``matrix.json``, ``claims.json``, ``credits.json``,
``experiments/`` and ``datasets/`` (core/project.py's ``workspace``). Papers
are held by reference: each paper (its PDF, sidecar and highlights) exists once
in ``literature/``, and any number of projects can list it. The library folder
itself is the default workspace and holds every paper; nothing moves when the
first project is made.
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
            "created_at": str(raw.get("created_at") or "")[:40] or _now(), "papers": papers}


def get(project: Any, pid: str) -> dict[str, Any] | None:
    try:
        f = _dir(project, pid) / PROJECT_FILE
    except KeyError:
        return None
    try:
        return _norm(json.loads(f.read_text(encoding="utf-8")), pid)
    except (OSError, ValueError):
        return None


def _write(project: Any, item: dict[str, Any]) -> dict[str, Any]:
    d = _dir(project, item["id"])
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
    item = get(project, pid)
    return item["papers"] if item else []


def create(project: Any, name: Any, paper_ids: list[str] | None = None) -> dict[str, Any]:
    name = _clean_name(name)
    base, n = slug(name), 1
    pid = base
    while (project.root / PROJECTS_DIR / pid).exists():
        n += 1
        pid = f"{base[:55]}-{n}"
    return _write(project, _norm({"name": name, "papers": paper_ids or []}, pid))


def update(project: Any, pid: str, *, name: Any = None, add: list[str] | None = None,
           remove: list[str] | None = None) -> dict[str, Any]:
    item = get(project, pid)
    if item is None:
        raise KeyError(pid)
    if name is not None:
        item["name"] = _clean_name(name)
    if add:
        item["papers"] = list(dict.fromkeys([*item["papers"], *(p for p in add if _REF.match(p))]))
    if remove:
        gone = set(remove)
        item["papers"] = [p for p in item["papers"] if p not in gone]
    return _write(project, item)


def include(project: Any, paper_ids: list[str]) -> None:
    """Papers added while a project is open join it (they are in the library
    either way)."""
    if project.active and paper_ids:
        update(project, project.active, add=list(paper_ids))


def _activity(ws: Path) -> tuple[int, str]:
    """A workspace's notes and when anything in it was last changed: its notes,
    table, claims, credits, experiments, datasets, project.json."""
    notes = ws / "notes" if (ws / "notes").is_dir() else ws / "notebook"
    n = sum(1 for f in notes.glob("*.md")) if notes.is_dir() else 0
    paths = [ws / PROJECT_FILE, ws / "matrix.json", ws / "claims.json", ws / "credits.json"]
    for sub in ("experiments", "datasets"):
        if (ws / sub).is_dir():
            paths += list((ws / sub).glob("*.json"))
    if notes.is_dir():
        paths += list(notes.glob("*.md"))
    stamps = [p.stat().st_mtime for p in paths if p.is_file()]
    if not stamps:
        return n, ""
    return n, datetime.fromtimestamp(max(stamps), timezone.utc).isoformat(timespec="seconds")


def summary(project: Any) -> dict[str, Any]:
    """The projects, with their papers and notes and when each was last
    worked on, and which one is active."""
    on_disk = {sc.stem for sc, _t in project.iter_sidecars()}
    lib_notes, lib_when = _activity(project.root)
    out = []
    for p in list_projects(project):
        n, when = _activity(project.root / PROJECTS_DIR / p["id"])
        out.append({"id": p["id"], "name": p["name"], "created_at": p["created_at"],
                    "papers": sum(1 for x in p["papers"] if x in on_disk), "notes": n,
                    "updated_at": when})
    return {"active": project.active,
            "library": {"papers": len(on_disk), "notes": lib_notes, "updated_at": lib_when},
            "projects": out}


def folder(project: Any, pid: str) -> Path:
    d = _dir(project, pid)
    if not (d / PROJECT_FILE).is_file():
        raise KeyError(pid)
    return d


def move_out(project: Any, pid: str, dest: Path) -> None:
    """Move a project's folder (to the trash); its papers stay in the library."""
    shutil.move(str(folder(project, pid)), str(dest))
