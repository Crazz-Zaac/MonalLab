"""Section outline extraction (#65).

The heading heuristic is the risky half, so it is tested as pure data —
(page, font_size, line) runs — rather than through a PDF.
"""
from __future__ import annotations

import pytest

from monallab.core.project import Project
from monallab.ingest import outline
from monallab.schemas import Paper, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402

# A plausible paper: 10pt body text with 14pt headings.
BODY, HEAD = 10.0, 14.0
RUNS = [
    (1, 18.0, "Hyperbolic Graph Neural Networks"),
    (1, HEAD, "Abstract"),
    (1, BODY, "We present a method for learning on graphs in hyperbolic space."),
    (1, HEAD, "1 Introduction"),
    (1, BODY, "Graph neural networks have become the dominant approach, and"),
    (2, HEAD, "2 Related Work"),
    (2, BODY, "Prior work falls into three broad categories."),
    (5, HEAD, "4 Experiments"),
    (5, BODY, "We evaluate on four datasets."),
    (9, HEAD, "References"),
]


def test_headings_are_picked_out_by_font_size():
    got = outline.headings_from_runs(RUNS)

    assert [s["title"] for s in got] == [
        "Hyperbolic Graph Neural Networks", "Abstract", "1 Introduction",
        "2 Related Work", "4 Experiments", "References",
    ]
    assert [s["page"] for s in got] == [1, 1, 1, 2, 5, 9]
    # Body lines are never headings, however title-like they look.
    assert all("dominant approach" not in s["title"] for s in got)


def test_the_paper_title_can_be_excluded():
    got = outline.headings_from_runs(RUNS, exclude="Hyperbolic Graph Neural Networks")

    assert [s["title"] for s in got][0] == "Abstract", (
        "the title is the largest text on page 1, but it is not a section"
    )


def test_body_size_is_weighted_by_characters_not_lines():
    """On a sparse page the headings can outnumber the body lines.

    Counting lines would make 14pt look like the body size and find nothing;
    counting characters keeps the long prose line decisive.
    """
    sparse = [
        (1, HEAD, "1 Introduction"),
        (1, HEAD, "2 Related Work"),
        (1, HEAD, "3 Method"),
        (1, BODY, "A single but much longer line of ordinary body prose that "
                  "carries far more characters than the headings above it do."),
    ]
    assert [s["title"] for s in outline.headings_from_runs(sparse)] == [
        "1 Introduction", "2 Related Work", "3 Method"]


def test_nesting_level_comes_from_the_section_number():
    got = {s["title"]: s["level"] for s in outline.headings_from_runs([
        (1, BODY, "body text that sets the body size for this document here"),
        (1, HEAD, "3 Method"),
        (1, HEAD, "3.1 Problem Setup"),
        (1, HEAD, "3.1.2 Notation"),
        (1, HEAD, "Appendix"),
    ])}

    assert got["3 Method"] == 1
    assert got["3.1 Problem Setup"] == 2
    assert got["3.1.2 Notation"] == 3
    assert got["Appendix"] == 1


def test_prose_and_furniture_are_rejected():
    reject = outline.headings_from_runs([
        (1, BODY, "ordinary body prose line, long enough to set the body size ok"),
        (1, HEAD, "and so we conclude that the method works well in practice."),
        (1, HEAD, "x"),
        (1, HEAD, "the quick brown"),
    ])
    titles = [s["title"] for s in reject]

    assert not any(t.endswith(".") for t in titles), "a full stop means prose"
    assert "x" not in titles, "too short to be a heading"


def test_duplicate_headings_on_a_page_appear_once():
    got = outline.headings_from_runs([
        (1, BODY, "body prose long enough to be the dominant size on the page"),
        (1, HEAD, "1 Introduction"),
        (1, HEAD, "1 Introduction"),
    ])
    assert len(got) == 1


def test_no_runs_is_not_an_error():
    assert outline.headings_from_runs([]) == []
    assert outline.headings_from_runs([(1, 0.0, "   ")]) == []


# --- API ---------------------------------------------------------------------


def _project(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    save_sidecar(Paper(paper_id="demo2020", title="Demo"), proj.open_access / "demo2020.json")
    return proj


def test_outline_endpoint_is_empty_without_a_pdf(tmp_path):
    client = TestClient(create_app(_project(tmp_path)))

    r = client.get("/api/papers/demo2020/outline")
    assert r.status_code == 200
    assert r.json() == {"source": "none", "sections": []}
    assert client.get("/api/papers/nope/outline").status_code == 404


def test_unreadable_pdf_degrades_to_no_outline(tmp_path):
    proj = _project(tmp_path)
    (proj.open_access / "demo2020.pdf").write_bytes(b"not a pdf at all")
    client = TestClient(create_app(proj))

    r = client.get("/api/papers/demo2020/outline")
    assert r.status_code == 200, "a broken PDF must not break the reader"
    assert r.json()["sections"] == []
