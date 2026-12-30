"""Writing (#223): the project's manuscript in LaTeX, compiled on this computer."""

from __future__ import annotations

import io
import shutil
import zipfile

import pytest
from fastapi.testclient import TestClient

from monallab.core.project import Project
from monallab.schemas import Paper, save_sidecar
from monallab.storage import writing
from monallab.web import create_app

HAS_TEX = shutil.which("pdflatex") is not None or shutil.which("tectonic") is not None


@pytest.fixture
def proj(tmp_path):
    p = Project(tmp_path)
    p.init()
    for pid, title in (("kipf2017semi", "Semi-supervised classification with graph networks"),
                       ("he2016resnet", "Deep residual learning")):
        save_sidecar(Paper(paper_id=pid, title=title, authors=["Thomas Kipf", "Max Welling"],
                           year=2017, venue="ICLR"), p.open_access / f"{pid}.json")
    return p


def test_a_manuscript_starts_from_a_template_and_keeps_its_files_inside(proj):
    c = TestClient(create_app(proj))
    assert c.get("/api/writing").json()["exists"] is False
    made = c.post("/api/writing",
                  json={"template": "article", "title": "Graphs {and} \\things"}).json()
    assert made["exists"] is True
    paths = [f["path"] for f in made["files"]]
    assert "main.tex" in paths and "refs.bib" in paths
    main = c.get("/api/writing/file", params={"path": "main.tex"}).json()["text"]
    assert "\\title{Graphs and things}" in main and "\\bibliography{refs}" in main
    assert made["id"] == "graphs-and-things", "named for its title"
    with pytest.raises(writing.WritingError):
        writing.create(writing.Manuscript(proj, made["id"]), "article")  # never over one
    ok = c.put("/api/writing/file", json={"path": "sections/intro.tex", "text": "Hi"})
    assert ok.status_code == 200
    assert c.get("/api/writing/file", params={"path": "sections/intro.tex"}).json()["text"] == "Hi"
    for bad in ("../x.tex", "/etc/passwd", ".build/main.log", "a/../../b.tex"):
        assert c.put("/api/writing/file", json={"path": bad, "text": "x"}).status_code == 400, bad
    assert c.put("/api/writing/file", json={"path": "refs.bib", "text": "x"}).status_code == 422
    assert c.put("/api/writing/file", json={"path": "fig.png", "text": "x"}).status_code == 422
    assert c.post("/api/writing/upload", params={"path": "figures/plot.png"},
                  content=b"\x89PNG").json() == {"path": "figures/plot.png"}
    assert c.delete("/api/writing/file", params={"path": "refs.bib"}).status_code == 422
    assert c.delete("/api/writing/file", params={"path": "sections/intro.tex"}).status_code == 200
    z = zipfile.ZipFile(io.BytesIO(c.get("/api/writing/export").content))
    assert {"writing/main.tex", "writing/refs.bib", "writing/figures/plot.png"} <= set(z.namelist())


def test_refs_bib_holds_the_cited_papers_from_the_library(proj):
    ms = writing.Manuscript(proj, "t")
    writing.create(ms, "article", "T")
    p = writing.folder(ms) / "main.tex"
    p.write_text(p.read_text().replace(
        "Write here.", "As \\citet{kipf2017semi} and \\cite[p.~3]{he2016resnet, nope2020} show."
        "\n% \\cite{commented2019}\n"))
    lookup = {"kipf2017semi": "@article{kipf2017semi, title={GCN}}",
              "he2016resnet": "@inproceedings{he2016resnet, title={ResNet}}"}.get
    out = writing.sync_bib(ms, lookup)
    assert out == {"cited": ["kipf2017semi", "he2016resnet", "nope2020"], "missing": ["nope2020"]}
    bib = (writing.folder(ms) / "refs.bib").read_text()
    assert "@article{kipf2017semi" in bib and "@inproceedings{he2016resnet" in bib
    assert "commented2019" not in bib


