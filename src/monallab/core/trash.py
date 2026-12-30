"""Deleting a paper's PDF, the whole paper, or one highlight into a recoverable trash (#81).

Two operations, kept apart on purpose, because the JSON sidecar is the durable
asset and the PDF is replaceable:

* **delete the PDF** — the paper's PDF (and any archived arXiv versions of it)
  go to the trash. The sidecar and every highlight stay; the reader still
  opens the paper and shows them.
* **delete the paper** — the PDFs *and* the sidecar go, so its highlights and
  notes go with it, and they leave the search index.
* **delete a highlight** — it leaves the paper's sidecar and the search index;
  the trash entry holds the highlight itself (no files), and restoring puts it
  back in its place, searchable again when Ollama is up.

Nothing is unlinked: files are moved to ``.monal/trash/<entry>/`` with a
``manifest.json`` saying where each came from, and :func:`restore` puts them
back. Entries older than the project's retention (Settings; ``config.TRASH_DAYS``,
30, by default) are deleted for good by :func:`purge_expired`, run whenever the
trash is listed and when the app starts. :func:`empty` deletes one entry or all
for good, from the Trash and Settings pages (after a confirmation) or the CLI.

Derived data for the paper is removed, not trashed, because it is rebuilt on
demand: the repaired-PDF copy, the parsed bibliography, figures, outline and
equation caches.

Paths come from the project's own files, never from a caller: a paper is
found by id among the sidecars on disk (:func:`locate`), and a manifest's paths
are checked to stay inside the literature folder before anything is moved.
"""
from __future__ import annotations

import json
import re
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .. import config
from ..schemas import Highlight, load_sidecar, save_sidecar

TRASH_DIR = "trash"
MANIFEST = "manifest.json"
# Per-paper caches in .monal/citecache, keyed by a hash of the paper id.
CITECACHE_KINDS = ("bib", "figs", "outline")


class TrashError(RuntimeError):
    """Base class for trash failures."""


class NothingToDelete(TrashError):
    """The paper has no PDF to delete."""


class UnknownEntry(TrashError):
    """No trash entry by that name."""


class RestoreConflict(TrashError):
    """A file the entry would restore already exists; nothing was moved."""


# --- finding things ------------------------------------------------------------


def trash_root(project: Any) -> Path:
    return project.root / config.INDEX_DIR / TRASH_DIR


def locate(project: Any, paper_id: str) -> tuple[Path, str] | None:
    """(sidecar, tier) for a paper id, or None. Only ids found on disk match."""
    for sidecar, tier in project.iter_sidecars():
        if sidecar.stem == paper_id:
            return sidecar, tier
    return None


def pdf_files(sidecar: Path) -> list[Path]:
    """The paper's PDF and its archived arXiv versions (``<id>.v3.pdf``), plus a
    half-finished update download (``<id>.v4.download``).

    A file that is another paper's own PDF is never included: ``a.v2.pdf`` is
    paper ``a.v2``'s if ``a.v2.json`` exists.
    """
    stem = sidecar.stem
    pattern = re.compile(rf"^{re.escape(stem)}(?:\.v[^./]+)?\.(?:pdf|download)$")
    out = []
    for p in sidecar.parent.iterdir():
        if not p.is_file() or not pattern.match(p.name):
            continue
        if p.stem != stem and p.with_suffix(".json").exists():
            continue  # another paper's PDF that happens to share the prefix
        out.append(p)
    return sorted(out, key=lambda p: (p.name != f"{stem}.pdf", p.name))


def _rel(project: Any, path: Path) -> str:
    return path.resolve().relative_to(project.root.resolve()).as_posix()


# --- planning and deleting -------------------------------------------------------


