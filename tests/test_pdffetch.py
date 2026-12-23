"""Issue #113: adding a suggestion by its OpenAlex id, and fetching a missing PDF.

No test touches the network: OpenAlex and arXiv are replaced by stand-ins that
record what was asked of them.
"""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from monallab.core.project import Project
from monallab.ingest import arxiv, citegraph, openalex
from monallab.ingest.citations import _cache_path, _write_cache
from monallab.schemas import Paper, load_sidecar, save_sidecar
from monallab.web import create_app

PDF = b"%PDF-1.4\n% a stand-in\n"


def _project(tmp_path, **paper) -> Project:
    proj = Project(tmp_path)
    proj.init()
    if paper:
        save_sidecar(Paper(**paper), proj.open_access / f"{paper['paper_id']}.json")
    return proj


@pytest.fixture
def downloads(monkeypatch):
    """Record download_pdf calls; a URL listed in `fail` raises like a bad response."""
    calls: list[str] = []
    fail: set[str] = set()

    def fake(url, dest):
        calls.append(url)
        if url in fail:
            dest.write_bytes(b"<html>")  # as an interrupted write would leave it
            raise openalex.OpenAlexError("response was not a PDF (Content-Type: text/html)")
        dest.write_bytes(PDF)

    monkeypatch.setattr(openalex, "download_pdf", fake)
    return calls, fail


def _offline(*_a, **_k):
    raise AssertionError("no network call expected here")


# --- adding a suggestion by its OpenAlex id ----------------------------------------

GGSNN = {"openalex_id": "W2244807774", "paper_id": "li2015gated",
         "title": "Gated Graph Sequence Neural Networks", "authors": ["Yujia Li"],
         "year": 2015, "venue": "ICLR", "doi": "", "abstract": "", "is_oa": True,
         "pdf_url": "https://arxiv.org/pdf/1511.05493", "oa_url": "", "cited_by_count": 900}


def test_a_suggestion_is_added_by_its_id_from_the_cache(tmp_path, monkeypatch, downloads):
    # The title search used to send this one to "Hyperbolic Graph Neural Networks".
    proj = _project(tmp_path)
    _write_cache(_cache_path(proj, "rec", "W2244807774"), GGSNN)
    monkeypatch.setattr(openalex, "works_by_ids", _offline)
    monkeypatch.setattr(openalex, "search", _offline)
    client = TestClient(create_app(proj))

    r = client.post("/api/citations/add",
                    json={"openalex_id": "https://openalex.org/W2244807774", "query": "ignored"})

    assert r.status_code == 200, r.text
    assert r.json()["paper_id"] == "li2015gated" and r.json()["has_pdf"] is True
    saved = load_sidecar(proj.open_access / "li2015gated.json")
    assert saved.title == "Gated Graph Sequence Neural Networks" and saved.year == 2015
    assert downloads[0] == ["https://arxiv.org/pdf/1511.05493"]


def test_an_uncached_id_is_looked_up_once_and_cached(tmp_path, monkeypatch, downloads):
    proj = _project(tmp_path)
    asked: list[list[str]] = []

    def works(ids):
        asked.append(list(ids))
        return [dict(GGSNN)]

    monkeypatch.setattr(openalex, "works_by_ids", works)
    client = TestClient(create_app(proj))

    assert client.post("/api/citations/add", json={"openalex_id": "W2244807774"}).status_code == 200
    assert asked == [["W2244807774"]]
    assert citegraph.records_by_ids(proj, ["W2244807774"], allow_network=False)[0]["title"] \
        == GGSNN["title"]


def test_adding_by_id_reports_offline_and_unknown_works(tmp_path, monkeypatch):
    client = TestClient(create_app(_project(tmp_path)))

    def down(_ids):
        raise openalex.OpenAlexError("network down")

    monkeypatch.setattr(openalex, "works_by_ids", down)
    r = client.post("/api/citations/add", json={"openalex_id": "W1"})
    assert r.status_code == 503 and "could not reach OpenAlex" in r.json()["detail"]

    monkeypatch.setattr(openalex, "works_by_ids", lambda _ids: [])
    r = client.post("/api/citations/add", json={"openalex_id": "W1"})
    assert r.status_code == 404 and r.json()["detail"] == "OpenAlex has no work W1"


def test_a_query_add_says_offline_rather_than_unresolvable(tmp_path, monkeypatch):
    client = TestClient(create_app(_project(tmp_path)))

    def down(*_a, **_k):
        raise openalex.OpenAlexError("OpenAlex request failed: timed out")

    monkeypatch.setattr(openalex, "search", down)
    r = client.post("/api/citations/add", json={"query": "A. Author. Some title. 2020."})
    assert r.status_code == 503 and "timed out" in r.json()["detail"]
    assert client.post("/api/citations/add", json={}).status_code == 400


# --- fetching a missing PDF ------------------------------------------------------------