def test_the_log_gives_errors_with_their_file_and_line():
    log = ("(./main.tex (./sections/intro.tex\n! Undefined control sequence.\n"
           "l.7 \\foo\n  \n)\nLaTeX Warning: Citation `x' on page 1 undefined on input line 12.\n"
           "error: ./main.tex:9: Missing $ inserted\n"
           "! ==> Fatal error occurred, no output PDF file produced!\n"
           "Package natbib Warning: Citation `a-rather-long-key-name' on page 1 undefined on inp\n"
           "ut line 31.\n")
    out = writing.parse_log(log)
    assert out["errors"] == [
        {"file": "sections/intro.tex", "line": 7, "message": "Undefined control sequence."},
        {"file": "main.tex", "line": 9, "message": "Missing $ inserted"}]
    assert out["warnings"][0]["line"] == 12
    assert out["warnings"][1]["line"] == 31, "a line number wrapped onto the next line"


@pytest.mark.skipif(not HAS_TEX, reason="no LaTeX on this machine")
@pytest.mark.parametrize("prefer", ["tectonic", "latexmk", "pdflatex"])
def test_it_compiles_here_with_citations_and_finds_its_way_back(proj, monkeypatch, prefer):
    if not shutil.which(prefer):
        pytest.skip(f"no {prefer}")
    real = shutil.which
    skip = {"tectonic", "latexmk"} - {prefer}
    monkeypatch.setattr(writing.shutil, "which", lambda n: None if n in skip else real(n))
    c = TestClient(create_app(proj))
    c.post("/api/writing", json={"template": "article", "title": "Draft"})
    text = c.get("/api/writing/file", params={"path": "main.tex"}).json()["text"]
    cite_line = "Graph networks~\\cite{kipf2017semi} help."
    text = text.replace("Write here.", cite_line + "\n\nSecond paragraph.")
    c.put("/api/writing/file", json={"path": "main.tex", "text": text})
    out = c.post("/api/writing/compile").json()
    assert out["ok"] is True, out.get("errors") or out.get("log", "")[-800:]
    assert out["cited"] == ["kipf2017semi"] and out["missing"] == []
    pdf = c.get("/api/writing/pdf")
    assert pdf.content.startswith(b"%PDF") and pdf.headers["cache-control"] == "no-store"
    if shutil.which("synctex"):
        line = text.splitlines().index("Second paragraph.") + 1
        where = c.get("/api/writing/synctex/pdf", params={"path": "main.tex", "line": line}).json()
        assert where["page"] == 1
        back = c.get("/api/writing/synctex/source",
                     params={"page": 1, "x": where["x"] + 2, "y": where["y"] - 2}).json()
        assert back["file"] == "main.tex" and abs(back["line"] - line) <= 1
    # An error comes back with its line.
    c.put("/api/writing/file",
          json={"path": "main.tex", "text": text.replace("help.", "help \\oops.")})
    bad = c.post("/api/writing/compile").json()
    assert bad["ok"] is False
    assert bad["errors"][0]["line"] == text.splitlines().index(cite_line) + 1
    assert "Undefined control sequence" in bad["errors"][0]["message"]


def test_files_and_folders_are_made_renamed_and_trashed_like_in_overleaf(proj):
    c = TestClient(create_app(proj))
    c.post("/api/writing", json={"template": "article"})
    assert c.post("/api/writing/folder", params={"path": "sections"}).status_code == 200
    assert c.post("/api/writing/folder", params={"path": "sections"}).status_code == 422
    listed = c.get("/api/writing").json()
    assert listed["dirs"] == ["figures", "sections"], "empty folders are shown too"
    c.put("/api/writing/file", json={"path": "sections/intro.tex", "text": "Hi"})
    mv = c.post("/api/writing/rename", json={"src": "sections", "dst": "chapters"})
    assert mv.json() == {"path": "chapters"}
    assert c.get("/api/writing/file", params={"path": "chapters/intro.tex"}).json()["text"] == "Hi"
    for src, dst in (("refs.bib", "x.bib"), ("main.tex", "chapters/intro.tex"),
                     ("chapters", "chapters/inner"), ("main.tex", "main.png")):
        assert c.post("/api/writing/rename", json={"src": src, "dst": dst}).status_code == 422
    bad = c.post("/api/writing/rename", json={"src": "main.tex", "dst": "../x.tex"})
    assert bad.status_code == 400
    gone = c.delete("/api/writing/file", params={"path": "chapters"}).json()
    assert gone["kind"] == "writing" and gone["title"] == "paper/chapters"
    assert "chapters" not in c.get("/api/writing").json()["dirs"]
    c.post(f"/api/trash/{gone['entry']}/restore")
    assert c.get("/api/writing/file", params={"path": "chapters/intro.tex"}).json()["text"] == "Hi"


