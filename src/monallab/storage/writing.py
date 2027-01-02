"""Writing (#223): your own paper in LaTeX, in the project, beside the papers it cites.

Plain files, Git-friendly, and a LaTeX project you can compile without the app::

    <workspace>/writing/main.tex      the manuscript (and any other .tex files)
    <workspace>/writing/refs.bib      the papers the manuscript cites, from the
                                      library (kept in step on every compile)
    <workspace>/writing/figures/...   pictures
    <workspace>/writing/.build/       the compiler's output (PDF, log, SyncTeX)

It is compiled on this computer by Tectonic, latexmk or pdflatex + bibtex,
whichever is found first: nothing leaves the machine.
"""

from __future__ import annotations

import io
import json
import re
import shutil
import subprocess
import time
import zipfile
from pathlib import Path
from typing import Any

WRITING_DIR = "writing"
BUILD_DIR = ".build"
MAIN = "main.tex"
BIB = "refs.bib"
MAX_TEXT = 2 * 1024 * 1024
MAX_FILE = 25 * 1024 * 1024
COMPILE_TIMEOUT = 120
TEXT_SUFFIXES = {".tex", ".bib", ".sty", ".cls", ".bst", ".txt", ".md"}
PICTURE_SUFFIXES = {".png", ".jpg", ".jpeg", ".pdf", ".eps", ".svg"}
# A file's path inside writing/: folders and names of plain characters, no "..".
# A path inside a manuscript: up to 8 folders deep; no hidden names (so no ".."),
# no backslashes, control or reserved characters. Spaces are fine: an imported
# Overleaf project may have "Figure 1.png".
_SEG = r"[^/\\\x00-\x1f:*?\"<>|.][^/\\\x00-\x1f:*?\"<>|]{0,119}"
_REL = re.compile(rf"^(?:{_SEG}/){{0,7}}{_SEG}$")
_CITE = re.compile(r"\\(?:[a-zA-Z]*cite[a-zA-Z]*|nocite)\*?(?:\[[^\]]*\]){0,2}\{([^}]*)\}")
_BIB_HEAD = ("% refs.bib: the papers the manuscript cites, written by MonalLab from the\n"
             "% library on every compile. Edit a paper's details in MonalLab, not here.\n")


class WritingError(ValueError):
    pass


TEMPLATES: dict[str, dict[str, str]] = {
    "article": {"name": "Article", "hint": "A plain LaTeX article",
                "head": "\\documentclass[11pt]{article}\n\\usepackage[utf8]{inputenc}\n"
                        "\\usepackage[T1]{fontenc}\n\\usepackage{amsmath,graphicx}\n"
                        "\\usepackage[numbers]{natbib}\n\\usepackage{hyperref}\n",
                "style": "plainnat"},
    "ieee": {"name": "IEEE conference", "hint": "IEEEtran, two columns",
             "head": "\\documentclass[conference]{IEEEtran}\n\\usepackage{amsmath,graphicx}\n"
                     "\\usepackage{cite}\n", "style": "IEEEtran", "cls": "IEEEtran"},
    "acm": {"name": "ACM", "hint": "acmart, sigconf", "head":
            "\\documentclass[sigconf]{acmart}\n", "style": "ACM-Reference-Format",
            "cls": "acmart"},
    "lncs": {"name": "Springer LNCS", "hint": "llncs", "head":
             "\\documentclass{llncs}\n\\usepackage{amsmath,graphicx}\n", "style": "splncs04",
             "cls": "llncs"},
    "thesis": {"name": "Thesis chapter", "hint": "A report with chapters", "head":
               "\\documentclass[12pt]{report}\n\\usepackage[utf8]{inputenc}\n"
               "\\usepackage[T1]{fontenc}\n\\usepackage{amsmath,graphicx}\n"
               "\\usepackage[authoryear]{natbib}\n\\usepackage{hyperref}\n", "style": "plainnat"},
}


def template_text(kind: str, title: str) -> str:
    t = TEMPLATES.get(kind) or TEMPLATES["article"]
    title = title.replace("\\", "").replace("{", "").replace("}", "") or "Untitled"
    body = ("\\chapter{Introduction}\n\n" if kind == "thesis" else "\\section{Introduction}\n\n")
    return (f"{t['head']}\n\\title{{{title}}}\n\\author{{}}\n\n\\begin{{document}}\n"
            "\\maketitle\n\n"
            "% Cite papers from your library with \\cite{key}: refs.bib is kept in step.\n"
            f"{body}Write here.\n\n"
            f"\\bibliographystyle{{{t['style']}}}\n\\bibliography{{refs}}\n\n\\end{{document}}\n")


def root(project: Any) -> Path:
    """writing/: one folder in it per manuscript."""
    return project.workspace / WRITING_DIR


def folder(project: Any) -> Path:
    """The manuscript's own folder: ``project`` is a :class:`Manuscript`."""
    return getattr(project, "writing_dir", None) or root(project)


_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,59}$")


class Manuscript:
    """One manuscript of a project, writing/<id>/: the project, with its folder.
    Everything else (the workspace, the trash, the active project) is the project's."""

    def __init__(self, project: Any, mid: str) -> None:
        if not _ID.match(mid or ""):
            raise KeyError(mid)
        self._project = project
        self.writing_id = mid
        self.writing_dir = root(project) / mid

    def __getattr__(self, name: str) -> Any:
        return getattr(self._project, name)


def title_of(d: Path) -> str:
    """The \\title{…} of a manuscript's main.tex, as plain text."""
    try:
        text = (d / MAIN).read_text(encoding="utf-8", errors="replace")[:20000]
    except OSError:
        return ""
    m = re.search(r"\\title(?:\[[^\]]*\])?\{((?:[^{}]|\{[^{}]*\})*)\}", text)
    if not m:
        return ""
    t = re.sub(r"\\[a-zA-Z]+\*?", " ", m.group(1))
    return re.sub(r"\s+", " ", t.replace("{", "").replace("}", "").replace("~", " ")).strip()


