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
                     "\\usepackage{cite}\n", "style": "IEEEtran"},
    "acm": {"name": "ACM", "hint": "acmart, sigconf", "head":
            "\\documentclass[sigconf]{acmart}\n", "style": "ACM-Reference-Format"},
    "lncs": {"name": "Springer LNCS", "hint": "llncs", "head":
             "\\documentclass{llncs}\n\\usepackage{amsmath,graphicx}\n", "style": "splncs04"},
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


def folder(project: Any) -> Path:
    return project.workspace / WRITING_DIR


def exists(project: Any) -> bool:
    return (folder(project) / MAIN).is_file()


def create(project: Any, kind: str = "article", title: str = "") -> dict[str, Any]:
    """Start the manuscript from a template; never over one that exists."""
    if exists(project):
        raise WritingError("this project has a manuscript already")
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
    files = []
    if d.is_dir():
        for p in sorted(d.rglob("*")):
            rel = p.relative_to(d).as_posix()
            if not p.is_file() or rel.startswith(BUILD_DIR) or p.name.startswith("."):
                continue
            kind = ("text" if p.suffix.lower() in TEXT_SUFFIXES
                    else "picture" if p.suffix.lower() in PICTURE_SUFFIXES else "other")
            files.append({"path": rel, "kind": kind, "size": p.stat().st_size,
                          "generated": rel == BIB})
    pdf = d / BUILD_DIR / "main.pdf"
    return {"exists": exists(project), "folder": str(d), "files": files,
            "pdf": pdf.is_file(), "engine": engine()["name"],
            "templates": [{"id": k, "name": v["name"], "hint": v["hint"]}
                          for k, v in TEMPLATES.items()]}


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


def remove(project: Any, rel: str) -> None:
    if rel in (MAIN, BIB):
        raise WritingError(f"{rel} stays: the manuscript needs it")
    p = path_of(project, rel)
    if not p.is_file():
        raise KeyError(rel)
    p.unlink()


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
            errors.append({"file": current, "line": line, "message": m.group(1).strip()})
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
    return {"errors": uniq[:50], "warnings": warnings[:50]}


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
    for args in runs:
        cwd = out if args[0] == "bibtex" else d
        env = None
        if args[0] == "bibtex":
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
        if args[0] != "bibtex":
            log_text = text
        # latexmk also fails for a citation it can't find; the PDF and the log decide.
        if run.returncode != 0 and args[0] not in ("bibtex", "latexmk"):
            ok = False
            break
    logf = out / "main.log"
    if logf.is_file() and eng["name"] != "tectonic":
        log_text = logf.read_text(encoding="utf-8", errors="replace")
    parsed = parse_log(log_text)
    pdf = out / "main.pdf"
    fresh = pdf.is_file() and pdf.stat().st_mtime >= started - 1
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
    path_of(project, rel)
    out = _synctex(["view", "-i", f"{int(line)}:0:{rel}", "-o", f"{BUILD_DIR}/main.pdf"], d)
    page = re.search(r"^Page:(\d+)$", out, re.M)
    if not page:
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
