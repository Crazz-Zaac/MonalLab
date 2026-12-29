"""Adding a paper from the app (#143): what was pasted, OpenAlex lookups (mocked:
no network in tests), and the PDF upload, from the file to the library."""

from __future__ import annotations

import json

import pytest

from monallab.core.project import Project
from monallab.ingest import addpaper, openalex
from monallab.schemas import Paper, load_sidecar, save_sidecar

from test_figures import _pdf_bytes

pytest.importorskip("fastapi")


# --- what was pasted --------------------------------------------------------------


@pytest.mark.parametrize("text, kind, value", [
    ("Attention is all you need", "text", "Attention is all you need"),
    ("Vaswani transformer 2017", "text", "Vaswani transformer 2017"),
    ("10.1186/s13059-019-1738-8", "doi", "10.1186/s13059-019-1738-8"),
    ("https://doi.org/10.1186/s13059-019-1738-8.", "doi", "10.1186/s13059-019-1738-8"),
    ("doi:10.1145/3308558.3313488", "doi", "10.1145/3308558.3313488"),
    ("https://arxiv.org/abs/1706.03762v7", "arxiv", "1706.03762"),
    ("arXiv:2003.00982", "arxiv", "2003.00982"),
    ("1706.03762", "arxiv", "1706.03762"),
    ("cs/0112017v1", "arxiv", "cs/0112017"),
    ("W2741809807", "openalex", "W2741809807"),
    ("https://openalex.org/W2741809807", "openalex", "W2741809807"),
    ("@article{weber2019, title={Essential guidelines}}", "bibtex", None),
    ('[{"title": "x"}]', "bibtex", None),
    ("https://scholar.google.com/scholar?hl=en&q=Essential+guidelines+for+benchmarking",
     "text", "Essential guidelines for benchmarking"),
    ("https://scholar.google.de/scholar?cluster=123456789", "scholar", ""),
    ("   ", "empty", ""),
])
def test_what_was_pasted(text, kind, value):
    got = addpaper.classify(text)
    assert got["kind"] == kind
    if value is not None:
        assert got["value"] == value


def test_a_scholar_link_is_searched_by_its_title():
    got = addpaper.classify("https://scholar.google.com/scholar?q=graph+attention+networks")
    assert got == {"kind": "text", "value": "graph attention networks", "via": "scholar"}


# --- looking it up ---------------------------------------------------------------

WORK = {
    "id": "https://openalex.org/W2963403868",
    "display_name": "Graph Attention Networks",
    "publication_year": 2018,
    "doi": "https://doi.org/10.48550/arXiv.1710.10903",
    "cited_by_count": 9000,
    "authorships": [{"author": {"display_name": "Petar Veličković"}},
                    {"author": {"display_name": "Guillem Cucurull"}}],
    "primary_location": {"source": {"display_name": "ICLR"}},
    "open_access": {"is_oa": True, "oa_url": "https://arxiv.org/abs/1710.10903"},
    "best_oa_location": {"pdf_url": "https://arxiv.org/pdf/1710.10903"},
}


@pytest.fixture
def proj(tmp_path):
    p = Project(tmp_path)
    p.init()
    return p


def test_a_title_search_lists_works_with_their_openalex_id(proj, monkeypatch):
    seen = {}

    def fake_get(params, path=""):
        seen.update(params)
        return {"results": [WORK]}

    monkeypatch.setattr(openalex, "_get_json", fake_get)
    got = addpaper.find(proj, "graph attention networks")
    assert seen["search"] == "graph attention networks"
    [rec] = got["results"]
    assert rec["openalex_id"] == "W2963403868"
    assert rec["title"] == "Graph Attention Networks"
    assert rec["authors"] == ["Petar Veličković", "Guillem Cucurull"]
    assert rec["has_free_pdf"] is True
    assert rec["in_library"] == ""


def test_a_doi_and_an_arxiv_id_are_looked_up_directly(proj, monkeypatch):
    asked = []
    monkeypatch.setattr(openalex, "work_by_doi", lambda doi: asked.append(doi) or WORK)
    addpaper.find(proj, "https://doi.org/10.1186/s13059-019-1738-8")
    addpaper.find(proj, "https://arxiv.org/abs/1710.10903v3")
    assert asked == ["10.1186/s13059-019-1738-8", "10.48550/arXiv.1710.10903"]


