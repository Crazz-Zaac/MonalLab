"""Notes (#75): Markdown notes, one file each, per project.

    <workspace>/notes/<name>.md       a note: plain Markdown
    <workspace>/notes/assets/<file>   pictures put into notes (a figure from
                                      a paper, a plot from Visualization, a sketch)

(The folder was "notebook/" before it was called Notes: it is moved on first use.)

``workspace`` is the project's folder (core/project.py), so each project has
its own notes. A note links back to its sources in plain Markdown:

* a citation, as pandoc writes it: ``[@kipf2017semi]``, ``[@he2016resnet, p. 3]``
* a highlight: a quote whose citation links to it in the app,
  ``> text`` then ``> — [@kipf2017semi, p. 3](#/paper/kipf2017semi?hl=h_0001)``
* a figure or a snapshot: ``![caption](assets/name.png)`` and a line saying
  where it came from, with a link back

Export turns a note into a .md (as is), a .bib of the papers it cites, or a
LaTeX source (pandoc, when installed) with that .bib and its pictures.
"""
from __future__ import annotations

import io
import re
import shutil
import subprocess
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

NOTES_DIR = "notes"
LEGACY_DIR = "notebook"
ASSETS_DIR = "assets"
MAX_NOTE = 2_000_000          # bytes of Markdown in one note
MAX_ASSET = 20 * 1024 * 1024  # a picture
ASSET_TYPES = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp",
               "image/svg+xml": ".svg"}
_NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,79}$")
_ASSET = re.compile(r"^[a-z0-9][a-z0-9._-]{0,119}$")
# [@key], [@key, p. 3], [see @a; @b, ch. 2] (pandoc's citation syntax)
CITE = re.compile(r"\[(?:[^\[\]]*?)@[A-Za-z0-9_:.\-]+[^\[\]]*\]")
CITE_KEY = re.compile(r"@([A-Za-z0-9_][A-Za-z0-9_:.\-]*[A-Za-z0-9_])")
# A citation linked back into the app: [@key, p. 3](#/paper/...) -> [@key, p. 3]
APP_LINK = re.compile(r"(\[[^\[\]]*@[^\[\]]*\])\(#/[^)\s]*\)")


class NotebookError(ValueError):
    """Input that can't be stored, with a message fit for an API reply."""


def folder(project: Any) -> Path:
    d = project.workspace / NOTES_DIR
    old = project.workspace / LEGACY_DIR
    if not d.exists() and old.is_dir():
        try:
            old.rename(d)
        except OSError:
            return old
    return d


def slug(title: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (title or "").lower()).strip("-")[:60].strip("-")
    return s or "note"


def _path(project: Any, name: str) -> Path:
    if not _NAME.match(name or ""):
        raise KeyError(name)
    return folder(project) / f"{name}.md"


def title_of(text: str, name: str) -> str:
    """The note's first heading, as plain words: citations, links' targets,
    math and emphasis left out ("# Draft [@kipf2017semi]" is "Draft")."""
    for line in text.splitlines():
        m = re.match(r"^#{1,6}\s+(.+?)\s*#*\s*$", line)
        if m:
            t = CITE.sub("", m.group(1))
            t = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", t)
            t = re.sub(r"[*_`$]", "", t)
            t = " ".join(t.split())
            return (t or name.replace("-", " ").capitalize())[:200]
        if line.strip():
            break
    return name.replace("-", " ").capitalize()


def _stamp(p: Path) -> str:
    return datetime.fromtimestamp(p.stat().st_mtime, timezone.utc).isoformat(timespec="seconds")


def list_notes(project: Any) -> list[dict[str, Any]]:
    d = folder(project)
    out = []
    if d.is_dir():
        for f in d.glob("*.md"):
            if not _NAME.match(f.stem):
                continue
            try:
                text = f.read_text(encoding="utf-8")
            except OSError:
                continue
            out.append({"name": f.stem, "title": title_of(text, f.stem), "updated_at": _stamp(f),
                        "size": f.stat().st_size, "cites": len(cited_keys(text))})
    return sorted(out, key=lambda n: n["updated_at"], reverse=True)


def get(project: Any, name: str) -> dict[str, Any]:
    p = _path(project, name)
    if not p.is_file():
        raise KeyError(name)
    text = p.read_text(encoding="utf-8")
    return {"name": name, "title": title_of(text, name), "text": text, "updated_at": _stamp(p)}


def save(project: Any, name: str, text: str) -> dict[str, Any]:
    p = _path(project, name)
    if not p.is_file():
        raise KeyError(name)
    return _write(p, name, text)


