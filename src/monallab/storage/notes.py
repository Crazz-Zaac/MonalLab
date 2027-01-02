"""Notes (#75): Markdown notes, one file each, per project.

    <workspace>/notes/<name>.md       a note: plain Markdown
    <workspace>/notes/<name>.ink.json a handwritten note: pages of strokes,
                                      text boxes and pictures
    <workspace>/notes/assets/<file>   pictures put into notes (a figure from
                                      a paper, a plot from Visualization, a sketch:
                                      an SVG that keeps its strokes, so it can be
                                      drawn on again, with a PNG beside it for LaTeX)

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
import json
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


INK_SUFFIX = ".ink.json"
MAX_PAGES = 200
MAX_ITEMS = 20_000  # on one page
_SKETCH = re.compile(r"^sketch[a-z0-9-]*\.(svg|png)$")


class NotebookError(ValueError):
    """Input that can't be stored, with a message fit for an API reply."""


class NoteChanged(NotebookError):
    """The note was saved elsewhere (the reader's Notes tab, another window) since
    the version the save was based on was read: nothing is written."""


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


def _ink_path(project: Any, name: str) -> Path:
    if not _NAME.match(name or ""):
        raise KeyError(name)
    return folder(project) / f"{name}{INK_SUFFIX}"


def _taken(project: Any, name: str) -> bool:
    d = folder(project)
    return (d / f"{name}.md").exists() or (d / f"{name}{INK_SUFFIX}").exists()


def _num(v: Any, lo: float, hi: float, default: float = 0.0) -> float:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    return default if x != x else min(max(x, lo), hi)


def _r(raw: dict[str, Any], key: str, lo: float, hi: float, default: float = 0.0) -> float:
    return round(_num(raw.get(key), lo, hi, default), 4)


def _color(v: Any) -> str:
    v = str(v or "")
    return v if re.fullmatch(r"#[0-9a-fA-F]{6}", v) else "#222222"


def _item(raw: Any) -> dict[str, Any] | None:
    """One thing on a handwritten page, in page fractions (0..1)."""
    if not isinstance(raw, dict):
        return None
    t = raw.get("t")
    if t == "stroke":
        pts = []
        for p in (raw.get("pts") or [])[:5000]:
            if isinstance(p, (list, tuple)) and len(p) >= 2:
                q = [round(_num(p[0], -1, 2), 4), round(_num(p[1], -1, 2), 4)]
                if len(p) > 2:
                    q.append(round(_num(p[2], 0, 1, 0.5), 3))
                pts.append(q)
        if not pts:
            return None
        return {"t": "stroke", "tool": "highlighter" if raw.get("tool") == "highlighter" else "pen",
                "color": _color(raw.get("color")),
                "width": round(_num(raw.get("width"), 0.0005, 0.2, 0.004), 5), "pts": pts}
    if t == "text":
        text = str(raw.get("text") or "")[:20_000]
        if not text.strip():
            return None
        out = {"t": "text", "x": _r(raw, "x", -1, 2), "y": _r(raw, "y", -1, 2),
               "w": _r(raw, "w", 0.02, 1, 0.4), "size": _r(raw, "size", 0.005, 0.2, 0.022),
               "color": _color(raw.get("color")), "text": text}
        link = str(raw.get("link") or "")
        if link.startswith("#/") and len(link) < 400:
            out["link"] = link
        return out
    if t == "image":
        src = str(raw.get("src") or "")
        if not re.fullmatch(r"assets/[a-z0-9][a-z0-9._-]{0,119}", src):
            return None
        out = {"t": "image", "src": src, "x": _r(raw, "x", -1, 2), "y": _r(raw, "y", -1, 2),
               "w": _r(raw, "w", 0.02, 1, 0.5), "h": _r(raw, "h", 0.02, 2, 0.3),
               "caption": str(raw.get("caption") or "")[:600]}
        link = str(raw.get("link") or "")
        if link.startswith("#/") and len(link) < 400:
            out["link"] = link
        return out
    return None


def clean_pages(pages: Any) -> list[dict[str, Any]]:
    out = []
    for pg in (pages if isinstance(pages, list) else [])[:MAX_PAGES]:
        items = pg.get("items") if isinstance(pg, dict) else None
        out.append({"items": [i for i in (_item(x) for x in (items or [])[:MAX_ITEMS]) if i]})
    return out or [{"items": []}]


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


def _version(p: Path) -> str:
    """Which save of the file this is: its modification time to the nanosecond."""
    return str(p.stat().st_mtime_ns)


