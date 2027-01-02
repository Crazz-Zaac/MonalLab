"""Notes (#75): Markdown notes per project, pictures beside
them, citations found, and export as Markdown, .bib and LaTeX."""
from __future__ import annotations

import io
import shutil
import zipfile

import pytest
from fastapi.testclient import TestClient

from monallab.core.project import Project
from monallab.schemas import Paper, save_sidecar
from monallab.storage import notes as notebook
from monallab.web import create_app

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


@pytest.fixture
def proj(tmp_path):
    p = Project(tmp_path)
    p.init()
    save_sidecar(Paper(paper_id="kipf2017semi", title="Semi-supervised classification with GCNs",
                       authors=["Thomas N. Kipf", "Max Welling"], year=2017, venue="ICLR"),
                 p.open_access / "kipf2017semi.json")
    save_sidecar(Paper(paper_id="he2016resnet", title="Deep Residual Learning",
                       authors=["Kaiming He"], year=2016), p.open_access / "he2016resnet.json")
    return p


NOTE = """# Related work

Graph convolutions [@kipf2017semi] beat earlier methods [see @kipf2017semi; @nobody2020x, p. 2].

> Our model scales linearly in the number of graph edges.
> — [@kipf2017semi, p. 3](#/paper/kipf2017semi?hl=h_0001)

![Figure 1 [@kipf2017semi, p. 4]](assets/kipf-figure-1.png)

`[@he2016resnet]` in code is not a citation; $E = mc^2$ is math.
"""


def test_notes_are_plain_markdown_files_in_the_project(proj):
    c = TestClient(create_app(proj))
    made = c.post("/api/notes", json={"title": "Related work"}).json()
    assert made["name"] == "related-work" and made["title"] == "Related work"
    f = proj.root / "notes" / "related-work.md"
    assert f.read_text() == "# Related work\n\n"
    assert c.put("/api/notes/related-work", json={"text": NOTE}).status_code == 200
    assert f.read_text() == NOTE
    got = c.get("/api/notes/related-work").json()
    assert got["text"] == NOTE and got["title"] == "Related work"
    listed = c.get("/api/notes").json()
    assert [n["name"] for n in listed["notes"]] == ["related-work"]
    assert listed["notes"][0]["cites"] == 2
    again = c.post("/api/notes", json={"title": "Related work"}).json()
    assert again["name"] == "related-work-2"
    assert c.get("/api/notes/../x").status_code == 404
    assert c.put("/api/notes/missing", json={"text": "x"}).status_code == 404


def test_each_project_has_its_own_notes(proj):
    c = TestClient(create_app(proj))
    c.post("/api/notes", json={"title": "Library note"})
    c.post("/api/projects", json={"name": "Thesis"})
    c.cookies.set("monal_project", "thesis")
    c.post("/api/notes", json={"title": "Thesis note"})
    assert [n["title"] for n in c.get("/api/notes").json()["notes"]] == ["Thesis note"]
    assert (proj.root / "projects" / "thesis" / "notes" / "thesis-note.md").exists()
    c.cookies.set("monal_project", "")
    assert [n["title"] for n in c.get("/api/notes").json()["notes"]] == ["Library note"]


def test_pictures_are_stored_beside_the_notes_and_served(proj):
    c = TestClient(create_app(proj))
    r = c.post("/api/note-assets?hint=Kipf Figure 1", content=PNG,
               headers={"Content-Type": "image/png"})
    assert r.json() == {"path": "assets/kipf-figure-1.png"}
    again = c.post("/api/note-assets?hint=Kipf Figure 1", content=PNG,
                   headers={"Content-Type": "image/png"}).json()
    assert again["path"] == "assets/kipf-figure-1-2.png"
    got = c.get("/api/note-assets/kipf-figure-1.png")
    assert got.status_code == 200 and got.content == PNG
    assert c.post("/api/note-assets", content=b"<html>",
                  headers={"Content-Type": "text/html"}).status_code == 422
    assert c.get("/api/note-assets/..%2Fsecret").status_code == 404