def plan(project: Any, paper_id: str, *, pdf_only: bool) -> dict[str, Any]:
    """What a delete would move, without moving anything.

    Used for the confirmation the UI and the CLI show first.
    """
    found = locate(project, paper_id)
    if found is None:
        raise KeyError(paper_id)
    sidecar, tier = found
    paper = load_sidecar(sidecar)
    files = pdf_files(sidecar) + ([] if pdf_only else [sidecar])
    n = len(paper.highlights)
    return {
        "paper_id": paper_id,
        "title": paper.title or paper_id,
        "tier": tier,
        "kind": "pdf" if pdf_only else "paper",
        "files": [{"path": _rel(project, f), "bytes": f.stat().st_size} for f in files],
        "bytes": sum(f.stat().st_size for f in files),
        "n_highlights": n,
        # The number that matters for the confirmation: what is lost.
        "highlights_lost": 0 if pdf_only else n,
    }


def delete(project: Any, paper_id: str, *, pdf_only: bool) -> dict[str, Any]:
    """Move the paper's PDF (``pdf_only``) or the whole paper to the trash.

    Returns the trash entry's manifest, plus what else was cleaned up.
    Raises KeyError for an unknown paper and NothingToDelete when there is no
    PDF to delete.
    """
    p = plan(project, paper_id, pdf_only=pdf_only)
    if not p["files"]:
        raise NothingToDelete(f"{paper_id} has no PDF on disk")

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    entry = f"{stamp}-{paper_id}-{p['kind']}"
    dest = trash_root(project) / entry
    dest.mkdir(parents=True)
    manifest = {**p, "entry": entry, "deleted_at": datetime.now(timezone.utc).isoformat()}
    # Written before anything moves, so an interrupted delete is still
    # restorable from what did move.
    (dest / MANIFEST).write_text(json.dumps(manifest, indent=1), encoding="utf-8")

    moved: list[tuple[Path, Path]] = []
    try:
        for f in p["files"]:
            src = project.root / f["path"]
            target = dest / "files" / f["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(target))
            moved.append((src, target))
    except Exception:
        for src, target in reversed(moved):  # put back what had moved
            shutil.move(str(target), str(src))
        shutil.rmtree(dest, ignore_errors=True)
        raise

    manifest["caches_removed"] = clear_caches(project, paper_id)
    if not pdf_only:
        manifest["index"] = remove_from_index(project, paper_id)
    return manifest


def clear_caches(project: Any, paper_id: str) -> list[str]:
    """Remove the paper's derived files (all rebuilt on demand)."""
    from ..ingest.citations import _cache_path

    base = project.root / config.INDEX_DIR
    candidates = [base / "pdfcache" / f"{paper_id}.pdf"]
    candidates += [_cache_path(project, kind, paper_id) for kind in CITECACHE_KINDS]
    candidates += [base / "equations" / f"{paper_id}.{k}.json" for k in ("source", "ocr")]
    removed = []
    for c in candidates:
        if c.is_file():
            c.unlink()
            removed.append(_rel(project, c))
    return removed


def remove_from_index(
    project: Any, paper_id: str, highlight_id: str | None = None
) -> dict[str, Any]:
    """Drop the paper's highlights, or just one, from the search index.

    No Ollama needed: rows are deleted, nothing is embedded.

    Never raises: a missing index or sqlite-vec is reported, and a Reindex
    later gives the same result.
    """
    db_path = project.index_db
    if not db_path.exists():
        return {"removed": 0, "note": "no index yet"}
    try:
        from ..storage.index import connect

        db = connect(db_path)
    except Exception as e:  # noqa: BLE001
        return {"removed": 0, "note": f"index not updated ({e}); Reindex to drop them"}
    try:
        if highlight_id is None:
            rows = db.execute("SELECT rowid FROM highlights WHERE paper_id = ?", (paper_id,))
        else:
            rows = db.execute(
                "SELECT rowid FROM highlights WHERE paper_id = ? AND highlight_id = ?",
                (paper_id, highlight_id),
            )
        rowids = [r[0] for r in rows]
        for table in ("vec_highlights", "fts_highlights", "highlights"):
            db.executemany(f"DELETE FROM {table} WHERE rowid = ?", [(r,) for r in rowids])
        db.commit()
    finally:
        db.close()
    return {"removed": len(rowids), "note": ""}


# --- the trash -----------------------------------------------------------------------


def _entry_dir(project: Any, entry: str) -> Path:
    """The entry's folder, found by listing the trash (never by joining a path)."""
    root = trash_root(project)
    if root.exists():
        for d in root.iterdir():
            if d.is_dir() and d.name == entry and (d / MANIFEST).is_file():
                return d
    raise UnknownEntry(entry)


def _manifest(d: Path) -> dict[str, Any]:
    return json.loads((d / MANIFEST).read_text(encoding="utf-8"))


def _deleted_at(m: dict[str, Any]) -> datetime | None:
    try:
        t = datetime.fromisoformat(m["deleted_at"])
    except (KeyError, TypeError, ValueError):
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def _entries(project: Any) -> list[tuple[Path, dict[str, Any]]]:
    root = trash_root(project)
    if not root.exists():
        return []
    out = []
    for d in root.iterdir():
        if d.is_dir() and (d / MANIFEST).is_file():
            try:
                out.append((d, _manifest(d)))
            except (OSError, ValueError):
                continue
    return out


def retention(project: Any) -> int:
    """Days an entry is kept: the project's choice, else ``config.TRASH_DAYS``."""
    from ..storage.settings import trash_days

    return trash_days(project)


def would_purge(project: Any, days: int, now: datetime | None = None) -> int:
    """How many entries a retention of ``days`` would delete for good now."""
    if days <= 0:
        return 0
    cutoff = (now or datetime.now(timezone.utc)) - timedelta(days=days)
    return sum(1 for _d, m in _entries(project)
               if (t := _deleted_at(m)) is not None and t < cutoff)


def purge_expired(project: Any, days: int | None = None, now: datetime | None = None) -> list[str]:
    """Delete for good the entries older than ``days`` (the project's retention).

    An entry whose date can't be read is kept: only a known age expires.
    Returns the names of the entries deleted.
    """
    days = retention(project) if days is None else days
    if days <= 0:
        return []  # 0 or less: keep everything until emptied by hand
    cutoff = (now or datetime.now(timezone.utc)) - timedelta(days=days)
    gone = []
    for d, m in _entries(project):
        t = _deleted_at(m)
        if t is not None and t < cutoff:
            shutil.rmtree(d, ignore_errors=True)
            gone.append(d.name)
    return gone


def list_trash(project: Any, now: datetime | None = None) -> list[dict[str, Any]]:
    """Every trash entry's manifest, newest first, after purging expired ones.

    Each carries ``expires_at``: when it will be deleted for good.
    """
    purge_expired(project, now=now)
    days = retention(project)
    out = []
    for _d, m in _entries(project):
        t = _deleted_at(m)
        if t is not None and days > 0:
            m["expires_at"] = (t + timedelta(days=days)).isoformat()
        out.append(m)
    return sorted(out, key=lambda m: m.get("deleted_at", ""), reverse=True)


def trashed_highlight_ids(project: Any, paper_id: str) -> list[str]:
    """The ids of this paper's highlights waiting in the trash.

    New highlights are numbered past these too, so restoring one never meets
    a newer highlight that took its id (or a claim linked to it, the wrong one).
    """
    return [m["highlight"].get("id", "") for _d, m in _entries(project)
            if m.get("kind") == "highlight" and m.get("paper_id") == paper_id
            and isinstance(m.get("highlight"), dict)]


def delete_highlight(
    project: Any, paper_id: str, highlight_id: str, *, keep: bool = True
) -> dict[str, Any]:
    """Move one highlight out of its paper into the trash; drop it from search.

    ``keep=False`` skips the trash: for taking back a mark just made (Ctrl+Z),
    which nobody means to keep. Raises KeyError for an unknown paper or
    highlight.
    """
    found = locate(project, paper_id)
    if found is None:
        raise KeyError(paper_id)
    sidecar, tier = found
    paper = load_sidecar(sidecar)
    at = next((i for i, h in enumerate(paper.highlights) if h.id == highlight_id), None)
    if at is None:
        raise KeyError(highlight_id)
    h = paper.highlights[at]
    now = datetime.now(timezone.utc)
    entry = f"{now.strftime('%Y%m%dT%H%M%S%fZ')}-{paper_id}-highlight-{highlight_id}"
    dest = trash_root(project) / entry
    manifest = {
        "entry": entry, "kind": "highlight", "paper_id": paper_id, "title": paper.title,
        "tier": tier, "deleted_at": now.isoformat(), "files": [],
        "highlight": h.to_dict(), "position": at,
    }
    # The manifest holds the highlight, so it is written before the sidecar
    # changes: an interrupted delete loses nothing.
    if keep:
        dest.mkdir(parents=True)
        (dest / MANIFEST).write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    else:
        manifest["entry"] = None
    del paper.highlights[at]
    save_sidecar(paper, sidecar)
    manifest["index"] = remove_from_index(project, paper_id, highlight_id)
    manifest["n_highlights"] = sum(1 for x in paper.highlights if x.in_lists)
    return manifest


def _restore_highlight(project: Any, d: Path, m: dict[str, Any]) -> dict[str, Any]:
    found = locate(project, m["paper_id"])
    if found is None:
        raise TrashError(
            f"its paper “{m.get('title') or m['paper_id']}” is not in the library; "
            "restore it first")
    sidecar, _tier = found
    paper = load_sidecar(sidecar)
    h = Highlight.from_dict(m["highlight"])
    if any(x.id == h.id for x in paper.highlights):
        raise RestoreConflict(f"{m['paper_id']} already has a highlight {h.id}")
    at = min(int(m.get("position", len(paper.highlights))), len(paper.highlights))
    paper.highlights.insert(at, h)
    save_sidecar(paper, sidecar)
    shutil.rmtree(d)
    return {**m, "restored": [h.id], "index": add_to_index(project, paper, h)}


def add_to_index(project: Any, paper: Any, h: Any) -> dict[str, Any]:
    """Put one restored highlight back in search: by keyword at once, by
    meaning when Ollama can embed it.

    Never raises. ``{"added": 0|1, "vector": bool, "note": str}``; the note
    says when search by meaning waits for a Reindex.
    """
    if not h.in_lists:
        return {"added": 0, "vector": False, "note": ""}
    try:
        from ..storage.index import connect, index_one

        db = connect(project.index_db)
    except Exception as e:  # noqa: BLE001
        return {"added": 0, "vector": False, "note": f"not searchable yet ({e}); Reindex to add it"}
    try:
        out = index_one(db, paper, h)
    except Exception as e:  # noqa: BLE001  (an embedder that fails oddly)
        return {"added": 1, "vector": False,
                "note": f"searchable by keyword; by meaning after a Reindex ({e})"}
    finally:
        db.close()
    if out["added"] and not out["vector"]:
        out["note"] = f"searchable by keyword; by meaning after a Reindex ({out['note']})"
    return out


# --- experiments and datasets (their records live beside matrix.json) ---------------

EX_KINDS = ("experiment", "dataset")


def delete_ex_item(project: Any, kind: str, item_id: str) -> dict[str, Any]:
    """Move an experiment or a dataset to the trash, as a paper or a highlight
    is: its record goes into the manifest, so Restore can write it back.

    A dataset is also taken off the experiments that used it; the manifest
    remembers which, so Restore links it to them again. Raises KeyError for an
    unknown item.
    """
    from ..storage import experiments as ex

    if kind not in EX_KINDS:
        raise KeyError(kind)
    item = ex.get(project, kind, item_id)
    if item is None:
        raise KeyError(item_id)
    used_by = [e["id"] for e in ex.list_items(project, "experiment")
               if item_id in e.get("datasets", [])] if kind == "dataset" else []
    now = datetime.now(timezone.utc)
    entry = f"{now.strftime('%Y%m%dT%H%M%S%fZ')}-{kind}-{item_id}"
    title = item.get("title") or item.get("name") or item_id
    manifest = {
        "entry": entry, "kind": kind, "item_id": item_id, "title": title,
        "deleted_at": now.isoformat(), "files": [], "item": item, "used_by": used_by,
        # The project it was in (#76), so Restore puts it back there.
        "project": project.active,
    }
    # The manifest holds the record, so it is written before the record goes:
    # an interrupted delete loses nothing.
    dest = trash_root(project) / entry
    dest.mkdir(parents=True)
    (dest / MANIFEST).write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    ex.delete(project, kind, item_id)
    return manifest


def _restore_ex_item(project: Any, d: Path, m: dict[str, Any]) -> dict[str, Any]:
    with project.using(m.get("project") or ""):
        return _restore_ex_item_here(project, d, m)


def _restore_ex_item_here(project: Any, d: Path, m: dict[str, Any]) -> dict[str, Any]:
    from ..storage import experiments as ex

    kind, item = m["kind"], m.get("item") or {}
    iid = item.get("id") or m.get("item_id") or ""
    if ex.get(project, kind, iid) is not None:
        raise RestoreConflict(f"there is already a {kind} {iid}")
    record = ex._norm(kind, item, iid)
    ex._write(project, kind, record)
    relinked = []
    for eid in m.get("used_by") or []:  # a dataset: back on the experiments that used it
        e = ex.get(project, "experiment", eid)
        if e is not None and iid not in e["datasets"]:
            ex._write(project, "experiment", {**e, "datasets": [*e["datasets"], iid]})
            relinked.append(eid)
    shutil.rmtree(d)
    return {**m, "restored": [iid], "relinked": relinked}


def delete_project(project: Any, project_id: str) -> dict[str, Any]:
    """Move a project's folder (its table, claims, credits, experiments and
    datasets) to the trash (#76). Its papers stay in the library."""
    from ..storage import projects

    item = projects.get(project, project_id)
    if item is None:
        raise KeyError(project_id)
    now = datetime.now(timezone.utc)
    entry = f"{now.strftime('%Y%m%dT%H%M%S%fZ')}-project-{project_id}"
    manifest = {"entry": entry, "kind": "project", "item_id": project_id, "title": item["name"],
                "deleted_at": now.isoformat(), "files": [], "papers": len(item["papers"])}
    dest = trash_root(project) / entry
    dest.mkdir(parents=True)
    (dest / MANIFEST).write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    projects.move_out(project, project_id, dest / "project")
    return manifest


def _restore_project(project: Any, d: Path, m: dict[str, Any]) -> dict[str, Any]:
    from ..core.project import PROJECTS_DIR

    pid = m.get("item_id") or ""
    dst = project.root / PROJECTS_DIR / pid
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,59}", pid):
        raise TrashError(f"not a project id: {pid}")
    if dst.exists():
        raise RestoreConflict(f"there is already a project {pid}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(d / "project"), str(dst))
    shutil.rmtree(d)
    return {**m, "restored": [pid]}


def delete_note(project: Any, name: str) -> dict[str, Any]:
    """Move a note to the trash (#75), from the active project."""
    from ..storage import notes

    note = notes.get(project, name)
    now = datetime.now(timezone.utc)
    entry = f"{now.strftime('%Y%m%dT%H%M%S%fZ')}-note-{name}"
    manifest = {"entry": entry, "kind": "note", "item_id": name, "title": note["title"],
                "deleted_at": now.isoformat(), "files": [], "project": project.active}
    dest = trash_root(project) / entry
    dest.mkdir(parents=True)
    (dest / MANIFEST).write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    notes.move_out(project, name, dest / "note")
    return manifest


def _restore_note(project: Any, d: Path, m: dict[str, Any]) -> dict[str, Any]:
    from ..storage import notes

    name = m.get("item_id") or ""
    with project.using(m.get("project") or ""):
        try:
            ink = (d / "note" / f"{name}{notes.INK_SUFFIX}").is_file()
            dst = notes._ink_path(project, name) if ink else notes._path(project, name)
        except KeyError as e:
            raise TrashError(f"not a note name: {name}") from e
        if notes._taken(project, name):
            raise RestoreConflict(f"there is already a note {name}")
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(d / "note" / dst.name), str(dst))
    shutil.rmtree(d)
    return {**m, "restored": [name]}


