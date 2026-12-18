"""arXiv version tracking and highlight migration (#66).

The network is stubbed; the migration rules are tested as pure data.
"""
from __future__ import annotations

import pytest

from monallab.core.project import Project
from monallab.ingest import arxiv
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402

ATOM = """<feed><entry>
  <id>http://arxiv.org/abs/2003.00982v5</id>
  <updated>2022-12-28T04:57:24Z</updated>
  <title>Benchmarking Graph Neural Networks</title>
</entry></feed>"""


# --- id extraction ------------------------------------------------------------


def test_arxiv_doi_yields_the_id():
    p = Paper(paper_id="x", doi="10.48550/arxiv.2003.00982")
    assert arxiv.extract_id(p) == ("2003.00982", None)


def test_a_non_arxiv_doi_is_not_mistaken_for_one():
    """An ACM DOI contains digits that look like an arXiv id.

    10.1145/3308558.3313488 yielded "8558.33134" before the pattern was
    anchored, which would have sent us querying arXiv for a paper that is not
    there — and could have attached the wrong record to the paper.
    """
    assert arxiv.extract_id(Paper(paper_id="x", doi="10.1145/3308558.3313488")) == ("", None)
    assert arxiv.extract_id(Paper(paper_id="x", doi="10.1145/3219819.3219890")) == ("", None)


def test_stored_id_wins_and_versions_are_read():
    p = Paper(paper_id="x", arxiv_id="1910.12892", arxiv_version=2,
              doi="10.48550/arxiv.2003.00982")
    assert arxiv.extract_id(p) == ("1910.12892", 2)
    assert arxiv.extract_id(Paper(paper_id="x", source_pdf="2003.00982v3.pdf")) == (
        "2003.00982", 3)


def test_old_style_ids_are_recognised():
    assert arxiv.extract_id(Paper(paper_id="x", doi="arxiv:math/0211159"))[0] == "math/0211159"


# --- version check --------------------------------------------------------------


def test_check_reports_a_newer_version(monkeypatch):
    monkeypatch.setattr(arxiv, "_fetch", lambda url, timeout=30: ATOM.encode())
    out = arxiv.check(Paper(paper_id="x", arxiv_id="2003.00982", arxiv_version=2))

    assert out["latest"] == 5 and out["have"] == 2
    assert out["update_available"] is True
    assert out["updated"].startswith("2022-12-28")


def test_check_is_quiet_for_a_current_paper(monkeypatch):
    monkeypatch.setattr(arxiv, "_fetch", lambda url, timeout=30: ATOM.encode())
    assert arxiv.check(
        Paper(paper_id="x", arxiv_id="2003.00982", arxiv_version=5))["update_available"] is False


