"""Tests for OpenAlex record normalization and id slugging.

Pure functions only — no network. A synthetic OpenAlex `work` dict stands in
for an API response.
"""
from monallab.ingest.openalex import _normalize, _slug

SAMPLE_WORK = {
    "display_name": "Attention Is All You Need",
    "publication_year": 2017,
    "doi": "https://doi.org/10.48550/arXiv.1706.03762",
    "authorships": [
        {"author": {"display_name": "Ashish Vaswani"}},
        {"author": {"display_name": "Noam Shazeer"}},
    ],
    "primary_location": {"source": {"display_name": "NeurIPS"}},
    "open_access": {"is_oa": True, "oa_url": "https://example.org/paper"},
    "best_oa_location": {"pdf_url": "https://example.org/paper.pdf"},
}


def test_normalize_extracts_fields():
    rec = _normalize(SAMPLE_WORK)
    assert rec["title"] == "Attention Is All You Need"
    assert rec["authors"] == ["Ashish Vaswani", "Noam Shazeer"]
    assert rec["year"] == 2017
    assert rec["doi"] == "10.48550/arXiv.1706.03762"  # https prefix stripped
    assert rec["venue"] == "NeurIPS"
    assert rec["is_oa"] is True
    assert rec["pdf_url"].endswith(".pdf")


def test_normalize_builds_expected_slug():
    rec = _normalize(SAMPLE_WORK)
    assert rec["paper_id"] == "vaswani2017attention"


def test_slug_skips_stopwords_and_handles_missing_data():
    assert _slug("The Theory of Everything", ["Jane Q. Smith"], 2020) == "smith2020theory"
    assert _slug("", [], None) == "anonndpaper"


def test_normalize_tolerates_missing_sections():
    rec = _normalize({"display_name": "Bare", "publication_year": 2001})
    assert rec["authors"] == []
    assert rec["venue"] == ""
    assert rec["pdf_url"] == ""
    assert rec["paper_id"] == "anon2001bare"


def test_title_only_search_uses_the_title_filter(monkeypatch):
    import io
    import json
    import urllib.parse

    from monallab.ingest import openalex

    seen = {}

    class Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake_urlopen(req, timeout=30):
        seen["url"] = req.full_url
        return Resp(json.dumps({"results": []}).encode())

    monkeypatch.setattr(openalex.urllib.request, "urlopen", fake_urlopen)
    openalex.search("Geometric deep learning: going beyond, data", oa_only=True, title_only=True)
    params = urllib.parse.parse_qs(urllib.parse.urlparse(seen["url"]).query)
    assert "search" not in params
    # Commas/colons would break OpenAlex filter syntax, so they are stripped.
    assert params["filter"] == ["title.search:Geometric deep learning going beyond data,is_oa:true"]