def set_title(project: Any, title: str) -> str:
    """Rename a manuscript: its \\title{…} in main.tex (put in before
    \\begin{document} when there is none). Its folder, and so its address, stay."""
    bare = (title or "").replace("\\", "").replace("{", "").replace("}", "")
    clean = re.sub(r"\s+", " ", bare).strip()
    if not clean:
        raise WritingError("a title can't be empty")
    p = folder(project) / MAIN
    text = p.read_text(encoding="utf-8", errors="replace")
    m = re.search(r"\\title(?:\[[^\]]*\])?\{((?:[^{}]|\{[^{}]*\})*)\}", text)
    if m:
        text = text[:m.start(1)] + clean + text[m.end(1):]
    elif "\\begin{document}" in text:
        i = text.index("\\begin{document}")
        text = text[:i] + f"\\title{{{clean}}}\n" + text[i:]
    else:
        raise WritingError("main.tex has no \\begin{document} to put a title before")
    write(project, MAIN, text)
    return clean


def duplicate(project: Any) -> str:
    """A copy of a manuscript beside it, without its build files: its id."""
    src = folder(project)
    title = (title_of(src) or getattr(project, "writing_id", "paper")) + " (copy)"
    mid = new_id(project, title)
    shutil.copytree(src, root(project) / mid,
                    ignore=shutil.ignore_patterns(BUILD_DIR, ".history", "*.tmp"))
    copy = Manuscript(project, mid)
    try:
        set_title(copy, title)
    except WritingError:
        pass  # no \begin{document}: the copy keeps its old title
    return mid


# What a downloaded project carries that isn't source: left out of an import.
_BUILD_JUNK = {".aux", ".log", ".out", ".toc", ".fls", ".fdb_latexmk", ".blg", ".lof", ".lot",
               ".nav", ".snm", ".vrb", ".xdv", ".dvi", ".run.xml", ".bcf", ".synctex"}
MAX_IMPORT = 200 * 1024 * 1024
MAX_IMPORT_FILES = 3000
_DOCCLASS = re.compile(r"^[ \t]*\\documentclass", re.M)


def import_zip(project: Any, data: bytes, title: str = "", filename: str = "") -> dict[str, Any]:
    """A LaTeX project from a .zip (an Overleaf download, arXiv sources, a co-author's
    folder) as a new manuscript beside the others. Its main file becomes main.tex,
    build files are left out, and its bibliography can also cite the library.
    Returns the new manuscript's listing and what was changed, in ``notes``."""
    migrate(project)
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as e:
        raise WritingError("that isn't a .zip file") from e
    members, skipped = [], 0
    for info in z.infolist():
        name = info.filename.replace("\\", "/").lstrip("/")
        parts = [p for p in name.split("/") if p]
        if ".." in parts:
            raise WritingError(f"a name in the .zip can't be used here: {name}")
        junk = "__MACOSX" in parts or (parts and parts[-1] in (".DS_Store", "Thumbs.db"))
        if info.is_dir() or not parts:
            continue
        if junk:
            skipped += 1
            continue
        low = parts[-1].lower()
        if (any(low.endswith(x) for x in _BUILD_JUNK) or low.endswith(".synctex.gz")
                or low == "main.pdf" or any(p.startswith(".") for p in parts)):
            skipped += 1
            continue
        members.append((info, parts))
    if not members:
        raise WritingError("the .zip is empty")
    if len(members) > MAX_IMPORT_FILES:
        raise WritingError(f"the .zip holds more than {MAX_IMPORT_FILES} files")
    if sum(i.file_size for i, _ in members) > MAX_IMPORT:
        raise WritingError("the .zip unpacks to more than 200 MB")
    # One folder around everything (a GitHub or Finder zip): its contents are the project.
    while len({parts[0] for _, parts in members}) == 1 and all(len(p) > 1 for _, p in members):
        members = [(i, p[1:]) for i, p in members]
    rels = {"/".join(p): i for i, p in members}
    for rel in rels:
        if not _REL.match(rel):
            raise WritingError(f"a name in the .zip can't be used here: {rel}")
    notes: list[str] = []
    # The main file: main.tex, or the .tex with \documentclass nearest the top.
    texs = [r for r in rels if r.lower().endswith(".tex")]
    if not texs:
        raise WritingError("there's no .tex file in the .zip")
    main = MAIN if MAIN in rels else None
    if main is None:
        def is_root(r: str) -> bool:
            head = z.read(rels[r])[:200_000].decode("utf-8", "replace")
            return bool(_DOCCLASS.search(head))
        roots = [r for r in texs if is_root(r)]
        if not roots:
            raise WritingError("no .tex file in the .zip has a \\documentclass")
        prefer = ("main", "paper", "manuscript", "root", "article", "thesis")
        def rank(r: str) -> tuple[int, int, int]:
            stem = r.rsplit("/", 1)[-1].lower()[:-4]
            return (r.count("/"), prefer.index(stem) if stem in prefer else 9, len(r))
        roots.sort(key=rank)
        main = roots[0]
        if "/" in main:
            raise WritingError(f"the main file, {main}, is in a folder: "
                               "zip the folder it's in instead")
        notes.append(f"{main} is the main file: renamed main.tex, as Writing compiles main.tex")
    text = z.read(rels[main]).decode("utf-8", "replace")
    mid = new_id(project, title or _title_in(text) or Path(filename or "imported").stem)
    ms = Manuscript(project, mid)
    d = folder(ms)
    d.mkdir(parents=True)
    try:
        for rel, info in rels.items():
            dest = d / (MAIN if rel == main else rel)
            dest.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, dest.open("wb") as out:
                shutil.copyfileobj(src, out, 1024 * 1024)
    except Exception:
        shutil.rmtree(d, ignore_errors=True)
        raise
    # The bibliography: MonalLab's refs.bib beside the project's own, so the
    # library can be cited too. A refs.bib of its own stays the author's.
    if BIB in rels:
        notes.append("refs.bib is the project's own and stays as it is: papers from your "
                     "library are cited from it only if their entries are in it")
    else:
        (d / BIB).write_text(_BIB_HEAD, encoding="utf-8")
        body = (d / MAIN).read_text(encoding="utf-8", errors="replace")
        m = re.search(r"\\bibliography\{([^}]*)\}", body)
        if m:
            names = [x.strip() for x in m.group(1).split(",") if x.strip()]
            if "refs" not in names:
                body = body[:m.start(1)] + ",".join(names + ["refs"]) + body[m.end(1):]
                notes.append("refs added to \\bibliography{…} in main.tex, "
                             "so papers from your library can be cited")
        elif "\\addbibresource" in body:
            last = list(re.finditer(r"\\addbibresource(?:\[[^\]]*\])?\{[^}]*\}", body))[-1]
            body = body[:last.end()] + "\n\\addbibresource{refs.bib}" + body[last.end():]
            notes.append("\\addbibresource{refs.bib} added to main.tex, "
                         "so papers from your library can be cited")
        else:
            notes.append("main.tex has no \\bibliography: add \\bibliography{refs} "
                         "to cite papers from your library")
        (d / MAIN).write_text(body, encoding="utf-8")
    gi = d / ".gitignore"
    if not gi.is_file() or f"{BUILD_DIR}/" not in gi.read_text(encoding="utf-8", errors="replace"):
        with gi.open("a", encoding="utf-8") as f:
            f.write(f"{BUILD_DIR}/\n")
    # Fonts by name or Unicode maths: pdfLaTeX can't; XeLaTeX can.
    if re.search(r"\\usepackage(?:\[[^\]]*\])?\{[^}]*\b(fontspec|unicode-math|polyglossia)\b",
                 (d / MAIN).read_text(encoding="utf-8", errors="replace")):
        (d / SETTINGS).write_text(json.dumps({"tex": "xelatex"}, indent=1) + "\n", encoding="utf-8")
        notes.append("it uses fontspec or unicode-math: it compiles with XeLaTeX "
                     "(Compile's menu has the choice)")
    return {**listing(ms), "notes": notes, "files_in": len(rels), "skipped": skipped}


