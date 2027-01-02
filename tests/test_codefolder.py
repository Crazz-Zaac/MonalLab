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


# --- each experiment's folder (#265) ---------------------------------------------------

def test_an_experiment_gets_its_folder_once_its_title_is_done(client):
    c, p = client
    c.put("/api/projects/_main/code", json={"mode": "create", "git": False})
    e = c.post("/api/experiments", json={"title": "New experiment"}).json()
    assert e["folder"] == "" and not (p.root / "code" / "experiments").exists(), \
        "no folder under a placeholder name"
    e = c.put(f"/api/experiments/{e['id']}", json={**e, "title": "LR sweep",
              "question": "Does a smaller rate help?", "settings": [["lr", "0.01"]]}).json()
    assert e["folder"] == "", "not while the title is being typed"
    early = c.post("/api/experiments/new-experiment/folder")
    assert early.status_code in (404, 422)
    e = c.post(f"/api/experiments/{e['id']}/folder").json()  # the title is done
    d = p.root / "code" / "experiments" / "lr-sweep"
    assert e["id"] == "lr-sweep" and e["folder"] == "code/experiments/lr-sweep"
    assert e["outputs"] == "code/experiments/lr-sweep/outputs" and (d / "outputs").is_dir()
    readme = (d / "README.md").read_text()
    assert readme.startswith("# LR sweep\n\nDoes a smaller rate help?") and "- lr: 0.01" in readme
    ws = json.loads((d / "lr-sweep.code-workspace").read_text())
    assert ws["folders"] == [{"path": "../.."}]
    assert ws["settings"]["terminal.integrated.cwd"] == "${workspaceFolder}/experiments/lr-sweep"
    # Its outputs are read from there.
    (d / "outputs" / "loss.png").write_bytes(b"\x89PNG")
    files = c.get("/api/experiments/lr-sweep/outputs").json()["files"]
    assert [f["path"] for f in files] == ["loss.png"]
    # Saved again: nothing rewritten.
    (d / "README.md").write_text("mine")
    c.put("/api/experiments/lr-sweep", json={**e, "notes": "x"})
    assert (d / "README.md").read_text() == "mine"


def test_an_outputs_folder_already_set_is_kept_and_older_experiments_make_theirs(client):
    c, p = client
    e = c.post("/api/experiments", json={"title": "Baseline", "outputs": "runs/base"}).json()
    assert e["folder"] == "", "no code folder yet: nothing made"
    no = c.post(f"/api/experiments/{e['id']}/folder")
    assert no.status_code == 422 and "no code folder" in no.json()["detail"]
    c.put("/api/projects/_main/code", json={"mode": "create", "git": False})
    e = c.post(f"/api/experiments/{e['id']}/folder").json()
    assert e["folder"] == "code/experiments/baseline" and e["outputs"] == "runs/base"


def test_open_in_vscode_uses_the_code_command_or_says_where_the_workspace_is(client, monkeypatch):
    import monallab.storage.codefolder as cf

    c, p = client
    c.put("/api/projects/_main/code", json={"mode": "create", "git": False})
    e = c.post("/api/experiments", json={"title": "Run A"}).json()
    assert e["folder"] == "", "made when the page asks (on Create), not by itself"
    e = c.post("/api/experiments/run-a/folder").json()
    ws = p.root / "code" / "experiments" / "run-a" / "run-a.code-workspace"
    monkeypatch.setattr(cf.shutil, "which", lambda name: None)
    assert c.post("/api/experiments/run-a/vscode").json() == {"opened": False, "path": str(ws)}
    ran = []
    monkeypatch.setattr(cf.shutil, "which",
                        lambda name: "/usr/bin/code" if name == "code" else None)
    monkeypatch.setattr(cf.subprocess, "Popen", lambda args, **kw: ran.append(args))
    assert c.post("/api/experiments/run-a/vscode").json()["opened"] is True
    assert ran == [["/usr/bin/code", str(ws)]]
    assert e["id"] == "run-a"


def test_new_experiment_2_is_a_title_and_gets_its_folder(client):
    c, p = client
    c.put("/api/projects/_main/code", json={"mode": "create", "git": False})
    e = c.post("/api/experiments", json={"title": "New experiment"}).json()
    no = c.post(f"/api/experiments/{e['id']}/folder")
    assert no.status_code == 422 and "title of its own" in no.json()["detail"]
    # Typed (saved while typing, so still under its first id), then Create its folder.
    c.put(f"/api/experiments/{e['id']}", json={**e, "title": "New experiment 2", "_typing": True})
    out = c.post(f"/api/experiments/{e['id']}/folder").json()
    assert out["id"] == "new-experiment-2" and out["folder"] == "code/experiments/new-experiment-2"


def test_an_experiment_can_use_a_folder_or_repo_it_already_has(client, tmp_path):
    """#265: its folder can be an existing repo: only outputs/ is added to it,
    and VS Code opens the folder itself."""
    import monallab.storage.codefolder as cf

    c, p = client
    repo = tmp_path / "their-repo"
    (repo / "src").mkdir(parents=True)
    (repo / "README.md").write_text("# Theirs\n")
    (repo / ".git").mkdir()
    e = c.post("/api/experiments", json={"title": "Their run"}).json()
    bad = c.post(f"/api/experiments/{e['id']}/folder", json={"path": str(tmp_path / "nope")})
    assert bad.status_code == 422 and "no folder" in bad.json()["detail"]
    assert c.post(f"/api/experiments/{e['id']}/folder",
                  json={"path": "relative/path"}).status_code == 422
    e = c.post(f"/api/experiments/{e['id']}/folder", json={"path": str(repo)}).json()
    assert e["folder"] == str(repo.resolve()) and e["outputs"] == str((repo / "outputs").resolve())
    assert (repo / "outputs").is_dir() and (repo / "README.md").read_text() == "# Theirs\n"
    assert not list(repo.glob("*.code-workspace")), "nothing else written into their repo"
    t = c.get(f"/api/experiments/{e['id']}/tree").json()
    assert [(x["name"], x["dir"]) for x in t["entries"]] == [("outputs", True), ("src", True),
                                                               ("README.md", False)]
    assert t["exists"] and t["path"] == str(repo.resolve())
    assert cf.workspace_file(p, e) is None


def test_the_tree_of_an_experiments_folder(client):
    c, p = client
    c.put("/api/projects/_main/code", json={"mode": "create", "git": False})
    e = c.post("/api/experiments", json={"title": "Tree"}).json()
    assert c.get(f"/api/experiments/{e['id']}/tree").json()["exists"] is False
    c.post(f"/api/experiments/{e['id']}/folder")
    d = p.root / "code" / "experiments" / "tree"
    (d / "outputs" / "loss.png").write_bytes(b"x")
    (d / "__pycache__").mkdir()
    t = c.get(f"/api/experiments/{e['id']}/tree").json()
    names = [x["name"] for x in t["entries"]]
    assert names == ["outputs", "README.md", "tree.code-workspace"]
    assert t["entries"][0]["count"] == 1 and t["entries"][0]["children"][0]["name"] == "loss.png"