def test_an_arxiv_paper_gets_its_newest_pdf(tmp_path, monkeypatch, downloads):
    # As `monal seed` leaves the Transformer paper: an arXiv DOI and no PDF.
    proj = _project(tmp_path, paper_id="vaswani2017attention", title="Attention Is All You Need",
                    doi="10.48550/arXiv.1706.03762")
    monkeypatch.setattr(arxiv, "latest", lambda i: {"arxiv_id": i, "version": 7})
    monkeypatch.setattr(openalex, "work_by_doi", _offline)
    client = TestClient(create_app(proj))
    assert client.get("/api/papers").json()[0]["has_pdf"] is False

    r = client.post("/api/papers/vaswani2017attention/pdf/fetch")

    assert r.status_code == 200, r.text
    assert r.json() == {"paper_id": "vaswani2017attention", "has_pdf": True, "source": "arXiv",
                        "url": "https://arxiv.org/pdf/1706.03762v7"}
    assert (proj.open_access / "vaswani2017attention.pdf").read_bytes() == PDF
    saved = load_sidecar(proj.open_access / "vaswani2017attention.json")
    assert (saved.arxiv_id, saved.arxiv_version) == ("1706.03762", 7), "the update check knows"
    assert saved.source_pdf == "vaswani2017attention.pdf"
    assert client.get("/api/papers").json()[0]["has_pdf"] is True
    assert not list(proj.open_access.glob("*.download")), "no temporary file left"


def test_with_arxivs_api_down_the_unversioned_pdf_is_fetched(tmp_path, monkeypatch, downloads):
    proj = _project(tmp_path, paper_id="p", title="T", arxiv_id="1412.6980")

    def down(_i):
        raise arxiv.ArxivError("arXiv request failed: timed out")

    monkeypatch.setattr(arxiv, "latest", down)
    r = TestClient(create_app(proj)).post("/api/papers/p/pdf/fetch")

    assert r.status_code == 200 and r.json()["url"] == "https://arxiv.org/pdf/1412.6980"
    assert load_sidecar(proj.open_access / "p.json").arxiv_version is None


def test_a_doi_paper_gets_its_open_access_copy(tmp_path, monkeypatch, downloads):
    # As ResNet in the samples: a CVPR DOI. The first link isn't a PDF; the next is.
    proj = _project(tmp_path, paper_id="he2016resnet", title="Deep Residual Learning",
                    doi="10.1109/CVPR.2016.90")
    asked: list[str] = []

    def work(doi):
        asked.append(doi)
        return {"id": "https://openalex.org/W1", "display_name": "Deep Residual Learning",
                "best_oa_location": {"pdf_url": "https://a.example/paper.pdf",
                                     "landing_page_url": "https://b.example/landing"},
                "open_access": {"is_oa": True, "oa_url": "https://c.example/copy.pdf"}}

    monkeypatch.setattr(openalex, "work_by_doi", work)
    calls, fail = downloads
    fail.add("https://a.example/paper.pdf")

    r = TestClient(create_app(proj)).post("/api/papers/he2016resnet/pdf/fetch")

    assert r.status_code == 200, r.text
    assert asked == ["10.1109/CVPR.2016.90"]
    assert calls == ["https://a.example/paper.pdf", "https://c.example/copy.pdf"]
    assert r.json()["source"] == "OpenAlex" and r.json()["url"] == "https://c.example/copy.pdf"


def test_fetch_refuses_or_explains(tmp_path, monkeypatch, downloads):
    proj = _project(tmp_path, paper_id="bare", title="No ids")
    for pid, doi in (("has", "10.1/x"), ("closed", "10.1/closed"), ("gone", "10.1/gone")):
        save_sidecar(Paper(paper_id=pid, title=pid, doi=doi), proj.open_access / f"{pid}.json")
    (proj.open_access / "has.pdf").write_bytes(PDF)
    client = TestClient(create_app(proj))

    r = client.post("/api/papers/bare/pdf/fetch")
    assert r.status_code == 404 and "no arXiv id or DOI" in r.json()["detail"]
    assert client.post("/api/papers/has/pdf/fetch").status_code == 409

    def work(doi):
        if doi == "10.1/gone":
            raise openalex.OpenAlexError("network down")
        return {"id": "W2", "open_access": {"is_oa": False}}

    monkeypatch.setattr(openalex, "work_by_doi", work)
    r = client.post("/api/papers/closed/pdf/fetch")
    assert r.status_code == 502 and "no open-access copy" in r.json()["detail"]
    r = client.post("/api/papers/gone/pdf/fetch")
    assert r.status_code == 502 and "could not reach OpenAlex" in r.json()["detail"]
    assert client.post("/api/papers/nope/pdf/fetch").status_code == 404
    assert not (proj.open_access / "closed.pdf").exists()


