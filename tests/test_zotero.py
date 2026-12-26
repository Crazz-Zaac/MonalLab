"""Import from Zotero (#106), against a stand-in for Zotero 7's local API
served on localhost: items, PDFs and annotations, idempotent re-imports."""
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

import pytest
from pypdf import PdfWriter

from monallab import cli
from monallab.core.project import Project
from monallab.ingest import zotero
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar

W, H = 612.0, 792.0


def _pos(page_index, rects=None, **kw):
    return json.dumps({"pageIndex": page_index, **({"rects": rects} if rects else {}), **kw})


def _ann(key, kind, *, text="", comment="", color="#ffd400", pos="", tags=()):
    return {"key": key, "data": {
        "key": key, "itemType": "annotation", "annotationType": kind, "annotationText": text,
        "annotationComment": comment, "annotationColor": color, "annotationPosition": pos,
        "tags": [{"tag": t} for t in tags], "dateAdded": "2024-03-01T10:00:00Z"}}


class FakeZotero:
    """The few routes of the local API the import uses."""

    def __init__(self, tmp_path):
        self.pdf = tmp_path / "zotero-storage" / "Liu - Hyperbolic GNNs.pdf"
        self.pdf.parent.mkdir()
        w = PdfWriter()
        w.add_blank_page(W, H)
        w.add_blank_page(W, H)
        w.write(str(self.pdf))
        self.api_on = True
        self.annotations = [
            # On page 1: a line of text from x 100..300, y 680..692 (PDF points).
            _ann("ANN1", "highlight", text="Motivated by these results", comment="Why?",
                 color="#5fb236", pos=_pos(0, [[100, 680, 300, 692]]), tags=["Method"]),
            _ann("ANN2", "underline", text="graph neural networks", color="#ff6666",
                 pos=_pos(1, [[72, 500, 200, 512], [72, 486, 150, 498]])),
            _ann("ANN3", "note", comment="Check the proof", pos=_pos(0, [[500, 700, 522, 722]])),
            _ann("ANN4", "ink", color="#2ea8e5",
                 pos=_pos(1, None, width=3, paths=[[100, 400, 200, 420, 300, 400]])),
            _ann("ANN5", "image", pos=_pos(0, [[50, 50, 200, 200]])),  # nothing in it: skipped
            _ann("ANN6", "highlight", text="no position known", pos=""),
        ]
        self.items = {
            "ITEMA": {"key": "ITEMA", "data": {
                "key": "ITEMA", "itemType": "conferencePaper",
                "title": "Hyperbolic Graph Neural Networks",
                "creators": [{"creatorType": "author", "firstName": "Qi", "lastName": "Liu"},
                             {"creatorType": "editor", "firstName": "Ed", "lastName": "Itor"},
                             {"creatorType": "author", "name": "Maximilian Nickel"}],
                "date": "2019-10-28", "proceedingsTitle": "NeurIPS",
                "extra": "arXiv: 1910.12892", "DOI": ""}},
            "ITEMB": {"key": "ITEMB", "data": {
                "key": "ITEMB", "itemType": "journalArticle", "title": "Essential guidelines",
                "creators": [{"creatorType": "author", "firstName": "Lukas", "lastName": "Weber"}],
                "date": "2019", "publicationTitle": "Genome Biology",
                "DOI": "10.1186/S13059-019-1738-8"}},
        }
        self.children = {
            "ITEMA": [{"key": "ATT1", "data": {"key": "ATT1", "itemType": "attachment",
                                               "contentType": "application/pdf",
                                               "linkMode": "imported_file"}},
                      {"key": "NOTE1", "data": {"key": "NOTE1", "itemType": "note"}}],
            "ITEMB": [],
            "ATT1": self.annotations,
        }
        self.collections = [
            {"key": "COLB", "data": {"name": "Theory", "parentCollection": "COLA"},
             "meta": {"numItems": 1}},
            {"key": "COLA", "data": {"name": "GNNs", "parentCollection": False},
             "meta": {"numItems": 2}},
        ]
        self.requests: list[str] = []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):  # quiet
                pass

            def _send(self, code, body=b"", ctype="application/json", headers=()):
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                for k, v in headers:
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                path = urlparse(self.path).path
                fake.requests.append(path)
                if not fake.api_on:
                    return self._send(403, b"Local API is not enabled", "text/plain")
                j = lambda x: self._send(200, json.dumps(x).encode())  # noqa: E731
                if path == "/api/users/0/collections":
                    return j(fake.collections)
                if path == "/api/users/0/items/top":
                    return j(list(fake.items.values()))
                if path == "/api/users/0/collections/COLA/items/top":
                    return j([fake.items["ITEMA"], fake.items["ITEMB"]])
                if path == "/api/users/0/collections/COLB/items/top":
                    return j([fake.items["ITEMA"]])
                if path == "/api/users/0/items/ATT1/file/view/url":
                    return self._send(200, fake.pdf.as_uri().encode(), "text/plain")
                if path.startswith("/api/users/0/items/") and path.endswith("/children"):
                    return j(fake.children.get(path.split("/")[5], []))
                return self._send(404, b"Not found", "text/plain")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}/api"