def delete_writing(project: Any, rel: str | None = None) -> dict[str, Any]:
    """Move a file or folder of the manuscript (#223), or the whole manuscript
    when ``rel`` is None, to the trash, from the active project."""
    from ..storage import writing

    if rel is None:
        src = writing.folder(project)
        if not src.is_dir():
            raise KeyError("writing")
        title = f"The manuscript “{writing.title_of(src) or getattr(project, 'writing_id', '')}”"
    else:
        src = writing.removable(project, rel)
        title = f"{getattr(project, 'writing_id', 'writing')}/{rel}"
    now = datetime.now(timezone.utc)
    slug = re.sub(r"[^A-Za-z0-9_.-]+", "-", rel or "all")[:60]
    entry = f"{now.strftime('%Y%m%dT%H%M%S%fZ')}-writing-{slug}"
    manifest = {"entry": entry, "kind": "writing", "item_id": rel or "", "title": title,
                "manuscript": getattr(project, "writing_id", ""),
                "deleted_at": now.isoformat(), "files": [], "project": project.active}
    dest = trash_root(project) / entry
    dest.mkdir(parents=True)
    (dest / MANIFEST).write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    if rel is None:
        build = src / writing.BUILD_DIR
        if build.is_dir():
            shutil.rmtree(build)  # made again on the next compile
    shutil.move(str(src), str(dest / "item"))
    return manifest


