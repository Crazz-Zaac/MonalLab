"""Deleting a paper's PDF, or the whole paper, into a recoverable trash (#81).

Each acceptance criterion of #81 has a test here, plus the cases most likely
to destroy something by accident: a paper id that tries to leave the project,
another paper whose id shares a prefix, a restore over an existing file, and a
tampered manifest.
"""
from __future__ import annotations

import json

import pytest

from monallab.core import trash
from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar

PDF = b"%PDF-1.4 stand-in " + b"x" * 1000


def _project(tmp_path, tier="open_access") -> tuple[Project, object]:
    proj = Project(tmp_path)
    proj.init()
    base = proj.open_access if tier == "open_access" else proj.private
    paper = Paper(paper_id="kipf2017", title="GCN", access_tier=tier, highlights=[
        Highlight(id="h_0001", text="graph convolution", page=2),
        Highlight(id="h_0002", text="renormalisation trick", page=3, note="key idea"),
        Highlight(id="h_0003", text="semi-supervised", page=1),
    ])
    save_sidecar(paper, base / "kipf2017.json")
    (base / "kipf2017.pdf").write_bytes(PDF)
    return proj, base


def _caches(proj) -> list:
    """Create every per-paper cache the paper can have."""
    from monallab.ingest.citations import _cache_path

    base = proj.root / ".monal"
    paths = [base / "pdfcache" / "kipf2017.pdf",
             base / "equations" / "kipf2017.source.json", base / "equations" / "kipf2017.ocr.json"]
    paths += [_cache_path(proj, k, "kipf2017") for k in ("bib", "figs", "outline")]
    for p in paths:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("{}")
    # Not this paper's: a citation-graph record shared across papers.
    other = _cache_path(proj, "work", "10.1/other")
    other.write_text("{}")
    return paths + [other]


# --- the plan (what the confirmation shows) ---------------------------------------


def test_the_plan_names_the_files_and_the_highlights_lost(tmp_path):
    proj, _base = _project(tmp_path)

    pdf_only = trash.plan(proj, "kipf2017", pdf_only=True)
    whole = trash.plan(proj, "kipf2017", pdf_only=False)

    assert [f["path"] for f in pdf_only["files"]] == ["literature/open_access/kipf2017.pdf"]
    assert pdf_only["highlights_lost"] == 0 and pdf_only["n_highlights"] == 3
    assert [f["path"] for f in whole["files"]] == [
        "literature/open_access/kipf2017.pdf", "literature/open_access/kipf2017.json"]
    assert whole["highlights_lost"] == 3
    assert whole["bytes"] == sum(f["bytes"] for f in whole["files"])
    assert (proj.open_access / "kipf2017.pdf").exists(), "planning moves nothing"


def test_archived_arxiv_versions_go_with_the_pdf_but_not_another_paper(tmp_path):
    proj, base = _project(tmp_path)
    (base / "kipf2017.v1.pdf").write_bytes(PDF)         # archived by an arXiv update
    (base / "kipf2017.v3.download").write_bytes(b"x")   # interrupted update
    save_sidecar(Paper(paper_id="kipf2017.v2"), base / "kipf2017.v2.json")
    (base / "kipf2017.v2.pdf").write_bytes(PDF)         # a different paper's own PDF

    files = trash.plan(proj, "kipf2017", pdf_only=True)["files"]
    names = [f["path"].rsplit("/", 1)[1] for f in files]

    assert names == ["kipf2017.pdf", "kipf2017.v1.pdf", "kipf2017.v3.download"]


def test_a_delete_that_fails_halfway_puts_back_what_it_moved(tmp_path, monkeypatch):
    """A full disk or a permission error on the second file must not leave the
    paper half in the trash: the PDF that did move comes back."""
    import shutil as real_shutil

    proj, base = _project(tmp_path)
    calls = []
    real_move = real_shutil.move

    def flaky_move(src, dst):
        calls.append(src)
        if len(calls) == 2:  # the sidecar, after the PDF moved
            raise OSError("No space left on device")
        return real_move(src, dst)

    monkeypatch.setattr(trash.shutil, "move", flaky_move)

    with pytest.raises(OSError, match="No space"):
        trash.delete(proj, "kipf2017", pdf_only=False)

    assert (base / "kipf2017.pdf").read_bytes() == PDF, "the moved PDF is back"
    assert (base / "kipf2017.json").exists()
    assert trash.list_trash(proj) == [], "no half-made trash entry"


# --- deleting the PDF only ---------------------------------------------------------