def list_notes(project: Any) -> list[dict[str, Any]]:
    d = folder(project)
    out = []
    if d.is_dir():
        for f in d.glob("*" + INK_SUFFIX):
            name = f.name[: -len(INK_SUFFIX)]
            if not _NAME.match(name):
                continue
            try:
                data = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            pages = data.get("pages") if isinstance(data, dict) else []
            out.append({"name": name, "kind": "ink", "updated_at": _stamp(f),
                        "size": f.stat().st_size,
                        "title": str((data or {}).get("title") or name)[:200], "cites": 0,
                        "pages": len(pages) if isinstance(pages, list) else 0})
        for f in d.glob("*.md"):
            if not _NAME.match(f.stem):
                continue
            try:
                text = f.read_text(encoding="utf-8")
            except OSError:
                continue
            out.append({"name": f.stem, "kind": "md", "title": title_of(text, f.stem),
                        "updated_at": _stamp(f), "version": _version(f),
                        "size": f.stat().st_size, "cites": len(cited_keys(text)),
                        "keys": cited_keys(text)[:200]})
    return sorted(out, key=lambda n: n["updated_at"], reverse=True)


def get(project: Any, name: str) -> dict[str, Any]:
    p = _path(project, name)
    if p.is_file():
        text = p.read_text(encoding="utf-8")
        return {"name": name, "kind": "md", "title": title_of(text, name), "text": text,
                "updated_at": _stamp(p), "version": _version(p)}
    q = _ink_path(project, name)
    if not q.is_file():
        raise KeyError(name)
    data = json.loads(q.read_text(encoding="utf-8"))
    return {"name": name, "kind": "ink", "title": str(data.get("title") or name)[:200],
            "pages": clean_pages(data.get("pages")), "updated_at": _stamp(q)}


def save(project: Any, name: str, text: str | None = None, *, pages: Any = None,
         title: str | None = None, base: str | None = None) -> dict[str, Any]:
    """Write a note. With ``base`` (the version it was read at), refuse with
    NoteChanged when it has been saved since, so one place can't overwrite what
    another wrote without seeing it."""
    p = _path(project, name)
    if p.is_file():
        if base and _version(p) != base:
            raise NoteChanged("this note was changed elsewhere since it was opened")
        return _write(p, name, text or "")
    q = _ink_path(project, name)
    if not q.is_file():
        raise KeyError(name)
    data = json.loads(q.read_text(encoding="utf-8"))
    if title is not None:
        data["title"] = " ".join(str(title).split())[:200] or data.get("title") or name
    if pages is not None:
        data["pages"] = clean_pages(pages)
    return _write_ink(q, name, data)


def _write_ink(q: Path, name: str, data: dict[str, Any]) -> dict[str, Any]:
    body = json.dumps({"schema_version": 1, "kind": "ink", "title": data.get("title") or name,
                       "pages": data.get("pages") or [{"items": []}]}, ensure_ascii=False,
                      separators=(",", ":"))
    if len(body.encode("utf-8")) > MAX_NOTE * 5:
        raise NotebookError("a handwritten note holds at most 10 MB")
    q.parent.mkdir(parents=True, exist_ok=True)
    tmp = q.with_name(q.name + ".tmp")
    tmp.write_text(body, encoding="utf-8")
    tmp.replace(q)
    return {"name": name, "kind": "ink", "title": data.get("title") or name,
            "updated_at": _stamp(q)}


def _write(p: Path, name: str, text: str) -> dict[str, Any]:
    if len(text.encode("utf-8")) > MAX_NOTE:
        raise NotebookError(f"a note holds at most {MAX_NOTE // 1_000_000} MB of text")
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".md.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(p)
    return {"name": name, "title": title_of(text, name), "updated_at": _stamp(p),
            "version": _version(p)}


def create(project: Any, title: str, kind: str = "md", name: str | None = None) -> dict[str, Any]:
    """A new note: Markdown, or (``kind="ink"``) a handwritten one of one page.

    With ``name`` (a paper's reading note, "reading-<paper>"), the note gets that
    name; if a note already has it, that note is returned unchanged."""
    title = " ".join(str(title or "").split())[:200] or "Untitled note"
    if name and _NAME.match(name):
        if _taken(project, name):
            return {**get(project, name), "existed": True}
        if kind != "ink":
            return {**_write(folder(project) / f"{name}.md", name, f"# {title}\n\n"), "kind": "md"}
    base, n = slug(title), 1
    name = base
    while _taken(project, name):
        n += 1
        name = f"{base[:74]}-{n}"
    if kind == "ink":
        return _write_ink(folder(project) / f"{name}{INK_SUFFIX}", name,
                          {"title": title, "pages": [{"items": []}]})
    return {**_write(folder(project) / f"{name}.md", name, f"# {title}\n\n"), "kind": "md"}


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