def test_check_on_a_non_arxiv_paper_is_not_an_error(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("must not call arXiv for a non-arXiv paper")

    monkeypatch.setattr(arxiv, "_fetch", boom)
    out = arxiv.check(Paper(paper_id="x", doi="10.1145/3219819.3219890"))
    assert out["known"] is False and out["error"] == ""


def test_check_reports_a_network_failure_rather_than_raising(monkeypatch):
    def boom(*a, **k):
        raise arxiv.ArxivError("offline")

    monkeypatch.setattr(arxiv, "_fetch", boom)
    out = arxiv.check(Paper(paper_id="x", arxiv_id="2003.00982"))
    assert out["update_available"] is False and "offline" in out["error"]


# --- migration --------------------------------------------------------------------


RECT = [{"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.04}]


def _h(hid, page, text, rects=None):
    return Highlight(id=hid, text=text, page=page,
                     rects=RECT if rects is None else rects)


def test_migration_keeps_geometry_when_the_page_is_unchanged():
    h = _h("h_0001", 3, "graph neural networks scale linearly with edges")
    report = arxiv.migrate([h], {3: "... graph neural networks scale linearly with edges ..."})

    assert report["kept"] == ["h_0001"]
    assert h.page == 3
    assert h.rects, "same page and same text: the overlay is almost certainly still right"


def test_migration_moves_a_highlight_and_drops_stale_geometry():
    h = _h("h_0001", 3, "graph neural networks scale linearly with edges")
    report = arxiv.migrate([h], {7: "graph neural networks scale linearly with edges"})

    assert report["moved"] == [{"id": "h_0001", "from": 3, "to": 7,
                               "text": "graph neural networks scale linearly with edges"}]
    assert h.page == 7
    assert h.rects == [], (
        "the revision re-flowed the text, so the old rectangle would draw the "
        "highlight over the wrong sentence"
    )


def test_unmatched_highlights_are_reported_and_left_untouched():
    h = _h("h_0001", 3, "a passage that the revision deleted entirely")
    report = arxiv.migrate([h], {1: "completely different text", 2: "also different"})

    assert report["unmatched"] == [
        {"id": "h_0001", "page": 3, "text": "a passage that the revision deleted entirely"}]
    # Nothing is deleted or moved: it stays exactly as it was, for review.
    assert h.page == 3 and h.rects


def test_migration_is_robust_to_line_breaks_and_case():
    """PDF text carries hyphenation and line breaks the highlight does not."""
    h = _h("h_0001", 2, "benchmarking graph neural networks on medium-scale data")
    pages = {4: "We present BENCHMARKING graph neural\nnetworks on medium-scale data here."}

    report = arxiv.migrate([h], pages)
    assert [m["to"] for m in report["moved"]] == [4]


def test_matching_survives_extractor_disagreement():
    """Highlights come from PDF.js; pages are extracted here with pypdf.

    The two disagree about punctuation spacing, so a stored "[ 32 ]" meets a
    "[32]" on the page. Three of fourteen real highlights failed on this.
    """
    h = _h("h_0001", 2, "Nickel et al. [ 32 ] proposed Poincare embeddings for hierarchy")
    pages = {2: "Nickel et al. [32] proposed Poincare embeddings for hierarchy."}

    assert arxiv.migrate([h], pages)["kept"] == ["h_0001"]


def test_matching_survives_ligatures():
    """PDFs set "first" with an "ﬁ" ligature.

    It is not in a-z, so squashing stripped it and left "rst" — the last real
    highlight that would not match until NFKC folding was applied.
    """
    h = _h("h_0001", 5, "we first use average pooling to combine the distances")
    pages = {5: "where we ﬁrst use average pooling to combine the distances of"}

    assert arxiv.migrate([h], pages)["kept"] == ["h_0001"], (
        "the ligature must fold to 'fi' rather than vanishing"
    )


def test_very_short_highlights_are_not_force_matched():
    """A two-word highlight would match almost any page; better to report it."""
    h = _h("h_0001", 1, "the model")
    report = arxiv.migrate([h], {1: "the model", 2: "the model again"})

    assert [u["id"] for u in report["unmatched"]] == ["h_0001"]


def test_migration_report_accounts_for_every_highlight():
    hs = [_h("h_0001", 1, "first passage that is long enough to match properly"),
          _h("h_0002", 2, "second passage that is also long enough to match"),
          _h("h_0003", 3, "a third passage which the revision removed outright")]
    pages = {1: "first passage that is long enough to match properly",
             5: "second passage that is also long enough to match"}

    r = arxiv.migrate(hs, pages)
    assert len(r["kept"]) + len(r["moved"]) + len(r["unmatched"]) == r["total"] == 3


# --- schema + API ---------------------------------------------------------------------


def test_sidecar_without_arxiv_fields_still_loads(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    path = proj.open_access / "old.json"
    path.write_text('{"paper_id": "old", "title": "Legacy"}', encoding="utf-8")

    paper = load_sidecar(path)
    assert paper.arxiv_id == "" and paper.arxiv_version is None


def _project(tmp_path, **kw):
    proj = Project(tmp_path)
    proj.init()
    save_sidecar(Paper(paper_id="demo2020", title="Demo", **kw),
                 proj.open_access / "demo2020.json")
    return proj


def test_arxiv_endpoint(tmp_path, monkeypatch):
    proj = _project(tmp_path, arxiv_id="2003.00982", arxiv_version=2)
    monkeypatch.setattr(arxiv, "_fetch", lambda url, timeout=30: ATOM.encode())
    client = TestClient(create_app(proj))

    out = client.get("/api/papers/demo2020/arxiv").json()
    assert out["latest"] == 5 and out["update_available"] is True
    assert client.get("/api/papers/nope/arxiv").status_code == 404


def test_update_rejects_a_non_arxiv_paper(tmp_path):
    client = TestClient(create_app(_project(tmp_path, doi="10.1145/3219819.3219890")))
    r = client.post("/api/papers/demo2020/arxiv/update")

    assert r.status_code == 400 and "not an arXiv paper" in r.json()["detail"]