def test_pdf_only_delete_keeps_every_highlight_and_the_paper(tmp_path):
    proj, base = _project(tmp_path)

    out = trash.delete(proj, "kipf2017", pdf_only=True)

    assert not (base / "kipf2017.pdf").exists()
    paper = load_sidecar(base / "kipf2017.json")
    assert [h.id for h in paper.highlights] == ["h_0001", "h_0002", "h_0003"]
    moved = trash.trash_root(proj) / out["entry"] / "files" / "literature/open_access/kipf2017.pdf"
    assert moved.read_bytes() == PDF, "in the trash, not unlinked"


def test_a_paper_without_a_pdf_has_nothing_to_delete(tmp_path):
    proj, base = _project(tmp_path)
    (base / "kipf2017.pdf").unlink()

    with pytest.raises(trash.NothingToDelete):
        trash.delete(proj, "kipf2017", pdf_only=True)
    assert not trash.trash_root(proj).exists() or not any(trash.trash_root(proj).iterdir())


# --- deleting the paper -------------------------------------------------------------


def test_paper_delete_removes_sidecar_and_pdf(tmp_path):
    proj, base = _project(tmp_path)

    trash.delete(proj, "kipf2017", pdf_only=False)

    assert not (base / "kipf2017.json").exists() and not (base / "kipf2017.pdf").exists()
    assert trash.locate(proj, "kipf2017") is None
    assert [sc.stem for sc, _t in proj.iter_sidecars()] == []


def test_both_deletes_clean_up_the_papers_caches_and_only_those(tmp_path):
    for pdf_only in (True, False):
        proj, _base = _project(tmp_path / str(pdf_only))
        *mine, other = _caches(proj)

        out = trash.delete(proj, "kipf2017", pdf_only=pdf_only)

        assert not any(p.exists() for p in mine), [str(p) for p in mine if p.exists()]
        assert other.exists(), "a cache shared with other papers stays"
        assert len(out["caches_removed"]) == len(mine)


def test_a_private_paper_is_deleted_and_restored_the_same_way(tmp_path):
    proj, base = _project(tmp_path, tier="private")

    out = trash.delete(proj, "kipf2017", pdf_only=False)
    assert out["tier"] == "private" and not (base / "kipf2017.json").exists()

    trash.restore(proj, out["entry"])
    assert (base / "kipf2017.json").exists() and (base / "kipf2017.pdf").exists()


# --- the search index ---------------------------------------------------------------


def _index_with(proj, rows):
    """Put highlights in the index directly: no Ollama needed."""
    sqlite_vec = pytest.importorskip("sqlite_vec")
    from monallab import config
    from monallab.storage.index import connect

    db = connect(proj.index_db)
    for paper_id, hid, text in rows:
        cur = db.execute(
            "INSERT INTO highlights (paper_id, highlight_id, text, note) VALUES (?,?,?,?)",
            (paper_id, hid, text, ""))
        rid = cur.lastrowid
        db.execute("INSERT INTO vec_highlights(rowid, embedding) VALUES (?, ?)",
                   (rid, sqlite_vec.serialize_float32([0.1] * config.EMBED_DIM)))
        db.execute("INSERT INTO fts_highlights(rowid, text, note) VALUES (?, ?, ?)",
                   (rid, text, ""))
    db.commit()
    return db


