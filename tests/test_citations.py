"""Tests for bibliography parsing and citation resolution (#56).

The parsing half is pure string work, so it is tested without any PDF. The
resolve half is tested with a stubbed OpenAlex so nothing touches the network.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from monallab.core.project import Project
from monallab.ingest import citations

NUMERIC_REFS = """
References

[1] A. Vaswani, N. Shazeer, and N. Parmar. Attention is all you need. In
NeurIPS, 2017.
[2] T. N. Kipf and M. Welling. Semi-supervised classification with graph con-
volutional networks. In ICLR, 2017.
[3] V. P. Dwivedi and X. Bresson. Benchmarking graph neural networks.
arXiv, 2020.
"""

DOTTED_REFS = """
REFERENCES

1. Vaswani, A. Attention is all you need. NeurIPS, 2017.
2. Kipf, T. N. Semi-supervised classification with graph networks. ICLR, 2017.
3. Dwivedi, V. P. Benchmarking graph neural networks. arXiv, 2020.
"""

AUTHOR_YEAR_REFS = """
References

Kipf, T. N., & Welling, M. (2017). Semi-supervised classification with graph
convolutional networks. ICLR.
Vaswani, A., Shazeer, N. (2017). Attention is all you need. NeurIPS.
Dwivedi, V. P. (2020). Benchmarking graph neural networks. arXiv preprint.
"""


def test_parses_bracketed_numeric_entries():
    out = citations.parse_entries(NUMERIC_REFS)

    assert out["style"] == "numeric"
    keys = [e["key"] for e in out["entries"]]
    assert keys == ["1", "2", "3"]

    first = out["entries"][0]
    assert "Attention is all you need" in first["raw"]
    assert first["year"] == 2017
    # The hyphenated line break in entry 2 is joined, not left split.
    assert "convolutional networks" in out["entries"][1]["raw"]
    assert "con- volutional" not in out["entries"][1]["raw"]


def test_parses_dotted_numeric_entries():
    out = citations.parse_entries(DOTTED_REFS)

    assert out["style"] == "numeric"
    assert [e["key"] for e in out["entries"]] == ["1", "2", "3"]


def test_parses_author_year_entries():
    out = citations.parse_entries(AUTHOR_YEAR_REFS)

    assert out["style"] == "author-year"
    keys = [e["key"] for e in out["entries"]]
    assert keys == ["kipf2017", "vaswani2017", "dwivedi2020"]


# Real shape from literature/open_access/dwivedi2020benchmarking.pdf: author–year
# in "Firstname Lastname." order, wrapped lines, and a reference that trails its
# year with an ISSN — which used to swallow the following entry.
NAME_FIRST_REFS = """
References

