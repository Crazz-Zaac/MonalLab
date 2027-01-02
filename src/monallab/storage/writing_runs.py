"""Writing (#242): pictures from an experiment run, into a manuscript folder.

A run's plots are copied, not linked, so the manuscript stays a LaTeX folder
that compiles anywhere (a zip, Overleaf). Where each came from is kept in the
manuscript's hidden ``.sources.json`` (``{"figures/loss.png": {"experiment":
id, "path": "plots/loss.png", "size": …, "mtime": …}}``), so a later run's new
version of a plot can be brought in with Update.
"""

from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path
from typing import Any

from . import experiments, writing

# What \includegraphics takes with pdfLaTeX (and EPS with most set-ups); SVG
# needs the svg package and Inkscape, so it is shown, with a note.
FIGURE_EXT = frozenset({"png", "jpg", "jpeg", "pdf", "eps", "svg"})
SOURCES = ".sources.json"
MAX_LISTED = 2000
MAX_SCANNED = 50000
MAX_FILE = 50 * 1024 * 1024


class RunsError(ValueError):
    pass


def _ext(name: str) -> str:
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def runs(project: Any) -> list[dict[str, Any]]:
    """The experiments that have an outputs folder on this computer, newest first."""
    out = []
    for item in experiments.list_items(project, "experiment"):
        d = experiments.outputs_dir(project, item)
        if d is None:
            continue
        out.append({"id": item["id"], "title": item["title"], "date": item.get("date", ""),
                    "status": item.get("status", ""), "outputs": item.get("outputs", ""),
                    "exists": d.is_dir()})
    return out


def figures(project: Any, exp_id: str) -> dict[str, Any]:
    """The pictures of a run's outputs folder LaTeX can include (and SVGs), with
    size and modification time; subfolders included, hidden ones left out."""
    item = experiments.get(project, "experiment", exp_id)
    if item is None:
        raise KeyError(exp_id)
    d = experiments.outputs_dir(project, item)
    out: dict[str, Any] = {"id": item["id"], "title": item["title"],
                           "folder": item.get("outputs", ""), "exists": bool(d and d.is_dir()),
                           "files": [], "truncated": False}
    if not out["exists"]:
        return out
    scanned = 0
    for top, dirs, names in os.walk(d, followlinks=False):
        dirs[:] = sorted(x for x in dirs if not x.startswith("."))
        scanned += len(dirs) + len(names)
        if scanned > MAX_SCANNED or len(out["files"]) >= MAX_LISTED:
            out["truncated"] = True
            break
        for name in sorted(names):
            if name.startswith(".") or _ext(name) not in FIGURE_EXT:
                continue
            fp = Path(top) / name
            try:
                st = fp.stat()
            except OSError:
                continue
            if not fp.is_file() or not fp.resolve().is_relative_to(d):
                continue
            out["files"].append({"path": fp.relative_to(d).as_posix(), "size": st.st_size,
                                 "mtime": int(st.st_mtime * 1000), "ext": _ext(name)})
    out["files"].sort(key=lambda f: f["path"])
    return out


def figure_file(project: Any, exp_id: str, rel: str) -> Path:
    """One picture of a run's outputs folder; KeyError for anything else."""
    item = experiments.get(project, "experiment", exp_id)
    if item is None:
        raise KeyError(exp_id)
    d = experiments.outputs_dir(project, item)
    if d is None or not rel or rel.startswith(("/", "\\")) or "\\" in rel:
        raise KeyError(rel)
    parts = rel.split("/")
    hidden = any(p in ("", ".", "..") or p.startswith(".") for p in parts)
    if hidden or _ext(parts[-1]) not in FIGURE_EXT:
        raise KeyError(rel)
    fp = (d / rel).resolve()
    if not fp.is_relative_to(d) or not fp.is_file():
        raise KeyError(rel)
    return fp