def _write(p: Path, name: str, text: str) -> dict[str, Any]:
    if len(text.encode("utf-8")) > MAX_NOTE:
        raise NotebookError(f"a note holds at most {MAX_NOTE // 1_000_000} MB of text")
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".md.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(p)
    return {"name": name, "title": title_of(text, name), "updated_at": _stamp(p)}


def create(project: Any, title: str) -> dict[str, Any]:
    title = " ".join(str(title or "").split())[:200] or "Untitled note"
    base, n = slug(title), 1
    name = base
    while (folder(project) / f"{name}.md").exists():
        n += 1
        name = f"{base[:74]}-{n}"
    return _write(folder(project) / f"{name}.md", name, f"# {title}\n\n")


def add_asset(project: Any, data: bytes, content_type: str, hint: str = "") -> str:
    """Store a picture for notes; returns its path as a note links it
    (``assets/<file>``). Named from ``hint`` (a figure's label), made unique."""
    ext = ASSET_TYPES.get((content_type or "").split(";")[0].strip().lower())
    if not ext:
        raise NotebookError("a picture is PNG, JPEG, WebP or SVG")
    if not data or len(data) > MAX_ASSET:
        raise NotebookError(f"a picture is at most {MAX_ASSET // (1024 * 1024)} MB")
    d = folder(project) / ASSETS_DIR
    d.mkdir(parents=True, exist_ok=True)
    base, n = slug(hint)[:60] or "picture", 1
    name = base + ext
    while (d / name).exists():
        n += 1
        name = f"{base}-{n}{ext}"
    (d / name).write_bytes(data)
    return f"{ASSETS_DIR}/{name}"


def asset_path(project: Any, file: str) -> Path:
    if not _ASSET.match(file or "") or ".." in file:
        raise KeyError(file)
    p = folder(project) / ASSETS_DIR / file
    if not p.is_file():
        raise KeyError(file)
    return p


def cited_keys(text: str) -> list[str]:
    """The citation keys a note cites, in order, once each (code left out)."""
    text = re.sub(r"```.*?```|`[^`\n]*`", "", text, flags=re.S)
    keys: list[str] = []
    for m in CITE.finditer(text):
        for k in CITE_KEY.findall(m.group(0)):
            if k not in keys:
                keys.append(k)
    return keys


def for_pandoc(text: str) -> str:
    """The note as pandoc should read it: links back into the app dropped
    (their citations stay), so they don't become dead links in LaTeX."""
    return APP_LINK.sub(r"\1", text)


def pictures(text: str) -> list[str]:
    return list(dict.fromkeys(re.findall(r"\]\((assets/[a-z0-9][a-z0-9._-]*)\)", text)))


def pandoc_available() -> bool:
    return shutil.which("pandoc") is not None


def latex_bundle(project: Any, name: str, bib: str) -> bytes:
    """A zip with the note as LaTeX (pandoc, natbib citations, standalone),
    refs.bib and its pictures: ready for pdflatex + bibtex."""
    note = get(project, name)
    if not pandoc_available():
        raise NotebookError("pandoc is not installed: get it from pandoc.org, or export Markdown")
    md = for_pandoc(note["text"])
    run = subprocess.run(
        ["pandoc", "--from", "markdown", "--to", "latex", "--standalone", "--natbib",
         "--bibliography", "refs.bib", "--metadata", f"title={note['title']}"],
        input=md.encode("utf-8"), capture_output=True, timeout=60, check=False)
    if run.returncode != 0:
        raise NotebookError("pandoc could not convert it: "
                            + run.stderr.decode("utf-8", "replace").strip()[:300])
    tex = run.stdout.decode("utf-8")
    # natbib: a style, and the list printed once (pandoc names the file with
    # its .bib, which BibTeX doesn't want).
    tex = re.sub(r"\\bibliography\{refs(?:\.bib)?\}", "", tex)
    style = "" if "\\bibliographystyle{" in tex else "\\bibliographystyle{plainnat}\n"
    tex = tex.replace("\\end{document}", f"{style}\\bibliography{{refs}}\n\\end{{document}}")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(f"{name}/{name}.tex", tex)
        z.writestr(f"{name}/refs.bib", bib)
        for rel in pictures(note["text"]):
            try:
                z.write(asset_path(project, rel.split("/", 1)[1]), f"{name}/{rel}")
            except KeyError:
                continue
    return buf.getvalue()


def move_out(project: Any, name: str, dest: Path) -> None:
    """Move a note to the trash (its pictures stay: another note may show them)."""
    dest.mkdir(parents=True, exist_ok=True)
    shutil.move(str(_path(project, name)), str(dest / f"{name}.md"))