def _title_in(text: str) -> str:
    m = re.search(r"\\title(?:\[[^\]]*\])?\{((?:[^{}]|\{[^{}]*\})*)\}", text[:200_000])
    if not m:
        return ""
    t = re.sub(r"\\[a-zA-Z]+\*?", " ", m.group(1))
    return re.sub(r"\s+", " ", t.replace("{", "").replace("}", "").replace("~", " ")).strip()


def retitle(project: Any, title: str) -> dict[str, str]:
    """Rename a manuscript: its \\title, and its folder (so its address) to match,
    as "untitled" for a paper called "First paper" misleads. The folder stays when
    its new name is taken."""
    clean = set_title(project, title)
    old = getattr(project, "writing_id", "")
    base = re.sub(r"[^a-z0-9]+", "-", clean.lower()).strip("-")[:40].strip("-") or "paper"
    if not old or old == base or re.fullmatch(rf"{re.escape(base)}-\d+", old):
        return {"title": clean, "id": old}
    mid = new_id(project, clean)
    (root(project) / old).rename(root(project) / mid)
    return {"title": clean, "id": mid}


def new_id(project: Any, title: str) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", (title or "").lower()).strip("-")[:40].strip("-") or "paper"
    mid, n = base, 2
    while (root(project) / mid).exists():
        mid, n = f"{base}-{n}", n + 1
    return mid


def migrate(project: Any) -> None:
    """A manuscript from before there could be several (writing/main.tex) moves
    into a folder of its own, writing/<its title>/, with everything beside it."""
    r = root(project)
    if not (r / MAIN).is_file():
        return
    mid = new_id(project, title_of(r))
    dest = r / mid
    dest.mkdir()
    for p in list(r.iterdir()):
        if p != dest:
            p.rename(dest / p.name)


def manuscripts(project: Any) -> list[dict[str, Any]]:
    """The project's manuscripts, the last edited first."""
    migrate(project)
    r = root(project)
    out = []
    for d in sorted(r.iterdir()) if r.is_dir() else []:
        if d.is_dir() and _ID.match(d.name) and (d / MAIN).is_file():
            edited = max((p.stat().st_mtime for p in d.rglob("*.tex")
                          if BUILD_DIR not in p.parts), default=0)
            out.append({"id": d.name, "title": title_of(d) or d.name, "edited": edited,
                        "pdf": (d / BUILD_DIR / "main.pdf").is_file()})
    return sorted(out, key=lambda m: -m["edited"])


STATUS = "status.json"
_CLASS = re.compile(r"^[ \t]*\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}", re.M)
_pages_cache: dict[str, tuple[float, int]] = {}


def _pages(pdf: Path) -> int:
    """The PDF's page count (pypdf), remembered while the file stays the same."""
    try:
        mt = pdf.stat().st_mtime
    except OSError:
        return 0
    hit = _pages_cache.get(str(pdf))
    if hit and hit[0] == mt:
        return hit[1]
    try:
        from pypdf import PdfReader

        n = len(PdfReader(str(pdf)).pages)
    except Exception:  # noqa: BLE001 - a half-written or broken PDF: no count
        n = 0
    _pages_cache[str(pdf)] = (mt, n)
    return n


