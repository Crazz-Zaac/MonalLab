"""Regression tests for FTS keyword-query building.

Pure-function tests — importing monallab.storage.index does not require
sqlite-vec or Ollama (those are imported lazily inside functions).
"""
from monallab.storage.index import _fts_match


def test_fts_match_quotes_terms_and_neutralizes_operators():
    # "long-range dependencies" previously crashed FTS5: no such column: range
    assert _fts_match("long-range dependencies") == '"long" "range" "dependencies"'


def test_fts_match_single_term():
    assert _fts_match("attention") == '"attention"'


def test_fts_match_returns_none_for_no_tokens():
    assert _fts_match("") is None
    assert _fts_match("   -  :  *  ") is None


def _insert_highlight(db, rowid_text, paper_id, page, tier, text, with_vector):
    """Insert one highlight row (and optionally its vector) without embedding."""
    import sqlite_vec

    from monallab import config

    cur = db.execute(
        "INSERT INTO highlights (paper_id, highlight_id, text, note, page, color, "
        "tags, title, authors, year, venue, doi, access_tier, created_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (paper_id, rowid_text, text, "", page, "yellow", "", "T", "", 0, "", "",
         tier, "2020-01-01T00:00:00Z"),
    )
    rid = cur.lastrowid
    if with_vector:
        db.execute(
            "INSERT INTO vec_highlights(rowid, embedding) VALUES (?, ?)",
            (rid, sqlite_vec.serialize_float32([0.0] * config.EMBED_DIM)),
        )
    db.execute(
        "INSERT INTO fts_highlights(rowid, text, note) VALUES (?, ?, ?)",
        (rid, text, ""),
    )


def test_index_overview_counts_and_vector_flag(tmp_path):
    from monallab import config
    from monallab.storage.index import connect, index_overview

    db = connect(tmp_path / "index.db")
    try:
        _insert_highlight(db, "h_0001", "p1", 3, "open_access", "alpha", True)
        _insert_highlight(db, "h_0002", "p2", None, "private", "beta", False)
        db.commit()
        info = index_overview(db)
    finally:
        db.close()

    # Two highlights + two fts rows, but only one got a vector.
    assert info["counts"] == {"highlights": 2, "vectors": 1, "fts": 2}
    assert info["dim"] == config.EMBED_DIM

    by_paper = {r["paper_id"]: r for r in info["rows"]}
    assert by_paper["p1"]["has_vector"] is True
    assert by_paper["p1"]["page"] == 3
    assert by_paper["p1"]["tier"] == "open_access"
    assert by_paper["p1"]["snippet"] == "alpha"
    assert by_paper["p2"]["has_vector"] is False
