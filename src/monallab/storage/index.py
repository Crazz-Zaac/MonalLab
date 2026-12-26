"""SQLite + sqlite-vec index — one rebuildable file at <project>/.monal/index.db.

Everything here is a cache that can be reconstructed from the JSON sidecars on
disk; the index is never the source of truth. Vectors, metadata, and an FTS5
keyword table all live in a single SQLite file (the local-first ideal), so you
can A/B semantic vs keyword search over the exact same highlights.
"""
from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path

from .. import config
from ..llm.embeddings import EmbeddingError, embed, embed_one, task_prefixes
from ..schemas import load_sidecar


def connect(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(str(db_path))
    db.enable_load_extension(True)
    import sqlite_vec

    sqlite_vec.load(db)
    db.enable_load_extension(False)
    _ensure_schema(db)
    return db


def _ensure_schema(db: sqlite3.Connection) -> None:
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS highlights (
            rowid        INTEGER PRIMARY KEY AUTOINCREMENT,
            paper_id     TEXT,
            highlight_id TEXT,
            text         TEXT,
            note         TEXT,
            page         INTEGER,
            color        TEXT,
            tags         TEXT,
            title        TEXT,
            authors      TEXT,
            year         INTEGER,
            venue        TEXT,
            doi          TEXT,
            access_tier  TEXT,
            created_at   TEXT,
            UNIQUE(paper_id, highlight_id)
        )
        """
    )
    db.execute(
        f"CREATE VIRTUAL TABLE IF NOT EXISTS vec_highlights "
        f"USING vec0(embedding float[{config.EMBED_DIM}])"
    )
    _ensure_fts(db)
    db.execute("CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT)")
    db.commit()


# --- how the vectors were made (#116) ---------------------------------------------
# A query only compares well with passages embedded the same way: the same model
# and the same task prefixes. The index records that ("embedding" in
# index_meta), and both the query and any one highlight added later follow it,
# so an index built before the prefixes existed keeps working as it was until
# a Reindex rebuilds it the current way.

def current_embedding() -> dict:
    p = task_prefixes()
    return {"model": config.EMBED_MODEL, "query": p["query"], "document": p["document"]}


def stored_embedding(db: sqlite3.Connection) -> dict:
    """How this index's vectors were made. No record and no vectors: the current
    way (nothing to stay compatible with); no record but vectors: the old way,
    no prefixes, as every index was before #116."""
    row = db.execute("SELECT value FROM index_meta WHERE key = 'embedding'").fetchone()
    if row:
        try:
            got = json.loads(row[0])
            if isinstance(got, dict):
                return {"model": str(got.get("model", "")), "query": str(got.get("query", "")),
                        "document": str(got.get("document", ""))}
        except ValueError:
            pass
    if db.execute("SELECT COUNT(*) FROM vec_highlights").fetchone()[0]:
        return {"model": config.EMBED_MODEL, "query": "", "document": ""}
    return current_embedding()


def _record_embedding(db: sqlite3.Connection, how: dict | None) -> None:
    if how is None:
        db.execute("DELETE FROM index_meta WHERE key = 'embedding'")
    else:
        db.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES ('embedding', ?)",
                   (json.dumps(how),))


def embedding_outdated(db: sqlite3.Connection) -> bool:
    """True when the index has vectors made another way than the current one:
    a Reindex would improve search by meaning."""
    if not db.execute("SELECT COUNT(*) FROM vec_highlights").fetchone()[0]:
        return False
    return stored_embedding(db) != current_embedding()


# The keyword table stems words (Porter), so "benchmark" finds "benchmarking"
# and "benchmarks"; remove_diacritics so "naive" finds "naïve".
FTS_TOKENIZE = "porter unicode61 remove_diacritics 2"


def _ensure_fts(db: sqlite3.Connection) -> None:
    """Create the keyword table, or upgrade one made before it stemmed words.

    The upgrade refills it from the highlight rows already in the index, so it
    needs no Ollama and no sidecars: the same rowids, now stemmed.
    """
    row = db.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='fts_highlights'"
    ).fetchone()
    if row and "porter" in (row[0] or ""):
        return
    if row:
        db.execute("DROP TABLE fts_highlights")
    db.execute(
        "CREATE VIRTUAL TABLE fts_highlights USING fts5(text, note, "
        f"tokenize='{FTS_TOKENIZE}')"
    )
    if row:
        # An ink mark's keyword text is its tags (see fts_text).
        db.execute(
            "INSERT INTO fts_highlights(rowid, text, note) SELECT rowid, "
            "CASE WHEN COALESCE(text, '') = '' THEN REPLACE(COALESCE(tags, ''), ',', ' ') "
            "ELSE text END, COALESCE(note, '') FROM highlights"
        )


