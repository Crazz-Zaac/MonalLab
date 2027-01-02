"""Experiments and datasets (#158): plain JSON files, links to papers,
highlights and claims resolved on read, found again from the paper or claim,
runs imported from a script's JSON or CSV, and exported with citations."""
from __future__ import annotations

import json

import pytest

from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, save_sidecar
from monallab.storage import claims
from monallab.storage import experiments as ex


@pytest.fixture
def proj(tmp_path):
    p = Project(tmp_path)
    p.init()
    save_sidecar(Paper(paper_id="he2016resnet", title="Deep Residual Learning",
                       authors=["Kaiming He", "Xiangyu Zhang"], year=2016, highlights=[
                           Highlight(id="h_0001", text="Shortcuts ease deep training",
                                     page=2)]), p.open_access / "he2016resnet.json")
    save_sidecar(Paper(paper_id="fisher1936iris", title="Taxonomic measurements",
                       authors=["R. A. Fisher"], year=1936), p.open_access / "fisher1936iris.json")
    claims.save(p, {"claims": [{"id": "c-small", "text": "Deep nets need shortcuts"}]})
    return p


RUN = {"title": "ResNet-18 baseline", "date": "2026-12-01", "status": "done",
       "question": "Does a 3B model extract cohort criteria as well as an 8B one?",
       "settings": {"model": "resnet18", "chunk size": 512, "top-k": 5},
       "results": [["F1", 0.81], ["latency (s)", 2.4]],
       "links": [{"kind": "paper", "paper_id": "he2016resnet", "role": "method"},
                 {"kind": "highlight", "paper_id": "he2016resnet", "highlight_id": "h_0001"},
                 {"kind": "claim", "claim_id": "c-small"},
                 {"kind": "paper", "paper_id": "he2016resnet", "role": "method"},  # twice: once
                 {"kind": "nonsense"}]}


def test_create_normalizes_and_writes_one_file_per_experiment(proj):
    e = ex.create(proj, "experiment", RUN)
    assert e["id"] == "resnet-18-baseline"
    assert e["settings"] == [["model", "resnet18"], ["chunk size", "512"], ["top-k", "5"]]
    assert e["results"] == [["F1", "0.81"], ["latency (s)", "2.4"]]
    assert [(link["kind"], link["role"]) for link in e["links"]] == [
        ("paper", "method"), ("highlight", "related"), ("claim", "tests")]
    path = proj.root / "experiments" / "resnet-18-baseline.json"
    assert json.loads(path.read_text())["title"] == "ResNet-18 baseline"
    assert ex.create(proj, "experiment", RUN)["id"] == "resnet-18-baseline-2"
    bad = ex.create(proj, "experiment", {"status": "exploded", "date": "yesterday"})
    assert (bad["title"], bad["status"], bad["date"]) == ("Untitled experiment", "planned", "")


def test_links_resolve_and_are_found_from_the_paper_and_the_claim(proj):
    d = ex.create(proj, "dataset", {"name": "Iris", "source": "https://archive.ics.uci.edu/dataset/53/iris",
                                    "licence": "CC BY 4.0",
                                    "links": [{"kind": "paper", "paper_id": "fisher1936iris",
                                               "role": "data"}]})
    e = ex.create(proj, "experiment", {**RUN, "datasets": [d["id"]]})
    r = ex.resolve(proj, e["links"])
    assert [(x["label"], x["missing"]) for x in r] == [
        ("He et al. (2016)", False), ("He et al. (2016)", False), ("Claim", False)]
    assert r[1]["detail"] == "Shortcuts ease deep training" and r[1]["page"] == 2
    assert r[2]["detail"] == "Deep nets need shortcuts"
    found = ex.uses(proj, paper_id="he2016resnet")["experiments"][0]
    assert found["roles"] == ["method", "related"]
    assert ex.uses(proj, claim_id="c-small")["experiments"][0]["id"] == e["id"]
    assert ex.uses(proj, paper_id="fisher1936iris") == {
        "experiments": [], "datasets": [{"id": "iris", "name": "Iris", "roles": ["data"]}]}
    assert ex.used_by(proj, "iris")[0]["id"] == e["id"]
    # A deleted dataset leaves the experiments that used it.
    assert ex.delete(proj, "dataset", "iris") is True
    assert ex.get(proj, "experiment", e["id"])["datasets"] == []
    # A link to something gone shows as missing.
    missing = ex.resolve(proj, ex._links([{"kind": "paper", "paper_id": "gone2020"}]))
    assert missing[0]["missing"] is True


