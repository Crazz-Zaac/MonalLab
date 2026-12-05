"""Tests for the portable sidecar schema — the one contract worth locking down.

These use only the standard library + monallab.schema, so they run without
pypdf / sqlite-vec / Ollama installed.
"""
from pathlib import Path

from monallab.schemas import (
    Highlight,
    Paper,
    load_sidecar,
    save_sidecar,
    sidecar_path,
)


def test_roundtrip(tmp_path):
    paper = Paper(
        paper_id="vaswani2017",
        title="Attention Is All You Need",
        authors=["A. Vaswani", "N. Shazeer"],
        year=2017,
        doi="10.0000/example",
        venue="NeurIPS",
        access_tier="open_access",
        source_pdf="vaswani2017.pdf",
    )
    paper.highlights.append(
        Highlight(
            id=paper.next_highlight_id(),
            text="self-attention relates different positions of a single sequence",
            page=3,
            note="core mechanism",
            tags=["method", "attention"],
        )
    )
    path = tmp_path / "vaswani2017.json"
    save_sidecar(paper, path)

    loaded = load_sidecar(path)
    assert loaded.paper_id == "vaswani2017"
    assert loaded.title == "Attention Is All You Need"
    assert loaded.authors == ["A. Vaswani", "N. Shazeer"]
    assert loaded.year == 2017
    assert len(loaded.highlights) == 1
    assert loaded.highlights[0].text.startswith("self-attention")
    assert loaded.highlights[0].tags == ["method", "attention"]


def test_sidecar_path():
    assert sidecar_path(Path("lit/open_access/paper.pdf")).name == "paper.json"


def test_next_highlight_id_increments():
    paper = Paper(paper_id="x")
    assert paper.next_highlight_id() == "h_0001"
    paper.highlights.append(Highlight(id="h_0001", text="t"))
    assert paper.next_highlight_id() == "h_0002"