def _sources(ms: Any) -> dict[str, Any]:
    try:
        data = json.loads((writing.folder(ms) / SOURCES).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_sources(ms: Any, data: dict[str, Any]) -> None:
    p = writing.folder(ms) / SOURCES
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(p)


def _safe(name: str) -> str:
    """A file name LaTeX reads without trouble (no spaces, no odd characters)."""
    stem, dot, ext = name.rpartition(".")
    stem = re.sub(r"[^A-Za-z0-9_-]+", "-", stem if dot else name).strip("-") or "figure"
    return f"{stem}.{ext.lower()}" if dot else stem


def import_figures(project: Any, ms: Any, exp_id: str, paths: list[str], dest: str = "figures",
                   prefix: bool = False) -> dict[str, Any]:
    """Copy pictures of a run into a folder of the manuscript. A name already
    taken by another file gets -2, -3…; one that came from the same place is
    brought up to date instead. ``prefix`` puts the run's id in front."""
    if not paths:
        raise RunsError("no pictures chosen")
    item = experiments.get(project, "experiment", exp_id)
    if item is None:
        raise KeyError(exp_id)
    dest = dest.strip("/")
    if dest:
        writing.path_of(ms, dest)  # KeyError for a name that can't be a folder here
    sources = _sources(ms)
    done, notes = [], []
    for rel in paths[:MAX_LISTED]:
        src = figure_file(project, exp_id, rel)
        if src.stat().st_size > MAX_FILE:
            notes.append(f"{rel} is over 50 MB: left out")
            continue
        name = _safe(src.name)
        if prefix:
            name = f"{exp_id}-{name}"
        target = f"{dest}/{name}" if dest else name
        same = lambda t: (sources.get(t) or {}).get("experiment") == exp_id \
            and (sources.get(t) or {}).get("path") == rel  # noqa: E731
        stem, _, ext = name.rpartition(".")
        n = 2
        while writing.path_of(ms, target).exists() and not same(target):
            target = f"{dest}/{stem}-{n}.{ext}" if dest else f"{stem}-{n}.{ext}"
            n += 1
        p = writing.path_of(ms, target)
        p.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, p)
        st = src.stat()
        sources[target] = {"experiment": exp_id, "title": item["title"], "path": rel,
                           "size": st.st_size, "mtime": int(st.st_mtime * 1000)}
        done.append(target)
        if _ext(name) == "svg":
            notes.append(f"{target}: SVG needs \\usepackage{{svg}} and \\includesvg (with "
                         "Inkscape installed); a PNG or PDF of the plot is simpler")
    _save_sources(ms, sources)
    return {"imported": done, "notes": notes}


def from_runs(project: Any, ms: Any) -> list[dict[str, Any]]:
    """The manuscript's pictures that came from a run, and whether the run has a
    newer version ("changed") or no longer has it ("gone")."""
    out = []
    sources = _sources(ms)
    for target, s in sorted(sources.items()):
        if not writing.path_of(ms, target).exists():
            continue
        state = "same"
        try:
            src = figure_file(project, s.get("experiment", ""), s.get("path", ""))
            st = src.stat()
            if st.st_size != s.get("size") or int(st.st_mtime * 1000) != s.get("mtime"):
                state = "changed"
        except KeyError:
            state = "gone"
        out.append({"file": target, **s, "state": state})
    return out


def update(project: Any, ms: Any, files: list[str] | None = None) -> dict[str, Any]:
    """Bring pictures up to date with their runs (all that changed, or those named)."""
    sources = _sources(ms)
    done = []
    for row in from_runs(project, ms):
        if row["state"] != "changed" or (files and row["file"] not in files):
            continue
        src = figure_file(project, row["experiment"], row["path"])
        shutil.copy2(src, writing.path_of(ms, row["file"]))
        st = src.stat()
        sources[row["file"]].update(size=st.st_size, mtime=int(st.st_mtime * 1000))
        done.append(row["file"])
    _save_sources(ms, sources)
    return {"updated": done}


def renamed(ms: Any, src: str, dst: str) -> None:
    """Keep where pictures came from when a file or folder of them moves."""
    sources = _sources(ms)
    moved = {}
    for k, v in sources.items():
        if k == src:
            moved[dst] = v
        elif k.startswith(src + "/"):
            moved[dst + k[len(src):]] = v
        else:
            moved[k] = v
    if moved != sources:
        _save_sources(ms, moved)
