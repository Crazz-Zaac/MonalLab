"""Version history of a manuscript (#253): local snapshots of its text files.

A snapshot is one gzipped JSON file in the manuscript's hidden ``.history/``:
``{"at": iso time, "label": "", "reason": "compile"|"manual"|"restore"|…,
"files": {path: text}}``. Only text files are kept (pictures don't change by
typing); MonalLab's own refs.bib is left out (the library writes it).

A snapshot is taken after a compile when the text changed (at most every few
minutes), when the author saves a named version, and before anything replaces
text: a restore, a deleted or renamed file. One that would equal the last is
not taken. Old ones thin out: every one of the last day, then the last of each
day, up to ``KEEP_DAYS``.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from . import writing

HISTORY_DIR = ".history"
MIN_GAP = timedelta(minutes=5)  # automatic snapshots, at most this often
KEEP_DAYS = 365
MAX_SNAPSHOT = 20 * 1024 * 1024
_SNAP = re.compile(r"^\d{8}T\d{6}\d{6}Z$")


class HistoryError(ValueError):
    pass


def _dir(project: Any) -> Path:
    return writing.folder(project) / HISTORY_DIR


def current_files(project: Any) -> dict[str, str]:
    """The manuscript's text files as they are now (not the library's refs.bib)."""
    d = writing.folder(project)
    ours = writing.bib_is_ours(project)
    out: dict[str, str] = {}
    for p in sorted(d.rglob("*")) if d.is_dir() else []:
        rel = p.relative_to(d)
        if not p.is_file() or any(x.startswith(".") for x in rel.parts):
            continue
        if p.suffix.lower() not in writing.TEXT_SUFFIXES or p.name.endswith(".tmp"):
            continue
        if ours and rel.as_posix() == writing.BIB:
            continue
        out[rel.as_posix()] = p.read_text(encoding="utf-8", errors="replace")
    return out


def _digest(files: dict[str, str]) -> str:
    h = hashlib.sha256()
    for k in sorted(files):
        h.update(k.encode() + b"\0" + files[k].encode("utf-8", "replace") + b"\0")
    return h.hexdigest()


def _read(path: Path) -> dict[str, Any]:
    with gzip.open(path, "rt", encoding="utf-8") as f:
        return json.load(f)


def _entries(project: Any) -> list[Path]:
    d = _dir(project)
    return sorted((p for p in d.glob("*.json.gz") if _SNAP.match(p.name[:-8])), reverse=True) \
        if d.is_dir() else []


def snapshot(project: Any, reason: str = "auto", label: str = "",
             force: bool = False) -> dict[str, Any] | None:
    """Take a snapshot, unless nothing changed since the last one (or, for an
    automatic one, the last is too recent). Returns its summary, or None."""
    files = current_files(project)
    if not files:
        return None
    digest = _digest(files)
    entries = _entries(project)
    now = datetime.now(timezone.utc)
    if entries:
        last = _read(entries[0])
        if last.get("digest") == digest and not (label and label != last.get("label")):
            return None
        if reason == "compile" and not force:
            at = datetime.fromisoformat(last["at"])
            if now - at < MIN_GAP:
                return None
    data = {"at": now.isoformat(), "label": label.strip()[:120], "reason": reason,
            "digest": digest, "files": files}
    raw = json.dumps(data).encode("utf-8")
    if len(raw) > MAX_SNAPSHOT:
        raise HistoryError("the manuscript's text is over 20 MB: no snapshot")
    d = _dir(project)
    d.mkdir(exist_ok=True)
    sid = now.strftime("%Y%m%dT%H%M%S%fZ")
    tmp = d / f"{sid}.tmp"
    with gzip.open(tmp, "wb") as f:
        f.write(raw)
    tmp.replace(d / f"{sid}.json.gz")
    _thin(project, now)
    return _summary(sid, data, None)


def _thin(project: Any, now: datetime) -> None:
    """Keep every snapshot of the last day, then the last of each day, and the
    named ones always; nothing older than KEEP_DAYS."""
    seen_days: set[str] = set()
    for p in _entries(project):
        try:
            s = _read(p)
        except (OSError, ValueError):
            p.unlink(missing_ok=True)
            continue
        at = datetime.fromisoformat(s["at"])
        if s.get("label") or now - at < timedelta(days=1):
            continue
        day = at.date().isoformat()
        if day in seen_days or now - at > timedelta(days=KEEP_DAYS):
            p.unlink(missing_ok=True)
        else:
            seen_days.add(day)


def _summary(sid: str, data: dict[str, Any], older: dict[str, Any] | None) -> dict[str, Any]:
    files = data["files"]
    words = sum(len(re.findall(r"[A-Za-z]{2,}", t))
                for k, t in files.items() if k.endswith(".tex"))
    out = {"id": sid, "at": data["at"], "label": data.get("label", ""),
           "reason": data.get("reason", ""), "files": len(files), "words": words}
    if older is not None:
        prev = older["files"]
        out["changed"] = sorted(k for k in files if prev.get(k) != files[k])
        out["added"] = sorted(k for k in files if k not in prev)
        out["removed"] = sorted(k for k in prev if k not in files)
    return out


def listing(project: Any, limit: int = 200) -> list[dict[str, Any]]:
    """The snapshots, newest first, each with what changed since the one before."""
    entries = _entries(project)[: limit + 1]
    datas = []
    for p in entries:
        try:
            datas.append((p.name[:-8], _read(p)))
        except (OSError, ValueError):
            continue
    out = []
    for i, (sid, data) in enumerate(datas[:limit]):
        older = datas[i + 1][1] if i + 1 < len(datas) else None
        out.append(_summary(sid, data, older if older is not None else {"files": {}}))
    return out


def get(project: Any, sid: str) -> dict[str, Any]:
    if not _SNAP.match(sid or ""):
        raise KeyError(sid)
    p = _dir(project) / f"{sid}.json.gz"
    if not p.is_file():
        raise KeyError(sid)
    return _read(p)


def file_at(project: Any, sid: str, path: str) -> str | None:
    """A file's text in a snapshot (None: it wasn't there then)."""
    return get(project, sid)["files"].get(path)


def restore(project: Any, sid: str, path: str | None = None) -> dict[str, Any]:
    """Put back one file, or every text file, as it was in a snapshot. What is
    there now is kept as a snapshot first, so a restore can be undone. Files
    made since are kept when restoring everything (nothing is deleted)."""
    data = get(project, sid)
    snapshot(project, "before restore", force=True)
    files = data["files"] if path is None else {path: data["files"].get(path)}
    if path is not None and files[path] is None:
        raise HistoryError(f"{path} wasn't in that version")
    restored = []
    for rel, text in files.items():
        if rel == writing.BIB and writing.bib_is_ours(project):
            continue
        p = writing.path_of(project, rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_text(text, encoding="utf-8")
        tmp.replace(p)
        restored.append(rel)
    return {"restored": restored, "from": data["at"]}