@pytest.fixture
def fake(tmp_path, monkeypatch):
    z = FakeZotero(tmp_path)
    monkeypatch.setattr(zotero, "BASE", z.base)
    yield z
    z.server.shutdown()


@pytest.fixture
def proj(tmp_path, monkeypatch):
    p = Project(tmp_path / "lib")
    p.init()
    monkeypatch.chdir(p.root)
    # Already in the library, from a BibTeX import: matched by DOI, not duplicated.
    save_sidecar(Paper(paper_id="weber2019essential", title="Essential guidelines",
                       doi="10.1186/s13059-019-1738-8"), p.open_access / "weber2019essential.json")
    return p


def _close(a, b, tol=1e-4):
    return all(abs(x - y) <= tol for x, y in zip(a, b, strict=True))


def test_status_says_whether_zotero_answers_and_how_to_turn_its_api_on(fake, monkeypatch):
    assert zotero.status() == {"ok": True}
    fake.api_on = False
    st = zotero.status()
    assert st["ok"] is False and st["reason"] == "api_off"
    assert "Settings → Advanced" in st["message"]
    monkeypatch.setattr(zotero, "BASE", "http://127.0.0.1:9/api")  # nothing listens there
    st = zotero.status()
    assert st["reason"] == "not_running" and "Open Zotero" in st["message"]


def test_collections_come_as_a_tree(fake):
    cols = zotero.collections()
    assert [(c["name"], c["depth"], c["items"]) for c in cols] == [("GNNs", 0, 2), ("Theory", 1, 1)]


def test_an_item_record_keeps_authors_year_venue_and_ids(fake):
    rec = zotero.item_record(fake.items["ITEMA"])
    assert rec["authors"] == ["Qi Liu", "Maximilian Nickel"]  # not the editor
    assert (rec["year"], rec["venue"], rec["arxiv_id"]) == (2019, "NeurIPS", "1910.12892")
    assert zotero.item_record(fake.items["ITEMB"])["doi"] == "10.1186/s13059-019-1738-8"


def test_import_brings_items_pdfs_and_annotations_in_place(fake, proj):
    out = zotero.import_items(proj, ["COLA"])
    assert (out["items"], out["created"], out["updated"], out["pdfs"]) == (2, 1, 1, 1)
    assert out["highlights_added"] == 5  # the empty image annotation is skipped

    # ITEMB matched the paper already here by its DOI.
    assert len(list(proj.iter_sidecars())) == 2
    (sc,) = [sc for sc, _ in proj.iter_sidecars() if sc.stem != "weber2019essential"]
    paper = load_sidecar(sc)
    assert paper.title == "Hyperbolic Graph Neural Networks" and paper.arxiv_id == "1910.12892"
    assert sc.with_suffix(".pdf").read_bytes() == fake.pdf.read_bytes()
    assert fake.pdf.exists()  # Zotero's file is only read

    hs = {h.id: h for h in paper.highlights}
    a = hs["z_ANN1"]
    assert (a.page, a.text, a.note, a.color, a.tags) == (
        1, "Motivated by these results", "Why?", "green", ["method"])
    # PDF points (y up) -> page fractions (y down) for the reader.
    (r,) = a.rects
    assert _close([r["x"], r["y"], r["w"], r["h"]], [100 / W, 100 / H, 200 / W, 12 / H])
    u = hs["z_ANN2"]
    assert (u.page, u.color, len(u.rects)) == (2, "#ff6666", 2)  # red: Zotero's own colour
    n = hs["z_ANN3"]
    assert (n.text, n.note, len(n.rects)) == ("", "Check the proof", 1)
    ink = hs["z_ANN4"]
    assert ink.kind == "ink" and ink.listed is False and ink.page == 2
    (stroke,) = ink.strokes
    assert stroke["color"] == "#2ea8e5" and stroke["width"] == pytest.approx(3 / W, abs=1e-4)
    assert _close(stroke["points"][0], [100 / W, (H - 400) / H])
    # No position: kept, and placed by its text when the page is opened.
    assert hs["z_ANN6"].rects == [] and hs["z_ANN6"].page is None


