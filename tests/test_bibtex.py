"""BibTeX / CSL-JSON export and import (#59)."""
from __future__ import annotations

import pytest

from monallab import config
from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar
from monallab.storage import bibtex

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402


def _paper(**kw):
    base = dict(paper_id="kipf2017semi", title="Semi-Supervised Classification with GCNs",
                authors=["Thomas N. Kipf", "Max Welling"], year=2017,
                venue="ICLR", doi="10.1/abc")
    base.update(kw)
    return Paper(**base)


def _project(tmp_path, papers=None):
    proj = Project(tmp_path)
    proj.init()
    # `papers is None` means "give me the default"; an explicit [] means empty.
    for p in ([_paper()] if papers is None else papers):
        dest = proj.private if p.access_tier == config.TIER_PRIVATE else proj.open_access
        save_sidecar(p, dest / f"{p.paper_id}.json")
    return proj


# --- generation ---------------------------------------------------------------


def test_entry_uses_paper_id_as_key_and_protects_the_title():
    out = bibtex.to_bibtex(_paper())

    assert out.startswith("@inproceedings{kipf2017semi,")
    # Double braces keep "Semi-Supervised ... GCNs" from being lower-cased.
    assert "title = {{Semi-Supervised Classification with GCNs}}" in out
    # natbib/biblatex both want "Surname, Given" joined by " and ".
    assert "author = {Kipf, Thomas N. and Welling, Max}" in out
    assert "booktitle = {ICLR}" in out
    assert "year = {2017}" in out


def test_entry_type_follows_the_venue():
    assert bibtex.entry_type(_paper(venue="ICLR")) == "inproceedings"
    assert bibtex.entry_type(_paper(venue="Proceedings of NeurIPS")) == "inproceedings"
    assert bibtex.entry_type(_paper(venue="Journal of Machine Learning Research")) == "article"
    assert bibtex.entry_type(_paper(venue="")) == "misc"
    # An arXiv "venue" is not a journal.
    assert bibtex.entry_type(_paper(venue="arXiv:2003.00982")) == "misc"


def test_spelled_out_conference_venues_are_proceedings():
    """OpenAlex often spells venues out, which the acronym list alone misses."""
    assert bibtex.entry_type(_paper(venue="neural information processing systems")) == (
        "inproceedings")
    assert bibtex.entry_type(
        _paper(venue="ACM SIGKDD Conference on Knowledge Discovery")) == "inproceedings"


def test_arxiv_doi_yields_an_eprint():
    # arXiv DOIs separate with a dot: 10.48550/arxiv.1910.12892
    out = bibtex.to_bibtex(_paper(venue="", doi="10.48550/arxiv.1910.12892"))

    assert "eprint = {1910.12892}" in out
    assert "archivePrefix = {arXiv}" in out


def test_arxiv_entries_get_eprint_fields():
    out = bibtex.to_bibtex(_paper(venue="arXiv:2003.00982", doi=""))

    assert out.startswith("@misc{")
    assert "eprint = {2003.00982}" in out
    assert "archivePrefix = {arXiv}" in out


def test_special_characters_are_escaped():
    out = bibtex.to_bibtex(_paper(title="Cost: 50% & 100_x", venue="R&D"))

    assert r"50\% \& 100\_x" in out
    assert r"R\&D" in out


def test_library_export_is_sorted_and_tier_filtered(tmp_path):
    proj = _project(tmp_path, [
        _paper(paper_id="b2020", title="Later", year=2020),
        _paper(paper_id="a2015", title="Earlier", year=2015),
        _paper(paper_id="secret2019", title="Private one", year=2019,
               access_tier=config.TIER_PRIVATE),
    ])

    everything = bibtex.library(proj)
    assert everything.index("a2015") < everything.index("secret2019") < everything.index("b2020")

    open_only = bibtex.library(proj, tier=config.TIER_OPEN)
    assert "secret2019" not in open_only, "the private tier must stay out unless asked for"
    assert "a2015" in open_only


# --- parsing -------------------------------------------------------------------

SAMPLE_BIB = """
@inproceedings{kipf2017semi,
  title = {{Semi-Supervised Classification with GCNs}},
  author = {Kipf, Thomas N. and Welling, Max},
  booktitle = {ICLR},
  year = {2017},
  doi = {10.1/abc}
}
@article{abbe2017community,
  title = {Community detection, and {SBM}s},
  author = {Abbe, Emmanuel},
  journal = {JMLR},
  year = {2017}
}
"""


def test_parse_bibtex_handles_nested_braces_and_commas():
    recs = {r["key"]: r for r in bibtex.parse_bibtex(SAMPLE_BIB)}

    assert set(recs) == {"kipf2017semi", "abbe2017community"}
    k = recs["kipf2017semi"]
    assert k["title"] == "Semi-Supervised Classification with GCNs"
    assert k["authors"] == ["Thomas N. Kipf", "Max Welling"]
    assert k["year"] == 2017 and k["venue"] == "ICLR"
    # A comma inside a braced value must not split the entry, and nested braces
    # around an acronym must survive.
    assert recs["abbe2017community"]["title"] == "Community detection, and SBMs"


CSL_JSON = """
[{"id": "kipf2017semi", "type": "paper-conference",
  "title": "Semi-Supervised Classification with GCNs",
  "author": [{"given": "Thomas N.", "family": "Kipf"}, {"given": "Max", "family": "Welling"}],
  "issued": {"date-parts": [[2017, 4]]},
  "container-title": "ICLR", "DOI": "10.1/abc"}]
"""


