"""API tests for the Phase-1 web layer.

These exercise only the metadata/highlight routes, which need neither Ollama
nor sqlite-vec — so they run in CI. Search/reindex are covered by the index
tests. fastapi + httpx (TestClient) come from the dev extra; importorskip keeps
the suite green if someone runs it without them.
"""
import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.core.project import Project  # noqa: E402
from monallab.schemas import Paper, save_sidecar  # noqa: E402
from monallab.web import create_app  # noqa: E402


def _project_with_paper(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    paper = Paper(paper_id="demo2020", title="Demo Paper", access_tier="open_access")
    save_sidecar(paper, proj.open_access / "demo2020.json")
    return proj


def test_list_and_get_paper(tmp_path):
    client = TestClient(create_app(_project_with_paper(tmp_path)))

    papers = client.get("/api/papers").json()
    assert len(papers) == 1
    assert papers[0]["paper_id"] == "demo2020"
    assert papers[0]["n_highlights"] == 0
    assert papers[0]["has_pdf"] is False

    got = client.get("/api/papers/demo2020").json()
    assert got["title"] == "Demo Paper"
    assert got["highlights"] == []


def test_add_and_delete_highlight_roundtrips_to_sidecar(tmp_path):
    proj = _project_with_paper(tmp_path)
    client = TestClient(create_app(proj))

    r = client.post(
        "/api/papers/demo2020/highlights",
        json={
            "text": "self-attention relates positions",
            "page": 3,
            "tags": ["method"],
            # Second rect is out of range and must be clamped to the unit square.
            "rects": [{"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.04},
                      {"x": -0.5, "y": 0.2, "w": 2.0, "h": 0.04}],
        },
    )
    assert r.status_code == 200
    hid = r.json()["id"]
    assert r.json()["n_highlights"] == 1

    # Written through to the JSON sidecar on disk (same file the CLI uses).
    from monallab.schemas import load_sidecar

    paper = load_sidecar(proj.open_access / "demo2020.json")
    assert len(paper.highlights) == 1
    assert paper.highlights[0].page == 3
    assert paper.highlights[0].tags == ["method"]
    rects = paper.highlights[0].rects
    assert rects[0] == {"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.04}
    assert rects[1] == {"x": 0.0, "y": 0.2, "w": 1.0, "h": 0.04}  # clamped

    d = client.delete(f"/api/papers/demo2020/highlights/{hid}")
    assert d.status_code == 200
    assert d.json()["n_highlights"] == 0
    assert load_sidecar(proj.open_access / "demo2020.json").highlights == []


def test_pdf_repair_endpoint_caches_rewrite(tmp_path):
    pypdf = pytest.importorskip("pypdf")
    proj = _project_with_paper(tmp_path)
    # A minimal but valid PDF next to the sidecar.
    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=200, height=200)
    with open(proj.open_access / "demo2020.pdf", "wb") as fh:
        writer.write(fh)

    client = TestClient(create_app(proj))
    assert client.get("/api/papers/demo2020/pdf").status_code == 200

    # No repaired copy yet, so the meta endpoint doesn't ask the client to use one.
    assert client.get("/api/papers/demo2020").json()["pdf_repaired"] is False

    r = client.get("/api/papers/demo2020/pdf", params={"repair": "1"})
    assert r.status_code == 200
    assert r.content[:5] == b"%PDF-"
    cached = proj.root / ".monal" / "pdfcache" / "demo2020.pdf"
    assert cached.exists()  # repaired copy lives in the rebuildable cache

    # Now that a fresh repaired copy exists, meta reports it so the next open
    # loads it directly (one fetch) instead of failing on the original first.
    assert client.get("/api/papers/demo2020").json()["pdf_repaired"] is True


def test_unknown_paper_and_empty_highlight(tmp_path):
    client = TestClient(create_app(_project_with_paper(tmp_path)))

    assert client.get("/api/papers/nope").status_code == 404
    assert client.get("/api/papers/nope/pdf").status_code == 404
    assert client.post("/api/papers/demo2020/highlights", json={"text": "  "}).status_code == 400
    assert client.delete("/api/papers/demo2020/highlights/h_9999").status_code == 404


def test_vision_page_served(tmp_path):
    client = TestClient(create_app(_project_with_paper(tmp_path)))

    r = client.get("/vision/")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/html")

    # The library's left navigation reaches every view and Visualization's workspaces,
    # which open in the app beside the menu (a frame of /vision/)…
    library = client.get("/").text
    for href in ('href="#/home"', 'href="#/papers"', 'href="#/highlights"', 'href="#/reader"',
                 'href="#/visualization/browse"', 'href="#/visualization/compare"',
                 'href="#/visualization/videos"',
                 'id="vision-frame"'):
        assert href in library
    # …so the page has no menu of its own, and opened on its own it moves into
    # the app at the same workspace.
    assert "spacebar" not in r.text and 'id="bTheme"' not in r.text
    assert 'location.replace("../#/visualization/" + m)' in r.text
    # It opens the workspace named in its URL, and tells the app of a switch.
    assert "#compare" in r.text and "hashchange" in r.text and "monalVision" in r.text


def test_highlight_text_is_dehyphenated(tmp_path):
    proj = _project_with_paper(tmp_path)
    client = TestClient(create_app(proj))

    r = client.post(
        "/api/papers/demo2020/highlights",
        json={"text": "we present a bench-\nmark on medium-scale\ndata with self-attention"},
    )
    assert r.status_code == 200

    from monallab.schemas import load_sidecar

    h = load_sidecar(proj.open_access / "demo2020.json").highlights[-1]
    # hyphen-at-linebreak joined; other newline -> space; real hyphens kept.
    assert h.text == "we present a benchmark on medium-scale data with self-attention"


def test_recent_lists_papers_and_highlights(tmp_path):
    client = TestClient(create_app(_project_with_paper(tmp_path)))

    # Empty library (one paper, no highlights): paper listed, no highlights.
    data = client.get("/api/recent").json()
    assert [p["paper_id"] for p in data["papers"]] == ["demo2020"]
    assert data["highlights"] == []

    client.post("/api/papers/demo2020/highlights", json={"text": "first point", "page": 1})
    client.post("/api/papers/demo2020/highlights", json={"text": "second point", "page": 4})

    data = client.get("/api/recent").json()
    assert data["papers"][0]["n_highlights"] == 2
    # Newest highlight first; each carries enough to jump to it.
    assert data["highlights"][0]["text"] == "second point"
    assert data["highlights"][0]["page"] == 4
    assert data["highlights"][0]["paper_id"] == "demo2020"
    assert len(data["highlights"]) == 2

    # Limits are honoured.
    assert len(client.get("/api/recent?highlights=1").json()["highlights"]) == 1


def test_all_highlights_lists_every_highlight_with_its_paper(tmp_path):
    client = TestClient(create_app(_project_with_paper(tmp_path)))
    assert client.get("/api/highlights").json() == []

    client.post("/api/papers/demo2020/highlights",
                json={"text": "first point", "page": 1, "color": "green", "tags": ["method"]})
    client.post("/api/papers/demo2020/highlights",
                json={"text": "second point", "page": 4, "note": "check this"})

    rows = client.get("/api/highlights").json()
    assert [r["text"] for r in rows] == ["second point", "first point"]  # newest first
    first = rows[1]
    assert first["paper_id"] == "demo2020" and first["title"] == "Demo Paper"
    assert first["color"] == "green" and first["tags"] == ["method"] and first["page"] == 1
    assert rows[0]["note"] == "check this"
    assert {"id", "created_at", "tier"} <= set(first)


def test_cache_headers(tmp_path):
    client = TestClient(create_app(_project_with_paper(tmp_path)))

    # Our own JS/CSS/HTML and API JSON must never be cached (stale-state bugs).
    assert client.get("/api/papers").headers["cache-control"] == "no-store"
    assert client.get("/").headers["cache-control"] == "no-store"

    # Vendored PDF.js is large and effectively static — cache it hard.
    cc = client.get("/vendor/pdfjs/NOTICE.md").headers["cache-control"]
    assert "max-age=31536000" in cc and "no-store" not in cc


def test_vision_starts_empty_without_idle_controls_and_offers_a_sample(tmp_path):
    """An empty Vision shows what to do, not greyed-out tools (#20 follow-up):
    the Library and Videos bars, the playback bar and the video marks start
    hidden, and the welcome card offers a sample drawn in the browser."""
    html = TestClient(create_app(_project_with_paper(tmp_path))).get("/vision/").text
    assert '<div id="lib">\n  <div class="bar" hidden>' in html
    assert '<div id="vid" hidden>\n  <div class="bar" hidden>' in html
    assert '<div id="vctl" hidden>' in html
    for mark in ('id="vFlag" class="flag" hidden', 'id="vStars" hidden', 'id="vSeen" hidden',
                 'id="vDel" class="danger" hidden'):
        assert mark in html
    assert 'id="bSample">Try a sample</button>' in html
    assert "sample/'+kind+'/scene-'+i+'.png" in html, "samples pair up by folder and name"


def test_highlight_lists_carry_an_equations_latex(tmp_path):
    """Home's Recent and the Highlights page show and copy an equation as its
    LaTeX, so the lists must send it; its text layer lost the fraction."""
    from monallab.schemas import Highlight

    proj = Project(tmp_path)
    proj.init()
    paper = Paper(paper_id="anon2026", title="Structured Extraction", highlights=[
        Highlight(id="h_0001", text="F1 = 2 TP + FP + FN ,", page=29,
                  latex=r"\mathrm{F1}={\frac{2\mathrm{TP}}{2\mathrm{TP}+\mathrm{FP}+\mathrm{FN}}}",
                  latex_source="ocr"),
        Highlight(id="h_0002", text="a plain passage", page=3),
    ])
    save_sidecar(paper, proj.open_access / "anon2026.json")
    client = TestClient(create_app(proj))
    for rows in (client.get("/api/highlights").json(),
                 client.get("/api/recent").json()["highlights"]):
        by_id = {r["id"]: r for r in rows}
        assert by_id["h_0001"]["latex"].startswith(r"\mathrm{F1}={\frac")
        assert by_id["h_0001"]["latex_source"] == "ocr"
        assert "latex" not in by_id["h_0002"], "rows without an equation stay as they were"


def test_server_reads_a_pdfs_repaired_copy_when_there_is_one(tmp_path, monkeypatch):
    """A PDF with a broken xref table is repaired by pypdf on every read, with a
    warning per object; once the reader has made a repaired copy, the server's
    own readers (references, outline, figures) use that copy instead."""
    import logging
    import os

    from monallab.core import pdfexport
    from monallab.ingest import citations, figures, outline
    from monallab.web.app import _repaired_cache_path

    proj = _project_with_paper(tmp_path)
    pdf = proj.open_access / "demo2020.pdf"
    pdf.write_bytes(b"%PDF-1.4 original")
    seen = []
    monkeypatch.setattr(citations, "bibliography",
                        lambda p, pid, path, prefer="": seen.append(path)
                        or {"style": "none", "entries": []})
    monkeypatch.setattr(outline, "outline",
                        lambda p, pid, path, title="": seen.append(path) or {"entries": []})
    monkeypatch.setattr(figures, "figures",
                        lambda p, pid, path: seen.append(path) or {"figures": []})
    monkeypatch.setattr(pdfexport, "annotated_pdf", lambda path, hls: seen.append(path) or (
        b"%PDF-1.4", {"highlights": 0, "ink": 0, "skipped": 0}))
    client = TestClient(create_app(proj))
    assert logging.getLogger("pypdf.anything").getEffectiveLevel() >= logging.ERROR, \
        "pypdf's warnings about quirks it handled are not shown"

    def read_all():
        seen.clear()
        for route in ("citations", "outline", "figures", "annotated.pdf"):
            assert client.get(f"/api/papers/demo2020/{route}").status_code == 200
        return {p.name for p in seen}, {p.parent.name for p in seen}

    assert read_all() == ({"demo2020.pdf"}, {"open_access"}), "no repaired copy: the original"
    fixed = _repaired_cache_path(proj, "demo2020")
    fixed.parent.mkdir(parents=True, exist_ok=True)
    fixed.write_bytes(b"%PDF-1.4 repaired")
    assert read_all() == ({"demo2020.pdf"}, {"pdfcache"}), "a fresh repaired copy is read instead"
    # The original changed since (a new version): the stale copy isn't used.
    later = fixed.stat().st_mtime + 10
    os.utime(pdf, (later, later))
    assert read_all() == ({"demo2020.pdf"}, {"open_access"})


def test_both_pages_name_their_favicon(tmp_path):
    """The reader and Vision both link the logo's favicons (without a link the
    browser asks for /favicon.ico, which doesn't exist), and the files exist."""
    client = TestClient(create_app(_project_with_paper(tmp_path)))
    for page, prefix in (("/", "assets/"), ("/vision/", "../assets/")):
        html = client.get(page).text
        for size in (16, 32):
            assert f'href="{prefix}MonalLab-favicon-{size}.png"' in html, (page, size)
    for size in (16, 32):
        r = client.get(f"/assets/MonalLab-favicon-{size}.png")
        assert r.status_code == 200 and r.content[:8] == b"\x89PNG\r\n\x1a\n"