def test_citations_found_and_exported_as_bib_and_markdown(proj):
    assert notebook.cited_keys(NOTE) == ["kipf2017semi", "nobody2020x"]
    assert "(#/paper" not in notebook.for_pandoc(NOTE)
    assert "[@kipf2017semi, p. 3]" in notebook.for_pandoc(NOTE)
    c = TestClient(create_app(proj))
    c.post("/api/notes", json={"title": "Related work"})
    c.put("/api/notes/related-work", json={"text": NOTE})
    bib = c.get("/api/notes/related-work/export?format=bib").text
    assert "{kipf2017semi," in bib and "he2016resnet" not in bib and "nobody" not in bib
    md = c.get("/api/notes/related-work/export?format=md")
    assert md.text == NOTE and 'filename="related-work.md"' in md.headers["content-disposition"]
    assert c.get("/api/notes/related-work/export?format=rtf").status_code == 400


@pytest.mark.skipif(shutil.which("pandoc") is None, reason="pandoc not installed")
def test_latex_export_is_a_zip_with_tex_bib_and_pictures(proj):
    c = TestClient(create_app(proj))
    c.post("/api/notes", json={"title": "Related work"})
    c.post("/api/note-assets?hint=kipf figure 1", content=PNG,
           headers={"Content-Type": "image/png"})
    c.put("/api/notes/related-work", json={"text": NOTE})
    r = c.get("/api/notes/related-work/export?format=latex")
    assert r.status_code == 200, r.text
    z = zipfile.ZipFile(io.BytesIO(r.content))
    names = set(z.namelist())
    assert {"related-work/related-work.tex", "related-work/refs.bib",
            "related-work/assets/kipf-figure-1.png"} <= names
    tex = z.read("related-work/related-work.tex").decode()
    assert "\\citep{kipf2017semi}" in tex or "\\citet{kipf2017semi}" in tex or "\\cite" in tex
    assert "\\bibliography{refs}" in tex and "\\end{document}" in tex
    assert "#/paper" not in tex


def test_a_deleted_note_goes_to_the_trash_and_back_into_its_project(proj):
    c = TestClient(create_app(proj))
    c.post("/api/projects", json={"name": "Thesis"})
    c.cookies.set("monal_project", "thesis")
    c.post("/api/notes", json={"title": "Draft"})
    m = c.delete("/api/notes/draft").json()
    assert m["kind"] == "note" and m["title"] == "Draft"
    assert c.get("/api/notes").json()["notes"] == []
    c.cookies.set("monal_project", "")
    assert c.post(f"/api/trash/{m['entry']}/restore").status_code == 200
    c.cookies.set("monal_project", "thesis")
    assert [n["name"] for n in c.get("/api/notes").json()["notes"]] == ["draft"]


def test_a_title_reads_as_words_and_the_old_notebook_folder_moves_to_notes(proj):
    assert notebook.title_of("# First draft[@dwivedi2020benchmarking]\n", "x") == "First draft"
    assert notebook.title_of("# *Graphs* and $x$ [see @a; @b]\n", "x") == "Graphs and x"
    assert notebook.title_of("# [@a]\n", "first-draft") == "First draft"
    old = proj.root / "notebook"
    old.mkdir()
    (old / "draft.md").write_text("# Draft\n")
    c = TestClient(create_app(proj))
    assert [n["name"] for n in c.get("/api/notes").json()["notes"]] == ["draft"]
    assert (proj.root / "notes" / "draft.md").exists() and not old.exists()


SVG = b'<svg xmlns="http://www.w3.org/2000/svg" data-monal-sketch="1"><path d="M0 0L1 1"/></svg>'