def test_starting_over_puts_the_whole_manuscript_in_the_trash(proj):
    c = TestClient(create_app(proj))
    c.post("/api/writing", json={"template": "ieee"})
    gone = c.delete("/api/writing").json()
    assert gone["title"] == "The manuscript “Untitled”"
    assert c.get("/api/writing").json()["exists"] is False
    assert c.post("/api/writing", json={"template": "article"}).status_code == 200
    restore = c.post(f"/api/trash/{gone['entry']}/restore")
    assert restore.status_code == 409, "never over the new one"
    c.delete("/api/writing")
    assert c.post(f"/api/trash/{gone['entry']}/restore").status_code == 200
    assert "IEEEtran" in c.get("/api/writing/file", params={"path": "main.tex"}).json()["text"]


def test_a_missing_document_class_says_what_to_install(monkeypatch):
    log = ("(./main.tex\n! LaTeX Error: File `IEEEtran.cls' not found.\n\nl.1 \\documentclass\n"
           "! Emergency stop.\n<read *> \n")
    out = writing.parse_log(log)
    assert [e["message"] for e in out["errors"]] == ["LaTeX Error: File `IEEEtran.cls' not found."]
    assert out["errors"][0]["missing_class"] == "IEEEtran"
    assert "ieeetran" in out["errors"][0]["hint"] and "NixOS" in out["errors"][0]["hint"]
    monkeypatch.setattr(writing.shutil, "which", lambda n: None)
    assert writing.class_available("IEEEtran", "latexmk") is True, "can't tell: let it try"
    assert writing.class_available("IEEEtran", "tectonic") is True


def test_a_clean_build_throws_the_build_files_away_first(proj, monkeypatch):
    writing.create(proj, "article", "T")
    build = writing.folder(writing.manuscript(proj)) / writing.BUILD_DIR
    build.mkdir()
    (build / "main.aux").write_text("\\relax broken")
    seen = []
    monkeypatch.setattr(writing, "compile_pdf",
                        lambda p, lookup: seen.append(build.exists()) or {"ok": True})
    c = TestClient(create_app(proj))
    assert c.post("/api/writing/compile", params={"clean": "true"}).json() == {"ok": True}
    assert seen == [False], "gone before the compile"


def test_a_project_has_as_many_manuscripts_as_you_start(proj):
    c = TestClient(create_app(proj))
    assert c.get("/api/writing").json()["manuscripts"] == []
    a = c.post("/api/writing", json={"template": "article", "title": "Small models"}).json()
    b = c.post("/api/writing", json={"template": "ieee", "title": "Small models"}).json()
    assert (a["id"], b["id"]) == ("small-models", "small-models-2")
    for mid, text in (("small-models", "A"), ("small-models-2", "B")):
        c.put("/api/writing/file", params={"m": mid}, json={"path": "main.tex", "text": text})
    read = lambda mid: c.get("/api/writing/file", params={"m": mid, "path": "main.tex"})  # noqa: E731
    assert read("small-models").json()["text"] == "A"
    listed = c.get("/api/writing", params={"m": "small-models-2"}).json()
    assert listed["id"] == "small-models-2"
    assert sorted(x["id"] for x in listed["manuscripts"]) == ["small-models", "small-models-2"]
    assert c.get("/api/writing", params={"m": "nope"}).json()["exists"] is False
    assert c.get("/api/writing/file", params={"m": "../x", "path": "main.tex"}).status_code == 404
    gone = c.delete("/api/writing", params={"m": "small-models"}).json()
    assert gone["manuscript"] == "small-models"
    assert [x["id"] for x in c.get("/api/writing").json()["manuscripts"]] == ["small-models-2"]
    assert c.post(f"/api/trash/{gone['entry']}/restore").status_code == 200
    assert read("small-models").json()["text"] == "A"