def test_a_paper_you_have_is_marked_by_doi_or_arxiv_id(proj, monkeypatch):
    save_sidecar(Paper(paper_id="velickovic2018graph", title="Graph Attention Networks",
                       arxiv_id="1710.10903"), proj.open_access / "velickovic2018graph.json")
    monkeypatch.setattr(openalex, "_get_json", lambda params, path="": {"results": [WORK]})
    assert addpaper.find(proj, "gat")["results"][0]["in_library"] == "velickovic2018graph"


def test_what_cannot_be_searched_says_why(proj):
    with pytest.raises(addpaper.AddError, match="Cite → BibTeX"):
        addpaper.find(proj, "https://scholar.google.com/scholar?cluster=42")
    with pytest.raises(addpaper.AddError, match="BibTeX"):
        addpaper.find(proj, "@article{x, title={y}}")


# --- the endpoints ----------------------------------------------------------------


def _client(proj):
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    return TestClient(create_app(proj))


def test_find_offline_is_a_503_that_says_so(proj, monkeypatch):
    def down(params, path=""):
        raise openalex.OpenAlexError("OpenAlex request failed: timed out")

    monkeypatch.setattr(openalex, "_get_json", down)
    r = _client(proj).get("/api/add/find", params={"q": "graph attention"})
    assert r.status_code == 503 and "could not reach OpenAlex" in r.json()["detail"]
    r = _client(proj).get("/api/add/find", params={"q": ""})
    assert r.status_code == 400


TITLE = "Essential guidelines for computational method benchmarking"


def _paper_pdf(doi="", arxiv_stamp="", title=TITLE):
    lines = [(72, 700, 18, title), (72, 660, 10, "Lena M. Weber and others")]
    if doi:
        lines.append((72, 640, 8, f"https://doi.org/{doi}"))
    if arxiv_stamp:
        lines.append((20, 300, 9, arxiv_stamp))
    lines.append((72, 400, 10, "Background In computational biology and other sciences"))
    return _pdf_bytes(lines)


def test_an_uploaded_pdf_is_kept_and_read_without_the_network(proj, monkeypatch):
    def no_network(*a, **k):
        raise AssertionError("the upload must not reach the network")

    monkeypatch.setattr(openalex, "_get_json", no_network)
    monkeypatch.setattr(openalex, "work_by_doi", no_network)
    r = _client(proj).post("/api/add/pdf",
                           content=_paper_pdf(doi="10.1186/s13059-019-1738-8"),
                           headers={"Content-Type": "application/pdf"})
    assert r.status_code == 200
    body = r.json()
    assert body["found"]["doi"] == "10.1186/s13059-019-1738-8"
    assert body["found"]["title"] == "Essential guidelines for computational method benchmarking"
    assert (proj.root / ".monal" / "uploads" / f"{body['token']}.pdf").exists()


def test_an_arxiv_stamp_gives_the_arxiv_doi(proj):
    stamp = "arXiv:1710.10903v3 [stat.ML] 4 Feb 2018"
    r = _client(proj).post("/api/add/pdf", content=_paper_pdf(arxiv_stamp=stamp))
    found = r.json()["found"]
    assert found["arxiv"] == "1710.10903"
    assert found["doi"] == "10.48550/arXiv.1710.10903"


def test_what_is_not_a_pdf_is_refused(proj):
    r = _client(proj).post("/api/add/pdf", content=b"<html>not a pdf</html>")
    assert r.status_code == 400 and "not a PDF" in r.json()["detail"]
    r = _client(proj).post("/api/add/pdf", content=b"")
    assert r.status_code == 400


def test_an_upload_over_the_limit_is_refused_without_reading_it_all(proj, monkeypatch):
    from monallab.ingest import addpaper

    monkeypatch.setattr(addpaper, "MAX_PDF_BYTES", 4096)
    body = b"%PDF-1.4\n" + b"x" * 10_000
    client = _client(proj)
    # Announced too big: refused up front.
    r = client.post("/api/add/pdf", content=body)
    assert r.status_code == 413
    # Sent in chunks, with no Content-Length: the server stops reading once past
    # the limit (413), rather than reading it all before the size check (400).
    def chunks():
        for i in range(0, len(body), 1024):
            yield body[i:i + 1024]

    r = client.post("/api/add/pdf", content=chunks())
    assert r.status_code == 413, r.text
    uploads = proj.root / ".monal" / "uploads"
    assert not (uploads.exists() and list(uploads.glob("*.pdf"))), "nothing kept"


