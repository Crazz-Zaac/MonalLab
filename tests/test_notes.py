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
    assert c.get("/api/notes/related-work/export?format=docx").status_code == 400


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
