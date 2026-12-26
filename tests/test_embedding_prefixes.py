"""Task prefixes for retrieval embedding models (#116).

nomic-embed-text is trained with "search_query: " on queries and
"search_document: " on passages; without them an unrelated highlight can rank
first. The index records how its vectors were made, and the query and any
highlight added later follow that record, so an index from before the
prefixes keeps working until a Reindex rebuilds it the current way.
"""
from __future__ import annotations

import pytest

from monallab import config
from monallab.core.project import Project
from monallab.llm import embeddings
from monallab.schemas import Highlight, Paper, save_sidecar
from monallab.storage import index as index_mod


@pytest.mark.parametrize("model, query, doc", [
    ("nomic-embed-text", "search_query: ", "search_document: "),
    ("nomic-embed-text:latest", "search_query: ", "search_document: "),
    ("nomic-embed-text-v2-moe", "search_query: ", "search_document: "),
    ("jeffh/intfloat-multilingual-e5-large:f16", "query: ", "passage: "),
    ("mxbai-embed-large", "Represent this sentence for searching relevant passages: ", ""),
    ("snowflake-arctic-embed:335m", embeddings._ASK, ""),
    # Arctic Embed 2.0 asks for "query: " instead (still on queries only).
    ("snowflake-arctic-embed2", "query: ", ""),
    ("snowflake-arctic-embed2:568m", "query: ", ""),
    ("Snowflake/snowflake-arctic-embed-l-v2.0", "query: ", ""),
    ("all-minilm", "", ""),
])
def test_each_model_family_gets_its_prefixes(model, query, doc, monkeypatch):
    monkeypatch.delenv("MONAL_EMBED_QUERY_PREFIX", raising=False)
    monkeypatch.delenv("MONAL_EMBED_DOC_PREFIX", raising=False)
    p = embeddings.task_prefixes(model)
    assert (p["query"], p["document"]) == (query, doc)


def test_environment_overrides_the_prefixes(monkeypatch):
    monkeypatch.setenv("MONAL_EMBED_QUERY_PREFIX", "Q: ")
    monkeypatch.setenv("MONAL_EMBED_DOC_PREFIX", "")
    p = embeddings.task_prefixes("nomic-embed-text")
    assert (p["query"], p["document"], p["clustering"]) == ("Q: ", "", "")


@pytest.fixture
def lib(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "EMBED_MODEL", "nomic-embed-text")
    monkeypatch.delenv("MONAL_EMBED_QUERY_PREFIX", raising=False)
    monkeypatch.delenv("MONAL_EMBED_DOC_PREFIX", raising=False)
    proj = Project(tmp_path)
    proj.init()
    paper = Paper(paper_id="vaswani2017", title="Attention",
                  highlights=[Highlight(id="h_0001", text="relating distant words", page=3)])
    save_sidecar(paper, proj.open_access / "vaswani2017.json")
    seen: list[str] = []

    def fake_embed(texts, timeout=120):
        seen.extend(texts)
        return [[0.1] * config.EMBED_DIM for _ in texts]

    monkeypatch.setattr(index_mod, "embed", fake_embed)
    monkeypatch.setattr(index_mod, "embed_one", lambda t: fake_embed([t])[0])
    return proj, paper, seen


def test_a_rebuild_embeds_passages_and_queries_with_their_prefixes(lib):
    proj, _paper, seen = lib
    db = index_mod.connect(proj.index_db)
    index_mod.rebuild(db, proj)
    index_mod.search_semantic(db, "long-range dependencies")
    assert seen == ["search_document: relating distant words",
                    "search_query: long-range dependencies"]
    assert index_mod.embedding_outdated(db) is False


def test_an_index_from_before_the_prefixes_keeps_working_until_rebuilt(lib):
    import sqlite_vec

    proj, paper, seen = lib
    db = index_mod.connect(proj.index_db)
    # As every index was before #116: a vector, and no record of how it was made.
    rid = index_mod._insert_row(db, paper, paper.highlights[0])
    db.execute("INSERT INTO vec_highlights(rowid, embedding) VALUES (?, ?)",
               (rid, sqlite_vec.serialize_float32([0.1] * config.EMBED_DIM)))
    db.commit()
    assert index_mod.embedding_outdated(db) is True

    index_mod.search_semantic(db, "long-range dependencies")
    extra = Highlight(id="h_0002", text="self-attention", page=4)
    index_mod.index_one(db, paper, extra)
    assert seen == ["long-range dependencies", "self-attention"], \
        "the query and a new highlight match the old vectors: no prefixes"

    seen.clear()
    index_mod.rebuild(db, proj)
    assert index_mod.embedding_outdated(db) is False
    index_mod.search_semantic(db, "x")
    assert seen[-1] == "search_query: x"


def test_the_first_vector_in_an_empty_index_records_the_current_way(lib):
    proj, paper, seen = lib
    db = index_mod.connect(proj.index_db)
    index_mod.index_one(db, paper, paper.highlights[0])
    assert seen == ["search_document: relating distant words"]
    assert index_mod.stored_embedding(db) == index_mod.current_embedding()
