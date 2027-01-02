"""A project's code folder (#264): where the code of its experiments lives.

One repo, many runs: a project has one code folder, chosen when it is made
(created inside the project, by default as a Git repo, or an existing folder
or repo), stored as ``code_dir`` in its ``project.json``. MonalLab writes into
it only what is missing, and never changes or deletes anything there:

    <code>/.monallab/project.json   which MonalLab project this is (for VS Code
                                    and ``monal run``, #231)
    <code>/README.md                the project's name and a suggested layout
    <code>/.gitignore               caches, environments and run outputs

Each experiment's own folder, ``experiments/<id>/``, is #265.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

from . import projects as pm

DEFAULT = "code"      # inside the project's folder
MARKER = ".monallab"  # the folder holding project.json

GITIGNORE = """\
# Python
__pycache__/
*.pyc
.venv/
venv/

# Notebooks and editors
.ipynb_checkpoints/
.DS_Store

# What a run writes: plots and checkpoints. Remove this line to keep them in Git.
experiments/*/outputs/
"""


class CodeFolderError(ValueError):
    """A folder that can't be used, with a message fit for an API reply."""


def _readme(name: str) -> str:
    return f"""# {name}

Code for the experiments of the MonalLab project “{name}”.

A suggested layout (MonalLab makes only the folders under `experiments/`, one
per experiment, with its notes and outputs):

```
src/           code every experiment shares
data/          datasets (large ones kept out of Git)
notebooks/     exploration
experiments/   one folder per experiment: its README, config and outputs/
```

`.monallab/project.json` tells MonalLab's tools which project this folder belongs to.
"""


def _base(project: Any, pid: str) -> Path:
    return pm.workspace_of(project, pid)


def resolve(project: Any, pid: str, code_dir: str) -> Path | None:
    """The code folder's path: as stored, relative to the project's folder."""
    if not code_dir:
        return None
    p = Path(code_dir).expanduser()
    return p if p.is_absolute() else _base(project, pid) / p


def _git_top(path: Path) -> str:
    """The top of the Git repo ``path`` is in, or "" (no Git, or not in one)."""
    if not shutil.which("git"):
        return ""
    try:
        r = subprocess.run(["git", "-C", str(path), "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def get(project: Any, pid: str) -> dict[str, Any]:
    """The project's code folder: as stored, where it is, whether it is there and
    in a Git repo."""
    item = pm.get(project, pid)
    if item is None:
        raise KeyError(pid)
    raw = item.get("code_dir") or ""
    path = resolve(project, pid, raw)
    exists = bool(path and path.is_dir())
    return {"code_dir": raw, "path": str(path) if path else "", "exists": exists,
            "git": bool(exists and _git_top(path)), "default": str(_base(project, pid) / DEFAULT)}


def check(project: Any, pid: str, mode: str, path: str = "") -> Path:
    """The folder a setting would use, or CodeFolderError saying why not.
    ``create``: ``path`` or the default, made if missing (its parent must be
    there); ``existing``: ``path``, which must be a folder that can be written."""
    if mode not in ("create", "existing"):
        raise CodeFolderError("choose to create a folder or use an existing one")
    raw = (path or "").strip()
    if mode == "existing" and not raw:
        raise CodeFolderError("give the path of the folder")
    target = resolve(project, pid, raw) if raw else _base(project, pid) / DEFAULT
    target = Path(os.path.normpath(target))
    if target.exists() and not target.is_dir():
        raise CodeFolderError(f"{target} is a file, not a folder")
    if mode == "existing" and not target.is_dir():
        raise CodeFolderError(f"there is no folder {target}")
    if mode == "create" and not target.exists():
        parent = next((p for p in target.parents if p.exists()), None)
        if parent is None or not parent.is_dir() or not os.access(parent, os.W_OK):
            raise CodeFolderError(f"{target.parent} can't be written to")
        return target
    if not os.access(target, os.W_OK):
        raise CodeFolderError(f"{target} can't be written to")
    return target


def _write_missing(f: Path, text: str, made: list[str], root: Path) -> None:
    if f.exists():
        return
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(text, encoding="utf-8")
    made.append(f.relative_to(root).as_posix())


def set_folder(project: Any, pid: str, mode: str, path: str = "",
               git: bool = True) -> dict[str, Any]:
    """Set the project's code folder: create it (with ``git init`` unless it is
    already in a repo, or ``git`` is False) or take an existing one, then add
    what is missing. Returns the setting, what was made and any notes."""
    item = pm.get(project, pid)
    if item is None:
        raise KeyError(pid)
    target = check(project, pid, mode, path)
    target.mkdir(parents=True, exist_ok=True)
    made: list[str] = []
    notes: list[str] = []
    marker = {"schema_version": 1, "project_id": pid or pm.MAIN_ALIAS, "name": item["name"],
              "library": str(project.root)}
    _write_missing(target / MARKER / "project.json",
                   json.dumps(marker, indent=2, ensure_ascii=False) + "\n", made, target)
    _write_missing(target / "README.md", _readme(item["name"]), made, target)
    _write_missing(target / ".gitignore", GITIGNORE, made, target)
    if git:
        top = _git_top(target)
        if top:
            if Path(top).resolve() != target.resolve():
                notes.append(f"it is inside the Git repo {top}, so no new repo was started")
        elif not shutil.which("git"):
            notes.append("Git isn't installed, so no repo was started")
        else:
            try:
                r = subprocess.run(["git", "init", "-q"], cwd=str(target), capture_output=True,
                                   text=True, timeout=30)
                if r.returncode == 0:
                    made.append(".git/")
                else:
                    notes.append("git init failed: " + (r.stderr.strip() or "no reason given"))
            except (OSError, subprocess.SubprocessError) as e:
                notes.append(f"git init failed: {e}")
    base = _base(project, pid).resolve()
    try:
        stored = target.resolve().relative_to(base).as_posix()
    except ValueError:
        stored = str(target.resolve())
    item["code_dir"] = stored
    pm._write(project, item)
    return {**get(project, pid), "made": made, "notes": notes}


def clear(project: Any, pid: str) -> dict[str, Any]:
    """Forget the code folder (the folder itself is left as it is)."""
    item = pm.get(project, pid)
    if item is None:
        raise KeyError(pid)
    item["code_dir"] = ""
    pm._write(project, item)
    return get(project, pid)
