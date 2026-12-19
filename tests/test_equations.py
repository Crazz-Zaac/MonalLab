"""Equations for one paper (#64): page placement, matching a selected region
to its source equation, and the per-paper cache. No network: the e-print
download is replaced by an in-memory archive.
"""
from __future__ import annotations

import gzip

import pytest

from monallab.ingest import arxiv, arxiv_source, equations
from monallab.schemas import Paper, save_sidecar

ATTN = r"\mathrm{Attention}(Q,K,V)=\mathrm{softmax}\left(\frac{QK^T}{\sqrt{d_k}}\right)V"

SOURCE = (
    "\\documentclass{article}\\newcommand{\\R}{\\mathbb{R}}\\begin{document}"
    "We call our particular attention Scaled Dot-Product Attention. In practice we compute "
    "the attention function on a set of queries simultaneously, packed together into a matrix"
    f"\\begin{{equation}}\\label{{eq:attn}} {ATTN} \\end{{equation}}"
    "The two most commonly used attention functions are additive attention and dot-product "
    "multiplicative attention which is identical to our algorithm"
    "\\begin{align} a &= b + c \\\\ d &= e \\end{align}"
    "\\end{document}"
)

PAGES = {
    1: "Abstract. The dominant sequence transduction models ...",
    2: "In practice, we compute the attention function on a set of queries simultaneously, "
       "packed together into a matrix Q. Attention(Q, K, V ) = softmax( QKT √ dk )V (1) "
       "The two most commonly used attention functions are additive attention",
    3: "multiplicative attention, which is identical to our algorithm a = b + c (2) d = e (3)",
}


def _parsed():
    out = arxiv_source.parse_source({"main.tex": SOURCE})
    equations.place_on_pages(out["equations"], PAGES)
    return out["equations"]


# --- placement and matching --------------------------------------------------


def test_equations_are_placed_on_the_page_where_their_prose_is():
    eqs = _parsed()
    assert [e["page"] for e in eqs] == [2, 3]


def test_a_region_is_matched_by_the_number_printed_beside_it():
    found = equations.match(_parsed(), page=3, number="(3)")

    assert found["by"] == "number"
    assert found["row"]["latex"] == "d &= e", "one row of an align, on its own"


def test_the_number_can_come_from_the_end_of_the_region_text():
    text = "Attention(Q, K, V ) = softmax( QKT √ dk )V (1)"
    found = equations.match(_parsed(), page=2, text=text)
    assert found["by"] == "number" and found["equation"]["label"] == "eq:attn"


def test_garbled_pdf_text_still_matches_by_its_symbols():
    found = equations.match(_parsed(), page=2, text="Attention(Q, K, V ) = softmax( QKT √ dk )V")

    assert found["by"] == "text" and found["score"] >= equations.MIN_TEXT_SCORE
    assert found["equation"]["latex"] == ATTN


def test_a_number_on_a_far_page_is_not_trusted():
    # Equation (1) is on page 2; a "(1)" on page 9 is some other numbering.
    assert equations.match(_parsed(), page=9, number="1")["equation"] is None


def test_no_confident_match_means_none():
    found = equations.match(_parsed(), page=2, text="z = y^3 + 17 w")
    assert found["equation"] is None


# --- the per-paper source cache ----------------------------------------------


@pytest.fixture
def project(tmp_path):
    from monallab.core.project import Project

    proj = Project(tmp_path)
    proj.init()
    return proj


@pytest.fixture
def eprint(monkeypatch):
    calls = []

    def fake(arxiv_id, version=None, timeout=60):
        calls.append((arxiv_id, version))
        return gzip.compress(SOURCE.encode())

    monkeypatch.setattr(arxiv_source, "fetch_eprint", fake)
    monkeypatch.setattr(arxiv, "page_texts", lambda pdf, max_pages=200: PAGES)
    return calls


def test_the_source_is_fetched_once_per_version(project, eprint, tmp_path):
    paper = Paper(paper_id="v2017", arxiv_id="1706.03762", arxiv_version=5)
    pdf = tmp_path / "v2017.pdf"
    pdf.write_bytes(b"%PDF")

    first = equations.source_equations(project, "v2017", paper, pdf)
    again = equations.source_equations(project, "v2017", paper, pdf)

    assert first["source"] == "arxiv" and len(first["equations"]) == 2
    assert first["macros"]["\\R"] == "\\mathbb{R}"
    assert first["equations"][0]["page"] == 2
    assert again == first and eprint == [("1706.03762", 5)]

    paper.arxiv_version = 6  # a revision: different source
    equations.source_equations(project, "v2017", paper, pdf)
    assert eprint[-1] == ("1706.03762", 6)


