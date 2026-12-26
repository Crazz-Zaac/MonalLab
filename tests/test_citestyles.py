"""Citation styles (#156): APA, Vancouver, IEEE, … from vendored CSL files,
rendered with citeproc-py, offline. OpenAlex is stubbed throughout."""
from __future__ import annotations

import re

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


class _Proj:  # only the bundled styles are used: no project folder needed
    root = "/nonexistent"


@pytest.mark.parametrize("style", citestyles.BUNDLED)
def test_html_escapes_the_fields_and_keeps_only_the_formatters_tags(style):
    """citeproc-py's HTML formatter doesn't escape fields, and the Settings
    preview shows this HTML: a title or name with markup (an OpenAlex record,
    a BibTeX import) must come out as text, while <i> (and small caps) stay."""
    item = citestyles.csl_item("x", {
        "title": 'A <img src=x onerror="alert(1)"> study & more',
        "authors": ["Ann <script>x()</script> Smith", "Bo Jones"],
        "year": 2020, "venue": "Journal of <b>Things</b>", "doi": "10.1/abc"})
    for out in (citestyles.format_one(_Proj(), style, item)["html"],
                citestyles.format_bibliography(_Proj(), style, [item])[0]["html"]):
        assert "<img" not in out and "<script" not in out and "onerror=\"" not in out
        assert "&lt;img" in out.lower()
        assert "&amp;amp;" not in out, "the style's own & is escaped once, not twice"
        tags = set(re.findall(r"</?([a-z]+)", out))
        assert tags <= {"i", "b", "u", "sup", "sub", "span", "l"}, tags


def test_a_proceedings_year_given_as_its_volume_is_left_out():
    """OpenAlex gives CVPR 2016 volume "2016": not a volume, so not printed as
    one ("CVPR, 2016, 770–778"). A journal's volume equal to its year stays."""
    conf = citestyles.csl_item("c", {"title": "Deep residual learning", "authors": ["Kaiming He"],
                                     "year": 2016, "venue": "CVPR", "volume": "2016",
                                     "page": "770–778"})
    assert conf["type"] == "paper-conference" and "volume" not in conf
    assert ", 2016, 770" not in citestyles.format_one(_Proj(), "apa", conf)["text"]
    journal = citestyles.csl_item("j", {"title": "A study", "authors": ["Ann Smith"], "year": 2016,
                                        "venue": "Journal of Things", "volume": "2016"})
    assert journal["volume"] == "2016"


def test_a_unicode_hyphen_in_a_first_name_keeps_both_initials(proj):
    # "Anne‐Laure" as Crossref and OpenAlex spell it, with U+2010.
    rec = {**WEBER, "authors": ["Anne\u2010Laure Boulesteix"]}
    text = citestyles.format_one(proj, "apa", citestyles.csl_item("w", rec))["text"]
    assert text.startswith("Boulesteix, A.-L. (2019)")


def test_a_lower_case_venue_is_capitalised_and_neurips_is_a_conference():
    rec = {**ABBE, "venue": "neural information processing systems"}
    item = citestyles.csl_item("l", rec)
    assert item["type"] == "paper-conference"
    assert item["container-title"] == "Neural Information Processing Systems"
    # A venue that has a capital is the venue's own spelling: kept.
    assert citestyles.csl_item("w", {**WEBER, "venue": "Genome biology"})[
        "container-title"] == "Genome biology"
    assert citestyles._venue_case("journal of the royal society") == \
        "Journal of the Royal Society"


def test_arxiv_is_the_publisher_of_a_preprint_not_its_journal(proj):
    rec = {**ABBE, "venue": "arXiv", "doi": "10.48550/arxiv.2003.00982"}
    item = citestyles.csl_item("d", rec)
    assert item["publisher"] == "arXiv" and "container-title" not in item
    text = citestyles.format_one(proj, "apa", item)["text"]
    assert "In arXiv" not in text
    assert "block models. arXiv. https://doi.org/10.48550/arxiv.2003.00982" in text


def test_a_lower_case_venue_keeps_its_acronyms_upper_case():
    item = citestyles.csl_item("x", {
        "title": "X", "authors": ["Ann Smith"], "year": 2020,
        "venue": "ieee transactions on pattern analysis and machine intelligence"})
    assert item["container-title"] == (
        "IEEE Transactions on Pattern Analysis and Machine Intelligence")
    assert citestyles.csl_item("y", {"title": "Y", "venue": "proceedings of the acm on databases"}
                               )["container-title"] == "Proceedings of the ACM on Databases"
