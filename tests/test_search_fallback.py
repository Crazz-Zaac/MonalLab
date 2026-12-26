"""Search that works without Ollama, and says when it is degraded.

Keyword search is built from the sidecars alone, stems words ("benchmark"
finds "benchmarking"), stays current as highlights are saved, and is what
search by meaning falls back to, with the reason, when Ollama is off or
nothing is indexed by meaning yet. /api/status reports Ollama and the index in
one place.
"""
from __future__ import annotations

import pytest

pytest.importorskip("sqlite_vec")

from monallab import config  # noqa: E402
from monallab.core.project import Project  # noqa: E402
from monallab.llm import embeddings  # noqa: E402
from monallab.llm.embeddings import EmbeddingError  # noqa: E402
from monallab.schemas import Highlight, Paper, save_sidecar  # noqa: E402
from monallab.storage import index as index_mod  # noqa: E402

TEXTS = [
    ("h_0001", "We benchmarked eleven methods on simulated data.", ""),
    ("h_0002", "A good benchmarking study is neutral.", "the core guideline"),
    ("h_0003", "Trajectory inference methods differ in topology.", ""),
]


def _project(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    paper = Paper(paper_id="weber2019", title="Essential guidelines", access_tier="open_access",
                  highlights=[Highlight(id=i, text=t, note=n, page=1) for i, t, n in TEXTS])
    save_sidecar(paper, proj.open_access / "weber2019.json")
    return proj


def _down(_texts, **kw):
    raise EmbeddingError("Could not reach Ollama at http://localhost:11434")


def _up(texts, **kw):
    return [[0.1] * config.EMBED_DIM for _ in texts]


def _keyword(proj, q):
    db = index_mod.connect(proj.index_db)
    try:
        return [r[-1] for r in index_mod.search_keyword(db, q, k=10)]
    finally:
        db.close()


def test_keyword_search_is_built_without_ollama(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    monkeypatch.setattr(index_mod, "embed", _down)
    db = index_mod.connect(proj.index_db)
    try:
        out = index_mod.rebuild_index(db, proj)
    finally:
        db.close()
    assert out["indexed"] == 3 and out["vectors"] == 0
    assert "Could not reach Ollama" in out["note"]
    assert _keyword(proj, "topology") == ["h_0003"]


def test_keyword_search_stems_words(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    monkeypatch.setattr(index_mod, "embed", _down)
    db = index_mod.connect(proj.index_db)
    index_mod.rebuild_index(db, proj)
    db.close()
    # "benchmark" finds "benchmarked" and "benchmarking"; notes are searched too.
    assert sorted(_keyword(proj, "benchmark")) == ["h_0001", "h_0002"]
    assert _keyword(proj, "guidelines") == ["h_0002"]


def test_an_old_keyword_table_is_upgraded_and_refilled(tmp_path):
    proj = _project(tmp_path)
    import sqlite3

    import sqlite_vec

    # An index made before stemming: the same tables, an unstemmed keyword table.
    db = sqlite3.connect(str(proj.index_db))
    db.enable_load_extension(True)
    sqlite_vec.load(db)
    db.execute("CREATE TABLE highlights (rowid INTEGER PRIMARY KEY AUTOINCREMENT, "
               "paper_id TEXT, highlight_id TEXT, text TEXT, note TEXT, page INTEGER, "
               "color TEXT, tags TEXT, title TEXT, authors TEXT, year INTEGER, venue TEXT, "
               "doi TEXT, access_tier TEXT, created_at TEXT, UNIQUE(paper_id, highlight_id))")
    db.execute("CREATE VIRTUAL TABLE fts_highlights USING fts5(text, note)")
    for i, (hid, text, note) in enumerate(TEXTS, 1):
        db.execute("INSERT INTO highlights (rowid, paper_id, highlight_id, text, note, tags, "
                   "access_tier) VALUES (?, 'weber2019', ?, ?, ?, '', 'open_access')",
                   (i, hid, text, note))
        db.execute("INSERT INTO fts_highlights(rowid, text, note) VALUES (?, ?, ?)",
                   (i, text, note))
    db.commit()
    unstemmed = "SELECT count(*) FROM fts_highlights WHERE fts_highlights MATCH 'benchmark'"
    assert db.execute(unstemmed).fetchone()[0] == 0
    db.close()

    assert sorted(_keyword(proj, "benchmark")) == ["h_0001", "h_0002"], "connect() upgraded it"
    db = index_mod.connect(proj.index_db)
    sql = db.execute("SELECT sql FROM sqlite_master WHERE name='fts_highlights'").fetchone()[0]
    assert "porter" in sql
    assert db.execute("SELECT count(*) FROM fts_highlights").fetchone()[0] == 3
    db.close()


# --- the web API ------------------------------------------------------------------------------

def _client(proj):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    return TestClient(create_app(proj))


def test_search_by_meaning_falls_back_to_keyword_and_says_why(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    client = _client(proj)
    monkeypatch.setattr(index_mod, "embed", _down)
    monkeypatch.setattr(index_mod, "embed_one", lambda *a, **kw: _down(a))

    empty = client.get("/api/search", params={"q": "benchmark"}).json()
    assert empty["indexed"] == 0 and empty["results"] == []

    out = client.post("/api/reindex").json()
    assert out["indexed"] == 3 and out["vectors"] == 0 and "Ollama" in out["note"], "no 503"

    got = client.get("/api/search", params={"q": "benchmark"}).json()
    assert got["mode"] == "keyword" and got["fallback"] == "no-vectors"
    assert sorted(r["id"] for r in got["results"]) == ["h_0001", "h_0002"]

    # With vectors but Ollama off now: the query can't be embedded.
    monkeypatch.setattr(index_mod, "embed", _up)
    client.post("/api/reindex")
    monkeypatch.setattr(index_mod, "embed", _down)
    got = client.get("/api/search", params={"q": "topology"}).json()
    assert got["mode"] == "keyword" and got["fallback"] == "ollama"
    assert [r["id"] for r in got["results"]] == ["h_0003"]
    assert "Could not reach Ollama" in got["note"]

    kw = client.get("/api/search", params={"q": "nothing like it", "mode": "keyword"}).json()
    assert kw == {"results": [], "mode": "keyword", "fallback": None, "note": "", "indexed": 3}


def test_a_saved_highlight_is_searchable_at_once(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    client = _client(proj)
    monkeypatch.setattr(index_mod, "embed", _down)
    client.post("/api/reindex")
    hid = client.post("/api/papers/weber2019/highlights", json={
        "text": "Parameter tuning favours the authors' own method.", "page": 4}).json()["id"]
    assert _keyword(proj, "tuning") == [hid], "keyword search, without a Reindex or Ollama"

    # An edit reaches search too: the note is searchable, and the old text row is gone.
    client.patch(f"/api/papers/weber2019/highlights/{hid}", json={"note": "self-assessment trap"})
    assert _keyword(proj, "trap") == [hid]
    assert _keyword(proj, "tuning") == [hid]
    db = index_mod.connect(proj.index_db)
    rows = db.execute("SELECT count(*) FROM highlights WHERE highlight_id = ?", (hid,))
    assert rows.fetchone()[0] == 1
    db.close()

    # With Ollama up, it gets its vector as well.
    monkeypatch.setattr(index_mod, "embed", _up)
    hid2 = client.post("/api/papers/weber2019/highlights",
                       json={"text": "Datasets should vary.", "page": 5}).json()["id"]
    db = index_mod.connect(proj.index_db)
    try:
        rid = db.execute("SELECT rowid FROM highlights WHERE highlight_id = ?",
                         (hid2,)).fetchone()[0]
        vec = db.execute("SELECT count(*) FROM vec_highlights WHERE rowid = ?", (rid,))
        assert vec.fetchone()[0] == 1
    finally:
        db.close()


def test_status_reports_ollama_the_index_and_the_library(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    client = _client(proj)
    monkeypatch.setattr(index_mod, "embed", _down)
    monkeypatch.setattr(embeddings, "status", lambda timeout=1.5: {
        "state": "off", "url": "http://localhost:11434", "model": "nomic-embed-text", "models": []})
    client.post("/api/reindex")
    st = client.get("/api/status").json()
    assert st["ollama"]["state"] == "off"
    assert st["index"] == {"highlights": 3, "keyword": 3, "vectors": 0, "error": "",
                           "outdated": False}
    assert st["library"]["papers"] == 1 and st["library"]["root"] == str(proj.root)
    assert st["trash_days"] == config.TRASH_DAYS and st["trash_items"] == 0


def test_ollama_status_tells_off_running_and_model_missing(monkeypatch):
    import io
    import json
    import urllib.error

    class Ctx(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def urlopen_with(models):
        body = json.dumps({"models": [{"name": m} for m in models]}).encode()
        return lambda url, timeout: Ctx(body)

    monkeypatch.setattr(embeddings.urllib.request, "urlopen",
                        urlopen_with(["nomic-embed-text:latest", "llama3"]))
    assert embeddings.status()["state"] == "running"
    monkeypatch.setattr(embeddings.urllib.request, "urlopen", urlopen_with(["llama3"]))
    assert embeddings.status()["state"] == "model-missing"

    def refused(url, timeout):
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(embeddings.urllib.request, "urlopen", refused)
    assert embeddings.status() == {"state": "off", "url": config.OLLAMA_URL,
                                   "model": config.EMBED_MODEL, "models": []}


def test_a_save_overtaken_while_embedding_leaves_no_stray_vector(tmp_path, monkeypatch):
    """Two quick saves of one highlight (add, then edit) index it twice, after
    each response. If the second replaces the row while the first is still
    waiting on Ollama, the first's vector must not land on the gone row."""
    proj = _project(tmp_path)
    monkeypatch.setattr(index_mod, "embed", _down)
    db = index_mod.connect(proj.index_db)
    index_mod.rebuild_index(db, proj)  # keyword rows only
    paper = Paper(paper_id="weber2019", title="Essential guidelines", access_tier="open_access",
                  highlights=[Highlight(id="h_0001", text="We benchmarked it.", page=1)])
    h = paper.highlights[0]

    def overtaken(texts, **kw):
        other = index_mod.connect(proj.index_db)  # the second save, in its own request
        try:
            index_mod.forget_one(other, "weber2019", "h_0001")
            index_mod._insert_row(other, paper, h)
            other.commit()
        finally:
            other.close()
        return _up(texts)

    monkeypatch.setattr(index_mod, "embed", overtaken)
    try:
        out = index_mod.index_one(db, paper, h)
        assert out["vector"] is False
        orphans = db.execute(
            "SELECT count(*) FROM vec_highlights WHERE rowid NOT IN (SELECT rowid FROM highlights)")
        assert orphans.fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM highlights WHERE highlight_id = 'h_0001'"
                          ).fetchone()[0] == 1
    finally:
        db.close()
