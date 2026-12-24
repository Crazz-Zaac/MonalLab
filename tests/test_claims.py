"""Claims (#102): the literature organised by claim, stored in claims.json,
resolved against the library, and exported as a review outline."""

from __future__ import annotations

import json

import pytest

from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, save_sidecar
from monallab.storage import claims

pytest.importorskip("fastapi")


@pytest.fixture
def proj(tmp_path):
    p = Project(tmp_path)
    p.init()
    save_sidecar(Paper(paper_id="kipf2017semi", title="Semi-supervised classification with GCNs",
                       authors=["Thomas N. Kipf", "Max Welling"], year=2017, highlights=[
                           Highlight(id="h_0001", text="GCNs outperform label propagation", page=6,
                                     tags=["claim"]),
                           Highlight(id="h_0002", text="a first-order approximation", page=2),
                       ]), p.open_access / "kipf2017semi.json")
    save_sidecar(Paper(paper_id="dwivedi2020benchmarking",
                       title="Benchmarking Graph Neural Networks",
                       authors=["Vijay Prakash Dwivedi", "Chaitanya K. Joshi", "Thomas Laurent"],
                       year=2020, highlights=[
                           Highlight(id="h_0001", text="simple GCNs fall behind on larger datasets",
                                     page=9),
                       ]), p.open_access / "dwivedi2020benchmarking.json")
    return p


def _client(proj):
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    return TestClient(create_app(proj))


DOC = {
    "question": "When do GNNs beat simple baselines?",
    "claims": [{
        "id": "c-1", "text": "GCNs beat classical baselines on citation graphs",
        "differ": "Small citation datasets versus larger benchmarks.",
        "gap": "Few results on graphs over a million nodes.",
        "from": {"paper_id": "kipf2017semi", "highlight_id": "h_0001"},
        "links": [
            {"paper_id": "kipf2017semi", "highlight_id": "h_0001", "relation": "supports"},
            {"paper_id": "dwivedi2020benchmarking", "highlight_id": "h_0001",
             "relation": "challenges"},
            {"paper_id": "dwivedi2020benchmarking", "highlight_id": "", "relation": "extends"},
        ],
    }],
}


def test_normalize_keeps_what_is_valid_and_drops_the_rest():
    got = claims.normalize({
        "question": "  Q  ",
        "claims": [
            {"id": "c-1", "text": "A", "links": [
                {"paper_id": "p", "highlight_id": "h_1", "relation": "SUPPORTS"},
                # the same evidence twice
                {"paper_id": "p", "highlight_id": "h_1", "relation": "challenges"},
                {"paper_id": "p", "relation": "agrees"},  # not a relation
                {"relation": "supports"},  # no paper
                "nonsense",
            ]},
            {"id": "c-1", "text": "B"},  # a duplicate id gets a new one
            "nonsense",
        ],
    })
    assert got["question"] == "Q"
    assert [c["text"] for c in got["claims"]] == ["A", "B"]
    assert got["claims"][0]["links"] == [
        {"paper_id": "p", "highlight_id": "h_1", "relation": "supports", "note": ""}]
    assert got["claims"][1]["id"] != "c-1"
    assert claims.normalize("garbage") == claims.empty()


def test_a_corrupt_file_is_an_empty_document(proj):
    claims.path(proj).write_text("{not json", encoding="utf-8")
    assert claims.load(proj) == claims.empty()


def test_saved_as_plain_json_beside_the_matrix(proj):
    claims.save(proj, DOC)
    on_disk = json.loads((proj.root / "claims.json").read_text(encoding="utf-8"))
    assert on_disk["question"] == DOC["question"]
    assert on_disk["claims"][0]["links"][1]["relation"] == "challenges"
    assert "missing" not in json.dumps(on_disk), "only what you entered is stored"


def test_evidence_is_resolved_against_the_library(proj):
    doc = json.loads(json.dumps(DOC))
    doc["claims"][0]["links"].append(
        {"paper_id": "kipf2017semi", "highlight_id": "h_0999", "relation": "supports"})
    claims.save(proj, doc)
    built = claims.build(proj)
    links = built["claims"][0]["links"]
    assert links[0]["cite"] == "Kipf & Welling 2017"
    assert links[0]["text"] == "GCNs outperform label propagation" and links[0]["page"] == 6
    assert links[1]["cite"] == "Dwivedi et al. 2020"
    assert links[2]["text"] == "" and links[2]["title"] == "Benchmarking Graph Neural Networks"
    assert links[3]["missing"] is True, "a deleted highlight shows as missing"