def test_a_handwritten_note_keeps_its_pages_cleaned_and_lists_beside_markdown(proj):
    c = TestClient(create_app(proj))
    c.post("/api/notes", json={"title": "Reading notes"})
    made = c.post("/api/notes", json={"title": "Whiteboard", "kind": "ink"}).json()
    assert made["kind"] == "ink" and made["name"] == "whiteboard"
    assert (notebook.folder(proj) / "whiteboard.ink.json").is_file()
    # The same name is taken by either kind.
    assert c.post("/api/notes", json={"title": "Reading notes", "kind": "ink"}).json()["name"] \
        == "reading-notes-2"
    pages = [{"items": [
        {"t": "stroke", "tool": "pen", "color": "#2c5fb8", "width": 0.004,
         "pts": [[0.1, 0.1, 0.5], [0.2, 0.25, 0.6], ["x", 0.3]]},
        {"t": "stroke", "tool": "highlighter", "color": "javascript:1", "width": 9,
         "pts": [[0, 0]]},
        {"t": "text", "x": 0.5, "y": 0.5, "w": 0.3, "size": 0.02, "color": "#000000",
         "text": "GCN = spectral", "link": "javascript:alert(1)"},
        {"t": "image", "src": "../../etc/passwd", "x": 0, "y": 0, "w": 0.5, "h": 0.3},
        {"t": "image", "src": "assets/kipf-figure-1.png", "x": 0.1, "y": 0.6, "w": 0.5, "h": 0.3,
         "caption": "Figure 1", "link": "#/paper/kipf2017semi"},
        {"t": "script", "code": "x"},
    ]}, {"items": []}]
    assert c.put("/api/notes/whiteboard", json={"pages": pages}).status_code == 200
    got = c.get("/api/notes/whiteboard").json()
    assert got["kind"] == "ink" and len(got["pages"]) == 2
    items = got["pages"][0]["items"]
    assert [i["t"] for i in items] == ["stroke", "stroke", "text", "image"]
    assert items[0]["pts"][2] == [0.0, 0.3]  # a bad number is 0, not an error
    assert items[1]["color"] == "#222222" and items[1]["width"] == 0.2
    assert "link" not in items[2]
    assert items[3]["link"] == "#/paper/kipf2017semi"
    listed = {n["name"]: n for n in c.get("/api/notes").json()["notes"]}
    assert listed["whiteboard"]["kind"] == "ink" and listed["whiteboard"]["pages"] == 2
    assert listed["reading-notes"]["kind"] == "md"
    assert c.get("/api/notes/whiteboard/export?format=latex").status_code == 400
    assert c.get("/api/notes/whiteboard/export?format=json").json()["title"] == "Whiteboard"
    # To the trash and back, as a handwritten note still.
    m = c.delete("/api/notes/whiteboard").json()
    assert "whiteboard" not in {n["name"] for n in c.get("/api/notes").json()["notes"]}
    assert c.post(f"/api/trash/{m['entry']}/restore").status_code == 200
    assert c.get("/api/notes/whiteboard").json()["pages"][0]["items"][2]["text"] == "GCN = spectral"


def test_a_sketch_is_an_svg_drawn_on_again_with_a_png_for_latex(proj):
    c = TestClient(create_app(proj))
    r = c.put("/api/note-assets/sketch-graph.svg", content=SVG,
              headers={"Content-Type": "image/svg+xml"})
    assert r.json() == {"path": "assets/sketch-graph.svg"}
    again = SVG.replace(b"M0 0L1 1", b"M0 0L2 2")
    c.put("/api/note-assets/sketch-graph.svg", content=again,
          headers={"Content-Type": "image/svg+xml"})
    assert c.get("/api/note-assets/sketch-graph.svg").content == again
    assert c.put("/api/note-assets/sketch-graph.png", content=PNG,
                 headers={"Content-Type": "image/png"}).status_code == 200
    # Only sketches may be written over, and only as what their name says.
    assert c.put("/api/note-assets/kipf-figure-1.png", content=PNG,
                 headers={"Content-Type": "image/png"}).status_code == 404
    assert c.put("/api/note-assets/sketch-x.svg", content=PNG,
                 headers={"Content-Type": "image/png"}).status_code == 422
    served = c.get("/api/note-assets/sketch-graph.svg")
    assert "sandbox" in served.headers.get("content-security-policy", "")
    if shutil.which("pandoc"):
        c.post("/api/notes", json={"title": "Sketchy"})
        c.put("/api/notes/sketchy",
              json={"text": "# Sketchy\n\n![A graph](assets/sketch-graph.svg)\n"})
        z = zipfile.ZipFile(io.BytesIO(c.get("/api/notes/sketchy/export?format=latex").content))
        tex = z.read("sketchy/sketchy.tex").decode()
        assert "sketch-graph.png" in tex and "sketch-graph.svg" not in tex
        assert "sketchy/assets/sketch-graph.png" in z.namelist()