def test_import_from_a_scripts_json_and_csv():
    fields = ex.parse_import(json.dumps({"title": "run 7", "settings": {"lr": 0.001},
                                         "accuracy": 0.93, "loss": 0.21}))
    assert fields["title"] == "run 7"
    assert ex._pairs(fields["results"]) == [["accuracy", "0.93"], ["loss", "0.21"]]
    kv = ex.parse_import("section,key,value\nsetting,model,bert\nresult,f1,0.8\n")
    assert kv == {"settings": [["model", "bert"]], "results": [["f1", "0.8"]]}
    assert ex.parse_import("key,value\nf1,0.8\n") == {"settings": [], "results": [["f1", "0.8"]]}
    table = ex.parse_import("fold,f1\n1,0.8\n2,0.82\n")
    assert table == {"table": {"columns": ["fold", "f1"], "rows": [["1", "0.8"], ["2", "0.82"]]}}
    with pytest.raises(ex.ExperimentError, match="not valid JSON"):
        ex.parse_import("{oops", "run.json")


def test_exports_csv_and_markdown_with_citations(proj):
    e = ex.create(proj, "experiment", RUN)
    ex.create(proj, "experiment", {"title": "baseline", "settings": {"model": "8b"},
                                   "results": {"F1": 0.84}})
    csv_text = ex.to_csv(ex.list_items(proj, "experiment"))
    head = csv_text.splitlines()[0]
    assert head == ("id,title,date,status,question,datasets,sources,setting: model,"
                    "setting: chunk size,setting: top-k,result: F1,result: latency (s)")
    md = ex.to_markdown([e], {}, {e["id"]: ex.resolve(proj, e["links"])})
    assert "## ResNet-18 baseline" in md
    assert "| model | resnet18 |" in md
    assert "- Method from: [@he2016resnet]" in md
    assert "- Tests: claim \u201cDeep nets need shortcuts\u201d" in md


def test_the_api(proj):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    client = TestClient(create_app(proj))
    e = client.post("/api/experiments", json=RUN).json()
    got = client.get(f"/api/experiments/{e['id']}").json()
    assert got["cite_keys"] == ["he2016resnet"] and len(got["resolved"]) == 3
    put = client.put(f"/api/experiments/{e['id']}", json={**got, "status": "running"}).json()
    assert put["status"] == "running" and put["created_at"] == e["created_at"]
    assert client.get("/api/experiments").json()["experiments"][0]["id"] == e["id"]
    assert client.get("/api/uses", params={"paper_id": "he2016resnet"}).json()["experiments"]
    bib = client.get(f"/api/experiments/{e['id']}/bib")
    assert bib.text.startswith("@") and "he2016resnet" in bib.text
    imp = client.post("/api/experiments/import", json={"filename": "run-12.json",
                                                       "text": '{"results": {"F1": 0.9}}'}).json()
    assert (imp["title"], imp["status"], imp["results"]) == ("run-12", "done", [["F1", "0.9"]])
    into = client.post("/api/experiments/import", json={"into": e["id"], "filename": "r.csv",
                                                        "text": "key,value\nF1,0.85\nrecall,0.7\n"})
    assert into.json()["results"] == [["F1", "0.85"], ["latency (s)", "2.4"], ["recall", "0.7"]]
    md = client.get("/api/experiments/export", params={"format": "md", "ids": e["id"]})
    assert md.headers["content-disposition"] == 'attachment; filename="experiments.md"'
    d = client.post("/api/datasets", json={"name": "Iris", "vision_folder": "iris-images"})
    assert d.json()["vision_folder"] == "iris-images"
    assert client.get("/api/datasets").json()["datasets"][0]["used_by"] == []
    assert client.delete(f"/api/experiments/{e['id']}").status_code == 200
    assert client.get(f"/api/experiments/{e['id']}").status_code == 404
    # The routes don't shadow the other single-segment ones.
    assert client.get("/api/matrix").status_code == 200
    assert client.get("/api/claims").status_code == 200
    # Found again from the paper and from the claim.
    assert client.get("/api/papers/he2016resnet").json()["uses"]["experiments"] == []  # deleted
    e2 = client.post("/api/experiments", json=RUN).json()
    paper = client.get("/api/papers/he2016resnet").json()
    assert [x["id"] for x in paper["uses"]["experiments"]] == [e2["id"]]
    card = client.get("/api/claims").json()["claims"][0]
    assert [(x["id"], x["roles"]) for x in card["uses"]["experiments"]] == [(e2["id"], ["tests"])]


