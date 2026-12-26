"""Credits for exported figures (#105): a paper's licence (OpenAlex, then
arXiv; cached; unknown when neither says), and the project's credits list."""
from __future__ import annotations

import pytest

from monallab.core import credits
from monallab.core.project import Project
from monallab.ingest import arxiv, openalex
from monallab.schemas import Paper, save_sidecar


@pytest.fixture
def proj(tmp_path):
    p = Project(tmp_path)
    p.init()
    return p


def _stub(monkeypatch, *, oa=None, arxiv_url=None, fail=False):
    calls = {"oa": 0, "arxiv": 0}

    def work_by_doi(doi):
        calls["oa"] += 1
        if fail:
            raise openalex.OpenAlexError("offline")
        return {"id": "W1", "best_oa_location": {"license": oa}} if oa is not None else None

    def arxiv_licence(aid):
        calls["arxiv"] += 1
        if fail:
            raise arxiv.ArxivError("offline")
        return arxiv_url or ""

    monkeypatch.setattr(openalex, "work_by_doi", work_by_doi)
    monkeypatch.setattr(credits, "_arxiv_licence", arxiv_licence)
    return calls


@pytest.mark.parametrize("url, lic", [
    ("http://creativecommons.org/licenses/by/4.0/", "cc-by"),
    ("http://creativecommons.org/licenses/by-nc-nd/4.0/", "cc-by-nc-nd"),
    ("http://creativecommons.org/publicdomain/zero/1.0/", "cc0"),
    ("http://arxiv.org/licenses/nonexclusive-distrib/1.0/", "arxiv"),
    ("https://example.org/terms", "unknown"),
])
def test_licence_urls(url, lic):
    assert credits.from_url(url) == lic


def test_openalex_licence_by_doi_cached(proj, monkeypatch):
    calls = _stub(monkeypatch, oa="cc-by")
    paper = Paper(paper_id="weber2019", doi="10.1186/s13059-019-1738-8")
    lic = credits.licence(proj, paper)
    assert (lic["id"], lic["label"], lic["level"], lic["source"]) == (
        "cc-by", "CC BY", "open", "OpenAlex")
    assert lic["url"] == "https://creativecommons.org/licenses/by/4.0/"
    assert credits.licence(proj, paper)["id"] == "cc-by"
    assert calls == {"oa": 1, "arxiv": 0}  # the second from the cache


def test_arxiv_licence_when_openalex_has_none(proj, monkeypatch):
    _stub(monkeypatch, oa="", arxiv_url="http://creativecommons.org/licenses/by-nc-sa/4.0/")
    lic = credits.licence(proj, Paper(paper_id="liu2019", arxiv_id="1910.12892v2"))
    assert (lic["id"], lic["level"], lic["source"]) == ("cc-by-nc-sa", "restricted", "arXiv")
    assert "Non-commercial" in lic["note"]


def test_arxiv_default_licence_restricts_reuse(proj, monkeypatch):
    _stub(monkeypatch, arxiv_url="")
    lic = credits.licence(proj, Paper(paper_id="x", doi="10.48550/arxiv.2003.00982"))
    assert (lic["id"], lic["level"]) == ("arxiv", "restricted")


def test_unknown_and_offline(proj, monkeypatch):
    calls = _stub(monkeypatch, oa=None)
    assert credits.licence(proj, Paper(paper_id="a", doi="10.1/x"))["level"] == "unknown"
    assert credits.licence(proj, Paper(paper_id="b"))["id"] == "unknown"  # nothing to look up
    _stub(monkeypatch, fail=True)
    off = credits.licence(proj, Paper(paper_id="c", doi="10.1/offline"))
    assert off["id"] == "unknown" and off["offline"] is True
    # Offline isn't cached: looked up again when the network is back.
    calls = _stub(monkeypatch, oa="cc0")
    assert credits.licence(proj, Paper(paper_id="c", doi="10.1/offline"))["id"] == "cc0"
    assert calls["oa"] == 1
    assert credits.licence(proj, Paper(paper_id="d", doi="10.1/y"), allow_network=False)["offline"]


