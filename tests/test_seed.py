"""The bundled seed library must stay valid against the sidecar schema.

Stdlib + monallab.schemas only — no pypdf / sqlite-vec / Ollama needed.
"""
import json
from importlib import resources

from monallab.schemas import Paper


def _seed_files():
    d = resources.files("monallab.data.seed")
    return [e for e in d.iterdir() if e.name.endswith(".json")]


def test_seed_files_exist():
    assert len(_seed_files()) >= 3


def test_seed_files_parse_and_have_highlights():
    total = 0
    for f in _seed_files():
        paper = Paper.from_dict(json.loads(f.read_text(encoding="utf-8")))
        assert paper.paper_id
        assert paper.title
        assert paper.highlights, f"{f.name} has no highlights"
        for h in paper.highlights:
            assert h.id
            assert h.text.strip()
        total += len(paper.highlights)
    assert total >= 8


def test_semantic_demo_highlight_has_no_keyword_overlap():
    """The documented demo relies on this highlight sharing no key words with
    the query 'context across a long sentence' (#116: the old query, 'long-range dependencies', put
    the highlight third with nomic-embed-text; this one puts it first)."""
    text = ""
    for f in _seed_files():
        if f.name.startswith("vaswani"):
            paper = Paper.from_dict(json.loads(f.read_text(encoding="utf-8")))
            text = paper.highlights[0].text.lower()
    assert text, "expected a vaswani seed file with a first highlight"
    words = set(text.replace(".", " ").replace(",", " ").split())
    for word in ("context", "across", "long", "sentence", "sentences"):
        assert word not in words
