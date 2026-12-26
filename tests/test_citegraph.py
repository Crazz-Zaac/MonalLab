"""Citation graph: references, citing papers and co-citation suggestions (#61).

OpenAlex is stubbed throughout — nothing here touches the network.
"""
from __future__ import annotations

import pytest

from monallab import config
from monallab.core.project import Project
from monallab.ingest import citegraph
from monallab.schemas import Paper, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402


def _rec(pid, title, year=2020, doi="", cited=0, oid=""):
    return {"paper_id": pid, "title": title, "authors": ["A Author"], "year": year,
            "doi": doi, "venue": "arXiv", "abstract": "", "is_oa": True,
            "pdf_url": "", "oa_url": "", "openalex_id": oid or pid.upper(),
            "cited_by_count": cited}


def _project(tmp_path, papers=None):
    proj = Project(tmp_path)
    proj.init()
    if papers is None:
        papers = [Paper(paper_id="ying2018graph", title="PinSage", doi="10.1/ying")]
    for p in papers:
        save_sidecar(p, proj.open_access / f"{p.paper_id}.json")
    return proj


def _stub(monkeypatch, *, work=None, refs=None, citing=None, calls=None):
    def work_by_doi(doi):
        if calls is not None:
            calls.append(("work", doi))
        return work
    def works_by_ids(ids):
        if calls is not None:
            calls.append(("ids", tuple(ids)))
        return list(refs or [])
    def citing_works(wid, limit=25):
        if calls is not None:
            calls.append(("citing", wid))
        return list(citing or [])
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", work_by_doi)
    monkeypatch.setattr("monallab.ingest.openalex.works_by_ids", works_by_ids)
    monkeypatch.setattr("monallab.ingest.openalex.citing_works", citing_works)


WORK = {"id": "https://openalex.org/W2807021761", "cited_by_count": 5011,
        "referenced_works": ["https://openalex.org/W1", "https://openalex.org/W2"]}


# --- privacy -----------------------------------------------------------------


def test_no_contact_address_is_sent_unless_opted_in():
    """OpenAlex asks for a mailto; we never send one by default (#61 note)."""
    from monallab.ingest import openalex

    assert config.OPENALEX_MAILTO == "", "no contact address by default"
    assert "mailto" not in openalex._params_with_contact({"filter": "x"})


def test_contact_address_is_included_when_the_user_opts_in(monkeypatch):
    from monallab.ingest import openalex

    monkeypatch.setattr(config, "OPENALEX_MAILTO", "someone@example.org")
    assert openalex._params_with_contact({"filter": "x"})["mailto"] == "someone@example.org"


# --- graph --------------------------------------------------------------------