def embed_payload(h) -> str:
    """The text embedded for one highlight: the passage *and* the note.

    A note is the researcher's own words about the passage, so it carries
    meaning the passage itself doesn't ("this contradicts Kipf"). Treating it
    only as a stand-in for an empty passage — as this did before — meant a
    highlight with both contributed nothing of the note to its vector, and
    searching for your own phrasing couldn't find it.

    An ink mark (#120) has no text, so it is indexed by its note and its tags
    (#123): "circled: ablation, baseline" is how you'd look for it. A mark with
    neither is skipped (an empty payload).
    """
    if getattr(h, "kind", "text") == "ink":
        tags = ", ".join(t for t in h.tags if t.strip())
        parts = (h.note.strip(), f"tags: {tags}" if tags else "")
        return "\n\n".join(part for part in parts if part)
    return "\n\n".join(part for part in (h.text.strip(), h.note.strip()) if part)


def fts_text(h) -> str:
    """The keyword index's text column: the passage, or an ink mark's tags."""
    if getattr(h, "kind", "text") == "ink":
        return " ".join(h.tags)
    return h.text


def rebuild_index(db: sqlite3.Connection, project) -> dict:
    """Clear and rebuild the whole index from the sidecars on disk.

    Keyword search first, needing nothing but the sidecars; then search by
    meaning, which needs Ollama to embed every highlight. Ollama being off (or
    its model missing) leaves keyword search complete and says so in ``note``,
    rather than leaving both empty.

    Returns ``{"indexed": n, "vectors": m, "note": ""}``.
    """
    import sqlite_vec

    db.execute("DELETE FROM highlights")
    db.execute("DELETE FROM vec_highlights")
    db.execute("DELETE FROM fts_highlights")
    _record_embedding(db, None)  # no vectors: rebuilt the current way below
    db.commit()

    rows: list[tuple] = []
    for sidecar, tier in project.iter_sidecars():
        paper = load_sidecar(sidecar)
        paper.access_tier = tier  # folder is the source of truth for tier
        for h in paper.highlights:
            if not h.in_lists:
                continue  # page-only ink markup isn't a highlight to search for
            payload = embed_payload(h)
            if not payload:
                continue
            rows.append((paper, h, payload))

    rowids = [_insert_row(db, paper, h) for paper, h, _payload in rows]
    db.commit()
    if not rows:
        return {"indexed": 0, "vectors": 0, "note": ""}

    how = current_embedding()
    try:
        vectors = embed([how["document"] + payload for _p, _h, payload in rows])
    except EmbeddingError as e:
        return {"indexed": len(rows), "vectors": 0, "note": str(e)}
    for rid, vec in zip(rowids, vectors):
        db.execute(
            "INSERT INTO vec_highlights(rowid, embedding) VALUES (?, ?)",
            (rid, sqlite_vec.serialize_float32(vec)),
        )
    _record_embedding(db, how)
    db.commit()
    return {"indexed": len(rows), "vectors": len(vectors), "note": ""}


def rebuild(db: sqlite3.Connection, project) -> int:
    """Rebuild everything; raises EmbeddingError if search by meaning couldn't be
    built (keyword search is built by then all the same)."""
    out = rebuild_index(db, project)
    if out["note"]:
        raise EmbeddingError(out["note"])
    return out["indexed"]


