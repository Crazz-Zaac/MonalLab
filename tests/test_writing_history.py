"""Writing (#253): version history, the TeX engine per manuscript, the word count."""

from __future__ import annotations

import shutil
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from monallab.core.project import Project
from monallab.storage import writing, writing_history
from monallab.web import create_app


@pytest.fixture
def proj(tmp_path):
    p = Project(tmp_path)
    p.init()
    return p


def _ms(proj, title="Paper"):
    writing.create(proj, "article", title)
    return writing.manuscript(proj)


def test_a_version_is_kept_when_the_text_changed_and_restores_what_was(proj):
    ms = _ms(proj)
    first = writing_history.snapshot(ms, "manual", label="Start", force=True)
    assert first["files"] == 1, "main.tex; the library's refs.bib is left out"
    assert writing_history.snapshot(ms, "compile") is None, "nothing changed"
    writing.write(ms, "main.tex", "everything replaced by a bad paste")
    writing.write(ms, "sections/intro.tex", "Intro")
    second = writing_history.snapshot(ms, "compile", force=True)
    versions = writing_history.listing(ms)
    assert [v["id"] for v in versions] == [second["id"], first["id"]]
    assert versions[0]["changed"] == ["main.tex", "sections/intro.tex"]
    assert versions[0]["added"] == ["sections/intro.tex"]
    assert versions[1]["label"] == "Start"
    assert "\\begin{document}" in writing_history.file_at(ms, first["id"], "main.tex")
    assert writing_history.file_at(ms, first["id"], "sections/intro.tex") is None
    writing.write(ms, "main.tex", "worse still")
    out = writing_history.restore(ms, first["id"], "main.tex")
    assert out["restored"] == ["main.tex"]
    assert "\\begin{document}" in writing.read(ms, "main.tex")
    assert writing_history.listing(ms)[0]["reason"] == "before restore", "the restore can be undone"
    before = writing_history.listing(ms)[0]["id"]
    assert writing_history.file_at(ms, before, "main.tex") == "worse still"
    assert writing.read(ms, "sections/intro.tex") == "Intro", "a restore deletes nothing"


def test_automatic_versions_wait_a_few_minutes_and_old_ones_thin_out(proj, monkeypatch):
    ms = _ms(proj)
    assert writing_history.snapshot(ms, "compile")
    writing.write(ms, "main.tex", "a")
    assert writing_history.snapshot(ms, "compile") is None, "too soon after the last"
    assert writing_history.snapshot(ms, "before restore", force=True)
    # three versions on one old day: only that day's last stays; a named one always
    d = writing_history._dir(ms)
    old = datetime.now(timezone.utc) - timedelta(days=10)
    for i, label in enumerate(["", "", "Sent to Christel", ""]):
        at = old + timedelta(minutes=i)
        sid = at.strftime("%Y%m%dT%H%M%S%fZ")
        import gzip
        import json
        with gzip.open(d / f"{sid}.json.gz", "wt", encoding="utf-8") as f:
            json.dump({"at": at.isoformat(), "label": label, "reason": "compile",
                       "digest": str(i), "files": {"main.tex": str(i)}}, f)
    writing.write(ms, "main.tex", "b")
    writing_history.snapshot(ms, "manual", force=True)
    day = old.date().isoformat()
    olds = [v for v in writing_history.listing(ms) if v["at"].startswith(day)]
    assert [v["label"] for v in olds] == ["", "Sent to Christel"], "the last of the day, and named"


def test_history_through_the_api_and_kept_out_of_exports(proj):
    c = TestClient(create_app(proj))
    mid = c.post("/api/writing", json={"template": "article", "title": "Paper"}).json()["id"]
    q = {"m": mid}
    saved = c.post("/api/writing/history", params=q, json={"label": "First draft"}).json()
    assert saved["saved"] is True and saved["version"]["label"] == "First draft"
    c.put("/api/writing/file", params=q, json={"path": "notes.tex", "text": "x"})
    c.delete("/api/writing/file", params={**q, "path": "notes.tex"})
    versions = c.get("/api/writing/history", params=q).json()["versions"]
    assert versions[0]["reason"] == "before deleting notes.tex"
    v = versions[-1]["id"]
    assert c.get("/api/writing/history/file", params={**q, "v": v, "path": "main.tex"}).json()[
        "text"]
    assert c.post("/api/writing/history/restore", params={**q, "v": "nope"}).status_code == 404
    back = c.post("/api/writing/history/restore", params={**q, "v": v}).json()
    assert back["restored"] == ["main.tex"]
    import io
    import zipfile
    names = zipfile.ZipFile(io.BytesIO(c.get("/api/writing/export", params=q).content)).namelist()
    assert not any(".history" in n for n in names)
    copy = c.post("/api/writing/duplicate", params=q).json()["id"]
    assert not (writing.folder(writing.Manuscript(proj, copy)) / ".history").exists()
    assert c.get("/api/writing", params=q).json()["files"] == [
        f for f in c.get("/api/writing", params=q).json()["files"] if not f["path"].startswith(".")]