def test_the_credits_list_and_its_exports(proj):
    p = Paper(paper_id="liu2019", title="Hyperbolic GNNs", authors=["Qi Liu"], year=2019,
              doi="10.48550/arxiv.1910.12892")
    lic = credits.describe("cc-by-nc-nd")
    credits.record(proj, p, "5|Figure 3", 5, "Figure 3", "png", lic,
                   "Figure 3 (p. 5) from Liu (2019), Hyperbolic GNNs. Licence: CC BY-NC-ND.")
    credits.record(proj, p, "5|Figure 3", 5, "Figure 3", "copy", lic, "Figure 3 again")
    credits.record(proj, p, "2|Figure 1", 2, "Figure 1", "copy", credits.describe("cc-by"), "Fig 1")
    items = credits.load(proj)
    assert [(c["figure"], c["ways"]) for c in items] == [("2|Figure 1", ["copy"]),
                                                         ("5|Figure 3", ["copy", "png"])]
    assert (proj.root / "credits.json").exists()
    md = credits.to_markdown(items)
    assert md.startswith("# Figure credits\n\n- Fig 1 <https://creativecommons.org/licenses/by/4.0/>")
    assert ("- Figure 3 again <https://creativecommons.org/licenses/by-nc-nd/4.0/> "
            "**Check before reuse.**") in md
    tex = credits.to_latex(items)
    assert ("\\item Figure 3 (p.~5) from \\cite{liu2019}. "
            "\\url{https://doi.org/10.48550/arxiv.1910.12892}. "
            "Licence: CC BY-NC-ND (\\url{https://creativecommons.org/licenses/by-nc-nd/4.0/}) "
            "--- check before reuse.") in tex
    assert credits.remove(proj, "liu2019", "2|Figure 1") is True
    assert credits.remove(proj, "liu2019", "2|Figure 1") is False
    assert [c["figure"] for c in credits.load(proj)] == ["5|Figure 3"]


def test_the_api(proj, monkeypatch):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    _stub(monkeypatch, oa="cc-by")
    save_sidecar(Paper(paper_id="weber2019", title="Essential guidelines", doi="10.1/w"),
                 proj.open_access / "weber2019.json")
    client = TestClient(create_app(proj))
    assert client.get("/api/papers/weber2019/licence").json()["label"] == "CC BY"
    body = {"paper_id": "weber2019", "figure": "3|Figure 2", "label": "Figure 2", "page": 3,
            "how": "png", "credit": "Figure 2 (p. 3) from Weber (2019). Licence: CC BY."}
    entry = client.post("/api/credits", json=body).json()
    assert entry["licence"]["id"] == "cc-by" and entry["ways"] == ["png"]
    assert client.post("/api/credits", json={**body, "how": "email"}).status_code == 422
    assert len(client.get("/api/credits").json()["credits"]) == 1
    r = client.get("/api/credits/export", params={"format": "tex"})
    assert r.headers["content-disposition"] == 'attachment; filename="figure-credits.tex"'
    assert "\\cite{weber2019}" in r.text
    q = {"paper_id": "weber2019", "figure": "3|Figure 2"}
    assert client.delete("/api/credits", params=q).status_code == 200
    assert client.delete("/api/credits", params=q).status_code == 404


def test_markdown_says_check_before_reuse_once():
    """The reader's credit for a flagged licence already ends 'Check before
    reuse.'; the export made it read twice."""
    lic = {"id": "arxiv", "label": "arXiv licence", "url": "http://arxiv.org/licenses/x/",
           "level": "restricted"}
    item = {"credit": "Figure 1 from Vaswani et al. (2017). Licence: arXiv licence "
                      "(http://arxiv.org/licenses/x/). Check before reuse.", "licence": lic}
    md = credits.to_markdown([item])
    assert md.lower().count("check before reuse") == 1
    assert md.rstrip().endswith("**Check before reuse.**")
    plain = dict(item, credit="Figure 1 from Someone (2020).")
    assert credits.to_markdown([plain]).lower().count("check before reuse") == 1