def test_confirming_adds_the_paper_with_its_pdf_in_the_tier_you_chose(proj):
    c = _client(proj)
    token = c.post("/api/add/pdf", content=_paper_pdf()).json()["token"]
    r = c.post(f"/api/add/pdf/{token}", json={
        "tier": "private", "title": "Essential guidelines for computational method benchmarking",
        "authors": ["Lena M. Weber", "Mark D. Robinson"], "year": 2019,
        "venue": "Genome Biology", "doi": "10.1186/s13059-019-1738-8"})
    assert r.status_code == 200
    pid = r.json()["paper_id"]
    assert pid.startswith("weber2019")
    assert (proj.private / f"{pid}.pdf").exists()
    paper = load_sidecar(proj.private / f"{pid}.json")
    assert paper.venue == "Genome Biology" and paper.source_pdf == f"{pid}.pdf"
    assert not (proj.open_access / f"{pid}.json").exists(), "nothing private in open_access"
    assert not list((proj.root / ".monal" / "uploads").glob("*.pdf")), "the upload was moved"
    papers = c.get("/api/papers").json()
    assert [(p["paper_id"], p["has_pdf"]) for p in papers] == [(pid, True)]


def test_a_paper_already_there_is_reported_and_a_pdf_can_be_attached_to_it(proj):
    save_sidecar(Paper(paper_id="weber2019essential", title="Essential guidelines",
                       authors=["Lena M. Weber"], year=2019),
                 proj.open_access / "weber2019essential.json")
    c = _client(proj)
    token = c.post("/api/add/pdf", content=_paper_pdf()).json()["token"]
    r = c.post(f"/api/add/pdf/{token}", json={"title": "Essential guidelines",
                                              "authors": ["Lena M. Weber"], "year": 2019})
    assert r.json() == {"exists": "weber2019essential", "has_pdf": False}
    r = c.post(f"/api/add/pdf/{token}", json={"attach_to": "weber2019essential"})
    assert r.status_code == 200 and r.json()["attached"] is True
    assert (proj.open_access / "weber2019essential.pdf").exists()
    attached = load_sidecar(proj.open_access / "weber2019essential.json")
    assert attached.source_pdf == "weber2019essential.pdf"
    # A second PDF for it is refused rather than overwriting the first.
    token = c.post("/api/add/pdf", content=_paper_pdf()).json()["token"]
    r = c.post(f"/api/add/pdf/{token}", json={"attach_to": "weber2019essential"})
    assert r.status_code == 409


def test_a_confirm_needs_a_title_and_a_live_upload(proj):
    c = _client(proj)
    token = c.post("/api/add/pdf", content=_paper_pdf()).json()["token"]
    assert c.post(f"/api/add/pdf/{token}", json={"title": "  "}).status_code == 400
    assert c.post("/api/add/pdf/0123456789abcdef", json={"title": "x y z"}).status_code == 404
    assert c.post("/api/add/pdf/not-a-token", json={"title": "x y z"}).status_code == 404


def test_the_citation_format_given_on_upload_is_kept_and_can_be_changed(proj):
    """The reader may know the journal's style: numbered or author–year. It is
    kept on the paper, used to read its reference list, and changeable later."""
    c = _client(proj)
    token = c.post("/api/add/pdf", content=_paper_pdf()).json()["token"]
    bad = c.post(f"/api/add/pdf/{token}",
                 json={"title": "Essential guidelines", "cite_format": "apa"})
    assert bad.status_code == 422
    r = c.post(f"/api/add/pdf/{token}", json={"title": "Essential guidelines",
                                                "authors": ["Lena M. Weber"], "year": 2019,
                                                "venue": "Genome Biology",
                                                "cite_format": "author-year"})
    pid = r.json()["paper_id"]
    assert load_sidecar(proj.open_access / f"{pid}.json").cite_format == "author-year"
    assert c.get(f"/api/papers/{pid}/citations").json()["format"] == "author-year"

    assert c.patch(f"/api/papers/{pid}", json={"cite_format": "numeric"}).status_code == 200
    assert load_sidecar(proj.open_access / f"{pid}.json").cite_format == "numeric"
    assert c.patch(f"/api/papers/{pid}", json={"cite_format": ""}).status_code == 200
    saved = json.loads((proj.open_access / f"{pid}.json").read_text())
    assert "cite_format" not in saved, "detect is the default: nothing written"
    assert c.patch(f"/api/papers/{pid}", json={"cite_format": "ieee"}).status_code == 422
