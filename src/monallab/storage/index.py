"""SQLite + sqlite-vec index — one rebuildable file at <project>/.monal/index.db.

Everything here is a cache that can be reconstructed from the JSON sidecars on
disk; the index is never the source of truth. Vectors, metadata, and an FTS5
keyword table all live in a single SQLite file (the local-first ideal), so you
can A/B semantic vs keyword search over the exact same highlights.
"""
from __future__ import annotations

import re
import sqlite3
from pathlib import Path

from .. import config
from ..llm.embeddings import embed, embed_one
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
    db.execute(
        "CREATE VIRTUAL TABLE IF NOT EXISTS fts_highlights USING fts5(text, note)"
    )
    db.commit()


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


def rebuild(db: sqlite3.Connection, project) -> int:
    """Clear and rebuild the whole index from the sidecars on disk."""
    import sqlite_vec

    db.execute("DELETE FROM highlights")
    db.execute("DELETE FROM vec_highlights")
    db.execute("DELETE FROM fts_highlights")
    db.commit()

    rows: list[tuple] = []
    texts: list[str] = []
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
            texts.append(payload)

    if not texts:
        return 0

    vectors = embed(texts)
    count = 0
    for (paper, h, _payload), vec in zip(rows, vectors):
        _insert(db, paper, h, vec, sqlite_vec)
        count += 1
    db.commit()
    return count


def _insert(db: sqlite3.Connection, paper, h, vec, sqlite_vec) -> None:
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
        "INSERT INTO vec_highlights(rowid, embedding) VALUES (?, ?)",
        (rid, sqlite_vec.serialize_float32(vec)),
    )
    db.execute(
        "INSERT INTO fts_highlights(rowid, text, note) VALUES (?, ?, ?)",
        (rid, fts_text(h), h.note),
    )


def index_one(db: sqlite3.Connection, paper, h) -> int:
    """Add one highlight to the index (a restored one), embedding just it.

    Returns 1 when added, 0 when it has nothing to embed. Raises what the
    embedder raises (Ollama down): the caller decides how to report that.
    """
    import sqlite_vec

    payload = embed_payload(h)
    if not payload or not h.in_lists:
        return 0
    [vec] = embed([payload])
    # A stale row for the same highlight would be found twice: drop it first.
    old = [r[0] for r in db.execute(
        "SELECT rowid FROM highlights WHERE paper_id = ? AND highlight_id = ?",
        (paper.paper_id, h.id))]
    for table in ("vec_highlights", "fts_highlights", "highlights"):
        db.executemany(f"DELETE FROM {table} WHERE rowid = ?", [(r,) for r in old])
    _insert(db, paper, h, vec, sqlite_vec)
    db.commit()
    return 1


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

    qv = embed_one(query)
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
