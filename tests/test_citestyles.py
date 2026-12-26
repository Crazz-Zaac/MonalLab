"""Citation styles (#156): APA, Vancouver, IEEE, … from vendored CSL files,
rendered with citeproc-py, offline. OpenAlex is stubbed throughout."""
from __future__ import annotations

import pytest

from monallab.core import citestyles
from monallab.core.project import Project
from monallab.schemas import Paper, save_sidecar

pytest.importorskip("citeproc")
pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402

WEBER = {"title": "Essential guidelines for computational method benchmarking",
         "authors": ["Lukas M. Weber", "Wouter Saelens", "Mark D. Robinson"], "year": 2019,
         "venue": "Genome Biology", "doi": "10.1186/s13059-019-1738-8"}
ABBE = {"title": "Community detection and stochastic block models", "authors": ["Emmanuel Abbe"],
        "year": 2017, "venue": "Journal of Machine Learning Research"}


@pytest.fixture
def proj(tmp_path, monkeypatch):
    # No network: an OpenAlex lookup would be a bug in a test.
    def offline(doi):
        raise AssertionError("OpenAlex was asked")
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", offline)
    p = Project(tmp_path)
    p.init()
    return p


def test_names_become_csl_names():
    assert citestyles._name("Thomas N. Kipf") == {"family": "Kipf", "given": "Thomas N."}
    assert citestyles._name("Kipf, Thomas N.") == {"family": "Kipf", "given": "Thomas N."}
    assert citestyles._name("Laurens van der Maaten") == {"family": "van der Maaten",
                                                          "given": "Laurens"}
    assert citestyles._name("OpenAI") == {"literal": "OpenAI"}


def test_a_venue_decides_the_kind_of_work():
    kind = lambda venue: citestyles.csl_item("x", {**ABBE, "venue": venue})["type"]  # noqa: E731
    assert kind("Genome Biology") == "article-journal"
    assert kind("Proceedings of the 2014 Conference on EMNLP") == "paper-conference"
    assert kind("ICLR") == "paper-conference"
    assert kind("arXiv") == "article"
    assert kind("") == "article"


def test_one_reference_in_each_bundled_style(proj):
    item = citestyles.csl_item("w", {**WEBER, "volume": "20", "issue": "1", "page": "125"})
    got = {sid: citestyles.format_one(proj, sid, item) for sid in citestyles.BUNDLED}
    assert got["apa"]["text"] == (
        "Weber, L. M., Saelens, W., & Robinson, M. D. (2019). Essential guidelines for "
        "computational method benchmarking. Genome Biology, 20(1), 125. "
        "https://doi.org/10.1186/s13059-019-1738-8")
    assert got["apa"]["html"].count("<i>") == 2, "journal and volume in italics"
    assert got["vancouver"]["text"].startswith("Weber LM, Saelens W, Robinson MD. Essential")
    assert got["ieee"]["text"].startswith("L. M. Weber, W. Saelens, and M. D. Robinson, “Essential")
    assert got["nature"]["text"].endswith("Genome Biology 20, 125 (2019).")
    # Copied on its own, a reference has no [1] or "1." in front.
    for sid in citestyles.BUNDLED:
        assert not got[sid]["text"][0].isdigit() and not got[sid]["text"].startswith("["), sid
    assert ".</i>." not in got["nature"]["html"]


def test_a_bibliography_in_the_styles_order(proj):
    items = [citestyles.csl_item("weber", WEBER), citestyles.csl_item("abbe", ABBE)]
    apa = [e["text"][:5] for e in citestyles.format_bibliography(proj, "apa", items)]
    assert apa == ["Abbe,", "Weber"], "author-date: by first author"
    ieee = [e["text"][:4] for e in citestyles.format_bibliography(proj, "ieee", items)]
    assert ieee == ["[1] ", "[2] "], "numbered: in the order given, a space after the number"


def test_volume_and_pages_come_from_openalex_once(proj, monkeypatch):
    calls = []

    def work_by_doi(doi):
        calls.append(doi)
        return {"id": "W1", "biblio": {"volume": "20", "issue": "1", "first_page": "125",
                                       "last_page": "125"}}
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", work_by_doi)
    got = citestyles.with_biblio(proj, WEBER)
    assert (got["volume"], got["issue"], got["page"]) == ("20", "1", "125")
    citestyles.with_biblio(proj, WEBER)
    assert len(calls) == 1, "cached"
    # A page range, and a DOI OpenAlex doesn't know (cached as a miss too).
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", lambda doi: (
        calls.append(doi), {"id": "W2", "biblio": {"first_page": "1", "last_page": "38"}})[1])
    assert citestyles.with_biblio(proj, {**ABBE, "doi": "10.1/x"})["page"] == "1–38"


def test_offline_and_not_cached_formats_without_them(proj, monkeypatch):
    from monallab.ingest import openalex

    def down(doi):
        raise openalex.OpenAlexError("timed out")
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", down)
    assert "volume" not in citestyles.with_biblio(proj, WEBER)


def test_a_projects_own_style_is_listed_and_used(proj):
    (proj.root / "styles").mkdir()
    src = (citestyles.BUNDLED_DIR / "apa.csl").read_text(encoding="utf-8")
    (proj.root / "styles" / "my-journal.csl").write_text(
        src.replace("<title>APA Style 7th edition</title>", "<title>My Journal</title>", 1),
        encoding="utf-8")
    styles = citestyles.list_styles(proj)
    assert [s["id"] for s in styles][:6] == citestyles.BUNDLED
    assert styles[-1] == {"id": "project:my-journal", "title": "My Journal", "bundled": False}
    item = citestyles.csl_item("a", ABBE)
    assert citestyles.format_one(proj, "project:my-journal", item)["text"].startswith("Abbe, E.")
    for bad in ("project:../apa", "project:missing", "nope"):
        with pytest.raises(citestyles.StyleError):
            citestyles.format_one(proj, bad, item)


def test_the_api_formats_papers_and_works(proj):
    save_sidecar(Paper(paper_id="weber2019", **{k: WEBER[k] for k in WEBER}),
                 proj.open_access / "weber2019.json")
    client = TestClient(create_app(proj))
    styles = client.get("/api/cite-styles").json()
    assert styles["default"] == "apa" and styles["styles"][0]["title"] == "APA Style 7th edition"

    out = client.post("/api/cite", json={"style": "vancouver", "paper_ids": ["weber2019"],
                                          "cached_only": True}).json()
    assert out["text"].startswith("Weber LM, Saelens W, Robinson MD.")
    assert out["html"].startswith("<p>") and len(out["entries"]) == 1
    work = client.post("/api/cite", json={"style": "apa", "works": [ABBE]}).json()
    assert work["text"].startswith("Abbe, E. (2017).")
    assert client.post("/api/cite", json={"style": "nope", "works": [ABBE]}).status_code == 404
    assert client.post("/api/cite", json={"paper_ids": ["missing"]}).status_code == 404
    assert client.post("/api/cite", json={}).status_code == 422
