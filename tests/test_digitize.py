"""Digitized figure data (#101): validated, saved on the paper by figure, and
reopened; the sidecar stays as it was for papers with none."""
from __future__ import annotations

import json

import pytest

from monallab.core import digitize
from monallab.core.project import Project
from monallab.schemas import Paper, load_sidecar, save_sidecar

ENTRY = {"figure": "2|Figure 3", "page": 2, "region": {"x": 0.1, "y": 0.2, "w": 0.6, "h": 0.3},
         "axes": {"x": [{"x": 0.1, "y": 0.9, "v": 0}, {"x": 0.9, "y": 0.9, "v": 10}],
                  "y": [{"x": 0.06, "y": 0.9, "v": 1}, {"x": 0.06, "y": 0.1, "v": None}],
                  "xlog": False, "ylog": True},
         "series": [{"name": "  Ours ", "color": "#D55E00", "points": [[0.5, 0.5], [0.3, 0.7]]}]}


def test_clean_keeps_a_valid_entry_and_tidies_it():
    e = digitize.clean(ENTRY)
    assert e["label"] == "Figure 3" and e["series"][0]["name"] == "Ours"
    assert e["series"][0]["color"] == "#d55e00"
    assert e["axes"]["y"][1]["v"] is None  # a tick placed, its value not typed yet
    assert e["updated_at"]


@pytest.mark.parametrize("change, message", [
    ({"figure": "Figure 3"}, "page|label"),
    ({"region": {"x": 0.1, "y": 0.2, "w": 0, "h": 0.3}}, "width and a height"),
    ({"series": [{"name": "a", "color": "red", "points": []}]}, "#rrggbb"),
    ({"series": [{"name": "a", "color": "#000000", "points": [[0.5, 3]]}]}, "fraction"),
    ({"series": [{"name": "a", "color": "#000000", "points": [[0.5]]}]}, "[x, y]"),
    ({"axes": {"y": [{"x": 0.1, "y": 0.9, "v": 0}], "ylog": True}}, "above zero"),
    ({"series": [{"name": str(i), "points": []} for i in range(21)]}, "at most 20"),
])
def test_clean_says_what_is_wrong(change, message):
    import re

    with pytest.raises(digitize.DigitizeError, match=re.escape(message)):
        digitize.clean({**ENTRY, **change})


def test_upsert_replaces_the_figures_entry():
    a = digitize.clean(ENTRY)
    b = digitize.clean({**ENTRY, "series": []})
    c = digitize.clean({**ENTRY, "figure": "1|Figure 1", "page": 1})
    out = digitize.upsert(digitize.upsert([a], c), b)
    assert [(e["figure"], len(e["series"])) for e in out] == [("1|Figure 1", 1), ("2|Figure 3", 0)]


def test_the_sidecar_keeps_it_and_is_unchanged_without(tmp_path):
    sc = tmp_path / "p.json"
    save_sidecar(Paper(paper_id="p", title="T"), sc)
    assert "digitized" not in json.loads(sc.read_text())
    p = load_sidecar(sc)
    p.digitized = [digitize.clean(ENTRY)]
    save_sidecar(p, sc)
    assert load_sidecar(sc).digitized[0]["series"][0]["points"] == [[0.5, 0.5], [0.3, 0.7]]


def test_the_api_saves_reopens_and_deletes(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    proj = Project(tmp_path)
    proj.init()
    save_sidecar(Paper(paper_id="liu2019", title="HGNN"), proj.open_access / "liu2019.json")
    client = TestClient(create_app(proj))
    r = client.put("/api/papers/liu2019/digitized", json=ENTRY)
    assert r.status_code == 200 and r.json()["label"] == "Figure 3"
    got = client.get("/api/papers/liu2019").json()["digitized"]
    assert [e["figure"] for e in got] == ["2|Figure 3"]
    bad = client.put("/api/papers/liu2019/digitized", json={**ENTRY, "page": 0})
    assert bad.status_code == 422 and "page" in bad.json()["detail"]
    fig = {"figure": "2|Figure 3"}
    assert client.delete("/api/papers/liu2019/digitized", params=fig).status_code == 200
    assert "digitized" not in client.get("/api/papers/liu2019").json()
    assert client.delete("/api/papers/liu2019/digitized", params=fig).status_code == 404
