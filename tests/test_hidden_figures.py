"""Removing a wrongly detected figure or table from a paper's list (#182).

The list of removed figures lives in the paper's sidecar as "page|label"
keys, set whole through PATCH /api/papers/{id}; the PDF is never touched.
"""
from __future__ import annotations

import json

import pytest

from monallab.core.project import Project
from monallab.schemas import Paper, load_sidecar, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402


def _client(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    sc = proj.open_access / "demo2020.json"
    save_sidecar(Paper(paper_id="demo2020", title="Demo", status="read"), sc)
    return TestClient(create_app(proj)), sc


def test_hidden_figures_default_empty_and_round_trip():
    assert Paper(paper_id="x").hidden_figures == []
    p = Paper(paper_id="x", hidden_figures=["3|Figure 2"])
    assert Paper.from_dict(p.to_dict()).hidden_figures == ["3|Figure 2"]
    # A sidecar written before the field existed, or with junk in it, still loads.
    assert Paper.from_dict({"paper_id": "x"}).hidden_figures == []
    junk = {"paper_id": "x", "hidden_figures": ["1|Table 1", 7]}
    assert Paper.from_dict(junk).hidden_figures == ["1|Table 1"]


def test_patch_sets_the_list_and_keeps_the_rest(tmp_path):
    client, sc = _client(tmp_path)
    keys = ["3|Figure 2", "5|Table 1", "3|Figure 2"]
    r = client.patch("/api/papers/demo2020", json={"hidden_figures": keys})
    assert r.status_code == 200
    assert load_sidecar(sc).hidden_figures == ["3|Figure 2", "5|Table 1"], "once each, in order"
    assert load_sidecar(sc).status == "read", "other fields untouched"
    got = client.get("/api/papers/demo2020").json()["hidden_figures"]
    assert got == ["3|Figure 2", "5|Table 1"]
    # A status-only edit leaves the list alone; an empty list restores all.
    client.patch("/api/papers/demo2020", json={"status": "skimmed"})
    assert load_sidecar(sc).hidden_figures == ["3|Figure 2", "5|Table 1"]
    client.patch("/api/papers/demo2020", json={"hidden_figures": []})
    assert load_sidecar(sc).hidden_figures == []
    assert "hidden_figures" not in json.loads(sc.read_text()), "none left: not written"


@pytest.mark.parametrize("bad", [["Figure 2"], ["x|Figure 2"], ["3|"], ["3|" + "y" * 200]])
def test_patch_refuses_malformed_keys(tmp_path, bad):
    client, sc = _client(tmp_path)
    assert client.patch("/api/papers/demo2020", json={"hidden_figures": bad}).status_code == 422
    assert load_sidecar(sc).hidden_figures == []


def test_a_sidecar_without_removed_figures_saves_as_before(tmp_path):
    """The field is written only when it has entries: a sidecar nobody removed a
    figure from doesn't gain a line on its next save."""
    sc = tmp_path / "old2019.json"
    save_sidecar(Paper(paper_id="old2019", title="Old"), sc)
    assert "hidden_figures" not in json.loads(sc.read_text())
    p = load_sidecar(sc)
    p.hidden_figures = ["2|Figure 1"]
    save_sidecar(p, sc)
    assert json.loads(sc.read_text())["hidden_figures"] == ["2|Figure 1"]
    p.hidden_figures = []
    save_sidecar(p, sc)
    assert "hidden_figures" not in json.loads(sc.read_text()), "none left: no line"


def test_a_hidden_figures_value_that_isnt_a_list_is_ignored():
    # A hand-edited sidecar with one key instead of a list mustn't become one
    # entry per character.
    assert Paper.from_dict({"paper_id": "x", "hidden_figures": "3|Figure 2"}).hidden_figures == []
    assert Paper.from_dict({"paper_id": "x", "hidden_figures": None}).hidden_figures == []