Emmanuel Abbe. Community detection and stochastic block models: recent developments.
The Journal of Machine Learning Research, 18(1):6446-6531, 2017.
Radhakrishna Achanta, Appu Shaji, Kevin Smith, Aurelien Lucchi, Pascal Fua, and Sabine
Susstrunk. Slic superpixels compared to state-of-the-art superpixel methods. IEEE Trans.
Pattern Anal. Mach. Intell., 34(11):2274-2282, November 2012. ISSN 0162-8828.
David Applegate, Ribert Bixby, Vasek Chvatal, and William Cook. Concorde tsp solver,
2006.
"""


def test_parses_name_first_author_year_without_merging_entries():
    out = citations.parse_entries(NAME_FIRST_REFS)

    assert out["style"] == "author-year"
    # Surname is taken from the words before the first comma/period, so it works
    # for "Emmanuel Abbe." as well as "Kipf, T. N.".
    assert [e["key"] for e in out["entries"]] == ["abbe2017", "achanta2012", "applegate2006"]
    # The ISSN after the year must not merge Achanta into Applegate.
    assert "Concorde" not in out["entries"][1]["raw"]
    assert "Concorde tsp solver" in out["entries"][2]["raw"]


def test_short_fragments_are_not_emitted_as_entries():
    # A stray page number between entries must not become a citation.
    text = NAME_FIRST_REFS.replace("2006.\n", "2006.\n17\n")
    keys = [e["key"] for e in citations.parse_entries(text)["entries"]]

    assert keys == ["abbe2017", "achanta2012", "applegate2006"]


def test_no_references_section_is_not_an_error():
    assert citations.parse_entries("") == {"style": "none", "entries": []}
    assert citations.parse_entries("Some body text, no bibliography here.") == {
        "style": "none",
        "entries": [],
    }


def test_too_few_markers_is_not_treated_as_numeric():
    # "[1]"/"[2]" inside prose must not be mistaken for a bibliography.
    text = "References\n[1] only one real entry here.\n"
    assert citations.parse_entries(text)["style"] == "none"


def _project(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    return proj


def test_resolve_caches_hits_and_skips_the_network_next_time(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    calls = []

    def fake_search(query, limit=5, oa_only=True, venue=None, title_only=False):
        calls.append(query)
        return [{
            "paper_id": "kipf2017semi", "title": "Semi-supervised classification",
            "authors": ["Thomas Kipf"], "year": 2017, "venue": "ICLR",
            "doi": "10.1/x", "abstract": "We present...", "is_oa": True,
            "pdf_url": "", "oa_url": "https://example.org/p",
        }]

    monkeypatch.setattr("monallab.ingest.openalex.search", fake_search)

    first = citations.resolve(proj, "Kipf and Welling. Semi-supervised. ICLR 2017.")
    assert first["found"] is True
    assert first["title"] == "Semi-supervised classification"
    assert first["cached"] is False

    second = citations.resolve(proj, "Kipf and Welling. Semi-supervised. ICLR 2017.")
    assert second["found"] is True
    assert second["cached"] is True
    assert len(calls) == 1, "a resolved citation must not hit the network twice"


def test_resolve_caches_a_definitive_miss_but_not_a_network_error(tmp_path, monkeypatch):
    proj = _project(tmp_path)

    monkeypatch.setattr("monallab.ingest.openalex.search", lambda *a, **k: [])
    assert citations.resolve(proj, "nothing matches this")["found"] is False
    # A real "no match" is remembered.
    assert citations.resolve(proj, "nothing matches this")["cached"] is True

    from monallab.ingest import openalex

    def boom(*a, **k):
        raise openalex.OpenAlexError("offline")

    monkeypatch.setattr("monallab.ingest.openalex.search", boom)
    later = "Ann Lee. Later success in citation lookup. JMLR, 2020."
    out = citations.resolve(proj, later)
    assert out["found"] is False and "offline" in out["error"]
    # Transient failures are NOT cached, so it can succeed once back online.
    monkeypatch.setattr("monallab.ingest.openalex.search", lambda *a, **k: [
        {"paper_id": "lee2020later", "title": "Later success in citation lookup",
         "authors": ["Ann Lee"], "year": 2020,
         "venue": "", "doi": "", "abstract": "", "is_oa": False, "pdf_url": "",
         "oa_url": ""}
    ])
    assert citations.resolve(proj, later)["found"] is True


def test_resolve_cached_only_never_calls_the_network(tmp_path, monkeypatch):
    proj = _project(tmp_path)

    def boom(*a, **k):
        raise AssertionError("cached_only must not reach the network")

    monkeypatch.setattr("monallab.ingest.openalex.search", boom)
    out = citations.resolve(proj, "unseen", allow_network=False)
    assert out["found"] is False


def test_to_bibtex_escapes_and_includes_the_key():
    entry = citations.to_bibtex({
        "paper_id": "dwivedi2020benchmarking",
        "title": "Benchmarking GNNs & more",
        "authors": ["V. Dwivedi", "X. Bresson"],
        "year": 2020, "venue": "arXiv", "doi": "10.1/abc", "oa_url": "",
    })

    # storage.bibtex now owns the format (#59): entry type from the venue
    # (arXiv is a preprint server, not a journal), a brace-protected title, and
    # "Surname, Given" authors — the form natbib and biblatex parse.
    assert entry.startswith("@misc{dwivedi2020benchmarking,")
    assert r"title = {{Benchmarking GNNs \& more}}" in entry
    assert "author = {Dwivedi, V. and Bresson, X.}" in entry
    assert "year = {2020}" in entry
    assert entry.rstrip().endswith("}")


def test_abstract_is_rebuilt_from_the_inverted_index():
    from monallab.ingest.openalex import _abstract

    assert _abstract({"abstract_inverted_index": {"graph": [1], "We": [0], "nets": [2]}}) == (
        "We graph nets"
    )
    assert _abstract({}) == ""


# --- API routes --------------------------------------------------------------

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.schemas import Paper, save_sidecar  # noqa: E402
from monallab.web import create_app  # noqa: E402


def _project_with_paper(tmp_path):
    proj = _project(tmp_path)
    save_sidecar(
        Paper(paper_id="demo2020", title="Demo", access_tier="open_access"),
        proj.open_access / "demo2020.json",
    )
    return proj


def test_citations_endpoint_is_empty_without_a_pdf(tmp_path):
    client = TestClient(create_app(_project_with_paper(tmp_path)))

    r = client.get("/api/papers/demo2020/citations")
    assert r.status_code == 200
    assert r.json() == {"style": "none", "entries": [], "format": ""}
    assert client.get("/api/papers/nope/citations").status_code == 404


def test_resolve_endpoint_reports_library_membership(tmp_path, monkeypatch):
    proj = _project_with_paper(tmp_path)
    client = TestClient(create_app(proj))

    monkeypatch.setattr("monallab.ingest.openalex.search", lambda *a, **k: [
        {"paper_id": "demo2020", "title": "Demo", "authors": ["A"], "year": 2020,
         "venue": "arXiv", "doi": "", "abstract": "", "is_oa": True,
         "pdf_url": "", "oa_url": ""}
    ])

    got = client.post("/api/citations/resolve", json={"query": "Demo 2020"}).json()
    assert got["found"] is True
    # demo2020 is already a sidecar in this project.
    assert got["in_library"] is True
    # venue "arXiv" is a preprint server, so the entry type is @misc (#59).
    assert got["bibtex"].startswith("@misc{demo2020,")


def test_resolve_endpoint_stays_200_when_offline(tmp_path, monkeypatch):
    client = TestClient(create_app(_project_with_paper(tmp_path)))

    from monallab.ingest import openalex

    def boom(*a, **k):
        raise openalex.OpenAlexError("network down")

    monkeypatch.setattr("monallab.ingest.openalex.search", boom)

    r = client.post("/api/citations/resolve", json={"query": "anything"})
    assert r.status_code == 200, "reading must not break when a lookup fails"
    assert r.json()["found"] is False


def test_add_citation_creates_a_paper(tmp_path, monkeypatch):
    proj = _project_with_paper(tmp_path)
    client = TestClient(create_app(proj))

    monkeypatch.setattr("monallab.ingest.openalex.search", lambda *a, **k: [
        {"paper_id": "kipf2017semi", "title": "Semi-supervised", "authors": ["T. Kipf"],
         "year": 2017, "venue": "ICLR", "doi": "10.1/k", "abstract": "",
         "is_oa": True, "pdf_url": "", "oa_url": ""}
    ])
    # No free copy: adding then looks the DOI up for one (#113); none here.
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", lambda doi: None)

    r = client.post("/api/citations/add", json={
        "query": "T. Kipf and M. Welling. Semi-supervised classification. ICLR, 2017."})
    assert r.status_code == 200
    assert r.json()["paper_id"] == "kipf2017semi"

    sidecar = proj.open_access / "kipf2017semi.json"
    assert sidecar.exists()
    assert json.loads(sidecar.read_text())["title"] == "Semi-supervised"
    # It shows up in the library listing without a restart.
    assert "kipf2017semi" in [p["paper_id"] for p in client.get("/api/papers").json()]


def test_add_citation_404s_when_unresolvable(tmp_path, monkeypatch):
    client = TestClient(create_app(_project_with_paper(tmp_path)))
    monkeypatch.setattr("monallab.ingest.openalex.search", lambda *a, **k: [])

    assert client.post("/api/citations/add", json={"query": "???"}).status_code == 404


# --- regressions found while testing the reader (#56) -------------------------

DUVENAUD = (
    "David K. Duvenaud, Dougal Maclaurin, Jorge Aguilera-Iparraguirre, Rafael "
    "Bombarell, Timothy Hirzel, Alán Aspuru-Guzik, and Ryan P. Adams. Convolutional "
    "networks on graphs for learning molecular \ufb01ngerprints. In Advances in Neural "
    "Information Processing Systems 28, pages 2224–2232, 2015."
)
HGNN = {"paper_id": "liu2019hyperbolic", "title": "Hyperbolic Graph Neural Networks",
        "authors": ["Qi Liu", "Maximilian Nickel", "Douwe Kiela"], "year": 2019,
        "venue": "NeurIPS", "doi": "", "abstract": "", "is_oa": True, "pdf_url": "",
        "oa_url": ""}
DUV = {"paper_id": "duvenaud2015convolutional",
       "title": "Convolutional Networks on Graphs for Learning Molecular Fingerprints",
       "authors": ["David Duvenaud", "Dougal Maclaurin"], "year": 2015, "venue": "NeurIPS",
       "doi": "", "abstract": "", "is_oa": True, "pdf_url": "", "oa_url": ""}


def test_resolve_rejects_an_unrelated_top_hit(tmp_path, monkeypatch):
    """OpenAlex's top hit shared only generic words with the reference and was
    shown as if it were the cited paper (it was the paper being read)."""
    proj = _project(tmp_path)
    monkeypatch.setattr("monallab.ingest.openalex.search", lambda *a, **k: [HGNN])
    assert citations.resolve(proj, DUVENAUD)["found"] is False


def test_resolve_picks_the_verified_candidate_not_the_first(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    seen = {}

    def fake_search(query, limit=5, oa_only=True, venue=None, title_only=False):
        seen.setdefault("calls", []).append((query, title_only))
        seen["limit"] = limit
        return [HGNN, DUV]

    monkeypatch.setattr("monallab.ingest.openalex.search", fake_search)
    out = citations.resolve(proj, DUVENAUD)
    assert out["found"] is True and out["paper_id"] == "duvenaud2015convolutional"
    assert seen["limit"] > 1
    # The parsed title is searched first, with the ligature normalised.
    first_query, title_only = seen["calls"][0]
    assert title_only is True
    assert first_query == "Convolutional networks on graphs for learning molecular fingerprints"


def test_falls_back_to_full_text_search_without_venue_boilerplate(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    calls = []

    def fake_search(query, limit=5, oa_only=True, venue=None, title_only=False):
        calls.append((query, title_only))
        return [DUV] if not title_only else []

    monkeypatch.setattr("monallab.ingest.openalex.search", fake_search)
    assert citations.resolve(proj, DUVENAUD)["found"] is True
    assert [t for _, t in calls] == [True, False]
    assert "Advances in Neural" not in calls[1][0]


def test_extract_title_from_common_reference_shapes():
    assert citations.extract_title(DUVENAUD) == (
        "Convolutional networks on graphs for learning molecular fingerprints")
    assert citations.extract_title(
        "Thomas N. Kipf and Max Welling. Semi-supervised classification with graph "
        "convolutional networks. In ICLR, 2017.") == (
        "Semi-supervised classification with graph convolutional networks")
    assert citations.extract_title(
        "Duncan J Watts and Steven H Strogatz. Collective dynamics of \u2018small-world\u2019"
        "networks. Nature, 393(6684):440, 1998.") == (
        "Collective dynamics of small-world networks")
    assert citations.extract_title("no title here") is None


def test_extract_title_from_acm_style_year_before_title():
    """ACM style puts the year between the authors and the title.

    Real shape from literature/open_access/ying2018graph.pdf. Without handling
    it, the segment after the author list is just "2006", which is too short to
    be a title, so every reference in such a paper fell back to full-text
    search — the path that ranks reference strings poorly.
    """
    assert citations.extract_title(
        "A. Andoni and P. Indyk. 2006. Near-optimal hashing algorithms for "
        "approximate nearest neighbor in high dimensions. In FOCS.") == (
        "Near-optimal hashing algorithms for approximate nearest neighbor in "
        "high dimensions")
    assert citations.extract_title(
        "T. Bansal, D. Belanger, and A. McCallum. 2016. Ask the GRU: Multi-task "
        "learning for deep text recommendations. In RecSys. ACM.") == (
        "Ask the GRU: Multi-task learning for deep text recommendations")
    # A year suffix ("2016a.") is just as much a year.
    assert citations.extract_title(
        "M. Abadi and A. Agarwal. 2016a. Tensorflow: Large-scale machine "
        "learning on heterogeneous systems. arXiv.") == (
        "Tensorflow: Large-scale machine learning on heterogeneous systems")


def test_lead_surname_skips_initials():
    assert citations._lead_surname(DUVENAUD) == "duvenaud"
    assert citations._lead_surname("Kipf, T. N., & Welling, M. Semi.") == "kipf"
    assert citations._lead_surname("Emmanuel Abbe. Community detection. JMLR, 2017.") == "abbe"


def test_trailing_page_number_is_stripped_from_the_last_entry():
    text = "References\n[1] Ann Bell. A first long enough title. In ICML, 2018.\n" \
           "[2] Carl Dunn. A second long enough title. In NeurIPS, 2019.\n" \
           "[3] M. Zitnik. Modeling polypharmacy. Bioinformatics, 34(13):i457–i466, 2018. 12\n"
    entries = citations.parse_entries(text)["entries"]
    assert entries[-1]["raw"].endswith("2018.")


# --- author-year bibliography from "Benchmarking Graph Neural Networks" -------
# Real extraction shape: year-letter suffixes, a page number and a running
# header between entries, and an arXiv id that looks like a year.
BENCH_REFS = """References
Haggai Maron, Heli Ben-Hamu, Nadav Shamir, and Yaron Lipman. Invariant and equivariant
graph networks. International Conference on Learning Representations, 2019b.
45
Dwivedi, Joshi, Luu, Laurent, Bengio and Bresson
Haggai Maron, Ethan Fetaya, Nimrod Segol, and Yaron Lipman. On the universality of
invariant networks. International Conference on Machine Learning, 2019c.
Péter Mernyei and Cătălina Cangea. Wiki-cs: A wikipedia-based benchmark for graph neural
networks. arXiv preprint arXiv:2007.02901, 2020.
46
Benchmarking Graph Neural Networks
Alvaro Sanchez-Gonzalez, Jonathan Godwin, Tobias Pfaff, Rex Ying, Jure Leskovec, and
Peter W. Battaglia. Learning to simulate complex physics with graph networks. arXiv
preprint arXiv:2002.09405, 2020.
47
Dwivedi, Joshi, Luu, Laurent, Bengio and Bresson
Oriol Vinyals, Meire Fortunato, and Navdeep Jaitly. Pointer networks. In Advances in
Neural Information Processing Systems, pages 2692–2700, 2015.
48
Benchmarking Graph Neural Networks
Mikhail Belkin and Partha Niyogi. Laplacian eigenmaps for dimensionality reduction and
data representation. Neural computation, 15(6):1373–1396, 2003.
"""


def test_author_year_keys_on_a_real_bibliography():
    parsed = citations.parse_entries(BENCH_REFS)
    assert parsed["style"] == "author-year"
    keys = [e["key"] for e in parsed["entries"]]
    assert keys == [
        "maron2019b",  # suffix kept; entry closes on "2019b."
        "maron2019c",
        "mernyei2020",  # no longer swallowed by the Maron entry
        "sanchez-gonzalez2020",  # not 2002 from arXiv:2002.09405
        "vinyals2015",  # running header + page number not glued on
        "belkin2003",  # first author, not "niyogi"
    ]
    for e in parsed["entries"]:
        assert "Dwivedi, Joshi" not in e["raw"]
        assert "Benchmarking Graph Neural Networks" not in e["raw"]


def test_running_headers_and_page_numbers_are_dropped_but_references_kept():
    text = citations._drop_running_headers(BENCH_REFS)
    assert "\n45\n" not in text
    assert "Dwivedi, Joshi, Luu" not in text
    assert "Pointer networks." in text


def test_bibliography_cache_is_redone_when_the_parser_changes(tmp_path, monkeypatch):
    """A parse cached by an older parser must not outlive a parser fix."""
    proj = _project(tmp_path)
    pdf = tmp_path / "p.pdf"
    pdf.write_bytes(b"%PDF-1.4")
    calls = []

    def fake_parse(path, prefer=""):
        calls.append((path, prefer))
        return {"style": "numeric", "entries": [{"key": "1", "raw": "x"}]}

    monkeypatch.setattr(citations, "parse_pdf", fake_parse)
    citations.bibliography(proj, "p", pdf)
    citations.bibliography(proj, "p", pdf)
    assert len(calls) == 1  # cached

    monkeypatch.setattr(citations, "BIB_PARSER_VERSION", citations.BIB_PARSER_VERSION + 1)
    citations.bibliography(proj, "p", pdf)
    assert len(calls) == 2  # re-parsed after the version bump
    citations.bibliography(proj, "p", pdf, prefer="author-year")
    assert calls[-1] == (pdf, "author-year")  # and when the reader says how it cites


def test_the_style_a_paper_is_said_to_use_is_tried_first(monkeypatch):
    """Told how the paper cites (its journal's style), the parser tries that
    style first; untold, numbered markers still come first."""
    monkeypatch.setattr(citations, "_plausible", lambda entries: True)
    text = "References\n[1] A. Author. A title. 2019.\n[2] B. Author. Another. 2020.\n"
    assert citations.parse_entries(text)["style"] == "numeric"
    assert citations.parse_entries(text, "numeric")["style"] == "numeric"
    assert citations.parse_entries(text, "author-year")["style"] == "author-year"


# --- a thesis: references far from the end, appendices after them -------------

THESIS_TAIL = """References
1. Johnson AEW, Bulgarelli L, Shen L, Gayles A, Shammout A, Horng S, Pollard TJ,
Moody B, Gow B, Lehman LWH, Celi LA, and Mark RG. MIMIC-IV, a freely accessible
electronic health record dataset. Scientific Data 2023; 10:1. doi: 10.1038/s41597-022-01899-x
2. Lewis P, Perez E, Piktus A, et al. Retrieval-augmented generation for knowledge-intensive
NLP tasks. Advances in Neural Information Processing Systems 2020; 33:9459-74.
3. Agarwal S, Sahu G, Puri A, Laradji IH, Dvijotham KD, Stanley J, and Charlin L. LitLLM:
A Toolkit for Scientific Literature Review
with large language models. arXiv 2024. doi: 10.48550/arXiv.2402.01788
4. Brown LD, Cai TT, and DasGupta A. Interval estimation for a binomial proportion.
Statistical Science 2001; 16:101-33. doi: 10.1214/ss/1009213286
A Supplementary figures
Correct answers by question
Llama 3.2 (3B) MedLlama 2 (7B)
1. Model wrong: the generated answer contradicts the reference answer.
4. Model actually correct (model ok): the generated answer was right.
E Declaration of academic integrity
"""


def test_an_appendix_after_the_references_is_not_part_of_them():
    text = citations._before_appendix(THESIS_TAIL.split("\n", 1)[1])
    out = citations.parse_entries(text)
    assert out["style"] == "numeric"
    assert [e["key"] for e in out["entries"]] == ["1", "2", "3", "4"]
    by_key = {e["key"]: e["raw"] for e in out["entries"]}
    assert by_key["1"].startswith("Johnson AEW"), "not overwritten by the appendix's own '1.'"
    assert by_key["4"].endswith("doi: 10.1214/ss/1009213286"), "the last one ends with its DOI"
    assert "Supplementary" not in by_key["4"]
    # A title that wraps onto a line of its own is not taken for an appendix.
    assert "A Toolkit for Scientific Literature Review with large language models" in by_key["3"]


def test_numbering_out_of_sequence_is_text_not_a_new_entry():
    # Without the appendix cut, a later numbered list still can't restart the entries.
    no_heading = THESIS_TAIL.split("\n", 1)[1].replace("A Supplementary figures\n", "")
    out = citations.parse_entries(no_heading)
    keys = [e["key"] for e in out["entries"]]
    assert keys == ["1", "2", "3", "4"]
    assert out["entries"][0]["raw"].startswith("Johnson AEW")


def _many_page_pdf(pages):
    """A PDF with one text block per page (each a list of lines), no dependency."""
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", None,
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    kids = []
    for lines in pages:
        content = ["BT", "/F1 10 Tf", "1 0 0 1 72 740 Tm", "12 TL"]
        for ln in lines:
            safe = ln.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            content.append(f"({safe}) Tj T*")
        content.append("ET")
        stream = "\n".join(content).encode("latin-1")
        length = str(len(stream)).encode()
        objs.append(b"<< /Length " + length + b" >>\nstream\n" + stream + b"\nendstream")
        objs.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                    f"/Resources << /Font << /F1 3 0 R >> >> /Contents {len(objs)} 0 R >>".encode())
        kids.append(len(objs))
    objs[1] = (f"<< /Type /Pages /Kids [{' '.join(f'{k} 0 R' for k in kids)}] "
               f"/Count {len(kids)} >>").encode()
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for n, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += f"{n} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n".encode() + b"0000000000 65535 f \n"
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def test_references_sixteen_pages_from_the_end_are_found(tmp_path):
    pytest.importorskip("pypdf")
    body = [[f"Some chapter text, page {i}."] for i in range(1, 58)]
    refs = [THESIS_TAIL.split("A Supplementary figures")[0].splitlines()]
    appendix = [["A Supplementary figures", "Correct answers by question"]] + \
        [["1. Model wrong: an appendix list.", "4. Model actually correct."] for _ in range(14)]
    pdf = tmp_path / "thesis.pdf"
    pdf.write_bytes(_many_page_pdf(body + refs + appendix))

    out = citations.parse_pdf(pdf)

    assert out["style"] == "numeric"
    assert [e["key"] for e in out["entries"]] == ["1", "2", "3", "4"]
    assert out["entries"][0]["raw"].startswith("Johnson AEW")


@pytest.mark.parametrize("authors, year, title", [
    ("Li Deng, Jinyu Li, Jui-Ting Huang, Kaisheng Yao, Dong Yu, Frank Torsten Bernd Seide, "
     "Michael L. Seltzer, Geoff Zweig, Xiaodong He, Jason D. Williams, Yifan Gong, Alex Acero",
     2013, "Recent advances in deep learning for speech research at Microsoft"),
    ("Chin-Chia Michael Yeh, Yan Zhu, Eamonn Keogh", 2016,
     "Matrix Profile I: All Pairs Similarity Joins for Time Series"),
])
def test_cite_reference_string_reads_back_its_title(authors, year, title):
    """Cite writes an OpenAlex reference as "Authors (year). Title." (app.js,
    openAlexRefString) and the card looks that string up here: the title has to
    come back out, or the search runs on the author names and misses."""
    raw = f"{authors} ({year}). {title}."
    assert citations.extract_title(raw) == title
    lead = authors.split(",")[0]
    assert citations._verify(raw, {"title": title, "year": year, "authors": [lead]})


# --- Springer's basic author–year style (#189) --------------------------------------

SPRINGER_REFS = (Path(__file__).parent / "data" / "springer_refs.txt").read_text(encoding="utf-8")


def test_a_springer_list_is_split_at_each_head():
    """Nilsson et al. (2022), Data Mining and Knowledge Discovery: 33 references
    that close on a DOI, not a full stop, read as 6 run-together entries."""
    out = citations.parse_entries(SPRINGER_REFS)
    keys = [e["key"] for e in out["entries"]]
    assert out["style"] == "author-year"
    assert len(keys) == 33
    assert keys[:5] == ["akaike1974", "alaee2020", "bagnall2014", "calinsky1974", "chiu2003"]
    assert keys[-5:] == ["yeh2016", "yoshimura2019", "zhu2016", "zhu2018", "zimmerman2019"]
    by_key = {e["key"]: e for e in out["entries"]}
    # Each entry is one reference, from its head to the next.
    for e in out["entries"]:
        assert len(re.findall(r"\(\d{4}[a-z]?\)\s", e["raw"])) == 1, e["raw"]
    # The year is the head's, not a DOI's or a conference's that comes later.
    assert by_key["alaee2020"]["year"] == 2020 and by_key["nunthanid2012"]["year"] == 2012
    # Single-author heads and initials after the surname key on the surname.
    single = {"akaike1974", "huber2021", "hyyrö2001", "mueen2014", "renard2017", "yeh2016"}
    assert single <= set(by_key)


def test_springer_entries_keep_their_text_whole():
    by_key = {e["key"]: e["raw"] for e in citations.parse_entries(SPRINGER_REFS)["entries"]}
    # A year broken across lines ("Asoh H (2" / "019)") is rejoined.
    assert by_key["yoshimura2019"].startswith("Yoshimura G, Kanemura A, Asoh H (2019) Enumerating")
    # A full stop inside an entry doesn't end it: the DOI after it stays.
    assert by_key["calinsky1974"].endswith("https://doi.org/10.1080/03610927408827101")
    # DOIs and URLs broken across lines join without a space, digits included.
    assert by_key["tanaka2005"].endswith("https://doi.org/10.1007/s10994-005-5829-2")
    assert by_key["rosenberg2007"].endswith("https://www.aclweb.org/anthology/D07-1043")
    assert by_key["akaike1974"].endswith("19(6):716–723. https://doi.org/10.1109/TAC.1974.1100705")
    # Running headers and Springer's closing note are left out.
    text = " ".join(by_key.values())
    assert "Practical exploration of industrial" not in text and "F. Nilsson et al." not in text
    assert "Publisher" not in text


def test_a_title_line_with_a_year_in_brackets_is_not_a_head():
    """A head needs initials among its names: "Data Mining (2019) …" isn't one."""
    from monallab.ingest.citations import _springer_head

    assert _springer_head("Data Mining (2019) proceedings of the workshop") is None
    assert _springer_head("Chiu B, Keogh E, Lonardi S (2003) Probabilistic discovery") is not None
    assert _springer_head("Kipf, T.N. and Welling, M. (2017) Semi-supervised") is not None


def test_apa_lists_are_not_taken_for_springer():
    """APA puts a full stop after the year, so its lists keep their usual parse."""
    apa = "\n".join([
        "Kipf, T. N., & Welling, M. (2017). Semi-supervised classification with graph",
        "convolutional networks. In International Conference on Learning Representations.",
        "Hamilton, W. L., Ying, R., & Leskovec, J. (2017). Inductive representation learning",
        "on large graphs. In Advances in Neural Information Processing Systems.",
        "Velickovic, P., Cucurull, G., & Bengio, Y. (2018). Graph attention networks. In",
        "International Conference on Learning Representations.",
    ])
    keys = [e["key"] for e in citations.parse_entries(apa)["entries"]]
    assert keys == ["kipf2017", "hamilton2017", "velickovic2018"]