def test_a_deleted_paper_leaves_search_but_its_pdf_alone_does_not(tmp_path):
    proj, _base = _project(tmp_path)
    db = _index_with(proj, [("kipf2017", "h_0001", "graph convolution"),
                            ("kipf2017", "h_0002", "renormalisation trick"),
                            ("other", "h_0001", "graph attention")])
    db.close()
    from monallab.storage.index import connect, search_keyword

    trash.delete(proj, "kipf2017", pdf_only=True)
    db = connect(proj.index_db)
    found = {r[0] for r in search_keyword(db, "graph")}
    assert found == {"kipf2017", "other"}, "PDF-only keeps them"
    db.close()

    out = trash.delete(proj, "kipf2017", pdf_only=False)
    db = connect(proj.index_db)
    try:
        assert out["index"]["removed"] == 2
        assert {r[0] for r in search_keyword(db, "graph")} == {"other"}
        for table in ("highlights", "vec_highlights", "fts_highlights"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 1, table
    finally:
        db.close()


def test_no_index_yet_is_reported_not_raised(tmp_path):
    proj, _base = _project(tmp_path)

    out = trash.delete(proj, "kipf2017", pdf_only=False)

    assert out["index"] == {"removed": 0, "note": "no index yet"}


# --- the trash ------------------------------------------------------------------------


def test_restore_puts_everything_back_and_empties_the_entry(tmp_path):
    proj, base = _project(tmp_path)
    out = trash.delete(proj, "kipf2017", pdf_only=False)
    assert [m["entry"] for m in trash.list_trash(proj)] == [out["entry"]]

    back = trash.restore(proj, out["entry"])

    assert sorted(back["restored"]) == ["literature/open_access/kipf2017.json",
                                        "literature/open_access/kipf2017.pdf"]
    assert (base / "kipf2017.pdf").read_bytes() == PDF
    assert len(load_sidecar(base / "kipf2017.json").highlights) == 3
    assert trash.list_trash(proj) == []


def test_restore_never_overwrites_and_moves_nothing_on_a_conflict(tmp_path):
    proj, base = _project(tmp_path)
    out = trash.delete(proj, "kipf2017", pdf_only=True)
    (base / "kipf2017.pdf").write_bytes(b"%PDF a newer download")

    with pytest.raises(trash.RestoreConflict):
        trash.restore(proj, out["entry"])

    assert (base / "kipf2017.pdf").read_bytes() == b"%PDF a newer download"
    assert [m["entry"] for m in trash.list_trash(proj)] == [out["entry"]], "the entry is kept"


def test_a_tampered_manifest_cannot_restore_outside_literature(tmp_path):
    proj, _base = _project(tmp_path)
    out = trash.delete(proj, "kipf2017", pdf_only=True)
    mpath = trash.trash_root(proj) / out["entry"] / trash.MANIFEST
    m = json.loads(mpath.read_text())
    m["files"][0]["path"] = "../outside.pdf"
    mpath.write_text(json.dumps(m))

    with pytest.raises(trash.TrashError, match="outside literature"):
        trash.restore(proj, out["entry"])
    assert not (tmp_path.parent / "outside.pdf").exists()


def test_an_unknown_or_path_like_entry_is_refused(tmp_path):
    proj, _base = _project(tmp_path)
    trash.delete(proj, "kipf2017", pdf_only=True)

    for bad in ("nope", "../literature", "..", ""):
        with pytest.raises(trash.UnknownEntry):
            trash.restore(proj, bad)


def test_empty_deletes_for_good(tmp_path):
    proj, _base = _project(tmp_path)
    trash.delete(proj, "kipf2017", pdf_only=False)

    out = trash.empty(proj)

    assert out["entries"] == 1 and out["bytes"] >= len(PDF)
    assert trash.list_trash(proj) == []


# --- the HTTP routes -------------------------------------------------------------------


@pytest.fixture
def client(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    proj, base = _project(tmp_path)
    return proj, base, TestClient(create_app(proj))


def test_routes_pdf_only_then_the_paper_still_opens_with_its_highlights(client):
    proj, base, c = client

    assert c.get("/api/papers/kipf2017/delete-plan", params={"pdf_only": True}).json()[
        "highlights_lost"] == 0
    r = c.delete("/api/papers/kipf2017/pdf")
    assert r.status_code == 200 and r.json()["kind"] == "pdf"

    paper = c.get("/api/papers/kipf2017").json()
    assert paper["has_pdf"] is False and len(paper["highlights"]) == 3
    assert c.get("/api/papers/kipf2017/pdf").status_code == 404
    assert c.delete("/api/papers/kipf2017/pdf").status_code == 404, "nothing left to delete"


def test_routes_paper_delete_leaves_the_list_then_undo_brings_it_back(client):
    proj, base, c = client

    out = c.delete("/api/papers/kipf2017").json()
    assert [p["paper_id"] for p in c.get("/api/papers").json()] == []
    assert c.get("/api/papers/kipf2017").status_code == 404

    assert [e["entry"] for e in c.get("/api/trash").json()] == [out["entry"]]
    r = c.post(f"/api/trash/{out['entry']}/restore")
    assert r.status_code == 200
    assert [p["paper_id"] for p in c.get("/api/papers").json()] == ["kipf2017"]


def test_routes_unknown_ids_404_and_cannot_leave_the_project(client):
    proj, base, c = client
    outside = proj.root.parent / "victim.json"
    outside.write_text("{}")

    for pid in ("nope", "..%2Fvictim", "../victim", "%2E%2E"):
        assert c.delete(f"/api/papers/{pid}").status_code in (404, 405), pid
        assert c.delete(f"/api/papers/{pid}/pdf").status_code in (404, 405), pid
    assert outside.exists() and (base / "kipf2017.json").exists()
    # A path-like trash entry never reaches the restore route (the server
    # normalises the path first) or is refused by it: either way, no restore.
    entry = c.delete("/api/papers/kipf2017/pdf").json()["entry"]
    for bad in ("..%2Fliterature", "%2E%2E", "nope"):
        assert c.post(f"/api/trash/{bad}/restore").status_code in (404, 405), bad
    assert [e["entry"] for e in c.get("/api/trash").json()] == [entry]


def test_routes_restore_conflict_is_409(client):
    proj, base, c = client
    entry = c.delete("/api/papers/kipf2017/pdf").json()["entry"]
    (base / "kipf2017.pdf").write_bytes(b"%PDF newer")

    r = c.post(f"/api/trash/{entry}/restore")

    assert r.status_code == 409 and "kipf2017.pdf" in r.json()["detail"]


def test_deleting_a_trash_entry_over_http_removes_only_that_one(client):
    # The page confirms first (tests/frontend/trash-settings.dom.test.mjs).
    proj, base, c = client
    other = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]
    entry = c.delete("/api/papers/kipf2017").json()["entry"]

    assert c.delete(f"/api/trash/{entry}").json()["entries"] == 1
    assert [e["entry"] for e in c.get("/api/trash").json()] == [other]
    assert not (base / "kipf2017.json").exists()


# --- the CLI -------------------------------------------------------------------------------


def test_cli_rm_asks_first_and_cancels_on_no(tmp_path, monkeypatch, capsys):
    from monallab import cli

    proj, base = _project(tmp_path)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("builtins.input", lambda _prompt: "n")

    with pytest.raises(SystemExit, match="cancelled"):
        cli.main(["rm", "kipf2017"])

    out = capsys.readouterr().out
    assert "kipf2017.json" in out and "3 highlight(s) go with it" in out
    assert (base / "kipf2017.json").exists()


def test_cli_rm_yes_then_trash_restore(tmp_path, monkeypatch, capsys):
    from monallab import cli

    proj, base = _project(tmp_path)
    monkeypatch.chdir(tmp_path)

    cli.main(["rm", "kipf2017", "--pdf-only", "--yes"])
    assert not (base / "kipf2017.pdf").exists() and (base / "kipf2017.json").exists()
    entry = trash.list_trash(proj)[0]["entry"]
    assert f"monal trash restore {entry}" in capsys.readouterr().out

    cli.main(["trash", "restore", entry])
    assert (base / "kipf2017.pdf").exists()


def test_cli_trash_empty_needs_yes(tmp_path, monkeypatch):
    from monallab import cli

    proj, _base = _project(tmp_path)
    monkeypatch.chdir(tmp_path)
    trash.delete(proj, "kipf2017", pdf_only=True)

    with pytest.raises(SystemExit, match="--yes"):
        cli.main(["trash", "empty"])
    assert trash.list_trash(proj), "nothing deleted without --yes"

    cli.main(["trash", "empty", "--yes"])
    assert trash.list_trash(proj) == []


def test_a_deleted_highlight_leaves_search_at_once_and_its_siblings_stay(tmp_path):
    # Deleting one highlight in the app (Reader or Highlights page) drops it
    # from search straight away; before, it turned up until the next Reindex.
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.schemas import Highlight, load_sidecar, save_sidecar
    from monallab.storage.index import connect, search_keyword
    from monallab.web import create_app

    proj, _base = _project(tmp_path)
    sidecar, _tier = trash.locate(proj, "kipf2017")
    paper = load_sidecar(sidecar)
    paper.highlights = [Highlight(id="h_0001", text="graph convolution", page=1),
                        Highlight(id="h_0002", text="graph renormalisation trick", page=2)]
    save_sidecar(paper, sidecar)
    _index_with(proj, [("kipf2017", "h_0001", "graph convolution"),
                       ("kipf2017", "h_0002", "graph renormalisation trick")]).close()

    out = TestClient(create_app(proj)).delete("/api/papers/kipf2017/highlights/h_0001")
    assert out.status_code == 200
    assert out.json()["index"] == {"removed": 1, "note": ""}
    db = connect(proj.index_db)
    try:
        assert [r[-1] for r in search_keyword(db, "graph")] == ["h_0002"]
        for table in ("highlights", "vec_highlights", "fts_highlights"):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 1, table
    finally:
        db.close()


def test_deleting_a_highlight_without_an_index_still_works(tmp_path):
    out = trash.remove_from_index(_project(tmp_path)[0], "kipf2017", "h_0001")
    assert out == {"removed": 0, "note": "no index yet"}
