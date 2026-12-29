"""Projects (#76): workspaces in one library. A project holds some of the
library's papers (by reference) and its own table, claims, credits,
experiments and datasets; the library folder is the default workspace."""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar
from monallab.storage import projects
from monallab.web import create_app


@pytest.fixture
def proj(tmp_path):
    p = Project(tmp_path)
    p.init()
    for pid, title, hl in (("kipf2017semi", "Semi-supervised GCN", "Graph convolutions"),
                           ("he2016resnet", "Deep Residual Learning", "Residual shortcuts"),
                           ("weber2019essential", "Benchmarking guidelines", "Neutral benchmarks")):
        save_sidecar(Paper(paper_id=pid, title=title, authors=["A. Author"], year=2019,
                           highlights=[Highlight(id="h_0001", text=hl, page=1)]),
                     p.open_access / f"{pid}.json")
    return p


def _in(client, pid):
    client.cookies.set("monal_project", pid)
    return client


def test_a_project_holds_some_papers_and_the_library_all_of_them(proj):
    c = TestClient(create_app(proj))
    made = c.post("/api/projects", json={"name": "GNN survey", "add": ["kipf2017semi"]}).json()
    assert made["id"] == "gnn-survey" and made["papers"] == ["kipf2017semi"]
    saved = json.loads((proj.root / "projects" / "gnn-survey" / "project.json").read_text())
    assert saved["name"] == "GNN survey"
    assert {p["paper_id"] for p in c.get("/api/papers").json()} == {
        "kipf2017semi", "he2016resnet", "weber2019essential"}, "no cookie: the whole library"

    _in(c, "gnn-survey")
    assert [p["paper_id"] for p in c.get("/api/papers").json()] == ["kipf2017semi"]
    assert len(c.get("/api/papers?scope=all").json()) == 3
    assert [h["paper_id"] for h in c.get("/api/highlights").json()] == ["kipf2017semi"]
    assert "{kipf2017semi," in c.get("/api/export/bib").text
    assert "he2016resnet" not in c.get("/api/export/bib").text
    rows = c.get("/api/matrix").json()["rows"]
    assert [r["paper_id"] for r in rows] == ["kipf2017semi"]
    # A paper outside the project still opens (a link, a citation).
    assert c.get("/api/papers/he2016resnet").status_code == 200

    summary = c.get("/api/projects").json()
    assert summary["active"] == "gnn-survey" and summary["library"]["papers"] == 3
    (one,) = summary["projects"]
    assert {k: one[k] for k in ("id", "name", "created_at", "papers", "notes")} == {
        "id": "gnn-survey", "name": "GNN survey", "created_at": made["created_at"],
        "papers": 1, "notes": 0}
    assert one["updated_at"]  # project.json at least
    c.post("/api/notes", json={"title": "Plan"})
    assert c.get("/api/projects").json()["projects"][0]["notes"] == 1

    # Adding and removing papers changes the list, not the library.
    c.patch("/api/projects/gnn-survey", json={"add": ["he2016resnet"], "remove": ["kipf2017semi"]})
    assert [p["paper_id"] for p in c.get("/api/papers").json()] == ["he2016resnet"]
    assert (proj.open_access / "kipf2017semi.json").exists()
    assert c.patch("/api/projects/gnn-survey", json={"name": "  "}).status_code == 422
    assert c.patch("/api/projects/gnn-survey", json={"name": "Graphs"}).json()["name"] == "Graphs"
    assert c.patch("/api/projects/nope", json={"name": "x"}).status_code == 404
    # An empty cookie is the whole library; an unknown project too.
    _in(c, "")
    assert len(c.get("/api/papers").json()) == 3
    _in(c, "no-such-project")
    assert len(c.get("/api/papers").json()) == 3


def test_each_project_has_its_own_table_claims_and_experiments(proj):
    c = TestClient(create_app(proj))
    c.post("/api/projects", json={"name": "Thesis", "add": ["kipf2017semi"]})
    c.post("/api/experiments", json={"title": "Library run"})
    _in(c, "thesis")
    c.post("/api/experiments", json={"title": "Thesis run"})
    c.put("/api/claims", json={"question": "Do graphs help?", "claims": []})
    c.put("/api/matrix/columns", json={"columns": [{"name": "Dataset"}]})
    assert [e["title"] for e in c.get("/api/experiments").json()["experiments"]] == ["Thesis run"]
    assert c.get("/api/claims").json()["question"] == "Do graphs help?"
    ws = proj.root / "projects" / "thesis"
    assert (ws / "experiments" / "thesis-run.json").exists()
    assert (ws / "claims.json").exists() and (ws / "matrix.json").exists()
    _in(c, "")
    assert [e["title"] for e in c.get("/api/experiments").json()["experiments"]] == ["Library run"]
    assert c.get("/api/claims").json()["question"] == ""
    assert c.get("/api/matrix").json()["columns"] == []


def test_a_paper_added_in_a_project_joins_it(proj):
    c = _in(TestClient(create_app(proj)), "")
    c.post("/api/projects", json={"name": "Survey"})
    _in(c, "survey")
    bib = "@article{x, title={Graph attention networks}, author={Velickovic, Petar}, year={2018}}"
    out = c.post("/api/import/bib", json={"text": bib}).json()
    assert out["created"] == 1
    assert projects.papers(proj, "survey") == out["keys"]
    assert [p["paper_id"] for p in c.get("/api/papers").json()] == out["keys"]


