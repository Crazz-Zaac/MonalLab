"""Literature matrix: storage, tag-derived cells and exports (#60)."""
from __future__ import annotations

import json

import pytest

from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, save_sidecar
from monallab.storage import matrix

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402


def _project(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    gcn = Paper(paper_id="kipf2017semi", title="Semi-supervised GCN",
                authors=["Thomas Kipf", "Max Welling"], year=2017)
    gcn.highlights = [
        Highlight(id="h_0001", text="we use Cora and Citeseer", tags=["dataset"]),
        Highlight(id="h_0002", text="81.5% accuracy", tags=["result"], page=6),
        Highlight(id="h_0003", text="only transductive", tags=["limitation"]),
    ]
    save_sidecar(gcn, proj.open_access / "kipf2017semi.json")

    old = Paper(paper_id="abbe2017community", title="Community detection",
                authors=["Emmanuel Abbe"], year=2015)
    old.highlights = [Highlight(id="h_0001", text="stochastic block model", tags=["method"])]
    save_sidecar(old, proj.open_access / "abbe2017community.json")
    return proj


COLS = [
    {"name": "Dataset", "tag": "dataset"},
    {"name": "Result", "tag": "result"},
    {"name": "My take", "tag": None},
]


# --- storage -----------------------------------------------------------------


def test_matrix_file_sits_outside_literature(tmp_path):
    """It must not land under literature/, or iter_sidecars would load it."""
    proj = _project(tmp_path)
    matrix.save(proj, {"columns": COLS, "cells": {}})

    assert proj.matrix_file.exists()
    assert proj.matrix_file.parent == proj.root
    assert "literature" not in proj.matrix_file.parts
    # Still exactly two papers, not three.
    assert len(list(proj.iter_sidecars())) == 2


def test_missing_and_corrupt_files_degrade_to_empty(tmp_path):
    proj = _project(tmp_path)
    assert matrix.load(proj)["columns"] == []  # no file yet

    proj.matrix_file.write_text("{not json", encoding="utf-8")
    assert matrix.load(proj) == matrix.empty(), "a hand-edited file must survive being wrong"


def test_normalize_drops_junk_and_makes_ids_unique(tmp_path):
    out = matrix.normalize({
        "columns": [
            {"name": "Dataset", "tag": " DataSet "},
            {"name": "Dataset"},          # same slug -> must be disambiguated
            {"name": "   "},              # nameless -> dropped
            "not a column",               # wrong type -> dropped
        ],
        "cells": {"p1": {"dataset": "x", "ghost": "y"}, "p2": {"dataset": "  "}},
    })

    assert [c["id"] for c in out["columns"]] == ["dataset", "dataset-2"]
    assert out["columns"][0]["tag"] == "dataset", "tags are lower-cased like elsewhere"
    assert out["columns"][1]["tag"] is None
    # A cell for a column that no longer exists, and a blank one, are dropped.
    assert out["cells"] == {"p1": {"dataset": "x"}}


# --- derivation ---------------------------------------------------------------


def test_tag_bound_columns_fill_from_highlights(tmp_path):
    proj = _project(tmp_path)
    matrix.save(proj, {"columns": COLS, "cells": {}})

    built = matrix.build(proj)
    rows = {r["paper_id"]: r for r in built["rows"]}
    gcn = rows["kipf2017semi"]["cells"]

    assert gcn["dataset"]["value"] == "we use Cora and Citeseer"
    assert gcn["dataset"]["source"] == "tag"
    # Sources come back so a cell can link to the highlight it came from.
    assert gcn["result"]["highlights"] == [
        {"id": "h_0002", "page": 6, "text": "81.5% accuracy"}
    ]
    # A manual-only column is empty until typed into.
    assert gcn["my-take"] == {"value": "", "source": "", "derived": "", "highlights": []}
    # A paper with none of the tagged highlights just has empty cells.
    assert rows["abbe2017community"]["cells"]["dataset"]["value"] == ""


def test_several_tagged_highlights_join_into_one_cell(tmp_path):
    proj = _project(tmp_path)
    paper = Paper(paper_id="multi2020", title="Multi", authors=["A One"], year=2020)
    paper.highlights = [
        Highlight(id="h_0001", text="Cora", tags=["dataset"]),
        Highlight(id="h_0002", text="Citeseer", tags=["dataset"]),
    ]
    save_sidecar(paper, proj.open_access / "multi2020.json")
    matrix.save(proj, {"columns": COLS, "cells": {}})

    cell = next(r for r in matrix.build(proj)["rows"]
                if r["paper_id"] == "multi2020")["cells"]["dataset"]
    assert cell["value"] == "Cora; Citeseer"
    assert len(cell["highlights"]) == 2


def test_manual_value_overrides_the_derived_one_and_clearing_restores_it(tmp_path):
    proj = _project(tmp_path)
    matrix.save(proj, {"columns": COLS, "cells": {}})

    matrix.set_cell(proj, "kipf2017semi", "dataset", "Cora (corrected)")
    cell = next(r for r in matrix.build(proj)["rows"]
                if r["paper_id"] == "kipf2017semi")["cells"]["dataset"]
    assert cell["value"] == "Cora (corrected)"
    assert cell["source"] == "manual"
    assert cell["derived"] == "we use Cora and Citeseer", "the derived value stays visible"

    matrix.set_cell(proj, "kipf2017semi", "dataset", "")
    cell = next(r for r in matrix.build(proj)["rows"]
                if r["paper_id"] == "kipf2017semi")["cells"]["dataset"]
    assert cell["value"] == "we use Cora and Citeseer"
    assert cell["source"] == "tag"


def test_derived_cells_follow_the_highlights(tmp_path):
    """Derived values are computed on read, so retagging shows up immediately."""
    proj = _project(tmp_path)
    matrix.save(proj, {"columns": COLS, "cells": {}})
    assert "Cora" in matrix.build(proj)["rows"][-1]["cells"]["dataset"]["value"]

    client = TestClient(create_app(proj))
    client.patch("/api/papers/kipf2017semi/highlights/h_0001", json={"tags": []})

    cell = next(r for r in matrix.build(proj)["rows"]
                if r["paper_id"] == "kipf2017semi")["cells"]["dataset"]
    assert cell["value"] == "", "untagging must empty the cell, with no rebuild step"


# --- exports -------------------------------------------------------------------


def _built_with(tmp_path, text):
    proj = Project(tmp_path)
    proj.init()
    paper = Paper(paper_id="x2020", title="T", authors=["Ann Bell"], year=2020)
    paper.highlights = [Highlight(id="h_0001", text=text, tags=["dataset"])]
    save_sidecar(paper, proj.open_access / "x2020.json")
    matrix.save(proj, {"columns": [{"name": "Dataset", "tag": "dataset"}], "cells": {}})
    return matrix.build(proj)


def test_csv_export_quotes_commas_and_quotes(tmp_path):
    out = matrix.to_csv(_built_with(tmp_path, 'Cora, Citeseer and "Pubmed"'))

    assert out.splitlines()[0] == "Paper,Dataset"
    assert '"Cora, Citeseer and ""Pubmed"""' in out
    assert "Bell 2020" in out


def test_markdown_export_escapes_pipes(tmp_path):
    out = matrix.to_markdown(_built_with(tmp_path, "Cora | Citeseer"))

    lines = out.splitlines()
    assert lines[0] == "| Paper | Dataset |"
    assert lines[1] == "| --- | --- |"
    # An unescaped pipe would split the cell and break the table.
    assert r"Cora \| Citeseer" in lines[2]
    assert lines[2].count("|") == 3 + 1  # 3 delimiters + the escaped one


def test_latex_export_escapes_specials(tmp_path):
    out = matrix.to_latex(_built_with(tmp_path, "90% & more_data #1"))

    assert "\\begin{tabular}{ll}" in out
    assert "\\toprule" in out and "\\bottomrule" in out
    assert r"90\% \& more\_data \#1" in out
    assert out.rstrip().endswith("\\end{tabular}")


def test_rows_are_ordered_by_year(tmp_path):
    proj = _project(tmp_path)
    matrix.save(proj, {"columns": COLS, "cells": {}})

    assert [r["year"] for r in matrix.build(proj)["rows"]] == [2015, 2017]


# --- API -------------------------------------------------------------------------


def test_matrix_api_roundtrip(tmp_path):
    proj = _project(tmp_path)
    client = TestClient(create_app(proj))

    assert client.get("/api/matrix").json()["columns"] == []

    built = client.put("/api/matrix/columns", json={"columns": COLS}).json()
    assert [c["name"] for c in built["columns"]] == ["Dataset", "Result", "My take"]

    # Reorder + rename through the same endpoint.
    built = client.put("/api/matrix/columns", json={"columns": [
        {"id": "result", "name": "Accuracy", "tag": "result"},
        {"id": "dataset", "name": "Dataset", "tag": "dataset"},
    ]}).json()
    assert [c["id"] for c in built["columns"]] == ["result", "dataset"]
    assert built["columns"][0]["name"] == "Accuracy"

    r = client.put("/api/matrix/cells/kipf2017semi/dataset", json={"value": "Cora"})
    assert r.status_code == 200
    row = next(x for x in r.json()["rows"] if x["paper_id"] == "kipf2017semi")
    assert row["cells"]["dataset"]["value"] == "Cora"

    # Survives a restart: a fresh app reads the same file.
    fresh = TestClient(create_app(Project(tmp_path)))
    row = next(x for x in fresh.get("/api/matrix").json()["rows"]
               if x["paper_id"] == "kipf2017semi")
    assert row["cells"]["dataset"]["value"] == "Cora"
    assert json.loads(proj.matrix_file.read_text())["cells"] == {
        "kipf2017semi": {"dataset": "Cora"}
    }


def test_matrix_api_rejects_unknown_targets(tmp_path):
    proj = _project(tmp_path)
    client = TestClient(create_app(proj))
    client.put("/api/matrix/columns", json={"columns": COLS})

    assert client.put("/api/matrix/cells/nope/dataset", json={"value": "x"}).status_code == 404
    assert client.put(
        "/api/matrix/cells/kipf2017semi/ghost", json={"value": "x"}
    ).status_code == 404


def test_matrix_export_endpoint(tmp_path):
    proj = _project(tmp_path)
    client = TestClient(create_app(proj))
    client.put("/api/matrix/columns", json={"columns": COLS})

    r = client.get("/api/matrix/export?format=csv")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/csv")
    assert "attachment" in r.headers["content-disposition"]
    assert r.text.splitlines()[0] == "Paper,Dataset,Result,My take"

    assert client.get("/api/matrix/export?format=md").text.startswith("| Paper |")
    assert "tabular" in client.get("/api/matrix/export?format=tex").text
    assert client.get("/api/matrix/export?format=xlsx").status_code == 400
