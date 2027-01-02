"""A project's code folder (#264): made at setup (a Git repo by default) or an
existing one, with a marker, a README and a .gitignore added only where missing."""
from __future__ import annotations

import json
import shutil

import pytest
from fastapi.testclient import TestClient

from monallab.core.project import Project
from monallab.web import create_app


@pytest.fixture
def client(tmp_path):
    p = Project(tmp_path / "lib")
    p.init()
    return TestClient(create_app(p)), p


def test_a_new_code_folder_is_made_inside_the_project_as_a_git_repo(client):
    c, p = client
    assert c.get("/api/projects/_main/code").json()["code_dir"] == ""
    out = c.put("/api/projects/_main/code", json={"mode": "create"}).json()
    code = p.root / "code"
    assert out["code_dir"] == "code" and out["exists"] and out["path"] == str(code)
    assert json.loads((code / ".monallab" / "project.json").read_text())["project_id"] == "_main"
    assert "experiments/" in (code / "README.md").read_text()
    assert "experiments/*/outputs/" in (code / ".gitignore").read_text()
    if shutil.which("git"):
        assert (code / ".git").is_dir() and out["git"] and ".git/" in out["made"]
    # Kept in project.json, relative to the project, and survives other changes.
    c.patch("/api/projects/_main", json={"name": "Thesis"})
    assert c.get("/api/projects/_main/code").json()["code_dir"] == "code"


def test_an_existing_folder_is_used_as_it_is_only_missing_files_are_added(client, tmp_path):
    c, p = client
    repo = tmp_path / "myrepo"
    repo.mkdir()
    (repo / "README.md").write_text("# Mine\n")
    body = {"mode": "existing", "path": str(repo), "git": False}
    out = c.put("/api/projects/_main/code", json=body).json()
    assert out["code_dir"] == str(repo.resolve())
    assert (repo / "README.md").read_text() == "# Mine\n", "never overwritten"
    assert sorted(out["made"]) == [".gitignore", ".monallab/project.json"]
    assert not (repo / ".git").exists(), "no repo when not asked"


def test_a_folder_that_cant_be_used_says_why_and_a_check_changes_nothing(client, tmp_path):
    c, p = client
    f = tmp_path / "afile"
    f.write_text("x")
    url = "/api/projects/_main/code"
    bad = c.put(url, json={"mode": "existing", "path": str(tmp_path / "nope")})
    assert bad.status_code == 422 and "no folder" in bad.json()["detail"]
    assert c.put(url, json={"mode": "existing", "path": str(f)}).status_code == 422
    chk = c.get("/api/projects/_main/code", params={"mode": "existing", "path": str(f)}).json()
    assert chk == {"ok": False, "detail": f"{f} is a file, not a folder"}
    ok = c.get("/api/projects/_main/code", params={"mode": "create"}).json()
    assert ok["ok"] and not (p.root / "code").exists(), "a check makes nothing"


def test_another_project_gets_its_own_code_folder_and_forgetting_leaves_it(client):
    c, p = client
    made = c.post("/api/projects", json={"name": "GNN survey"}).json()
    out = c.put(f"/api/projects/{made['id']}/code", json={"mode": "create", "git": False}).json()
    assert out["path"] == str(p.root / "projects" / made["id"] / "code")
    assert json.loads((p.root / "projects" / made["id"] / "code" / ".monallab" / "project.json")
                      .read_text())["name"] == "GNN survey"
    gone = c.put(f"/api/projects/{made['id']}/code", json={"mode": "none"}).json()
    assert gone["code_dir"] == "" and (p.root / "projects" / made["id"] / "code").is_dir()