def test_a_new_item_takes_its_first_real_title_as_its_id(proj):
    e = ex.create(proj, "experiment", {"title": "New experiment"})
    d = ex.create(proj, "dataset", {"name": "New dataset"})
    assert (e["id"], d["id"]) == ("new-experiment", "new-dataset")
    ex.update(proj, "experiment", e["id"], {**e, "datasets": [d["id"]]})
    d2 = ex.update(proj, "dataset", d["id"], {**d, "name": "Iris"})
    assert d2["id"] == "iris"
    assert ex.get(proj, "dataset", "new-dataset") is None
    assert ex.get(proj, "experiment", "new-experiment")["datasets"] == ["iris"]
    e2 = ex.update(proj, "experiment", "new-experiment", {"title": "ResNet-18"})
    assert e2["id"] == "resnet-18" and e2["created_at"] == e["created_at"]
    # Named once, it keeps its id: links and addresses use it.
    again = ex.update(proj, "experiment", "resnet-18", {"title": "ResNet-18, second try"})
    assert again["id"] == "resnet-18"
    assert sorted(p.name for p in (proj.root / "experiments").glob("*.json")) == ["resnet-18.json"]


def test_an_experiments_outputs_folder_lists_and_serves_its_plots_and_nothing_else(proj, tmp_path):
    """#74: the folder a run writes its plots to, opened in Visualization."""
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    out = proj.root / "runs" / "lr-0.01"
    (out / "plots").mkdir(parents=True)
    (out / "plots" / "loss.png").write_bytes(b"\x89PNG fake")
    (out / "confusion.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'/>")
    (out / "rollout.mp4").write_bytes(b"video")
    (out / "metrics.json").write_text("{}")  # not something Visualization shows
    (out / ".monallab-trash").mkdir()
    (out / ".monallab-trash" / "old.png").write_bytes(b"x")  # hidden: its trash
    secret = tmp_path / "secret.png"
    secret.write_bytes(b"not yours")
    (out / "link.png").symlink_to(secret)  # a link out of the folder is not served

    client = TestClient(create_app(proj))
    e = client.post("/api/experiments", json={"title": "LR 0.01", "outputs": "runs/lr-0.01"}).json()
    assert e["outputs"] == "runs/lr-0.01"
    r = client.get(f"/api/experiments/{e['id']}/outputs").json()
    assert r["exists"] and r["title"] == "LR 0.01" and not r["truncated"]
    paths = [f["path"] for f in r["files"]]
    assert paths == ["confusion.svg", "plots/loss.png", "rollout.mp4"]
    loss = next(f for f in r["files"] if f["path"] == "plots/loss.png")
    assert loss["size"] == 9 and loss["mtime"] > 0

    got = client.get(f"/api/experiments/{e['id']}/outputs/files/plots/loss.png")
    assert got.status_code == 200 and got.content == b"\x89PNG fake"
    assert got.headers["content-type"] == "image/png"
    assert got.headers["cache-control"] in ("no-cache", "no-store")
    for bad in ("metrics.json", ".monallab-trash/old.png", "../lr-0.01/plots/loss.png",
                "plots/../../../secret.png", "link.png", "missing.png", "%2E%2E/secret.png"):
        assert client.get(f"/api/experiments/{e['id']}/outputs/files/{bad}").status_code == 404, bad
    assert client.get("/api/experiments/nope/outputs").status_code == 404

    # An absolute path works too; a folder that isn't there says so.
    client.put(f"/api/experiments/{e['id']}", json={**e, "outputs": str(out / "plots")})
    r = client.get(f"/api/experiments/{e['id']}/outputs").json()
    assert [f["path"] for f in r["files"]] == ["loss.png"]
    client.put(f"/api/experiments/{e['id']}", json={**e, "outputs": "runs/missing"})
    r = client.get(f"/api/experiments/{e['id']}/outputs").json()
    assert r["exists"] is False and r["files"] == []


def test_output_files_are_served_sandboxed_and_a_huge_folder_isnt_walked_whole(proj, monkeypatch):
    """An SVG from a run's folder, opened on its own, must not run script as the
    app; and a folder set to a big tree stops being listed past a limit."""
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    out = proj.root / "runs" / "svg"
    out.mkdir(parents=True)
    (out / "evil.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'>"
                                  "<script>alert(1)</script></svg>")
    client = TestClient(create_app(proj))
    e = client.post("/api/experiments", json={"title": "SVG run", "outputs": "runs/svg"}).json()
    got = client.get(f"/api/experiments/{e['id']}/outputs/files/evil.svg")
    assert got.status_code == 200
    csp = got.headers["content-security-policy"]
    assert "sandbox" in csp and "default-src 'none'" in csp, "no script runs in it"
    assert got.headers["x-content-type-options"] == "nosniff"

    for i in range(30):
        (out / f"plot-{i:02d}.png").write_bytes(b"x")
    monkeypatch.setattr(ex, "MAX_SCANNED", 10)
    r = client.get(f"/api/experiments/{e['id']}/outputs").json()
    assert r["truncated"] is True and len(r["files"]) == 0, "stopped before walking all of it"