def test_parse_csl_json():
    (rec,) = bibtex.parse(CSL_JSON)

    assert rec["key"] == "kipf2017semi"
    assert rec["title"] == "Semi-Supervised Classification with GCNs"
    assert rec["authors"] == ["Thomas N. Kipf", "Max Welling"]
    assert rec["year"] == 2017 and rec["venue"] == "ICLR"


def test_parse_picks_the_format_from_the_content():
    assert len(bibtex.parse(SAMPLE_BIB)) == 2
    assert len(bibtex.parse(CSL_JSON)) == 1
    assert bibtex.parse("not a bibliography at all") == []


# --- round trip -----------------------------------------------------------------


def test_export_then_import_preserves_the_metadata(tmp_path):
    """The issue's round-trip criterion: export -> import -> same metadata."""
    original = _paper()
    proj = _project(tmp_path, [original])

    exported = bibtex.library(proj)
    target = Project(tmp_path / "second")
    target.init()
    bibtex.import_records(target, bibtex.parse(exported))

    back = load_sidecar(target.open_access / "kipf2017semi.json")
    assert back.paper_id == original.paper_id
    assert back.title == original.title
    assert back.authors == original.authors
    assert back.year == original.year
    assert back.venue == original.venue
    assert back.doi == original.doi


def test_import_keeps_existing_highlights(tmp_path):
    proj = _project(tmp_path)
    sidecar = proj.open_access / "kipf2017semi.json"
    paper = load_sidecar(sidecar)
    paper.highlights = [Highlight(id="h_0001", text="my own note", tags=["claim"])]
    save_sidecar(paper, sidecar)

    out = bibtex.import_records(proj, bibtex.parse(SAMPLE_BIB))

    assert out["updated"] == 1 and out["created"] == 1
    kept = load_sidecar(sidecar)
    assert [h.text for h in kept.highlights] == ["my own note"], (
        "an import refreshes metadata; it must never discard your highlights"
    )


def test_import_derives_a_key_when_the_entry_has_none(tmp_path):
    proj = _project(tmp_path, [])
    out = bibtex.import_records(proj, [
        {"key": "", "title": "Attention is all you need",
         "authors": ["Ashish Vaswani"], "year": 2017},
    ])

    assert out["keys"] == ["vaswani2017attention"]
    assert (proj.open_access / "vaswani2017attention.json").exists()


def test_import_attaches_a_referenced_pdf(tmp_path):
    proj = _project(tmp_path, [])
    src = tmp_path / "zotero" / "paper.pdf"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"%PDF-1.4 fake")

    out = bibtex.import_records(proj, [{
        "key": "x2020", "title": "A paper", "authors": ["Ann Bell"], "year": 2020,
        # Zotero's shape: Label:path:mimetype
        "file": f"Full Text PDF:{src}:application/pdf",
    }])

    assert out["pdfs"] == 1
    assert (proj.open_access / "x2020.pdf").read_bytes() == b"%PDF-1.4 fake"
    assert load_sidecar(proj.open_access / "x2020.json").source_pdf == "x2020.pdf"


def test_import_ignores_a_missing_pdf_path(tmp_path):
    proj = _project(tmp_path, [])
    out = bibtex.import_records(proj, [{
        "key": "y2020", "title": "B paper", "authors": ["Ann Bell"], "year": 2020,
        "file": "Full Text PDF:/nope/does-not-exist.pdf:application/pdf",
    }])

    assert out["pdfs"] == 0
    assert not (proj.open_access / "y2020.pdf").exists()


def test_import_skips_entries_with_nothing_identifying(tmp_path):
    proj = _project(tmp_path, [])
    out = bibtex.import_records(proj, [{"key": "ghost", "title": "", "authors": []}])

    assert out == {"created": 0, "updated": 0, "pdfs": 0, "keys": []}


# --- API / CLI ---------------------------------------------------------------------


def test_export_endpoint_downloads_bibtex(tmp_path):
    client = TestClient(create_app(_project(tmp_path)))

    r = client.get("/api/export/bib")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/x-bibtex")
    assert "monallab.bib" in r.headers["content-disposition"]
    assert "@inproceedings{kipf2017semi," in r.text
    assert client.get("/api/export/bib?tier=nope").status_code == 400


def test_import_endpoint(tmp_path):
    proj = _project(tmp_path, [])
    client = TestClient(create_app(proj))

    r = client.post("/api/import/bib", json={"text": SAMPLE_BIB})
    assert r.status_code == 200
    assert r.json()["created"] == 2
    # The papers show up in the library straight away.
    assert "kipf2017semi" in [p["paper_id"] for p in client.get("/api/papers").json()]

    assert client.post("/api/import/bib", json={"text": "nonsense"}).status_code == 400
    assert client.post(
        "/api/import/bib", json={"text": SAMPLE_BIB, "tier": "bogus"}
    ).status_code == 400


def test_cli_export_writes_a_file(tmp_path, monkeypatch, capsys):
    from monallab import cli

    proj = _project(tmp_path)
    monkeypatch.setattr("monallab.core.project.Project.find",
                        classmethod(lambda cls, start=None: proj))
    out = tmp_path / "out.bib"

    assert cli.main(["export", "bib", "-o", str(out)]) == 0
    assert "@inproceedings{kipf2017semi," in out.read_text()
    assert "wrote 1 entry" in capsys.readouterr().out