def put_sketch(project: Any, file: str, data: bytes, content_type: str) -> str:
    """Write a sketch (an SVG keeping its strokes) or its PNG twin, new or
    drawn on again; only ``sketch*.svg`` / ``.png`` names."""
    if not _SKETCH.match(file or ""):
        raise KeyError(file)
    want = "image/svg+xml" if file.endswith(".svg") else "image/png"
    if (content_type or "").split(";")[0].strip().lower() != want:
        raise NotebookError(f"{file} is {want}")
    if not data or len(data) > MAX_ASSET:
        raise NotebookError(f"a picture is at most {MAX_ASSET // (1024 * 1024)} MB")
    d = folder(project) / ASSETS_DIR
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / (file + ".tmp")
    tmp.write_bytes(data)
    tmp.replace(d / file)
    return f"{ASSETS_DIR}/{file}"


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


def _pandoc_md(project: Any, note: dict[str, Any]) -> str:
    """The note's Markdown for pandoc: app links out, and each sketch as the
    PNG kept beside it (LaTeX takes no SVG, and Word may not show one)."""
    if note.get("kind") != "md":
        raise NotebookError("a handwritten note exports as PDF: its pages as they look")
    md = for_pandoc(note["text"])
    for rel in pictures(note["text"]):
        if rel.endswith(".svg"):
            twin = rel[:-4] + ".png"
            try:
                asset_path(project, twin.split("/", 1)[1])
            except KeyError:
                continue
            md = md.replace(f"]({rel})", f"]({twin})")
    return md


def docx_bytes(project: Any, name: str, bib: str, csl: Path | None = None) -> bytes:
    """The note as a Word file (pandoc): citations formatted in the chosen
    style with a References list at the end, pictures and math kept."""
    import tempfile

    note = get(project, name)
    if not pandoc_available():
        raise NotebookError("pandoc is not installed: get it from pandoc.org, or export Markdown")
    md = _pandoc_md(project, note)
    with tempfile.TemporaryDirectory() as tmp:
        t = Path(tmp)
        (t / "refs.bib").write_text(bib or "", encoding="utf-8")
        args = ["pandoc", "--from", "markdown", "--to", "docx", "--output", str(t / "out.docx"),
                "--resource-path", str(folder(project)), "--metadata", f"title={note['title']}"]
        if bib.strip():
            args += ["--citeproc", "--bibliography", str(t / "refs.bib"),
                     "--metadata", "reference-section-title=References",
                     "--metadata", "link-citations=false"]
            if csl is not None:
                args += ["--csl", str(csl)]
        # The title is the document's: the note's own first heading goes.
        md = re.sub(r"\A\s*#\s+[^\n]*\n", "", md, count=1)
        run = subprocess.run(args, input=md.encode("utf-8"), capture_output=True, timeout=120,
                             check=False, cwd=str(folder(project)))
        if run.returncode != 0 or not (t / "out.docx").is_file():
            raise NotebookError("pandoc could not convert it: "
                                + run.stderr.decode("utf-8", "replace").strip()[:300])
        return (t / "out.docx").read_bytes()


def latex_bundle(project: Any, name: str, bib: str) -> bytes:
    """A zip with the note as LaTeX (pandoc, natbib citations, standalone),
    refs.bib and its pictures: ready for pdflatex + bibtex."""
    note = get(project, name)
    if not pandoc_available():
        raise NotebookError("pandoc is not installed: get it from pandoc.org, or export Markdown")
    md = _pandoc_md(project, note)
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
        for rel in pictures(md):
            try:
                z.write(asset_path(project, rel.split("/", 1)[1]), f"{name}/{rel}")
            except KeyError:
                continue
    return buf.getvalue()


def move_out(project: Any, name: str, dest: Path) -> None:
    """Move a note to the trash (its pictures stay: another note may show them)."""
    dest.mkdir(parents=True, exist_ok=True)
    p = _path(project, name)
    src = p if p.is_file() else _ink_path(project, name)
    shutil.move(str(src), str(dest / src.name))