def test_a_manuscript_from_before_moves_into_a_folder_named_for_its_title(proj):
    old = writing.root(proj)
    (old / "figures").mkdir(parents=True)
    (old / "main.tex").write_text("\\documentclass{article}\\title{Structured \\emph{LLM}}\n")
    (old / "figures" / "a.png").write_bytes(b"x")
    found = writing.manuscripts(proj)
    assert [m["id"] for m in found] == ["structured-llm"]
    assert (old / "structured-llm" / "figures" / "a.png").is_file()
    assert not (old / "main.tex").exists()


def test_latexmk_without_citations_or_changes_still_counts_as_compiled(proj, monkeypatch):
    """latexmk (run by its full path) exits 12 when bibtex finds no \\cite, and
    writes nothing when nothing changed: neither is a failed compile. Both read
    "Didn't compile" over a good PDF on NixOS."""
    import os
    import subprocess as sp

    monkeypatch.setattr(writing, "engine", lambda: {"name": "latexmk", "path": "/nix/bin/latexmk",
                                                   "synctex": False})
    writing.create(proj, "article", "No refs yet")
    out = writing.folder(writing.manuscript(proj)) / writing.BUILD_DIR
    calls = []

    def fake_run(args, cwd=None, **kw):
        calls.append(args[0])
        out.mkdir(exist_ok=True)
        if len(calls) == 1:
            (out / "main.pdf").write_bytes(b"%PDF")
            (out / "main.log").write_text("Output written on .build/main.pdf (1 page).\n")
            return sp.CompletedProcess(args, 12, b"", b"Latexmk: Errors, so I did not complete")
        os.utime(out / "main.pdf", (1, 1))  # an old PDF, left as it was
        done = b"Latexmk: All targets (.build/main.pdf) are up-to-date"
        return sp.CompletedProcess(args, 0, done, b"")

    monkeypatch.setattr(writing.subprocess, "run", fake_run)
    ms = writing.manuscript(proj)
    assert writing.compile_pdf(ms, lambda k: None)["ok"] is True, "bibtex's complaint isn't ours"
    assert writing.compile_pdf(ms, lambda k: None)["ok"] is True, "unchanged: the PDF stands"


def test_a_manuscript_is_renamed_by_its_title_and_duplicated_beside_it(proj):
    c = TestClient(create_app(proj))
    mid = c.post("/api/writing", json={"template": "article", "title": "Draft"}).json()["id"]
    named = c.post("/api/writing/title", params={"m": mid}, json={"title": "Small {models}"})
    assert named.json() == {"title": "Small models", "id": "small-models"}, "the folder follows"
    assert not (writing.root(proj) / mid).exists()
    mid = "small-models"
    again = c.post("/api/writing/title", params={"m": mid}, json={"title": "Small models"}).json()
    assert again["id"] == "small-models", "already matching: stays"
    main = c.get("/api/writing/file", params={"m": mid, "path": "main.tex"}).json()["text"]
    assert "\\title{Small models}" in main
    assert c.get("/api/writing", params={"m": mid}).json()["title"] == "Small models"
    assert c.post("/api/writing/title", params={"m": mid}, json={"title": " "}).status_code == 422
    (writing.folder(writing.Manuscript(proj, mid)) / ".build").mkdir()
    copy = c.post("/api/writing/duplicate", params={"m": mid}).json()["id"]
    assert copy == "small-models-copy"
    assert not (writing.folder(writing.Manuscript(proj, copy)) / ".build").exists()
    assert c.get("/api/writing", params={"m": copy}).json()["title"] == "Small models (copy)"
    # no \\title at all: one goes in before \\begin{document}
    ms = writing.Manuscript(proj, copy)
    bare = "\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n"
    writing.write(ms, "main.tex", bare)
    writing.set_title(ms, "Fresh")
    assert "\\title{Fresh}\n\\begin{document}" in writing.read(ms, "main.tex")