def test_a_paper_not_on_arxiv_never_fetches(project, eprint):
    out = equations.source_equations(project, "x", Paper(paper_id="x", doi="10.1145/1.2"), None)
    assert out["source"] == "none" and eprint == []


def test_a_pdf_only_eprint_reports_no_source(project, monkeypatch):
    monkeypatch.setattr(arxiv_source, "fetch_eprint", lambda *a, **k: b"%PDF-1.5")
    out = equations.source_equations(project, "p", Paper(paper_id="p", arxiv_id="2001.00001"), None)
    assert out["source"] == "none" and "no LaTeX source" in out["reason"]


# --- routes ------------------------------------------------------------------


@pytest.fixture
def client(project):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    save_sidecar(Paper(paper_id="v2017", arxiv_id="1706.03762"),
                 project.open_access / "v2017.json")
    (project.open_access / "v2017.pdf").write_bytes(b"%PDF")
    return TestClient(create_app(project))


def test_match_route_returns_the_source_latex(client, eprint):
    r = client.post("/api/papers/v2017/equations/match", json={"page": 2, "number": "1"})

    body = r.json()
    assert r.status_code == 200 and body["source"] == "arxiv"
    assert body["latex"] == ATTN and body["number"] == "1" and body["label"] == "eq:attn"
    assert body["macros"]["\\R"] == "\\mathbb{R}", "so KaTeX can render author macros"


def test_match_route_offline_falls_back_rather_than_failing(client, monkeypatch):
    def offline(*a, **k):
        raise arxiv.ArxivError("arXiv source request failed: no route to host")

    monkeypatch.setattr(arxiv_source, "fetch_eprint", offline)

    r = client.post("/api/papers/v2017/equations/match", json={"page": 2, "number": "1"})

    assert r.status_code == 200 and r.json()["source"] == "none"
    assert "unavailable" in r.json()["reason"]


def test_equations_route_says_502_when_offline(client, monkeypatch):
    def offline(*a, **k):
        raise arxiv.ArxivError("no route to host")

    monkeypatch.setattr(arxiv_source, "fetch_eprint", offline)

    assert client.get("/api/papers/v2017/equations").status_code == 502


# --- matching: wrong answers are worse than none -----------------------------


def _same(latex, number, page):
    return {"display": True, "latex": latex, "numbers": [number], "rows": [], "page": page}


def test_identical_equations_are_not_guessed_between():
    # VAE repeats "where z = g(eps, x) and eps ~ p(eps)" in (6) and (7); text
    # alone matched the wrong one.
    eqs = [_same(r"z = g_\phi(\epsilon, x)", "6", 3), _same(r"z = g_\phi(\epsilon, x)", "7", 3)]

    found = equations.match(eqs, page=3, text="z = g φ ( ε , x )")

    assert found["equation"] is None and found.get("ambiguous") is True


def test_the_equation_on_the_selected_page_wins_a_tie():
    eqs = [_same(r"z = g_\phi(\epsilon, x)", "6", 3), _same(r"z = g_\phi(\epsilon, x)", "7", 4)]

    found = equations.match(eqs, page=4, text="z = g φ ( ε , x )")

    assert found["equation"]["numbers"] == ["7"]


@pytest.mark.parametrize(("text", "number"), [
    ("a = b (A.1)", "A.1"), ("a = b (12b)", "12b"), ("a = b (3.2.1)", "3.2.1"),
    ("70.3 (185s)", ""),  # a timing in a table cell
])
def test_the_number_at_the_end_of_region_text(text, number):
    # For the cell value, an equation that really is numbered "185s": only
    # reading "(185s)" as a number would find it.
    eqs = [_same("a = b", number or "185s", 1)]
    found = equations.match(eqs, page=1, text=text)
    if number:
        assert found["by"] == "number" and found["equation"]["numbers"] == [number]
    else:
        assert found["by"] != "number", "a cell value is not an equation number"