def test_graph_returns_references_and_citing_papers(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    _stub(monkeypatch, work=WORK,
          refs=[_rec("a2014deep", "Deep nets", cited=900, oid="W1"),
                _rec("b2006model", "A model", cited=100, oid="W2")],
          citing=[_rec("c2020survey", "A survey", cited=16000, oid="W9")])

    out = citegraph.graph(proj, "ying2018graph")

    assert out["error"] == ""
    assert out["openalex_id"] == "W2807021761"
    # References are ordered by how cited they are — the influential ones first.
    assert [r["title"] for r in out["references"]] == ["Deep nets", "A model"]
    assert [r["title"] for r in out["cited_by"]] == ["A survey"]


def test_in_library_neighbours_are_marked(tmp_path, monkeypatch):
    proj = _project(tmp_path, [
        Paper(paper_id="ying2018graph", title="PinSage", doi="10.1/ying"),
        Paper(paper_id="owned2014", title="Owned", doi="10.1/OWNED"),
    ])
    _stub(monkeypatch, work=WORK,
          refs=[_rec("owned2014", "Owned", doi="https://doi.org/10.1/owned", oid="W1"),
                _rec("other2006", "Other", oid="W2")])

    refs = {r["title"]: r for r in citegraph.graph(proj, "ying2018graph")["references"]}

    # Matched on DOI, case- and prefix-insensitively.
    assert refs["Owned"]["in_library"] is True
    assert refs["Other"]["in_library"] is False


def test_a_paper_without_a_doi_says_so_rather_than_guessing(tmp_path, monkeypatch):
    proj = _project(tmp_path, [Paper(paper_id="nodoi2020", title="No DOI")])
    _stub(monkeypatch, work=WORK)

    out = citegraph.graph(proj, "nodoi2020")
    assert out["references"] == [] and "no DOI" in out["error"]


def test_network_failure_is_reported_not_raised(tmp_path, monkeypatch):
    from monallab.ingest import openalex

    proj = _project(tmp_path)

    def boom(doi):
        raise openalex.OpenAlexError("offline")

    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", boom)
    out = citegraph.graph(proj, "ying2018graph")

    assert out["references"] == [] and "offline" in out["error"], (
        "a failed lookup must not break the reader"
    )
    assert out["error_kind"] == "offline", "so the page can say so plainly and offer Retry"


def test_results_are_cached_and_work_offline(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    calls: list = []
    _stub(monkeypatch, work=WORK, refs=[_rec("a2014deep", "Deep nets", oid="W1")],
          citing=[], calls=calls)

    first = citegraph.graph(proj, "ying2018graph")
    assert first["references"]
    n = len(calls)

    # Second call: everything comes from disk.
    again = citegraph.graph(proj, "ying2018graph")
    assert again["references"] == first["references"]
    assert len(calls) == n, "a cached graph must not hit the network again"

    # And it still works with the network explicitly off.
    def boom(*a, **k):
        raise AssertionError("cached_only must not reach the network")

    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", boom)
    offline = citegraph.graph(proj, "ying2018graph", allow_network=False)
    assert [r["title"] for r in offline["references"]] == ["Deep nets"]


# --- suggestions ----------------------------------------------------------------


def test_suggestions_rank_by_how_many_library_papers_cite_them(tmp_path, monkeypatch):
    proj = _project(tmp_path, [
        Paper(paper_id="p1", title="One", doi="10.1/p1"),
        Paper(paper_id="p2", title="Two", doi="10.1/p2"),
        Paper(paper_id="p3", title="Three", doi="10.1/p3"),
    ])
    # p1 and p2 both cite W_SHARED; p3 cites it too. W_ONCE is cited once.
    works = {
        "10.1/p1": {"id": "W1", "referenced_works": ["W_SHARED", "W_ONCE"]},
        "10.1/p2": {"id": "W2", "referenced_works": ["W_SHARED"]},
        "10.1/p3": {"id": "W3", "referenced_works": ["W_SHARED", "W_PAIR"]},
    }
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", lambda doi: works[doi])
    # A realistic stub returns only the ids it was asked for.
    pool = {"W_SHARED": _rec("shared2015", "Shared work", oid="W_SHARED", cited=500),
            "W_PAIR": _rec("pair2016", "Pair work", oid="W_PAIR", cited=10),
            "W_ONCE": _rec("once2017", "Once work", oid="W_ONCE", cited=1)}
    monkeypatch.setattr("monallab.ingest.openalex.works_by_ids",
                        lambda ids: [pool[i] for i in ids if i in pool])

    out = citegraph.suggestions(proj, allow_network=True)

    assert [r["title"] for r in out] == ["Shared work"], (
        "only multiply-cited works are suggestions; a single reference is not"
    )
    assert out[0]["cited_by_library"] == 3
    assert sorted(out[0]["via"]) == ["p1", "p2", "p3"]


def test_suggestion_cache_survives_a_different_limit(tmp_path, monkeypatch):
    """Records are cached per id, not as a limit-dependent set.

    Caching the joined id set meant asking for a different number of
    suggestions missed the cache and returned nothing offline.
    """
    proj = _project(tmp_path, [
        Paper(paper_id="p1", title="One", doi="10.1/p1"),
        Paper(paper_id="p2", title="Two", doi="10.1/p2"),
    ])
    works = {"10.1/p1": {"id": "W1", "referenced_works": ["W_SHARED"]},
             "10.1/p2": {"id": "W2", "referenced_works": ["W_SHARED"]}}
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", lambda doi: works[doi])
    monkeypatch.setattr("monallab.ingest.openalex.works_by_ids", lambda ids: [
        _rec("shared2015", "Shared work", oid="W_SHARED")])

    assert citegraph.suggestions(proj, limit=8, allow_network=True)

    def boom(*a, **k):
        raise AssertionError("should have been served from the per-id cache")

    monkeypatch.setattr("monallab.ingest.openalex.works_by_ids", boom)
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", boom)
    # A different limit, and offline: still served.
    out = citegraph.suggestions(proj, limit=25)
    assert [r["title"] for r in out] == ["Shared work"]


def test_suggestions_exclude_papers_already_held(tmp_path, monkeypatch):
    proj = _project(tmp_path, [
        Paper(paper_id="p1", title="One", doi="10.1/p1"),
        Paper(paper_id="p2", title="Two", doi="10.1/p2"),
        Paper(paper_id="shared2015", title="Shared work", doi="10.1/shared"),
    ])
    works = {"10.1/p1": {"id": "W1", "referenced_works": ["W_SHARED"]},
             "10.1/p2": {"id": "W2", "referenced_works": ["W_SHARED"]},
             "10.1/shared": {"id": "W_SHARED", "referenced_works": []}}
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", lambda doi: works[doi])
    monkeypatch.setattr("monallab.ingest.openalex.works_by_ids", lambda ids: [
        _rec("shared2015", "Shared work", doi="10.1/shared", oid="W_SHARED")])

    assert citegraph.suggestions(proj, allow_network=True) == []


def test_suggestions_do_not_fetch_unless_asked(tmp_path, monkeypatch):
    proj = _project(tmp_path)

    def boom(*a, **k):
        raise AssertionError("opening the panel must not fire lookups")

    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", boom)
    assert citegraph.suggestions(proj) == []  # cache-only by default


# --- API -------------------------------------------------------------------------


def test_citegraph_endpoint(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    _stub(monkeypatch, work=WORK, refs=[_rec("a2014deep", "Deep nets", oid="W1")], citing=[])
    client = TestClient(create_app(proj))

    r = client.get("/api/papers/ying2018graph/citegraph")
    assert r.status_code == 200
    assert [x["title"] for x in r.json()["references"]] == ["Deep nets"]
    assert client.get("/api/papers/nope/citegraph").status_code == 404


def test_citegraph_endpoint_stays_200_when_offline(tmp_path, monkeypatch):
    from monallab.ingest import openalex

    proj = _project(tmp_path)

    def boom(doi):
        raise openalex.OpenAlexError("network down")

    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", boom)
    r = TestClient(create_app(proj)).get("/api/papers/ying2018graph/citegraph")

    assert r.status_code == 200
    assert "network down" in r.json()["error"]


def test_suggested_endpoint_is_cache_only_by_default(tmp_path, monkeypatch):
    proj = _project(tmp_path)

    def boom(*a, **k):
        raise AssertionError("must not fetch without refresh=true")

    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", boom)
    assert TestClient(create_app(proj)).get("/api/suggested").json() == []


# --- the reference limit (#176 follow-up) ---------------------------------------


def _long_work(n):
    return {"id": "https://openalex.org/W77", "cited_by_count": 1,
            "referenced_works": [f"https://openalex.org/W{i}" for i in range(n)]}


def test_up_to_200_references_are_fetched(tmp_path, monkeypatch):
    proj = _project(tmp_path)
    calls = []
    _stub(monkeypatch, work=_long_work(150), refs=[], calls=calls)
    citegraph.graph(proj, "ying2018graph")
    asked = [c for c in calls if c[0] == "ids"]
    assert len(asked[0][1]) == 150, "all of them, not the first 60"


def test_a_list_cached_under_the_old_limit_is_fetched_again_online(tmp_path, monkeypatch):
    from monallab.ingest.citations import _cache_path, _write_cache

    proj = _project(tmp_path)
    old = {"openalex_id": "W77", "referenced_works": [f"W{i}" for i in range(60)],
           "cited_by_count": 1}
    _write_cache(_cache_path(proj, "work", "10.1/ying"), old)
    _write_cache(_cache_path(proj, "refs", "W77"), {"records": [_rec("a", "Old one", oid="W1")]})

    # Offline: the old 60 still serve.
    calls = []
    _stub(monkeypatch, work=_long_work(150), refs=[_rec("b", "New one", oid="W2")],
          calls=calls)
    out = citegraph.graph(proj, "ying2018graph", allow_network=False)
    assert [r["title"] for r in out["references"]] == ["Old one"] and calls == []

    # Online: the list was full to the old limit, so it is fetched again, all 150.
    out = citegraph.graph(proj, "ying2018graph")
    assert ("work", "10.1/ying") in calls
    assert len([c for c in calls if c[0] == "ids"][0][1]) == 150
    assert [r["title"] for r in out["references"]] == ["New one"]
    # …and from then on it is cached under the new limit: no more requests.
    calls.clear()
    citegraph.graph(proj, "ying2018graph")
    assert [c for c in calls if c[0] in ("work", "ids")] == []


def test_a_short_list_cached_before_is_not_fetched_again(tmp_path, monkeypatch):
    from monallab.ingest.citations import _cache_path, _write_cache

    proj = _project(tmp_path)
    _write_cache(_cache_path(proj, "work", "10.1/ying"),
                 {"openalex_id": "W77", "referenced_works": ["W1", "W2"], "cited_by_count": 1})
    _write_cache(_cache_path(proj, "refs", "W77"), {"records": [_rec("a", "Kept", oid="W1")]})
    _write_cache(_cache_path(proj, "cites", "W77"), {"records": []})
    calls = []
    _stub(monkeypatch, work=_long_work(150), calls=calls)
    out = citegraph.graph(proj, "ying2018graph")
    assert calls == [] and [r["title"] for r in out["references"]] == ["Kept"]


def test_if_fetching_the_longer_list_fails_the_cached_one_still_serves(tmp_path, monkeypatch):
    from monallab.ingest import openalex
    from monallab.ingest.citations import _cache_path, _write_cache

    proj = _project(tmp_path)
    _write_cache(_cache_path(proj, "work", "10.1/ying"),
                 {"openalex_id": "W77", "referenced_works": [f"W{i}" for i in range(60)],
                  "cited_by_count": 1})
    _write_cache(_cache_path(proj, "refs", "W77"), {"records": [_rec("a", "Old one", oid="W1")]})
    _write_cache(_cache_path(proj, "cites", "W77"), {"records": []})

    def offline(doi):
        raise openalex.OpenAlexError("OpenAlex request failed: timed out")
    monkeypatch.setattr("monallab.ingest.openalex.work_by_doi", offline)
    out = citegraph.graph(proj, "ying2018graph")
    assert out["error"] == ""
    assert [r["title"] for r in out["references"]] == ["Old one"]
