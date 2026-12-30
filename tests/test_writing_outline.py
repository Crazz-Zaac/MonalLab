"""Writing: the outline, \\ref-s without a \\label, and find across files."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from monallab.core.project import Project
from monallab.storage import writing
from monallab.web import create_app

MAIN = r"""\documentclass{article}
\begin{document}
\section{Introduction}\label{sec:intro}
See Section~\ref{sec:method} and Figure~\ref{fig:missing}.
% \section{Commented out}
\input{sections/method}
\section*{Acknowledgements}
\cref{sec:intro,tab:nope}
\end{document}
"""
METHOD = r"""\section{Method: the \emph{small} model}\label{sec:method}
\subsection{Data}
Small models answer.
"""


@pytest.fixture
def ms(tmp_path):
    p = Project(tmp_path)
    p.init()
    writing.create(p, "article", "T")
    m = writing.manuscript(p)
    writing.write(m, "main.tex", MAIN)
    writing.write(m, "sections/method.tex", METHOD)
    return m


def test_the_outline_follows_the_reading_order_across_files(ms):
    got = [(h["level"], h["title"], h["file"], h["line"]) for h in writing.outline(ms)]
    assert got == [
        (2, "Introduction", "main.tex", 3),
        (2, "Method: the small model", "sections/method.tex", 1),
        (3, "Data", "sections/method.tex", 2),
        (2, "Acknowledgements", "main.tex", 7),
    ]


def test_refs_without_a_label_are_found_where_they_are(ms):
    r = writing.references(ms)
    assert r["labels"] == ["sec:intro", "sec:method"]
    assert r["missing"] == [{"key": "fig:missing", "file": "main.tex", "line": 4},
                            {"key": "tab:nope", "file": "main.tex", "line": 8}]


def test_find_in_every_file(ms, tmp_path):
    out = writing.search(ms, "small")
    assert [(m["file"], m["line"], m["col"]) for m in out["matches"]] == [
        ("sections/method.tex", 1, 27), ("sections/method.tex", 3, 0)]
    assert writing.search(ms, "small", case=True)["matches"][0]["line"] == 1
    assert len(writing.search(ms, r"\\(sub)?section", regex=True)["matches"]) == 5
    with pytest.raises(writing.WritingError):
        writing.search(ms, "(", regex=True)
    c = TestClient(create_app(Project(tmp_path)))
    got = c.get("/api/writing/search", params={"m": ms.writing_id, "q": "Small"}).json()
    assert len(got["matches"]) == 2
    assert c.get("/api/writing/search", params={"m": ms.writing_id, "q": "(", "regex": "true"}
                 ).status_code == 422
    o = c.get("/api/writing/outline", params={"m": ms.writing_id}).json()
    assert o["outline"][0]["title"] == "Introduction" and len(o["missing"]) == 2


def test_the_home_page_has_a_card_per_manuscript(tmp_path, monkeypatch):
    p = Project(tmp_path)
    p.init()
    c = TestClient(create_app(p))
    assert c.get("/api/writing/overview").json()["manuscripts"] == []
    a = c.post("/api/writing", json={"template": "ieee", "title": "Small models"}).json()["id"]
    c.put("/api/writing/file", params={"m": a},
          json={"path": "main.tex",
                "text": "\\documentclass[conference]{IEEEtran}\\title{Small models}"
                        "\\begin{document}One two three \\cite{x}.\\end{document}\n"})
    from monallab.storage import writing_history
    writing_history.snapshot(writing.Manuscript(p, a), "manual", label="Sent", force=True)
    card = c.get("/api/writing/overview").json()["manuscripts"][0]
    assert {k: card[k] for k in ("id", "title", "class", "tex", "pages", "status", "cites",
                                 "files", "versions", "named", "stale")} == {
        "id": "small-models", "title": "Small models", "class": "IEEEtran", "tex": "auto",
        "pages": 0, "status": None, "cites": 1, "files": 2, "versions": 1, "named": "Sent",
        "stale": False}
    assert card["words"] == 3, "counted when there's no compile yet"
    # after a compile: its outcome and pages
    build = writing.folder(writing.Manuscript(p, a)) / writing.BUILD_DIR
    build.mkdir(exist_ok=True)
    import json
    (build / writing.STATUS).write_text(json.dumps({"ok": False, "errors": 2, "warnings": 0,
                                                   "missing": 1, "at": 1, "words": 3}))
    card = c.get("/api/writing/overview").json()["manuscripts"][0]
    assert card["status"]["errors"] == 2