def test_deleting_an_experiment_or_dataset_moves_it_to_the_trash_and_restore_puts_it_back(proj):
    """Like a paper or a highlight: the record goes to the trash (not gone for
    good), and Restore writes it back; a dataset comes back on the experiments
    that used it."""
    from fastapi.testclient import TestClient

    from monallab.core import trash
    from monallab.web import create_app

    client = TestClient(create_app(proj))
    d = client.post("/api/datasets", json={"name": "Iris", "licence": "CC BY 4.0"}).json()
    e = client.post("/api/experiments", json={"title": "ResNet-18", "datasets": [d["id"]],
                                              "settings": [["epochs", "30"]]}).json()
    assert e["datasets"] == ["iris"]

    # A dataset: off the experiment that used it, into the trash.
    r = client.delete("/api/datasets/iris").json()
    assert r["deleted"] == "iris" and r["entry"] and r["used_by"] == [e["id"]]
    assert client.get("/api/datasets/iris").status_code == 404
    assert client.get(f"/api/experiments/{e['id']}").json()["datasets"] == []
    [m] = [x for x in trash.list_trash(proj) if x["kind"] == "dataset"]
    assert m["title"] == "Iris" and m["item"]["licence"] == "CC BY 4.0"

    # Restore: the record, and its link from the experiment.
    out = client.post(f"/api/trash/{r['entry']}/restore").json()
    assert out["restored"] == ["iris"] and out["relinked"] == [e["id"]]
    assert client.get("/api/datasets/iris").json()["licence"] == "CC BY 4.0"
    assert client.get(f"/api/experiments/{e['id']}").json()["datasets"] == ["iris"]

    # An experiment, the same way, with everything it held.
    r = client.delete(f"/api/experiments/{e['id']}").json()
    assert client.get(f"/api/experiments/{e['id']}").status_code == 404
    client.post(f"/api/trash/{r['entry']}/restore")
    back = client.get(f"/api/experiments/{e['id']}").json()
    assert back["settings"] == [["epochs", "30"]] and back["datasets"] == ["iris"]

    # Restore never overwrites: a new item has taken the id since.
    r = client.delete(f"/api/experiments/{e['id']}").json()
    client.post("/api/experiments", json={"title": "ResNet-18"})
    assert client.post(f"/api/trash/{r['entry']}/restore").status_code == 409
    assert client.delete("/api/experiments/nope").status_code == 404


def test_a_title_being_typed_doesnt_name_the_experiment_yet(proj):
    """#265: "Lear" on the way to "Learning rate sweep" would become its id (and
    its folder's name): while the page says it is typing, the id waits."""
    from monallab.storage import experiments as ex

    e = ex.create(proj, "experiment", {"title": "New experiment"})
    mid = ex.update(proj, "experiment", e["id"], {**e, "title": "Lear", "_typing": True})
    assert mid["id"] == "new-experiment" and mid["title"] == "Lear"
    done = ex.update(proj, "experiment", mid["id"], {**mid, "title": "Learning rate sweep"})
    assert done["id"] == "learning-rate-sweep"
    assert "_typing" not in done


def test_any_title_but_the_first_one_names_it_new_experiment_2_too(proj):
    """"New experiment 2" is a title someone chose: it names the experiment (and
    so its folder), though its slug looks like a placeholder."""
    from monallab.storage import experiments as ex

    e = ex.create(proj, "experiment", {"title": "New experiment"})
    same = ex.update(proj, "experiment", e["id"], {**e, "title": "New experiment"})
    assert same["id"] == "new-experiment"
    two = ex.update(proj, "experiment", e["id"], {**e, "title": "New experiment 2"})
    assert two["id"] == "new-experiment-2"
    later = ex.update(proj, "experiment", two["id"], {**two, "title": "Other"})
    assert later["id"] == "new-experiment-2", "named once: the id stays after that"


def test_an_experiments_outputs_say_which_papers_it_is_linked_to(proj):
    """#74: Visualization shows, beside a run's folder, the papers the run is
    linked to (directly or through a highlight), once each; a paper no longer
    in the library is left out."""
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    client = TestClient(create_app(proj))
    e = client.post("/api/experiments", json={"title": "ResNet run", "outputs": "runs/x", "links": [
        {"kind": "paper", "paper_id": "he2016resnet", "role": "method"},
        {"kind": "highlight", "paper_id": "he2016resnet", "highlight_id": "h_0001"},
        {"kind": "paper", "paper_id": "fisher1936iris", "role": "data"},
        {"kind": "paper", "paper_id": "gone2020", "role": "related"},
    ]}).json()
    r = client.get(f"/api/experiments/{e['id']}/outputs").json()
    assert [p["id"] for p in r["papers"]] == ["he2016resnet", "fisher1936iris"]
    assert r["papers"][0]["title"] == "Deep Residual Learning"
    assert r["papers"][0]["label"].startswith("He")