def overview(project: Any) -> list[dict[str, Any]]:
    """Every manuscript as a card on Writing's home page: what it is, how big, how
    its last compile went, whether it changed since, and its versions."""
    from . import writing_history  # its own module imports this one

    out = []
    for m in manuscripts(project):
        ms = Manuscript(project, m["id"])
        d = folder(ms)
        main = (d / MAIN).read_text(encoding="utf-8", errors="replace")[:50_000]
        cls = _CLASS.search(main)
        pdf = d / BUILD_DIR / "main.pdf"
        try:
            status = json.loads((d / BUILD_DIR / STATUS).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            status = None
        hist = writing_history._entries(ms)
        named = ""
        for p in hist[:200]:
            try:
                lab = writing_history._read(p).get("label")
            except (OSError, ValueError):
                continue
            if lab:
                named = lab
                break
        files = listing(ms)["files"]
        out.append({
            **m,
            "class": cls.group(1).strip() if cls else "",
            "tex": settings(ms)["tex"],
            "pages": _pages(pdf) if pdf.is_file() else 0,
            "pdf_at": pdf.stat().st_mtime if pdf.is_file() else None,
            "stale": bool(pdf.is_file() and m["edited"] > pdf.stat().st_mtime + 1),
            "status": status,
            "words": (status or {}).get("words") if status else word_count(ms).get("total", 0),
            "cites": len(cited_keys(ms)),
            "files": sum(1 for f in files if f["kind"] == "text"),
            "pictures": sum(1 for f in files if f["kind"] == "picture"),
            "versions": len(hist),
            "named": named,
        })
    return out


def manuscript(project: Any, mid: str | None = None) -> Manuscript:
    """A manuscript by its id, or the last edited one; KeyError when there's none."""
    if mid:
        migrate(project)
        ms = Manuscript(project, mid)
        if not exists(ms):
            raise KeyError(mid)
        return ms
    found = manuscripts(project)
    if not found:
        raise KeyError("no manuscript")
    return Manuscript(project, found[0]["id"])


def exists(project: Any) -> bool:
    return (folder(project) / MAIN).is_file()


def create(project: Any, kind: str = "article", title: str = "") -> dict[str, Any]:
    """Start a manuscript from a template; never over one that exists. Given the
    project itself, a new manuscript is made beside the others, named for its title."""
    if not hasattr(project, "writing_dir"):
        migrate(project)
        project = Manuscript(project, new_id(project, title))
    if exists(project):
        raise WritingError("there is a manuscript here already")
    if kind not in TEMPLATES:
        raise WritingError(f"no template {kind}")
    d = folder(project)
    (d / "figures").mkdir(parents=True, exist_ok=True)
    (d / MAIN).write_text(template_text(kind, title), encoding="utf-8")
    (d / BIB).write_text(_BIB_HEAD, encoding="utf-8")
    (d / ".gitignore").write_text(f"{BUILD_DIR}/\n", encoding="utf-8")
    return listing(project)


def path_of(project: Any, rel: str) -> Path:
    """A file inside writing/, or KeyError."""
    if not _REL.match(rel or "") or rel.startswith(BUILD_DIR):
        raise KeyError(rel)
    d = folder(project).resolve()
    p = (d / rel).resolve()
    if d not in p.parents:
        raise KeyError(rel)
    return p


def listing(project: Any) -> dict[str, Any]:
    d = folder(project)
    files, dirs = [], []
    ours = bib_is_ours(project)
    if d.is_dir():
        for p in sorted(d.rglob("*")):
            rel = p.relative_to(d).as_posix()
            parts = p.relative_to(d).parts
            if rel.startswith(BUILD_DIR) or any(x.startswith(".") for x in parts):
                continue
            if p.is_dir():
                dirs.append(rel)
                continue
            if not p.is_file():
                continue
            kind = ("text" if p.suffix.lower() in TEXT_SUFFIXES
                    else "picture" if p.suffix.lower() in PICTURE_SUFFIXES else "other")
            files.append({"path": rel, "kind": kind, "size": p.stat().st_size,
                          "generated": rel == BIB and ours})
    pdf = d / BUILD_DIR / "main.pdf"
    eng = engine()["name"]
    return {"exists": exists(project), "id": getattr(project, "writing_id", ""),
            "title": title_of(d) if exists(project) else "",
            # keys its own .bib files define: cited fine, though not in the library
            "own_keys": sorted(own_bib_keys(project))[:5000] if exists(project) else [],
            "tex": settings(project)["tex"] if exists(project) else "auto",
            "tex_available": tex_available(),
            "folder": str(d), "files": files, "dirs": dirs,
            "pdf": pdf.is_file(), "engine": eng,
            "templates": [{"id": k, "name": v["name"], "hint": v["hint"],
                           "needs": CLASS_PACKAGE.get(v.get("cls", ""), ""),
                           "available": class_available(v.get("cls", ""), eng)}
                          for k, v in TEMPLATES.items()]}


# Document classes that don't come with a basic TeX, and the CTAN package with each.
CLASS_PACKAGE = {"IEEEtran": "ieeetran", "acmart": "acmart", "llncs": "llncs"}


def class_available(cls: str, eng: str | None) -> bool:
    """Whether this computer's LaTeX has a document class. Tectonic fetches what it
    needs, so it has them all; with TeX Live, kpsewhich knows."""
    if not cls or cls not in CLASS_PACKAGE or eng == "tectonic":
        return True
    kpse = shutil.which("kpsewhich")
    if not kpse:
        return True  # can't tell: let the compile say
    try:
        run = subprocess.run([kpse, f"{cls}.cls"], capture_output=True, timeout=10, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return True
    return bool(run.stdout.strip())


def missing_class_hint(cls: str) -> str:
    """What to install for a document class LaTeX can't find."""
    pkg = CLASS_PACKAGE.get(cls)
    if not pkg:
        return f"{cls}.cls isn't installed with your LaTeX."
    return (f"{cls}.cls isn't installed with your LaTeX: it's in the CTAN package {pkg}. "
            f"TeX Live: tlmgr install {pkg}. Debian/Ubuntu: apt install texlive-publishers. "
            f"NixOS: a TeX Live with {pkg} (texlive.combine {{ inherit (texlive) scheme-medium "
            f"{pkg}; }}) or scheme-full. Tectonic fetches it by itself. Or start over with "
            f"another template.")


def read(project: Any, rel: str) -> str:
    p = path_of(project, rel)
    if not p.is_file() or p.suffix.lower() not in TEXT_SUFFIXES:
        raise KeyError(rel)
    return p.read_text(encoding="utf-8", errors="replace")


def bib_is_ours(project: Any) -> bool:
    """refs.bib is MonalLab's to write (from the library) unless an imported
    project brought a refs.bib of its own: one without our header."""
    p = folder(project) / BIB
    if not p.is_file():
        return True
    with p.open("r", encoding="utf-8", errors="replace") as f:
        return f.read(len(_BIB_HEAD)) == _BIB_HEAD


_BIB_KEY = re.compile(r"@\s*[A-Za-z]+\s*[{(]\s*([^,\s]+)\s*,")


def own_bib_keys(project: Any) -> set[str]:
    """The keys defined in the manuscript's own .bib files (not MonalLab's refs.bib)."""
    d, ours = folder(project), bib_is_ours(project)
    keys: set[str] = set()
    for p in d.rglob("*.bib") if d.is_dir() else []:
        if BUILD_DIR in p.parts or (ours and p == d / BIB):
            continue
        keys.update(_BIB_KEY.findall(p.read_text(encoding="utf-8", errors="replace")))
    return keys


def write(project: Any, rel: str, text: str) -> None:
    p = path_of(project, rel)
    if p.suffix.lower() not in TEXT_SUFFIXES:
        raise WritingError("only text files (.tex, .bib, .sty, …) are edited here")
    if rel == BIB and bib_is_ours(project):
        raise WritingError("refs.bib is written from the library: edit the paper in MonalLab")
    if len(text.encode("utf-8")) > MAX_TEXT:
        raise WritingError("a file here holds at most 2 MB")
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(p)


def put_file(project: Any, rel: str, data: bytes) -> str:
    """A picture (or other file) into writing/, e.g. figures/plot.png."""
    p = path_of(project, rel)
    if len(data) > MAX_FILE:
        raise WritingError("a file here is at most 25 MB")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return p.relative_to(folder(project).resolve()).as_posix()


def removable(project: Any, rel: str) -> Path:
    """A file or folder that may go to the trash: anything but refs.bib (the
    library writes it). main.tex may go: Writing then starts over from a template."""
    if rel == BIB and bib_is_ours(project):
        raise WritingError("refs.bib is written from the library on every compile")
    p = path_of(project, rel)
    if not p.exists():
        raise KeyError(rel)
    return p


def make_folder(project: Any, rel: str) -> str:
    p = path_of(project, rel)
    if p.exists():
        raise WritingError(f"{rel} is there already")
    p.mkdir(parents=True)
    return rel


def rename(project: Any, src: str, dst: str) -> str:
    """Rename or move a file or folder inside writing/."""
    if BIB in (src, dst) and bib_is_ours(project):
        raise WritingError("refs.bib keeps its name: main.tex's \\bibliography{refs} uses it")
    a, b = path_of(project, src), path_of(project, dst)
    if not a.exists():
        raise KeyError(src)
    if b.exists():
        raise WritingError(f"{dst} is there already")
    if a.is_dir() and (b == a or a in b.parents):
        raise WritingError("a folder can't go inside itself")
    if a.is_file() and a.suffix.lower() in TEXT_SUFFIXES and b.suffix.lower() not in TEXT_SUFFIXES:
        raise WritingError("keep the ending (.tex, .bib, …)")
    b.parent.mkdir(parents=True, exist_ok=True)
    a.rename(b)
    return dst


def cited_keys(project: Any) -> list[str]:
    """The keys \\cite'd in any .tex file, in order of first use."""
    out: dict[str, None] = {}
    d = folder(project)
    for p in sorted(d.rglob("*.tex")) if d.is_dir() else []:
        if BUILD_DIR in p.parts:
            continue
        text = re.sub(r"(?<!\\)%.*", "", p.read_text(encoding="utf-8", errors="replace"))
        for m in _CITE.finditer(text):
            for k in m.group(1).split(","):
                k = k.strip()
                if k:
                    out[k] = None
    return list(out)


def sync_bib(project: Any, lookup: Any) -> dict[str, Any]:
    """Write refs.bib from the library: an entry for each cited key it has.
    ``lookup(key)`` gives the paper's BibTeX entry, or None."""
    keys = cited_keys(project)
    own = own_bib_keys(project)  # an imported project's own .bib files win
    entries, missing = [], []
    for k in keys:
        if k in own:
            continue
        e = lookup(k)
        if e:
            entries.append(e.strip())
        else:
            missing.append(k)
    if bib_is_ours(project):
        text = _BIB_HEAD + "\n" + "\n\n".join(entries) + ("\n" if entries else "")
        p = folder(project) / BIB
        if not p.is_file() or p.read_text(encoding="utf-8", errors="replace") != text:
            p.write_text(text, encoding="utf-8")
    return {"cited": keys, "missing": missing}


SETTINGS = ".monallab.json"
TEX_ENGINES = {"pdflatex": ("pdfLaTeX", "-pdf"), "xelatex": ("XeLaTeX", "-xelatex"),
               "lualatex": ("LuaLaTeX", "-lualatex")}


def settings(project: Any) -> dict[str, Any]:
    """A manuscript's own settings: its TeX engine ("auto": as found on this computer)."""
    p = folder(project) / SETTINGS
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    tex = data.get("tex") if data.get("tex") in TEX_ENGINES else "auto"
    return {"tex": tex}


def set_settings(project: Any, tex: str) -> dict[str, Any]:
    if tex != "auto" and tex not in TEX_ENGINES:
        raise WritingError(f"no TeX engine {tex}")
    if tex != "auto" and not shutil.which(tex) and not shutil.which("tectonic"):
        raise WritingError(f"{TEX_ENGINES[tex][0]} isn't installed on this computer")
    p = folder(project) / SETTINGS
    p.write_text(json.dumps({"tex": tex}, indent=1) + "\n", encoding="utf-8")
    return settings(project)


def tex_available() -> dict[str, bool]:
    """Which TeX engines can be chosen here (Tectonic runs XeTeX for any of them)."""
    tect = bool(shutil.which("tectonic"))
    return {k: bool(shutil.which(k)) or (tect and k == "xelatex") for k in TEX_ENGINES}


def engine() -> dict[str, Any]:
    """The compiler found on this computer, in order of preference."""
    for name in ("tectonic", "latexmk", "pdflatex"):
        path = shutil.which(name)
        if path:
            return {"name": name, "path": path, "synctex": bool(shutil.which("synctex"))}
    return {"name": None, "path": None, "synctex": False}


_ERR = re.compile(r"^! (.+)$")
_LINE = re.compile(r"^l\.(\d+)")
_FILE = re.compile(r"\(\./([^()\s]+\.tex)")
_WARN = re.compile(r"(?:LaTeX|Package \w+) Warning: (.+?)(?: on input line (\d+))?\.?$")
_TECTONIC = re.compile(r"^error: (?:\./)?([^:]+\.tex):(\d+): (.+)$")


_SIGN_OFF = ("Emergency stop.", "==> Fatal error occurred, no output PDF file produced!")


def parse_log(log: str) -> dict[str, list[dict[str, Any]]]:
    """Errors (with the file and line they're at) and the warnings worth showing."""
    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    lines = log.splitlines()
    current = MAIN
    for i, raw in enumerate(lines):
        for m in _FILE.finditer(raw):
            current = m.group(1)
        t = _TECTONIC.match(raw)
        if t:
            errors.append({"file": t.group(1), "line": int(t.group(2)), "message": t.group(3)})
            continue
        m = _ERR.match(raw)
        if m and m.group(1).strip().startswith("==> Fatal error"):
            continue  # the run's summary, not a problem of its own
        if m:
            line = None
            for nxt in lines[i + 1:i + 12]:
                lm = _LINE.match(nxt)
                if lm:
                    line = int(lm.group(1))
                    break
            msg = m.group(1).strip()
            err: dict[str, Any] = {"file": current, "line": line, "message": msg}
            cls = re.search(r"File `([^']+)\.cls' not found", msg)
            if cls:
                err["hint"] = missing_class_hint(cls.group(1))
                err["missing_class"] = cls.group(1)
            errors.append(err)
            continue
        # TeX wraps the log at 79 characters, mid-word: a warning can go on for a line or two.
        if "Warning:" in raw and not raw.rstrip().endswith("."):
            for nxt in lines[i + 1:i + 4]:
                if not nxt.strip() or nxt.startswith(("(", "!", ")")):
                    break
                raw = raw + nxt.rstrip() if len(raw) >= 79 else raw + " " + nxt.strip()
                if raw.endswith("."):
                    break
        w = _WARN.search(raw)
        if w and ("undefined" in w.group(1) or "Citation" in w.group(1)) \
                and not w.group(1).startswith("There were undefined"):
            warnings.append({"file": current, "line": int(w.group(2)) if w.group(2) else None,
                             "message": w.group(1).strip()})
    seen, uniq = set(), []
    for e in errors:
        k = (e["file"], e["line"], e["message"])
        if k not in seen:
            seen.add(k)
            uniq.append(e)
    if len(uniq) > 1:  # TeX's own sign-off after the real error
        uniq = [e for e in uniq if e["message"] not in _SIGN_OFF]
    return {"errors": uniq[:50], "warnings": warnings[:50]}


def clean_build(project: Any) -> None:
    """Throw away writing/.build/: the next compile starts from nothing."""
    out = folder(project) / BUILD_DIR
    if out.is_dir():
        shutil.rmtree(out)


def compile_pdf(project: Any, lookup: Any) -> dict[str, Any]:
    """refs.bib from the library, then the PDF, on this computer."""
    if not exists(project):
        raise KeyError(MAIN)
    eng = engine()
    if not eng["name"]:
        raise WritingError("no LaTeX found: install Tectonic (tectonic-typesetting.github.io) "
                           "or TeX Live, then try again")
    bib = sync_bib(project, lookup)
    d = folder(project)
    out = d / BUILD_DIR
    out.mkdir(exist_ok=True)
    tex = settings(project)["tex"]
    label = eng["name"]
    if tex != "auto" and not (eng["name"] == "tectonic" and tex == "xelatex"):
        # A chosen engine: through latexmk when it's here, else the engine itself.
        if not shutil.which(tex):
            raise WritingError(f"{TEX_ENGINES[tex][0]} isn't installed on this computer: "
                               "choose another in Compile's menu")
        mk = shutil.which("latexmk")
        eng = {"name": "latexmk" if mk else tex, "path": mk or shutil.which(tex),
               "synctex": eng["synctex"]}
        label = f"{eng['name']} ({TEX_ENGINES[tex][0]})" if mk else TEX_ENGINES[tex][0]
    if eng["name"] == "tectonic":
        runs = [[eng["path"], "--synctex", "--keep-logs", "--outdir", BUILD_DIR, MAIN]]
    elif eng["name"] == "latexmk":
        flag = TEX_ENGINES[tex][1] if tex != "auto" else "-pdf"
        runs = [[eng["path"], flag, "-synctex=1", "-interaction=nonstopmode", "-halt-on-error",
                 f"-outdir={BUILD_DIR}", MAIN]]
    else:
        tex = [eng["path"], "-synctex=1", "-interaction=nonstopmode", "-halt-on-error",
               f"-output-directory={BUILD_DIR}", MAIN]
        runs = [tex]
        if shutil.which("bibtex") and bib["cited"]:
            runs += [["bibtex", "main"], tex, tex]
    log_text, ok = "", True
    started = time.time()
    up_to_date = False
    for args in runs:
        prog = Path(args[0]).name  # the engine runs by its full path
        cwd = out if prog == "bibtex" else d
        env = None
        if prog == "bibtex":
            import os

            env = {**os.environ, "BIBINPUTS": f"{d}{os.pathsep}", "BSTINPUTS": f"{d}{os.pathsep}"}
        try:
            run = subprocess.run(args, cwd=cwd, capture_output=True, timeout=COMPILE_TIMEOUT,
                                 check=False, env=env)
        except subprocess.TimeoutExpired:
            return {"ok": False, "engine": eng["name"], "errors": [
                {"file": MAIN, "line": None, "message": f"stopped after {COMPILE_TIMEOUT} s"}],
                    "warnings": [], "log": "", **bib}
        text = run.stdout.decode("utf-8", "replace") + run.stderr.decode("utf-8", "replace")
        if prog != "bibtex":
            log_text = text
        if prog == "latexmk" and re.search(r"All targets .* are up-to-date", text):
            up_to_date = True  # nothing changed since the last PDF: it stands
        # latexmk also fails when bibtex finds no citation; the PDF and the log decide.
        if run.returncode != 0 and prog not in ("bibtex", "latexmk"):
            ok = False
            break
    logf = out / "main.log"
    if logf.is_file() and eng["name"] != "tectonic":
        log_text = logf.read_text(encoding="utf-8", errors="replace")
    parsed = parse_log(log_text)
    pdf = out / "main.pdf"
    fresh = pdf.is_file() and (up_to_date or pdf.stat().st_mtime >= started - 1)
    ok = ok and not parsed["errors"] and fresh
    refs = references(project)
    count = word_count(project)
    # How the last compile went, for Writing's home page.
    status = {"ok": ok, "errors": len(parsed["errors"]), "warnings": len(parsed["warnings"]),
              "missing": len(bib["missing"]), "at": time.time(), "engine": label,
              "words": count.get("total", 0)}
    try:
        (out / STATUS).write_text(json.dumps(status), encoding="utf-8")
    except OSError:
        pass
    return {"ok": ok, "engine": label, **parsed, "log": log_text[-8000:], **bib,
            "labels": sorted(set(labels_from_aux(out)) | set(refs["labels"])),
            "refs_missing": refs["missing"], "count": count}


# ---- word count -----------------------------------------------------------------
# The words of the text, as a reader would count them: across \input/\include,
# without commands, maths, comments, figures' bodies or the bibliography; the
# abstract and the captions counted apart, and the words of each section.
_NO_TEXT_ENVS = ("equation", "align", "gather", "multline", "eqnarray", "displaymath", "math",
                 "tikzpicture", "lstlisting", "verbatim", "algorithmic", "thebibliography",
                 "tabular", "tabularx", "comment")
_NO_ARG_CMDS = ("cite", "citet", "citep", "citeauthor", "citeyear", "nocite", "ref", "eqref",
                "autoref", "cref", "Cref", "pageref", "label", "url", "includegraphics", "input",
                "include", "bibliography", "bibliographystyle", "usepackage", "vspace",
                "hspace", "documentclass", "addbibresource", "setlength", "newcommand",
                "renewcommand", "hypersetup", "graphicspath", "begin", "end")


def _arg(text: str, i: int) -> tuple[str, int]:
    """The {…} group starting at text[i] ("{"), and the index after it."""
    depth, j = 0, i
    while j < len(text):
        c = text[j]
        if c == "\\":
            j += 2
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return text[i + 1:j], j + 1
        j += 1
    return text[i + 1:], len(text)


def _expand(project: Any, rel: str, seen: set[str], depth: int = 0) -> str:
    try:
        text = read(project, rel)
    except (KeyError, WritingError):
        return ""
    seen.add(rel)
    text = re.sub(r"(?<!\\)%.*", "", text)

    def inc(m: re.Match[str]) -> str:
        name = m.group(1).strip()
        target = name if name.endswith(".tex") else name + ".tex"
        if depth > 5 or target in seen:
            return ""
        return "\n" + _expand(project, target, seen, depth + 1) + "\n"

    return re.sub(r"\\(?:input|include|subfile)\{([^}]+)\}", inc, text)


def _words(text: str) -> int:
    t = text
    for env in _NO_TEXT_ENVS:
        t = re.sub(rf"\\begin\{{{env}\*?\}}.*?\\end\{{{env}\*?\}}", " ", t, flags=re.S)
    t = re.sub(r"\$\$.*?\$\$|\\\[.*?\\\]|\\\(.*?\\\)", " ", t, flags=re.S)
    t = re.sub(r"(?<!\\)\$.*?(?<!\\)\$", " ", t, flags=re.S)
    t = re.sub(rf"\\(?:{'|'.join(_NO_ARG_CMDS)})\*?(?:\[[^\]]*\])*(?:\{{[^{{}}]*\}})?", " ", t)
    t = re.sub(r"\\[A-Za-z@]+\*?(?:\[[^\]]*\])?", " ", t)  # a command's name; its text stays
    t = re.sub(r"\\.", " ", t).replace("~", " ")
    return len(re.findall(r"[^\W_](?:[\w'’-]*[^\W_])?", t))


def word_count(project: Any) -> dict[str, Any]:
    """{total, body, abstract, captions, sections: [{title, words}]}"""
    if not exists(project):
        return {}
    text = _expand(project, MAIN, set())
    m = re.search(r"\\begin\{document\}(.*?)(?:\\end\{document\}|$)", text, flags=re.S)
    body = m.group(1) if m else text
    body = re.sub(r"\\begin\{thebibliography\}.*?\\end\{thebibliography\}", " ", body, flags=re.S)
    body = re.sub(r"\\(?:bibliography|printbibliography)\b(?:\{[^}]*\})?", " ", body)
    abstract = " ".join(re.findall(r"\\begin\{abstract\}(.*?)\\end\{abstract\}", body, flags=re.S))
    body = re.sub(r"\\begin\{abstract\}.*?\\end\{abstract\}", " ", body, flags=re.S)
    captions = []
    for cm in re.finditer(r"\\caption\*?(?:\[[^\]]*\])?\{", body):
        captions.append(_arg(body, cm.end() - 1)[0])
    # Floats' bodies aren't running text; their captions are counted apart.
    body = re.sub(r"\\begin\{(figure|table|algorithm)\*?\}.*?\\end\{\1\*?\}", " ", body, flags=re.S)
    sections = []
    heads = list(re.finditer(r"\\(chapter|section)\*?(?:\[[^\]]*\])?\{", body))
    starts = [(h.start(), _arg(body, h.end() - 1)) for h in heads]
    if not starts or starts[0][0] > 0:
        pre = _words(body[: starts[0][0]] if starts else body)
        if pre:
            sections.append({"title": "Before the first section", "words": pre})
    for i, (pos, (title, after)) in enumerate(starts):
        end = starts[i + 1][0] if i + 1 < len(starts) else len(body)
        sections.append({"title": re.sub(r"\\[A-Za-z]+\*?|[{}]", "", title).strip() or "Untitled",
                         "words": _words(body[after:end])})
    n_body = sum(s["words"] for s in sections)
    n_abs, n_cap = _words(abstract), sum(_words(c) for c in captions)
    return {"total": n_body + n_abs + n_cap, "body": n_body, "abstract": n_abs,
            "captions": n_cap, "sections": sections[:200]}


def labels_from_aux(out: Path) -> list[str]:
    """The \\label names of the last compile (from the .aux files), for \\ref suggestions."""
    keys: dict[str, None] = {}
    for aux in sorted(out.rglob("*.aux")) if out.is_dir() else []:
        text = aux.read_text(encoding="utf-8", errors="replace")
        for k in re.findall(r"\\newlabel\{([^}@]+)\}", text):
            keys[k] = None
    return list(keys)[:2000]


def pdf_path(project: Any) -> Path:
    p = folder(project) / BUILD_DIR / "main.pdf"
    if not p.is_file():
        raise KeyError("main.pdf")
    return p


def _synctex(args: list[str], cwd: Path) -> str:
    if not shutil.which("synctex"):
        raise WritingError("SyncTeX isn't installed (it comes with TeX Live)")
    run = subprocess.run(["synctex", *args], cwd=cwd, capture_output=True, timeout=20, check=False)
    return run.stdout.decode("utf-8", "replace")


def to_source(project: Any, page: int, x: float, y: float) -> dict[str, Any]:
    """The source line at a point in the PDF (in PDF points from the page's top left)."""
    d = folder(project)
    out = _synctex(["edit", "-o", f"{int(page)}:{x:.2f}:{y:.2f}:{BUILD_DIR}/main.pdf"], d)
    inp = re.search(r"^Input:(.+)$", out, re.M)
    line = re.search(r"^Line:(-?\d+)$", out, re.M)
    if not inp or not line:
        raise KeyError("no source there")
    src = Path(inp.group(1).strip())
    try:
        rel = src.resolve().relative_to(d.resolve()).as_posix()
    except ValueError:
        rel = src.name
    return {"file": rel.removeprefix("./"), "line": max(1, int(line.group(1)))}


def to_pdf(project: Any, rel: str, line: int) -> dict[str, Any]:
    """Where a source line is in the PDF: its page and box (points, from the top left)."""
    d = folder(project)
    abs_path = path_of(project, rel)
    # Engines name the input differently in the .synctex file: latexmk and
    # pdflatex keep it as written, Tectonic records the absolute path, and
    # synctex matches on the name it was given ("No tag for main.tex"
    # otherwise). Ask for each in turn, and keep the answer that lands.
    for name in (rel, str(abs_path)):
        out = _synctex(["view", "-i", f"{int(line)}:0:{name}", "-o", f"{BUILD_DIR}/main.pdf"], d)
        page = re.search(r"^Page:(\d+)$", out, re.M)
        if page:
            break
    else:
        raise KeyError("not in the PDF")
    num = lambda k: float(re.search(rf"^{k}:(-?[\d.]+)$", out, re.M).group(1))  # noqa: E731
    return {"page": int(page.group(1)), "x": num("h"), "y": num("v"), "w": num("W"), "h": num("H")}


def zip_bytes(project: Any) -> bytes:
    """The manuscript folder (no build output) as a zip, to share or upload to Overleaf."""
    d = folder(project)
    if not d.is_dir():
        raise KeyError(WRITING_DIR)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for p in sorted(d.rglob("*")):
            rel = p.relative_to(d).as_posix()
            skip = rel.startswith((BUILD_DIR, ".history", SETTINGS, ".sources.json")) \
                or p.name.endswith(".tmp")
            if p.is_file() and not skip:
                z.write(p, f"writing/{rel}")
    return buf.getvalue()


# ---- outline, references, search (across the manuscript's files) -------------------
_LEVEL = {"part": 0, "chapter": 1, "section": 2, "subsection": 3, "subsubsection": 4,
          "paragraph": 5}
_HEAD = re.compile(r"\\(" + "|".join(_LEVEL) + r")(\*?)\s*(?:\[[^\]]*\])?\s*\{")
_INCLUDE = re.compile(r"\\(?:input|include|subfile)\{([^}]+)\}")
_LABEL = re.compile(r"\\label\{([^}]+)\}")
_REF = re.compile(r"\\(?:ref|eqref|autoref|cref|Cref|pageref|vref|nameref)\*?\{([^}]+)\}")


def _no_comment(line: str) -> str:
    return re.sub(r"(?<!\\)%.*", "", line)


def _walk(project: Any, rel: str = MAIN, seen: set[str] | None = None, depth: int = 0):
    """(file, line number, text) of the manuscript in reading order: main.tex with
    its \\input and \\include files where they come, comments cut."""
    seen = seen if seen is not None else set()
    if rel in seen or depth > 6:
        return
    try:
        text = read(project, rel)
    except (KeyError, WritingError):
        return
    seen.add(rel)
    for n, raw in enumerate(text.split("\n"), 1):
        line = _no_comment(raw)
        last = 0
        for m in _INCLUDE.finditer(line):
            yield rel, n, line[last:m.start()]
            name = m.group(1).strip()
            target = name if name.endswith(".tex") else name + ".tex"
            yield from _walk(project, target, seen, depth + 1)
            last = m.end()
        yield rel, n, line[last:]


def outline(project: Any) -> list[dict[str, Any]]:
    """The headings, in reading order across files: {level, title, file, line, starred}."""
    out = []
    for rel, n, line in _walk(project):
        for m in _HEAD.finditer(line):
            title, _ = _arg(line, m.end() - 1)
            clean = re.sub(r"\\[A-Za-z]+\*?|[{}~$]", " ", title)
            out.append({"level": _LEVEL[m.group(1)], "kind": m.group(1),
                        "title": re.sub(r"\s+", " ", clean).strip() or "Untitled",
                        "file": rel, "line": n, "starred": bool(m.group(2))})
    return out[:1000]


def references(project: Any) -> dict[str, Any]:
    """Labels defined, and \\ref-s whose label is nowhere (with where they are)."""
    labels: dict[str, dict[str, Any]] = {}
    refs = []
    files = [f["path"] for f in listing(project)["files"] if f["path"].endswith(".tex")]
    for rel in files:  # every .tex file, \input or not: a label may live anywhere
        try:
            text = read(project, rel)
        except (KeyError, WritingError):
            continue
        for n, raw in enumerate(text.split("\n"), 1):
            line = _no_comment(raw)
            for m in _LABEL.finditer(line):
                labels.setdefault(m.group(1).strip(), {"file": rel, "line": n})
            for m in _REF.finditer(line):
                for key in m.group(1).split(","):  # \cref{a,b}
                    if key.strip():
                        refs.append({"key": key.strip(), "file": rel, "line": n})
    missing = [r for r in refs if r["key"] not in labels]
    return {"labels": sorted(labels), "missing": missing[:200]}


def search(project: Any, q: str, case: bool = False, regex: bool = False,
           limit: int = 500) -> dict[str, Any]:
    """Every match in the manuscript's text files: {file, line, col, end, text}."""
    if not q:
        return {"matches": [], "more": False}
    try:
        pat = re.compile(q if regex else re.escape(q), 0 if case else re.IGNORECASE)
    except re.error as e:
        raise WritingError(f"not a regular expression: {e}") from e
    out, more = [], False
    for f in listing(project)["files"]:
        if f["kind"] != "text":
            continue
        try:
            text = read(project, f["path"])
        except (KeyError, WritingError):
            continue
        for n, line in enumerate(text.split("\n"), 1):
            for m in pat.finditer(line):
                if m.end() == m.start():
                    continue
                if len(out) >= limit:
                    more = True
                    break
                out.append({"file": f["path"], "line": n, "col": m.start(), "end": m.end(),
                            "text": line[:300]})
    return {"matches": out, "more": more}
