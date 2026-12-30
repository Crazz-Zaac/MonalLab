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
_REL = re.compile(r"^(?!.*\.\.)(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}/){0,4}"
                  r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$")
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
    shutil.copytree(src, root(project) / mid, ignore=shutil.ignore_patterns(BUILD_DIR, "*.tmp"))
    copy = Manuscript(project, mid)
    try:
        set_title(copy, title)
    except WritingError:
        pass  # no \begin{document}: the copy keeps its old title
    return mid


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
                          "generated": rel == BIB})
    pdf = d / BUILD_DIR / "main.pdf"
    eng = engine()["name"]
    return {"exists": exists(project), "id": getattr(project, "writing_id", ""),
            "title": title_of(d) if exists(project) else "",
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


def write(project: Any, rel: str, text: str) -> None:
    p = path_of(project, rel)
    if p.suffix.lower() not in TEXT_SUFFIXES:
        raise WritingError("only text files (.tex, .bib, .sty, …) are edited here")
    if rel == BIB:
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
    if rel == BIB:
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
    if BIB in (src, dst):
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
    entries, missing = [], []
    for k in keys:
        e = lookup(k)
        if e:
            entries.append(e.strip())
        else:
            missing.append(k)
    text = _BIB_HEAD + "\n" + "\n\n".join(entries) + ("\n" if entries else "")
    p = folder(project) / BIB
    if not p.is_file() or p.read_text(encoding="utf-8", errors="replace") != text:
        p.write_text(text, encoding="utf-8")
    return {"cited": keys, "missing": missing}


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
    if eng["name"] == "tectonic":
        runs = [[eng["path"], "--synctex", "--keep-logs", "--outdir", BUILD_DIR, MAIN]]
    elif eng["name"] == "latexmk":
        runs = [[eng["path"], "-pdf", "-synctex=1", "-interaction=nonstopmode", "-halt-on-error",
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
    return {"ok": ok, "engine": eng["name"], **parsed, "log": log_text[-8000:], **bib}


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
            if p.is_file() and not rel.startswith(BUILD_DIR) and not p.name.endswith(".tmp"):
                z.write(p, f"writing/{rel}")
    return buf.getvalue()