def test_search_keeps_the_projects_papers(proj, monkeypatch):
    from monallab.storage import index

    c = TestClient(create_app(proj))
    rows = [("kipf2017semi", "GCN", "Graphs", "", 1, "", "open_access", 1.0, "h_0001"),
            ("he2016resnet", "ResNet", "Shortcuts", "", 1, "", "open_access", 0.9, "h_0001")]
    monkeypatch.setattr(index, "search_keyword", lambda db, q, k=8, tier=None: rows[:k])
    c.post("/api/projects", json={"name": "Graphs", "add": ["kipf2017semi"]})
    assert len(c.get("/api/search?q=x&mode=keyword").json()["results"]) == 2
    _in(c, "graphs")
    hits = c.get("/api/search?q=x&mode=keyword").json()["results"]
    assert [r["paper_id"] for r in hits] == ["kipf2017semi"]


def test_deleting_a_project_goes_to_the_trash_and_comes_back(proj):
    c = TestClient(create_app(proj))
    c.post("/api/projects", json={"name": "Grant", "add": ["he2016resnet"]})
    _in(c, "grant")
    c.post("/api/experiments", json={"title": "Pilot"})
    _in(c, "")
    m = c.delete("/api/projects/grant").json()
    assert m["kind"] == "project" and m["title"] == "Grant"
    assert not (proj.root / "projects" / "grant").exists()
    assert (proj.open_access / "he2016resnet.json").exists(), "its papers stay"
    assert c.get("/api/projects").json()["projects"] == []
    assert c.post(f"/api/trash/{m['entry']}/restore").status_code == 200
    _in(c, "grant")
    assert [e["title"] for e in c.get("/api/experiments").json()["experiments"]] == ["Pilot"]


def test_an_experiment_restored_goes_back_to_its_project(proj):
    c = TestClient(create_app(proj))
    c.post("/api/projects", json={"name": "Thesis"})
    _in(c, "thesis")
    e = c.post("/api/experiments", json={"title": "Run A"}).json()
    m = c.delete(f"/api/experiments/{e['id']}").json()
    _in(c, "")  # restored from the library's view
    assert c.post(f"/api/trash/{m['entry']}/restore").status_code == 200
    assert c.get("/api/experiments").json()["experiments"] == []
    _in(c, "thesis")
    assert [x["title"] for x in c.get("/api/experiments").json()["experiments"]] == ["Run A"]


def test_the_projects_storage_keeps_order_and_refuses_bad_ids(proj):
    a = projects.create(proj, "Survey")
    b = projects.create(proj, "Survey")
    assert (a["id"], b["id"]) == ("survey", "survey-2")
    projects.update(proj, "survey", add=["kipf2017semi", "kipf2017semi", "../evil"])
    assert projects.papers(proj, "survey") == ["kipf2017semi"]
    assert projects.get(proj, "../x") is None
    with pytest.raises(projects.ProjectError):
        projects.create(proj, "")
    assert load_sidecar(proj.open_access / "kipf2017semi.json").title


def test_the_cli_makes_lists_uses_and_deletes_projects(proj, monkeypatch, capsys):
    from monallab import cli
    from monallab.core.project import ACTIVE
    from monallab.storage import settings

    monkeypatch.chdir(proj.root)
    monkeypatch.delenv("MONAL_PROJECT", raising=False)
    token = ACTIVE.set("")
    try:
        assert cli.main(["project", "create", "Thesis work", "kipf2017semi"]) == 0
        assert cli.main(["project", "add", "thesis-work", "he2016resnet"]) == 0
        with pytest.raises(SystemExit, match="not in the library"):
            cli.main(["project", "add", "thesis-work", "nope2020x"])
        assert cli.main(["project", "rename", "thesis-work", "Thesis"]) == 0
        assert cli.main(["project", "use", "thesis-work"]) == 0
        assert settings.default_project(proj) == "thesis-work"
        capsys.readouterr()
        monkeypatch.delenv("MONAL_PROJECT", raising=False)
        assert cli.main(["project", "list"]) == 0
        out = capsys.readouterr().out.splitlines()
        assert out[0].startswith("  (library)") and "3 papers" in out[0]
        assert out[1].startswith("* thesis-work") and "2 papers" in out[1]
        assert out[1].endswith("Thesis")
        # In use, `list` shows its papers; --project "" the whole library.
        ids = ("kipf2017semi", "he2016resnet", "weber2019essential")
        def listed():
            lines = capsys.readouterr().out.splitlines()
            return [i for ln in lines for i in ids if ln.startswith(i)]
        monkeypatch.delenv("MONAL_PROJECT", raising=False)
        assert cli.main(["list"]) == 0
        assert sorted(listed()) == ["he2016resnet", "kipf2017semi"]
        monkeypatch.delenv("MONAL_PROJECT", raising=False)
        assert cli.main(["--project", "", "list"]) == 0
        assert len(listed()) == 3
        with pytest.raises(SystemExit, match="--yes"):
            cli.main(["project", "delete", "thesis-work"])
        assert cli.main(["project", "delete", "thesis-work", "--yes"]) == 0
        assert settings.default_project(proj) == ""
        assert projects.list_projects(proj) == []
    finally:
        ACTIVE.reset(token)
