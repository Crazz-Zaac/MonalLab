"""Notes and research tags on highlights (#57).

Covers the write path (PATCH), tag normalisation, the tag vocabulary endpoint,
backward compatibility of old sidecars, and that a note now contributes to the
semantic payload instead of only standing in for an empty passage.
"""
from __future__ import annotations

import json

import pytest

from monallab import config
from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar
from monallab.web.app import normalize_tags

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402


def _project(tmp_path, highlights=None):
    proj = Project(tmp_path)
    proj.init()
    paper = Paper(paper_id="demo2020", title="Demo", access_tier="open_access")
    paper.highlights = list(highlights or [])
    save_sidecar(paper, proj.open_access / "demo2020.json")
    return proj


def _one(**kw):
    return Highlight(id="h_0001", text="a passage", **kw)


# --- tag normalisation -------------------------------------------------------


def test_normalize_tags_trims_lowercases_and_dedupes():
    assert normalize_tags([" Claim ", "claim", "METHOD", "", "   "]) == ["claim", "method"]
    # Internal whitespace collapses, so "to   cite" can't differ from "to cite".
    assert normalize_tags(["to   cite"]) == ["to cite"]
    # Order of first appearance is kept.
    assert normalize_tags(["result", "claim", "result"]) == ["result", "claim"]


# --- PATCH -------------------------------------------------------------------


def test_patch_sets_note_and_tags_and_persists(tmp_path):
    proj = _project(tmp_path, [_one()])
    client = TestClient(create_app(proj))

    r = client.patch(
        "/api/papers/demo2020/highlights/h_0001",
        json={"note": "contradicts Kipf", "tags": ["Claim", "to-cite"]},
    )
    assert r.status_code == 200
    assert r.json() == {
        # `latex` comes back too, so a corrected equation (#64) can be read back
        # from the same response; it is empty on an ordinary text highlight.
        "id": "h_0001", "note": "contradicts Kipf", "tags": ["claim", "to-cite"],
        "latex": "", "latex_source": "",
    }

    h = load_sidecar(proj.open_access / "demo2020.json").highlights[0]
    assert h.note == "contradicts Kipf"
    assert h.tags == ["claim", "to-cite"]
    assert h.text == "a passage", "editing a note must not touch the passage"


def test_patch_leaves_omitted_fields_alone(tmp_path):
    proj = _project(tmp_path, [_one(note="keep me", tags=["method"])])
    client = TestClient(create_app(proj))

    # Sending only tags must not wipe the note (PATCH, not PUT).
    client.patch("/api/papers/demo2020/highlights/h_0001", json={"tags": ["result"]})
    h = load_sidecar(proj.open_access / "demo2020.json").highlights[0]
    assert h.note == "keep me"
    assert h.tags == ["result"]

    # ...and vice versa.
    client.patch("/api/papers/demo2020/highlights/h_0001", json={"note": "new note"})
    h = load_sidecar(proj.open_access / "demo2020.json").highlights[0]
    assert h.note == "new note"
    assert h.tags == ["result"]


def test_patch_can_clear_explicitly(tmp_path):
    proj = _project(tmp_path, [_one(note="old", tags=["claim"])])
    client = TestClient(create_app(proj))

    client.patch(
        "/api/papers/demo2020/highlights/h_0001", json={"note": "", "tags": []}
    )
    h = load_sidecar(proj.open_access / "demo2020.json").highlights[0]
    assert h.note == ""
    assert h.tags == []


def test_patch_404s_for_unknown_ids(tmp_path):
    client = TestClient(create_app(_project(tmp_path, [_one()])))

    assert client.patch(
        "/api/papers/demo2020/highlights/h_9999", json={"note": "x"}
    ).status_code == 404
    assert client.patch(
        "/api/papers/nope/highlights/h_0001", json={"note": "x"}
    ).status_code == 404


def test_created_highlights_get_normalized_tags(tmp_path):
    proj = _project(tmp_path)
    client = TestClient(create_app(proj))

    client.post(
        "/api/papers/demo2020/highlights",
        json={"text": "some text", "tags": [" Dataset ", "dataset", "RESULT"]},
    )
    h = load_sidecar(proj.open_access / "demo2020.json").highlights[-1]
    assert h.tags == ["dataset", "result"]


# --- tag vocabulary ----------------------------------------------------------


def test_tags_endpoint_lists_vocabulary_and_usage(tmp_path):
    proj = _project(tmp_path, [
        Highlight(id="h_0001", text="x", tags=["claim", "method"]),
        Highlight(id="h_0002", text="y", tags=["claim"]),
    ])
    client = TestClient(create_app(proj))

    got = client.get("/api/tags").json()
    assert got["vocabulary"] == list(config.RESEARCH_TAGS)
    assert "claim" in got["vocabulary"] and "limitation" in got["vocabulary"]
    # Used tags come back most-used first, so the picker can rank them.
    assert got["used"][0] == {"tag": "claim", "count": 2}
    assert {"tag": "method", "count": 1} in got["used"]


# --- backward compatibility --------------------------------------------------


def test_sidecar_without_note_or_tags_still_loads(tmp_path):
    """Old sidecars predate these fields; they must load with sane defaults."""
    proj = Project(tmp_path)
    proj.init()
    legacy = {
        "paper_id": "old2019",
        "title": "Legacy",
        "highlights": [{"id": "h_0001", "text": "no note or tags here"}],
    }
    path = proj.open_access / "old2019.json"
    path.write_text(json.dumps(legacy), encoding="utf-8")

    paper = load_sidecar(path)
    h = paper.highlights[0]
    assert h.note == ""
    assert h.tags == []

    # And it is patchable without a migration step.
    client = TestClient(create_app(proj))
    r = client.patch("/api/papers/old2019/highlights/h_0001", json={"tags": ["claim"]})
    assert r.status_code == 200
    assert load_sidecar(path).highlights[0].tags == ["claim"]


# --- semantic payload --------------------------------------------------------


def test_note_is_embedded_alongside_the_passage():
    from monallab.storage.index import embed_payload

    both = embed_payload(Highlight(id="h", text="a passage", note="my thought"))
    assert "a passage" in both and "my thought" in both, (
        "a note carries meaning the passage doesn't; it must reach the vector"
    )
    # Either alone still works, and an empty highlight stays empty (skipped).
    assert embed_payload(Highlight(id="h", text="only text")) == "only text"
    assert embed_payload(Highlight(id="h", text="", note="only note")) == "only note"
    assert embed_payload(Highlight(id="h", text="  ", note=" ")) == ""


def test_rebuild_embeds_the_note_text(tmp_path, monkeypatch):
    """The payload reaches `embed()` — guards the wiring, not just the helper."""
    import monallab.storage.index as index_mod

    proj = _project(tmp_path, [_one(note="my own phrasing")])
    seen: list[list[str]] = []

    def fake_embed(texts):
        seen.append(list(texts))
        return [[0.0] * config.EMBED_DIM for _ in texts]

    monkeypatch.setattr(index_mod, "embed", fake_embed)
    db = index_mod.connect(proj.index_db)
    index_mod.rebuild(db, proj)

    assert seen, "rebuild should have embedded something"
    assert any("my own phrasing" in t and "a passage" in t for t in seen[0])