def test_reimporting_updates_and_never_duplicates_or_undoes_your_edits(fake, proj):
    zotero.import_items(proj, ["COLA"])
    (sc,) = [sc for sc, _ in proj.iter_sidecars() if sc.stem != "weber2019essential"]
    paper = load_sidecar(sc)
    # In MonalLab: a note on the underline, and the note annotation deleted.
    for h in paper.highlights:
        if h.id == "z_ANN2":
            h.note = "my own note"
    paper.highlights = [h for h in paper.highlights if h.id != "z_ANN3"]
    paper.highlights.append(Highlight(id="h_0001", text="made in MonalLab", page=1))
    save_sidecar(paper, sc)
    # In Zotero: the first highlight's colour changed.
    fake.annotations[0]["data"]["annotationColor"] = "#2ea8e5"

    out = zotero.import_items(proj, ["COLA", "COLB"])  # ITEMA is in both
    assert (out["items"], out["created"], out["highlights_added"]) == (2, 0, 0)
    assert out["highlights_updated"] == 1
    hs = {h.id: h for h in load_sidecar(sc).highlights}
    assert set(hs) == {"z_ANN1", "z_ANN2", "z_ANN4", "z_ANN6", "h_0001"}
    assert hs["z_ANN1"].color == "blue"
    assert hs["z_ANN2"].note == "my own note"
    assert len(list(proj.iter_sidecars())) == 2


def test_the_whole_library_and_the_private_tier(fake, proj):
    out = zotero.import_items(proj, None, tier="private")
    assert out["created"] == 1
    assert [sc.stem for sc in proj.private.glob("*.json")] == [out["papers"][0]]


def test_the_api(fake, proj):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    client = TestClient(create_app(proj))
    assert client.get("/api/zotero/status").json() == {"ok": True}
    assert [c["key"] for c in client.get("/api/zotero/collections").json()["collections"]] \
        == ["COLA", "COLB"]
    out = client.post("/api/zotero/import", json={"collections": ["COLB"]}).json()
    assert (out["items"], out["highlights_added"]) == (1, 5)
    fake.api_on = False
    r = client.post("/api/zotero/import", json={})
    assert r.status_code == 503 and "local API is off" in r.json()["detail"]


def test_the_cli(fake, proj, capsys):
    cli.main(["import", "zotero", "--list"])
    assert capsys.readouterr().out.splitlines() == ["GNNs (2)  [COLA]", "  Theory (1)  [COLB]"]
    cli.main(["import", "zotero", "-c", "Theory"])
    assert "1 item(s): 1 added" in capsys.readouterr().out
    with pytest.raises(SystemExit, match="no Zotero collection"):
        cli.main(["import", "zotero", "-c", "Nope"])


def test_imported_highlights_are_searchable_without_a_reindex(fake, proj, monkeypatch):
    """As a highlight saved in the reader is: the import puts what it brought
    into keyword search after replying (and by meaning when Ollama answers)."""
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    pytest.importorskip("sqlite_vec")
    from fastapi.testclient import TestClient

    from monallab.llm.embeddings import EmbeddingError
    from monallab.storage import index as index_mod
    from monallab.web import create_app

    def down(*_a, **_kw):
        raise EmbeddingError("Ollama off")

    monkeypatch.setattr(index_mod, "embed", down)
    client = TestClient(create_app(proj))
    client.post("/api/zotero/import", json={"collections": ["COLA"]})
    db = index_mod.connect(proj.index_db)
    try:
        hits = [r[-1] for r in index_mod.search_keyword(db, "Motivated by these results", k=5)]
    finally:
        db.close()
    assert hits == ["z_ANN1"]