def test_the_tex_engine_is_chosen_per_manuscript(proj, monkeypatch):
    ms = _ms(proj)
    assert writing.settings(ms) == {"tex": "auto"}
    have = {"latexmk", "xelatex", "pdflatex"}
    monkeypatch.setattr(writing.shutil, "which", lambda n: f"/usr/bin/{n}" if n in have else None)
    assert writing.set_settings(ms, "xelatex") == {"tex": "xelatex"}
    with pytest.raises(writing.WritingError, match="LuaLaTeX isn't installed"):
        writing.set_settings(ms, "lualatex")
    with pytest.raises(writing.WritingError):
        writing.set_settings(ms, "word")
    assert writing.tex_available() == {"pdflatex": True, "xelatex": True, "lualatex": False}
    runs = []

    def fake_run(args, cwd=None, **kw):
        import subprocess as sp
        runs.append(args)
        (writing.folder(ms) / writing.BUILD_DIR / "main.pdf").write_bytes(b"%PDF")
        return sp.CompletedProcess(args, 0, b"", b"")

    monkeypatch.setattr(writing.subprocess, "run", fake_run)
    out = writing.compile_pdf(ms, lambda k: None)
    assert runs[0][:2] == ["/usr/bin/latexmk", "-xelatex"]
    assert out["engine"] == "latexmk (XeLaTeX)"
    c = TestClient(create_app(proj))
    got = c.post("/api/writing/settings", params={"m": ms.writing_id}, json={"tex": "auto"})
    assert got.json() == {"tex": "auto"}


def test_an_import_that_needs_xelatex_gets_it(proj):
    import io
    import zipfile
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("main.tex", "\\documentclass{article}\\usepackage{fontspec}"
                               "\\setmainfont{Libertinus}\\begin{document}Hi\\end{document}")
    out = writing.import_zip(proj, buf.getvalue(), "Fonts")
    assert out["tex"] == "xelatex"
    assert any("XeLaTeX" in n for n in out["notes"])


def test_the_word_count_reads_like_a_person_counts(proj):
    ms = _ms(proj)
    writing.write(ms, "main.tex", r"""\documentclass{article}
\begin{document}
\begin{abstract}
We count words here.
\end{abstract}
Before any section, two words.
\section{Intro}
This is \textbf{bold} text with $x^2 + y$ maths and a citation~\cite{kipf2017semi}. % not this
See Figure~\ref{fig:a}.
\begin{figure}\centering\includegraphics{a.png}\caption{A short caption.}\label{fig:a}\end{figure}
\begin{equation} E = mc^2 \end{equation}
\input{sections/method}
\bibliography{refs}
\end{document}
""")
    writing.write(ms, "sections/method.tex", "\\section{Method}\nThree words here.\n")
    out = writing.word_count(ms)
    assert out["abstract"] == 4
    assert out["captions"] == 3
    assert [(s["title"], s["words"]) for s in out["sections"]] == [
        ("Before the first section", 5), ("Intro", 11), ("Method", 3)]
    assert out["total"] == out["body"] + 4 + 3 == 26


@pytest.mark.skipif(not shutil.which("latexmk"), reason="no latexmk here")
def test_a_real_compile_counts_and_snapshots(proj):
    c = TestClient(create_app(proj))
    mid = c.post("/api/writing", json={"template": "article", "title": "Paper"}).json()["id"]
    out = c.post("/api/writing/compile", params={"m": mid}).json()
    assert out["count"]["total"] > 0
    versions = c.get("/api/writing/history", params={"m": mid}).json()["versions"]
    assert versions[0]["reason"] == "compile"