def test_highlights_tagged_claim_are_offered_until_promoted(proj):
    assert [(c["paper_id"], c["highlight_id"]) for c in claims.build(proj)["candidates"]] == [
        ("kipf2017semi", "h_0001")]
    claims.save(proj, DOC)  # c-1 was promoted from it
    assert claims.build(proj)["candidates"] == []


def test_the_markdown_outline_cites_by_bibtex_key(proj):
    claims.save(proj, DOC)
    md = claims.to_markdown(claims.build(proj))
    assert md.startswith("# Literature review outline\n")
    assert "## 1. GCNs beat classical baselines on citation graphs" in md
    assert "**Supports** [@kipf2017semi]" in md
    assert "**Challenges** [@dwivedi2020benchmarking]" in md
    assert "- Kipf & Welling 2017 [@kipf2017semi]: “GCNs outperform label propagation” (p. 6)" in md
    assert "**Why findings differ.** Small citation datasets versus larger benchmarks." in md
    assert "**Gap.** Few results on graphs over a million nodes." in md
    assert md.rstrip().endswith("When do GNNs beat simple baselines?")


def test_the_latex_outline_escapes_text_and_cites_keys(proj):
    doc = json.loads(json.dumps(DOC))
    doc["claims"][0]["text"] = "GCNs beat 100% of baselines & more"
    claims.save(proj, doc)
    tex = claims.to_latex(claims.build(proj))
    assert r"\section{GCNs beat 100\% of baselines \& more}" in tex
    assert r"\paragraph{Supports} \cite{kipf2017semi}" in tex
    assert r"\paragraph{Challenges} \cite{dwivedi2020benchmarking}" in tex
    assert r"\section*{Research question}" in tex


def test_the_endpoints_round_trip_and_export(proj):
    c = _client(proj)
    assert c.get("/api/claims").json()["claims"] == []
    r = c.put("/api/claims", json=DOC)
    assert r.status_code == 200
    assert r.json()["claims"][0]["links"][0]["cite"] == "Kipf & Welling 2017"
    assert c.get("/api/claims").json()["question"] == DOC["question"]
    md = c.get("/api/claims/export", params={"format": "md"})
    assert md.status_code == 200 and "outline.md" in md.headers["content-disposition"]
    assert "[@kipf2017semi]" in md.text
    assert c.get("/api/claims/export", params={"format": "docx"}).status_code == 400


def test_an_unreadable_file_is_kept_aside_not_overwritten(proj):
    # A slip while editing claims.json by hand: the view is empty and says why;
    # the next save sets the file aside instead of replacing the claims in it.
    broken = '{"claims": [{"id": "c-1", "text": "my claim",}]}'
    claims.path(proj).write_text(broken, encoding="utf-8")
    built = claims.build(proj)
    assert built["claims"] == [] and "claims.json could not be read" in built["problem"]

    saved = claims.save(proj, {"claims": [{"text": "a new one"}]})

    aside = proj.root / saved["kept"]
    assert saved["kept"].startswith("claims.json.unreadable-")
    assert aside.read_text(encoding="utf-8") == broken, "kept byte for byte"
    on_disk = json.loads(claims.path(proj).read_text(encoding="utf-8"))
    assert [c["text"] for c in on_disk["claims"]] == ["a new one"]
    assert "problem" not in claims.build(proj)
    assert "kept" not in claims.save(proj, DOC), "a readable file is just replaced"
    assert not list(proj.root.glob(".claims.json.tmp")), "no temporary file left"


def test_the_put_endpoint_says_where_an_unreadable_file_went(proj):
    claims.path(proj).write_text("{not json", encoding="utf-8")
    client = _client(proj)
    assert "problem" in client.get("/api/claims").json()

    out = client.put("/api/claims", json={"claims": [{"text": "x"}]}).json()

    assert out["kept"].startswith("claims.json.unreadable-")
    assert (proj.root / out["kept"]).read_text(encoding="utf-8") == "{not json"
    assert "problem" not in out
