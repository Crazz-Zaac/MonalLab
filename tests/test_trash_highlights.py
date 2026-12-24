"""Deleted highlights go to the trash, and the trash forgets after 30 days.

A highlight deleted in the app (Reader or Highlights page) leaves its paper
and search but is kept as a trash entry: Undo or the Trash page puts it back
where it was. Every entry (paper, PDF or highlight) is deleted for good once
it is older than ``config.TRASH_DAYS``; until then nothing is unlinked.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from monallab import config
from monallab.core import trash
from monallab.schemas import load_sidecar
from test_trash import _index_with, _project


def _ids(proj):
    return [h.id for h in load_sidecar(proj.open_access / "kipf2017.json").highlights]


def test_a_deleted_highlight_is_kept_in_the_trash_with_everything_about_it(tmp_path):
    proj, _base = _project(tmp_path)
    out = trash.delete_highlight(proj, "kipf2017", "h_0002")
    assert _ids(proj) == ["h_0001", "h_0003"]
    assert out["kind"] == "highlight" and out["title"] == "GCN" and out["position"] == 1
    assert out["highlight"]["note"] == "key idea"
    assert out["n_highlights"] == 2
    [listed] = trash.list_trash(proj)
    assert listed["entry"] == out["entry"]
    assert listed["highlight"]["text"] == "renormalisation trick"


def test_restoring_puts_it_back_where_it_was(tmp_path, monkeypatch):
    proj, _base = _project(tmp_path)
    entry = trash.delete_highlight(proj, "kipf2017", "h_0002")["entry"]
    out = trash.restore(proj, entry)
    assert _ids(proj) == ["h_0001", "h_0002", "h_0003"]
    assert load_sidecar(proj.open_access / "kipf2017.json").highlights[1].note == "key idea"
    assert out["restored"] == ["h_0002"]
    assert trash.list_trash(proj) == []


def test_a_restored_highlight_is_searchable_again(tmp_path, monkeypatch):
    pytest.importorskip("sqlite_vec")
    from monallab.storage import index as index_mod
    from monallab.storage.index import connect, search_keyword

    proj, _base = _project(tmp_path)
    _index_with(proj, [("kipf2017", "h_0001", "graph convolution"),
                       ("kipf2017", "h_0002", "renormalisation trick")]).close()
    entry = trash.delete_highlight(proj, "kipf2017", "h_0002")["entry"]
    monkeypatch.setattr(index_mod, "embed",
                        lambda texts, **kw: [[0.2] * config.EMBED_DIM for _ in texts])
    out = trash.restore(proj, entry)
    assert out["index"] == {"added": 1, "vector": True, "note": ""}
    db = connect(proj.index_db)
    try:
        assert [r[-1] for r in search_keyword(db, "renormalisation")] == ["h_0002"]
        for table in ("highlights", "vec_highlights", "fts_highlights"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 2, table
    finally:
        db.close()


def test_without_ollama_it_comes_back_and_says_reindex(tmp_path, monkeypatch):
    pytest.importorskip("sqlite_vec")
    from monallab.storage import index as index_mod

    proj, _base = _project(tmp_path)
    _index_with(proj, [("kipf2017", "h_0001", "graph convolution")]).close()
    entry = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]

    from monallab.llm.embeddings import EmbeddingError

    def down(_texts, **kw):
        raise EmbeddingError("Could not reach Ollama")

    monkeypatch.setattr(index_mod, "embed", down)
    out = trash.restore(proj, entry)
    assert "h_0001" in _ids(proj)
    # Searchable by keyword straight away; by meaning after a Reindex.
    assert out["index"]["added"] == 1 and out["index"]["vector"] is False
    assert "Reindex" in out["index"]["note"]


def test_restore_refuses_a_duplicate_and_a_missing_paper(tmp_path):
    proj, _base = _project(tmp_path)
    entry = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]
    # A highlight with the same id came back meanwhile (e.g. a re-import).
    from monallab.schemas import Highlight, save_sidecar

    paper = load_sidecar(proj.open_access / "kipf2017.json")
    paper.highlights.append(Highlight(id="h_0001", text="again"))
    save_sidecar(paper, proj.open_access / "kipf2017.json")
    with pytest.raises(trash.RestoreConflict):
        trash.restore(proj, entry)
    assert [m["entry"] for m in trash.list_trash(proj)] == [entry], "the entry stays"

    # Its paper is in the trash itself: restore that first.
    paper.highlights.pop()
    save_sidecar(paper, proj.open_access / "kipf2017.json")
    trash.delete(proj, "kipf2017", pdf_only=False)
    with pytest.raises(trash.TrashError, match="restore it first"):
        trash.restore(proj, entry)


def test_unknown_highlights_and_papers_are_key_errors(tmp_path):
    proj, _base = _project(tmp_path)
    with pytest.raises(KeyError):
        trash.delete_highlight(proj, "kipf2017", "h_9999")
    with pytest.raises(KeyError):
        trash.delete_highlight(proj, "nobody2020", "h_0001")
    assert trash.list_trash(proj) == []


def test_entries_older_than_30_days_are_deleted_for_good(tmp_path):
    proj, _base = _project(tmp_path)
    old = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]
    paper = trash.delete(proj, "kipf2017", pdf_only=True)["entry"]
    now = datetime.now(timezone.utc)
    # Both shown, each with when it goes for good.
    listed = {m["entry"]: m for m in trash.list_trash(proj)}
    expires = datetime.fromisoformat(listed[old]["expires_at"])
    assert timedelta(days=29, hours=23) < expires - now <= timedelta(days=30)

    # Age one of them past the limit: the next listing deletes it, not the other.
    d = trash.trash_root(proj) / old
    m = trash._manifest(d)
    m["deleted_at"] = (now - timedelta(days=31)).isoformat()
    (d / trash.MANIFEST).write_text(__import__("json").dumps(m), encoding="utf-8")
    assert [x["entry"] for x in trash.list_trash(proj)] == [paper]
    assert not d.exists()


def test_purge_keeps_entries_it_cannot_date_and_can_be_turned_off(tmp_path, monkeypatch):
    proj, _base = _project(tmp_path)
    entry = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]
    later = datetime.now(timezone.utc) + timedelta(days=45)
    monkeypatch.setattr(config, "TRASH_DAYS", 0)
    assert trash.purge_expired(proj, now=later) == [], "0 days: keep until emptied by hand"
    monkeypatch.setattr(config, "TRASH_DAYS", 30)
    d = trash.trash_root(proj) / entry
    m = trash._manifest(d)
    m["deleted_at"] = "not a date"
    (d / trash.MANIFEST).write_text(__import__("json").dumps(m), encoding="utf-8")
    assert trash.purge_expired(proj, now=later) == []
    assert d.exists()


def test_the_api_trashes_a_highlight_and_restores_it(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    proj, _base = _project(tmp_path)
    client = TestClient(create_app(proj))
    out = client.delete("/api/papers/kipf2017/highlights/h_0003").json()
    assert out["kind"] == "highlight" and out["n_highlights"] == 2
    assert [m["entry"] for m in client.get("/api/trash").json()] == [out["entry"]]
    back = client.post(f"/api/trash/{out['entry']}/restore").json()
    assert back["kind"] == "highlight" and _ids(proj)[-1] == "h_0003"
    assert client.delete("/api/papers/kipf2017/highlights/h_9999").status_code == 404


def test_the_app_purges_expired_entries_when_it_starts(tmp_path):
    pytest.importorskip("fastapi")
    from monallab.web import create_app

    proj, _base = _project(tmp_path)
    entry = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]
    d = trash.trash_root(proj) / entry
    m = trash._manifest(d)
    m["deleted_at"] = (datetime.now(timezone.utc) - timedelta(days=40)).isoformat()
    (d / trash.MANIFEST).write_text(__import__("json").dumps(m), encoding="utf-8")
    create_app(proj)
    assert not d.exists()


def test_the_cli_lists_and_restores_a_highlight_entry(tmp_path, monkeypatch, capsys):
    from monallab import cli

    proj, _base = _project(tmp_path)
    monkeypatch.chdir(proj.root)
    entry = trash.delete_highlight(proj, "kipf2017", "h_0002")["entry"]
    cli.main(["trash", "list"])
    out = capsys.readouterr().out
    assert entry in out
    assert "highlight from GCN, p. 3: “renormalisation trick”" in out
    assert "gone for good after" in out
    cli.main(["trash", "restore", entry])
    assert "restored highlight h_0002 to GCN" in capsys.readouterr().out
    assert "h_0002" in _ids(proj)


def test_taking_back_a_mark_just_made_skips_the_trash(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    proj, _base = _project(tmp_path)
    client = TestClient(create_app(proj))
    out = client.delete("/api/papers/kipf2017/highlights/h_0001?permanent=true").json()
    assert out["entry"] is None
    assert "h_0001" not in _ids(proj)
    assert client.get("/api/trash").json() == []


def test_a_new_highlight_never_takes_the_id_of_one_in_the_trash(tmp_path):
    # Ids are one past the highest in the paper. Without the trash in view,
    # deleting the newest highlight and making another handed out its id again:
    # the old one could then not be restored, and anything linked to it (a
    # claim) would point at the new one.
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    proj, _base = _project(tmp_path)
    client = TestClient(create_app(proj))
    gone = client.delete("/api/papers/kipf2017/highlights/h_0003").json()
    new = client.post("/api/papers/kipf2017/highlights",
                      json={"text": "a later passage", "page": 2}).json()
    assert new["id"] == "h_0004"
    back = client.post(f"/api/trash/{gone['entry']}/restore")
    assert back.status_code == 200
    assert _ids(proj) == ["h_0001", "h_0002", "h_0003", "h_0004"]
    # Taken back with Ctrl+Z (no trash entry), the id is free again.
    mark = client.post("/api/papers/kipf2017/highlights",
                       json={"text": "oops", "page": 2}).json()["id"]
    client.delete(f"/api/papers/kipf2017/highlights/{mark}?permanent=true")
    assert client.post("/api/papers/kipf2017/highlights",
                       json={"text": "again", "page": 2}).json()["id"] == mark


def test_the_cli_add_skips_ids_in_the_trash_too(tmp_path):
    proj, _base = _project(tmp_path)
    trash.delete_highlight(proj, "kipf2017", "h_0003")
    paper = load_sidecar(proj.open_access / "kipf2017.json")
    assert paper.next_highlight_id() == "h_0003", "the model alone cannot know"
    assert paper.next_highlight_id(taken=trash.trashed_highlight_ids(proj, "kipf2017")) == "h_0004"


def test_monal_add_skips_ids_in_the_trash(tmp_path, monkeypatch):
    from monallab import cli

    proj, base = _project(tmp_path)
    trash.delete_highlight(proj, "kipf2017", "h_0003")
    monkeypatch.chdir(base)
    sidecar = str(proj.open_access / "kipf2017.json")
    cli.main(["add", sidecar, "--text", "a later passage", "--page", "2"])
    assert _ids(proj) == ["h_0001", "h_0002", "h_0004"]


def test_only_the_papers_own_trashed_highlights_count(tmp_path):
    from monallab.schemas import Highlight, Paper, save_sidecar

    proj, base = _project(tmp_path)
    other = Paper(paper_id="vaswani2017", title="Attention", access_tier="open_access",
                  highlights=[Highlight(id="h_0009", text="attention", page=1)])
    save_sidecar(other, base / "vaswani2017.json")
    trash.delete_highlight(proj, "vaswani2017", "h_0009")
    trash.delete_highlight(proj, "kipf2017", "h_0002")
    assert trash.trashed_highlight_ids(proj, "kipf2017") == ["h_0002"]
    assert trash.trashed_highlight_ids(proj, "vaswani2017") == ["h_0009"]
    paper = load_sidecar(proj.open_access / "kipf2017.json")
    assert paper.next_highlight_id(trash.trashed_highlight_ids(proj, "kipf2017")) == "h_0004"
