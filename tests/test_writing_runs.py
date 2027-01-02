"""Writing (#242): pictures from an experiment run, into a manuscript folder."""

from __future__ import annotations

import os

import pytest
from fastapi.testclient import TestClient

from monallab.core.project import Project
from monallab.storage import experiments, writing, writing_runs
from monallab.web import create_app


@pytest.fixture
def setup(tmp_path):
    p = Project(tmp_path / "lib")
    p.init()
    out = tmp_path / "run-outputs"
    (out / "plots").mkdir(parents=True)
    (out / ".trash").mkdir()
    (out / "plots" / "Loss Curve.png").write_bytes(b"\x89PNG one")
    (out / "plots" / "confusion.pdf").write_bytes(b"%PDF one")
    (out / "arch.svg").write_text("<svg/>")
    (out / "log.txt").write_text("not a picture")
    (out / ".trash" / "old.png").write_bytes(b"x")
    exp = experiments.create(p, "experiment", {"title": "GCN baseline", "outputs": str(out)})
    experiments.create(p, "experiment", {"title": "No folder"})
    writing.create(p, "article", "Paper")
    return p, writing.manuscript(p), exp["id"], out


def test_the_runs_and_their_pictures(setup):
    p, ms, eid, out = setup
    assert [r["title"] for r in writing_runs.runs(p)] == ["GCN baseline"], "only with a folder"
    got = writing_runs.figures(p, eid)
    assert [f["path"] for f in got["files"]] == [
        "arch.svg", "plots/Loss Curve.png", "plots/confusion.pdf"]
    with pytest.raises(KeyError):
        writing_runs.figure_file(p, eid, "log.txt")
    with pytest.raises(KeyError):
        writing_runs.figure_file(p, eid, "../lib/project.json")
    with pytest.raises(KeyError):
        writing_runs.figure_file(p, eid, ".trash/old.png")


def test_importing_copies_with_latex_names_and_remembers_the_source(setup):
    p, ms, eid, out = setup
    r = writing_runs.import_figures(
        p, ms, eid, ["plots/Loss Curve.png", "plots/confusion.pdf", "arch.svg"])
    assert r["imported"] == ["figures/Loss-Curve.png", "figures/confusion.pdf", "figures/arch.svg"]
    assert any("SVG needs" in n for n in r["notes"])
    assert (writing.folder(ms) / "figures" / "Loss-Curve.png").read_bytes() == b"\x89PNG one"
    # a name taken by another picture gets -2; the same one again is updated in place
    (writing.folder(ms) / "figures" / "other.png").write_bytes(b"mine")
    (out / "plots" / "other.png").write_bytes(b"run's")
    again = writing_runs.import_figures(p, ms, eid, ["plots/other.png", "plots/confusion.pdf"])
    assert again["imported"] == ["figures/other-2.png", "figures/confusion.pdf"]
    mine = (writing.folder(ms) / "figures" / "other.png").read_bytes()
    assert mine == b"mine", "never over yours"
    pre = writing_runs.import_figures(p, ms, eid, ["plots/confusion.pdf"], dest="", prefix=True)
    assert pre["imported"] == [f"{eid}-confusion.pdf"]
    names = {f["path"] for f in writing.listing(ms)["files"]}
    assert ".sources.json" not in names, "hidden"


def test_a_newer_plot_in_the_run_can_be_brought_in(setup):
    p, ms, eid, out = setup
    writing_runs.import_figures(p, ms, eid, ["plots/Loss Curve.png", "plots/confusion.pdf"])
    assert {r["state"] for r in writing_runs.from_runs(p, ms)} == {"same"}
    (out / "plots" / "Loss Curve.png").write_bytes(b"\x89PNG two, longer")
    os.remove(out / "plots" / "confusion.pdf")
    states = {r["file"]: r["state"] for r in writing_runs.from_runs(p, ms)}
    assert states == {"figures/Loss-Curve.png": "changed", "figures/confusion.pdf": "gone"}
    assert writing_runs.update(p, ms)["updated"] == ["figures/Loss-Curve.png"]
    assert (writing.folder(ms) / "figures" / "Loss-Curve.png").read_bytes() == \
        b"\x89PNG two, longer"
    now = {r["file"]: r["state"] for r in writing_runs.from_runs(p, ms)}
    assert now["figures/Loss-Curve.png"] == "same"


def test_through_the_api(setup):
    p, ms, eid, out = setup
    c = TestClient(create_app(p))
    q = {"m": ms.writing_id}
    assert c.get("/api/writing/runs").json()["runs"][0]["id"] == eid
    assert len(c.get(f"/api/writing/runs/{eid}/figures").json()["files"]) == 3
    pdf = c.get(f"/api/writing/runs/{eid}/file", params={"path": "plots/confusion.pdf"})
    assert pdf.content == b"%PDF one"
    assert c.get(f"/api/writing/runs/{eid}/file", params={"path": "log.txt"}).status_code == 404
    got = c.post("/api/writing/runs/import", params=q,
                 json={"experiment": eid, "paths": ["plots/Loss Curve.png"]}).json()
    assert got["imported"] == ["figures/Loss-Curve.png"]
    c.post("/api/writing/rename", params=q, json={"src": "figures", "dst": "plots"})
    rows = c.get("/api/writing/runs/sources", params=q).json()["figures"]
    assert [r["file"] for r in rows] == ["plots/Loss-Curve.png"], "the link moved with the folder"
    assert c.post("/api/writing/runs/import", params=q, json={"experiment": eid, "paths": []}
                  ).status_code == 422
    assert c.post("/api/writing/runs/update", params=q, json={}).json() == {"updated": []}