def _insert_row(db: sqlite3.Connection, paper, h) -> int:
    """One highlight's row and its keyword entry; returns the rowid."""
    cur = db.execute(
        """
        INSERT INTO highlights
            (paper_id, highlight_id, text, note, page, color, tags,
             title, authors, year, venue, doi, access_tier, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        (
            paper.paper_id, h.id, h.text, h.note, h.page, h.color,
            ",".join(h.tags), paper.title, ", ".join(paper.authors),
            paper.year, paper.venue, paper.doi, paper.access_tier, h.created_at,
        ),
    )
    rid = cur.lastrowid
    db.execute(
        "INSERT INTO fts_highlights(rowid, text, note) VALUES (?, ?, ?)",
        (rid, fts_text(h), h.note),
    )
    return rid


def forget_one(db: sqlite3.Connection, paper_id: str, highlight_id: str) -> int:
    """Drop one highlight from all three tables; returns how many rows went."""
    old = [r[0] for r in db.execute(
        "SELECT rowid FROM highlights WHERE paper_id = ? AND highlight_id = ?",
        (paper_id, highlight_id))]
    for table in ("vec_highlights", "fts_highlights", "highlights"):
        db.executemany(f"DELETE FROM {table} WHERE rowid = ?", [(r,) for r in old])
    return len(old)


def index_one(db: sqlite3.Connection, paper, h, *, timeout: float = 120) -> dict:
    """Add or refresh one highlight: keyword search always, by meaning if Ollama
    answers (within ``timeout`` seconds).

    Returns ``{"added": 0|1, "vector": bool, "note": ""}``; ``note`` says why
    there is no vector. A highlight with nothing to index, or a page-only mark,
    is dropped from the index instead (added 0).
    """
    import sqlite_vec

    forget_one(db, paper.paper_id, h.id)  # a stale row would be found twice
    payload = embed_payload(h)
    if not payload or not h.in_lists:
        db.commit()
        return {"added": 0, "vector": False, "note": ""}
    rid = _insert_row(db, paper, h)
    db.commit()
    how = stored_embedding(db)  # the same way as the vectors already there
    try:
        [vec] = embed([how["document"] + payload], timeout=timeout)
    except EmbeddingError as e:
        return {"added": 1, "vector": False, "note": str(e)}
    # Embedding takes a while, and another save of this highlight may have
    # replaced its row meanwhile (a quick edit after adding it): a vector for
    # the gone row would only linger, counted but never found.
    if db.execute("SELECT 1 FROM highlights WHERE rowid = ?", (rid,)).fetchone() is None:
        return {"added": 1, "vector": False, "note": "replaced by a newer save"}
    db.execute(
        "INSERT INTO vec_highlights(rowid, embedding) VALUES (?, ?)",
        (rid, sqlite_vec.serialize_float32(vec)),
    )
    if db.execute("SELECT COUNT(*) FROM vec_highlights").fetchone()[0] == 1:
        _record_embedding(db, how)  # the first vector sets the way
    db.commit()
    return {"added": 1, "vector": True, "note": ""}


def index_overview(db) -> dict:
    """Read-only snapshot of what's in the index (no embedding/Ollama needed).

    Returns row counts for each table plus one entry per stored highlight with a
    ``has_vector`` flag, so you can confirm every highlight got embedded without
    dropping to raw SQL. ``vec_highlights`` is a sqlite-vec virtual table, so the
    connection must have the extension loaded (``connect()`` does this).
    """
    counts = {
        "highlights": db.execute("SELECT COUNT(*) FROM highlights").fetchone()[0],
        "vectors": db.execute("SELECT COUNT(*) FROM vec_highlights").fetchone()[0],
        "fts": db.execute("SELECT COUNT(*) FROM fts_highlights").fetchone()[0],
    }
    vec_rowids = {r[0] for r in db.execute("SELECT rowid FROM vec_highlights")}
    rows = []
    for rowid, paper_id, page, tier, title, text, note in db.execute(
        "SELECT rowid, paper_id, page, access_tier, title, text, note "
        "FROM highlights ORDER BY paper_id, rowid"
    ):
        rows.append(
            {
                "rowid": rowid,
                "paper_id": paper_id,
                "page": page,
                "tier": tier,
                "title": title,
                "snippet": (text or note or "").strip().replace("\n", " "),
                "has_vector": rowid in vec_rowids,
            }
        )
    return {"counts": counts, "dim": config.EMBED_DIM, "rows": rows}


# Result tuple layout (shared by both search modes):
#   (paper_id, title, text, note, page, tags, access_tier, score)
# Each row is these, then the score, then the highlight's id (so a hit maps
# back to the very highlight, even an ink mark with no text).
_SELECT_COLS = "h.paper_id, h.title, h.text, h.note, h.page, h.tags, h.access_tier"


def search_semantic(db, query: str, k: int = 8, tier: str | None = None) -> list[tuple]:
    import sqlite_vec

    qv = embed_one(stored_embedding(db)["query"] + query)
    over_fetch = k * 3 if tier else k
    rows = db.execute(
        f"""
        SELECT {_SELECT_COLS}, v.distance, h.highlight_id
        FROM (
            SELECT rowid, distance FROM vec_highlights
            WHERE embedding MATCH ? ORDER BY distance LIMIT ?
        ) v
        JOIN highlights h ON h.rowid = v.rowid
        """,
        (sqlite_vec.serialize_float32(qv), over_fetch),
    ).fetchall()
    if tier:
        rows = [r for r in rows if r[6] == tier]
    return rows[:k]


def _fts_match(query: str) -> str | None:
    """Build a safe FTS5 MATCH expression from free text.

    FTS5 reads characters like ``-``, ``"``, ``:`` and ``*`` as query
    operators, so raw user text such as "long-range dependencies" is both a
    syntax-injection hazard and a crash (``no such column: range``). We extract
    word tokens and quote each one, giving an implicit-AND match over exact
    tokens. Returns None when the query has no searchable tokens.
    """
    terms = re.findall(r"\w+", query, flags=re.UNICODE)
    if not terms:
        return None
    return " ".join(f'"{t}"' for t in terms)


def search_keyword(db, query: str, k: int = 8, tier: str | None = None) -> list[tuple]:
    match = _fts_match(query)
    if match is None:
        return []
    over_fetch = k * 3 if tier else k
    rows = db.execute(
        f"""
        SELECT {_SELECT_COLS}, bm25(fts_highlights) AS score, h.highlight_id
        FROM fts_highlights
        JOIN highlights h ON h.rowid = fts_highlights.rowid
        WHERE fts_highlights MATCH ?
        ORDER BY score LIMIT ?
        """,
        (match, over_fetch),
    ).fetchall()
    if tier:
        rows = [r for r in rows if r[6] == tier]
    return rows[:k]