def _restore_writing(project: Any, d: Path, m: dict[str, Any]) -> dict[str, Any]:
    from ..storage import writing

    rel = m.get("item_id") or ""
    with project.using(m.get("project") or ""):
        try:
            # An entry from before there could be several manuscripts has none.
            ms = writing.Manuscript(project, m["manuscript"]) if m.get("manuscript") else project
            dst = writing.path_of(ms, rel) if rel else writing.folder(ms)
        except KeyError as e:
            raise TrashError(f"not a path in writing/: {rel}") from e
        if dst.exists():
            raise RestoreConflict(f"{rel} is there again" if rel
                                  else "a manuscript of that name is there again")
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(d / "item"), str(dst))
    shutil.rmtree(d)
    return {**m, "restored": [f"writing/{rel}" if rel else "writing/"]}


def restore(project: Any, entry: str) -> dict[str, Any]:
    """Move an entry's files back where they were, and drop the entry.

    Refuses, moving nothing, if any destination already exists or a manifest
    path would land outside the literature folder. A highlight goes back into
    its paper, where it was in the list.
    """
    d = _entry_dir(project, entry)
    m = _manifest(d)
    if m.get("kind") == "highlight":
        return _restore_highlight(project, d, m)
    if m.get("kind") in EX_KINDS:
        return _restore_ex_item(project, d, m)
    if m.get("kind") == "project":
        return _restore_project(project, d, m)
    if m.get("kind") == "note":
        return _restore_note(project, d, m)
    if m.get("kind") == "writing":
        return _restore_writing(project, d, m)
    literature = project.literature.resolve()
    pairs = []
    for f in m["files"]:
        dst = (project.root / f["path"]).resolve()
        if literature not in dst.parents:
            raise TrashError(f"refusing to restore outside literature/: {f['path']}")
        src = d / "files" / f["path"]
        if not src.exists():
            continue  # never moved (an interrupted delete)
        pairs.append((src, dst))
    conflicts = [_rel(project, dst) for _src, dst in pairs if dst.exists()]
    if conflicts:
        raise RestoreConflict("already exists: " + ", ".join(conflicts))
    for src, dst in pairs:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dst))
    shutil.rmtree(d)
    return {**m, "restored": [_rel(project, dst) for _src, dst in pairs]}


def empty(project: Any, entry: str | None = None) -> dict[str, Any]:
    """Delete trash entries for good: one, or all. The only irreversible step."""
    entries = [_entry_dir(project, entry)] if entry else [
        d for d in (trash_root(project).iterdir() if trash_root(project).exists() else [])
        if d.is_dir()]
    freed = 0
    for d in entries:
        freed += sum(p.stat().st_size for p in d.rglob("*") if p.is_file())
        shutil.rmtree(d)
    return {"entries": len(entries), "bytes": freed}
