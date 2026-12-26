"""A text highlight saved without a position (imported, or added from the
CLI) gets one: the reader finds its text on the page and PATCHes its rects."""
from __future__ import annotations

import pytest

from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402

RECT = {"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.02}


@pytest.fixture
def setup(tmp_path):
    p = Project(tmp_path)
    p.init()
    sc = p.open_access / "liu2019.json"
    save_sidecar(Paper(paper_id="liu2019", title="HGNN", highlights=[
        Highlight(id="h_0001", text="Motivated by these results", page=1, note="Why?"),
        Highlight(id="i_0001", text="", page=1, kind="ink", rects=[RECT], strokes=[
            {"tool": "pen", "color": "#c0392b", "width": 0.003,
             "points": [[0.1, 0.2], [0.3, 0.2]]}]),
    ]), sc)
    return TestClient(create_app(p)), sc


def test_rects_are_saved_and_nothing_else_changes(setup):
    client, sc = setup
    r = client.patch("/api/papers/liu2019/highlights/h_0001", json={"rects": [RECT, RECT]})
    assert r.status_code == 200 and r.json()["rects"] == [RECT, RECT]
    h = load_sidecar(sc).highlights[0]
    assert h.rects == [RECT, RECT] and h.note == "Why?" and h.text == "Motivated by these results"


def test_rects_must_be_fractions_of_the_page(setup):
    client, _ = setup
    bad = {**RECT, "x": 1.4}
    r = client.patch("/api/papers/liu2019/highlights/h_0001", json={"rects": [bad]})
    assert r.status_code == 422


def test_an_ink_marks_box_comes_from_its_strokes(setup):
    client, _ = setup
    r = client.patch("/api/papers/liu2019/highlights/i_0001", json={"rects": [RECT]})
    assert r.status_code == 400
