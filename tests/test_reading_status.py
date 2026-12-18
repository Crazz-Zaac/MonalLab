"""Reading status per paper (#62)."""
from __future__ import annotations

import json

import pytest

from monallab import config
from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402


def _project(tmp_path, **paper_kw):
    proj = Project(tmp_path)
    proj.init()
    paper = Paper(paper_id="demo2020", title="Demo", **paper_kw)
    save_sidecar(paper, proj.open_access / "demo2020.json")
    return proj


def test_status_defaults_to_unset_and_round_trips():
    assert Paper(paper_id="x").status == ""
    assert Paper.from_dict(Paper(paper_id="x", status="read").to_dict()).status == "read"


def test_sidecar_written_before_status_existed_still_loads(tmp_path):
    """The field is additive and defaulted, so no migration step is needed."""
    proj = Project(tmp_path)
    proj.init()
    legacy = {
        "paper_id": "old2019",
        "title": "Legacy",
        "highlights": [{"id": "h_0001", "text": "a passage"}],
    }
    path = proj.open_access / "old2019.json"
    path.write_text(json.dumps(legacy), encoding="utf-8")

    paper = load_sidecar(path)
    assert paper.status == ""
    assert [h.text for h in paper.highlights] == ["a passage"]

    # And it is settable without touching anything else.
    client = TestClient(create_app(proj))
    r = client.patch("/api/papers/old2019", json={"status": "to-read"})
    assert r.status_code == 200
    reloaded = load_sidecar(path)
    assert reloaded.status == "to-read"
    assert [h.text for h in reloaded.highlights] == ["a passage"]


def test_patch_sets_and_clears_status(tmp_path):
    proj = _project(tmp_path)
    client = TestClient(create_app(proj))

    assert client.patch("/api/papers/demo2020", json={"status": "SKIMMED"}).json()["status"] == (
        "skimmed"), "status is normalised, so casing can't split a filter"
    assert load_sidecar(proj.open_access / "demo2020.json").status == "skimmed"

    # "" clears it back to unset.
    assert client.patch("/api/papers/demo2020", json={"status": ""}).json()["status"] == ""
    assert load_sidecar(proj.open_access / "demo2020.json").status == ""


def test_patch_rejects_an_unknown_status(tmp_path):
    client = TestClient(create_app(_project(tmp_path)))

    r = client.patch("/api/papers/demo2020", json={"status": "finished"})
    assert r.status_code == 400
    assert "finished" in r.json()["detail"]
    assert client.patch("/api/papers/nope", json={"status": "read"}).status_code == 404


def test_patch_leaves_highlights_and_metadata_alone(tmp_path):
    proj = _project(tmp_path, year=2020, doi="10.1/x")
    sidecar = proj.open_access / "demo2020.json"
    paper = load_sidecar(sidecar)
    paper.highlights = [Highlight(id="h_0001", text="keep me", tags=["claim"])]
    save_sidecar(paper, sidecar)

    TestClient(create_app(proj)).patch("/api/papers/demo2020", json={"status": "cited"})

    after = load_sidecar(sidecar)
    assert after.status == "cited"
    assert [h.text for h in after.highlights] == ["keep me"]
    assert after.year == 2020 and after.doi == "10.1/x" and after.title == "Demo"


def test_status_appears_in_the_paper_list(tmp_path):
    proj = _project(tmp_path, status="read")
    client = TestClient(create_app(proj))

    (row,) = client.get("/api/papers").json()
    assert row["status"] == "read", "the list needs it to filter and sort by status"


def test_every_configured_status_is_accepted(tmp_path):
    client = TestClient(create_app(_project(tmp_path)))

    for status in config.READING_STATUSES:
        assert client.patch("/api/papers/demo2020", json={"status": status}).json()["status"] == (
            status)