def _zip(files: dict[str, bytes | str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


def test_an_overleaf_zip_becomes_a_manuscript_that_can_cite_the_library(proj):
    c = TestClient(create_app(proj))
    data = _zip({
        "main.tex": "\\documentclass{article}\\title{Structured {LLM}}\\begin{document}"
                    "\\cite{smith2020}\\bibliography{references}\\end{document}\n",
        "references.bib": "@article{smith2020, title={S}}\n",
        "figures/Figure 1.png": b"\x89PNG",
        "main.aux": "junk", "main.log": "junk", "__MACOSX/._main.tex": "junk", ".DS_Store": "junk",
    })
    out = c.post("/api/writing/import", params={"filename": "Structured.zip"}, content=data).json()
    assert out["id"] == "structured-llm", "named for its \\title"
    paths = {f["path"] for f in out["files"]}
    assert paths == {"main.tex", "references.bib", "refs.bib", "figures/Figure 1.png"}
    assert out["skipped"] == 4
    main = c.get("/api/writing/file", params={"m": out["id"], "path": "main.tex"}).json()["text"]
    assert "\\bibliography{references,refs}" in main, "the library's refs.bib beside its own"
    assert any("refs added" in n for n in out["notes"])
    # its own .bib answers its own keys: not "missing", not copied into refs.bib
    ms = writing.Manuscript(proj, out["id"])
    assert writing.sync_bib(ms, lambda k: None)["missing"] == []
    assert c.get("/api/writing", params={"m": out["id"]}).json()["own_keys"] == ["smith2020"]
    pic = c.get("/api/writing", params={"m": out["id"]}).json()
    assert {"path": "figures/Figure 1.png"}.items() <= next(
        f for f in pic["files"] if f["path"].endswith(".png")).items(), "spaces in names are fine"


def test_a_zip_with_one_folder_around_it_and_another_main_file(proj):
    data = _zip({
        "paper-src/paper.tex": "\\documentclass{article}\\begin{document}Hi\\end{document}\n",
        "paper-src/sections/intro.tex": "Intro",
        "paper-src/refs.bib": "@book{own, title={Mine}}\n",
    })
    out = writing.import_zip(proj, data, "", "paper-src.zip")
    assert out["id"] == "paper-src"
    assert {f["path"] for f in out["files"]} == {"main.tex", "sections/intro.tex", "refs.bib"}
    assert any("paper.tex is the main file" in n for n in out["notes"])
    ms = writing.Manuscript(proj, out["id"])
    assert not writing.bib_is_ours(ms), "its own refs.bib"
    writing.sync_bib(ms, lambda k: "@misc{x}")
    assert "Mine" in writing.read(ms, "refs.bib"), "never written over"
    writing.write(ms, "refs.bib", "@book{own, title={Edited}}\n")  # and the author may edit it
    assert next(f for f in out["files"] if f["path"] == "refs.bib")["generated"] is False


@pytest.mark.parametrize("files, says", [
    ({"../evil.tex": "\\documentclass{article}"}, "can't be used"),
    ({"notes.txt": "hi"}, "no .tex"),
    ({"a.tex": "no class here"}, "\\documentclass"),
    ({"sub/main2.tex": "\\documentclass{article}", "other.txt": "x"}, "in a folder"),
])
def test_a_zip_that_cant_be_a_manuscript_says_why_and_leaves_nothing(proj, files, says):
    c = TestClient(create_app(proj))
    r = c.post("/api/writing/import", content=_zip(files))
    assert r.status_code == 422 and says in r.json()["detail"]
    assert c.get("/api/writing").json()["manuscripts"] == []
    assert c.post("/api/writing/import", content=b"not a zip").status_code == 422


def test_the_labels_of_the_last_compile_are_read_from_the_aux(tmp_path):
    (tmp_path / "main.aux").write_text(
        "\\newlabel{sec:intro}{{1}{1}}\n\\newlabel{fig:plot}{{1}{2}}\n"
        "\\newlabel{fig:plot@cref}{{[figure][1][]1}{2}}\n")
    (tmp_path / "ch").mkdir()
    (tmp_path / "ch" / "a.aux").write_text("\\newlabel{eq:loss}{{3}{4}}\n")
    assert writing.labels_from_aux(tmp_path) == ["eq:loss", "sec:intro", "fig:plot"]