@pytest.mark.skipif(shutil.which("pandoc") is None, reason="pandoc not installed")
def test_word_export_formats_citations_in_the_style_with_references(proj):
    c = TestClient(create_app(proj))
    c.post("/api/notes", json={"title": "Related work"})
    c.post("/api/note-assets?hint=kipf figure 1", content=PNG,
           headers={"Content-Type": "image/png"})
    c.put("/api/notes/related-work", json={"text": NOTE})
    r = c.get("/api/notes/related-work/export?format=docx&style=apa")
    assert r.status_code == 200, r.text
    assert 'filename="related-work.docx"' in r.headers["content-disposition"]
    z = zipfile.ZipFile(io.BytesIO(r.content))
    doc = z.read("word/document.xml").decode()
    assert "Kipf" in doc and "2017" in doc and "References" in doc
    assert "@kipf2017semi" not in doc
    c.post("/api/notes", json={"title": "Board", "kind": "ink"})
    assert c.get("/api/notes/board/export?format=docx").status_code == 400


def test_a_papers_reading_note_has_a_name_of_its_own_and_is_made_once(proj):
    """The reader's Notes tab: one note per paper, named after it, found again by
    name; the notes citing a paper are listed with their keys."""
    c = TestClient(create_app(proj))
    made = c.post("/api/notes",
                  json={"title": "Notes on GCNs", "name": "reading-kipf2017semi"}).json()
    assert made["name"] == "reading-kipf2017semi" and made["title"] == "Notes on GCNs"
    text = "# Notes on GCNs\n\n*On [@kipf2017semi].*\n\nScales linearly.\n"
    assert c.put("/api/notes/reading-kipf2017semi", json={"text": text}).status_code == 200
    again = c.post("/api/notes", json={"title": "Other", "name": "reading-kipf2017semi"}).json()
    assert again["existed"] is True and again["text"] == text
    c.post("/api/notes", json={"title": "Related work"})
    c.put("/api/notes/related-work", json={"text": NOTE})
    listed = {n["name"]: n for n in c.get("/api/notes").json()["notes"]}
    assert listed["reading-kipf2017semi"]["keys"] == ["kipf2017semi"]
    assert listed["related-work"]["keys"] == ["kipf2017semi", "nobody2020x"]
    # A name that isn't one falls back to the title's.
    odd = c.post("/api/notes", json={"title": "Odd one", "name": "../x"}).json()
    assert odd["name"] == "odd-one"


def test_a_save_based_on_an_older_version_is_refused(proj):
    """The reader's Notes tab and Notes edit one file: each saves on the version
    it read, and a save over a newer one is refused instead of overwriting it."""
    c = TestClient(create_app(proj))
    c.post("/api/notes", json={"title": "Plan"})
    v0 = c.get("/api/notes/plan").json()["version"]
    one = c.put("/api/notes/plan", json={"text": "# Plan\n\nFrom the reader.\n", "base": v0})
    assert one.status_code == 200
    v1 = one.json()["version"]
    assert v1 != v0
    late = c.put("/api/notes/plan", json={"text": "# Plan\n\nStale.\n", "base": v0})
    assert late.status_code == 409
    assert c.get("/api/notes/plan").json()["text"] == "# Plan\n\nFrom the reader.\n"
    on_top = {"text": "# Plan\n\nOn top.\n", "base": v1}
    assert c.put("/api/notes/plan", json=on_top).status_code == 200
    # Without a base, as before: the save goes through.
    assert c.put("/api/notes/plan", json={"text": "# Plan\n"}).status_code == 200
    listed = c.get("/api/notes").json()["notes"][0]
    assert listed["version"] == c.get("/api/notes/plan").json()["version"]