def test_a_failed_download_leaves_nothing_behind(tmp_path, monkeypatch, downloads):
    proj = _project(tmp_path, paper_id="p", title="T", arxiv_id="1412.6980")
    monkeypatch.setattr(arxiv, "latest", lambda i: {"arxiv_id": i, "version": 2})
    _calls, fail = downloads
    fail.add("https://arxiv.org/pdf/1412.6980v2")

    r = TestClient(create_app(proj)).post("/api/papers/p/pdf/fetch")

    assert r.status_code == 502 and "arXiv: response was not a PDF" in r.json()["detail"]
    assert sorted(f.name for f in proj.open_access.iterdir()) == ["p.json"]
    assert json.loads((proj.open_access / "p.json").read_text()).get("source_pdf", "") == ""


def test_a_copy_on_arxiv_listed_by_openalex_is_preferred(tmp_path, monkeypatch, downloads):
    # node2vec: a KDD DOI, its "best" link a landing page, and copies in PubMed
    # Central and on arXiv. arXiv wins, and its id is kept for the update check.
    proj = _project(tmp_path, paper_id="grover2016node2vec", title="node2vec",
                    doi="10.1145/2939672.2939754")
    monkeypatch.setattr(openalex, "work_by_doi", lambda doi: {
        "id": "W1", "best_oa_location": {"pdf_url": None,
                                         "landing_page_url": "https://doi.org/10.1145/2939672.2939754"},
        "locations": [
            {"pdf_url": "https://pmc.ncbi.nlm.nih.gov/articles/PMC5108654/pdf/x.pdf"},
            {"pdf_url": "https://arxiv.org/pdf/1607.00653", "landing_page_url": "http://arxiv.org/abs/1607.00653"},
        ]})
    monkeypatch.setattr(arxiv, "latest", lambda i: {"arxiv_id": i, "version": 3})

    r = TestClient(create_app(proj)).post("/api/papers/grover2016node2vec/pdf/fetch")

    assert r.status_code == 200, r.text
    assert downloads[0] == ["https://arxiv.org/pdf/1607.00653v3"]
    saved = load_sidecar(proj.open_access / "grover2016node2vec.json")
    assert (saved.arxiv_id, saved.arxiv_version) == ("1607.00653", 3)


def test_every_copy_is_tried_including_a_pdf_landing_page(tmp_path, monkeypatch, downloads):
    # R-GCN without its arXiv copy: the publisher refuses, a repository page
    # that is itself a .pdf works.
    proj = _project(tmp_path, paper_id="r", title="R-GCN", doi="10.1007/x")
    monkeypatch.setattr(openalex, "work_by_doi", lambda doi: {
        "id": "W2", "best_oa_location": {"pdf_url": "https://publisher.example/x.pdf"},
        "locations": [{"pdf_url": None, "landing_page_url": "https://repo.example/handle/1"},
                      {"pdf_url": None, "landing_page_url": "https://repo.example/files/paper_4.pdf"}],
        "open_access": {"oa_url": "https://publisher.example/x.pdf"}})
    calls, fail = downloads
    fail.add("https://publisher.example/x.pdf")

    r = TestClient(create_app(proj)).post("/api/papers/r/pdf/fetch")

    assert r.status_code == 200, r.text
    assert calls == ["https://publisher.example/x.pdf", "https://repo.example/files/paper_4.pdf"], \
        "each link once, and a landing page only when it is a PDF"


def test_openalex_is_not_asked_when_arxiv_already_worked(tmp_path, monkeypatch, downloads):
    proj = _project(tmp_path, paper_id="p", title="T", doi="10.48550/arXiv.1412.6980")
    monkeypatch.setattr(arxiv, "latest", lambda i: {"arxiv_id": i, "version": 9})
    monkeypatch.setattr(openalex, "work_by_doi", _offline)

    assert TestClient(create_app(proj)).post("/api/papers/p/pdf/fetch").status_code == 200


def test_adding_a_work_whose_own_link_fails_finds_another_copy(tmp_path, monkeypatch, downloads):
    # GraphSAGE as OpenAlex returns it: the "best" link is the NeurIPS abstract
    # page, but the DOI is an arXiv one.
    proj = _project(tmp_path)
    rec = {**GGSNN, "openalex_id": "W2624431344", "paper_id": "hamilton2017inductive",
           "title": "Inductive Representation Learning on Large Graphs",
           "doi": "10.48550/arxiv.1706.02216",
           "pdf_url": "", "oa_url": "https://proceedings.neurips.cc/paper/2017/hash/5dd-Abstract.html"}
    _write_cache(_cache_path(proj, "rec", "W2624431344"), rec)
    monkeypatch.setattr(arxiv, "latest", lambda i: {"arxiv_id": i, "version": 4})
    calls, fail = downloads
    fail.add(rec["oa_url"])

    r = TestClient(create_app(proj)).post("/api/citations/add", json={"openalex_id": "W2624431344"})

    assert r.status_code == 200 and r.json()["has_pdf"] is True
    # arXiv first: the landing page is never needed.
    assert calls == ["https://arxiv.org/pdf/1706.02216v4"]
    assert r.json()["pdf"] == "pdf -> hamilton2017inductive.pdf (arXiv)"
