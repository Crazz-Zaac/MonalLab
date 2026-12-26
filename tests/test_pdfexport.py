"""Export an annotated PDF (#124): highlights and ink marks become PDF
annotations in a copy; the original PDF is never written."""
from __future__ import annotations

import hashlib
import io
import json
import re

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.generic import (
    ArrayObject,
    DecodedStreamObject,
    DictionaryObject,
    NameObject,
    RectangleObject,
)

from monallab import cli
from monallab.core import pdfexport
from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, save_sidecar

W, H = 612.0, 792.0


def _pdf(path, pages=2, link=False):
    w = PdfWriter()
    for _ in range(pages):
        w.add_blank_page(W, H)
    if link:  # an annotation the PDF already has must survive the export
        w.pages[0][NameObject("/Annots")] = ArrayObject([w._add_object(DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/Link"),
            NameObject("/Rect"): ArrayObject([])}))])
    w.write(str(path))
    return path


def _text(hid="h1", page=1, note="Key result", color="green", **kw):
    # A line of text 100 pt from the left, its top 100 pt below the page's top.
    rect = {"x": 100 / W, "y": 100 / H, "w": 200 / W, "h": 12 / H}
    return Highlight(id=hid, text="key result", page=page, note=note, color=color,
                     rects=[rect], **kw)


def _ink(hid="i1", note="look here"):
    return Highlight(id=hid, text="", page=2, kind="ink", note=note, listed=False, strokes=[
        {"tool": "pen", "color": "#c0392b", "width": 0.005,
         "points": [[0.1, 0.1, 0.3], [0.2, 0.15, 0.5], [0.3, 0.1, 0.9]]},
        {"tool": "highlighter", "color": "#ffd54a", "width": 0.02,
         "points": [[0.1, 0.3], [0.5, 0.3]]},
        {"tool": "box", "color": "#2e7d32", "width": 0.003, "points": [[0.1, 0.5], [0.4, 0.6]]},
        {"tool": "ellipse", "color": "#2e7d32", "width": 0.003, "points": [[0.5, 0.5], [0.8, 0.6]]},
        {"tool": "arrow", "color": "#1f5fbf", "width": 0.003, "points": [[0.2, 0.8], [0.6, 0.7]]},
        {"tool": "underline", "color": "#1f5fbf", "width": 0.003,
         "points": [[0.1, 0.9], [0.9, 0.9]]},
    ])


def _annots(data, page):
    pg = PdfReader(io.BytesIO(data)).pages[page - 1]
    return [a.get_object() for a in pg.get("/Annots") or []]


def _close(a, b, tol=0.05):
    return all(abs(x - y) <= tol for x, y in zip(a, b, strict=True))


def test_a_text_highlight_is_a_highlight_annotation_over_its_text(tmp_path):
    data, counts = pdfexport.annotated_pdf(_pdf(tmp_path / "p.pdf"), [_text()])
    assert counts == {"highlights": 1, "ink": 0, "notes": 0, "skipped": 0}
    a, icon = _annots(data, 1)
    assert a["/Subtype"] == "/Highlight"
    # Top-left, top-right, bottom-left, bottom-right, in PDF points (y up).
    assert _close([float(v) for v in a["/QuadPoints"]],
                  [100, 692, 300, 692, 100, 680, 300, 680])
    assert a["/Contents"] == "Key result"
    assert _close([float(v) for v in a["/C"]], [0x78 / 255, 0xdc / 255, 0x78 / 255], 0.01)
    assert float(a["/CA"]) == pytest.approx(0.38)
    assert a["/NM"] == "monallab-h1"
    ap = a["/AP"]["/N"].get_object()
    assert ap["/Subtype"] == "/Form" and b" f" in ap.get_data()
    assert ap["/Resources"]["/ExtGState"]["/GS0"]["/BM"] == "/Multiply"
    # Its note also as an icon, which most viewers show without a hover.
    assert icon["/Subtype"] == "/Text" and icon["/Contents"] == "Key result"
    assert icon["/AP"]["/N"].get_object()["/Subtype"] == "/Form"


def test_a_notes_icon_sits_in_the_nearer_margin_level_with_its_mark(tmp_path):
    left = _text(hid="l")  # x 100..300 of 612: the left half
    right = Highlight(id="r", text="t", page=1, note="Right side", color="pink",
                      rects=[{"x": 350 / W, "y": 100 / H, "w": 200 / W, "h": 12 / H}])
    bare = _text(hid="n", note="")  # no note: no icon
    data, _ = pdfexport.annotated_pdf(_pdf(tmp_path / "p.pdf"), [left, right, bare])
    icons = {a["/Contents"]: [float(v) for v in a["/Rect"]]
             for a in _annots(data, 1) if a["/Subtype"] == "/Text"}
    assert set(icons) == {"Key result", "Right side"}
    lx0, _, lx1, ltop = icons["Key result"]
    rx0, _, rx1, rtop = icons["Right side"]
    assert lx1 < 100 and rx0 > 550  # in the margins, beside the text
    assert ltop == pytest.approx(692, abs=0.5) and rtop == pytest.approx(692, abs=0.5)
    assert lx1 - lx0 == pytest.approx(pdfexport.ICON)


def test_notes_close_together_are_stacked_not_overlapped(tmp_path):
    hs = [_text(hid=f"h{i}", note=f"note {i}") for i in range(3)]  # all on one line
    data, _ = pdfexport.annotated_pdf(_pdf(tmp_path / "p.pdf"), hs)
    tops = sorted((float(a["/Rect"][3]), float(a["/Rect"][1]))
                  for a in _annots(data, 1) if a["/Subtype"] == "/Text")
    assert len(tops) == 3
    for (top_a, bottom_a), (top_b, _bottom_b) in zip(tops[1:], tops[:-1], strict=True):
        assert top_b <= bottom_a  # each below the one above


def test_ink_marks_are_ink_square_circle_and_line_annotations(tmp_path):
    data, counts = pdfexport.annotated_pdf(_pdf(tmp_path / "p.pdf"), [_ink()])
    assert counts == {"highlights": 0, "ink": 1, "notes": 0, "skipped": 0}
    annots = _annots(data, 2)
    assert [a["/Subtype"] for a in annots] == [
        "/Ink", "/Ink", "/Square", "/Circle", "/Line", "/Line"]
    # The note is the mark's, so it goes on its first annotation only.
    assert [a.get("/Contents") for a in annots] == ["look here"] + [None] * 5
    pen = annots[0]
    assert _close([float(v) for v in pen["/InkList"][0]],
                  [61.2, 712.8, 122.4, 673.2, 183.6, 712.8])
    assert float(pen["/BS"]["/W"]) == pytest.approx(0.005 * W, abs=0.01)
    # Pressure sets the width, as in the reader: lighter, then heavier.
    ops = pen["/AP"]["/N"].get_object().get_data()
    widths = [float(x) for x in re.findall(rb"([\d.]+) w ", ops)]
    assert widths == sorted(widths) and len(set(widths)) == 2
    assert float(annots[1]["/CA"]) == pytest.approx(0.38)  # the highlighter
    box = annots[2]
    assert _close([float(v) for v in box["/Rect"]],
                  [61.2 - 0.92, 316.8 - 0.92, 244.8 + 0.92, 396 + 0.92], 0.02)
    arrow, underline = annots[4], annots[5]
    assert [str(v) for v in arrow["/LE"]] == ["/None", "/OpenArrow"]
    assert [str(v) for v in underline["/LE"]] == ["/None", "/None"]
    assert _close([float(v) for v in arrow["/L"]], [122.4, 158.4, 367.2, 237.6])


def test_the_original_pdf_is_never_changed(tmp_path):
    src = _pdf(tmp_path / "p.pdf")
    before = hashlib.sha256(src.read_bytes()).hexdigest()
    data, _ = pdfexport.annotated_pdf(src, [_text(), _ink()])
    assert hashlib.sha256(src.read_bytes()).hexdigest() == before
    assert data != src.read_bytes()


def test_no_marks_gives_a_clean_copy_and_highlights_without_a_page_are_counted(tmp_path):
    src = _pdf(tmp_path / "p.pdf", link=True)
    no_page = _text(hid="x", page=None)
    past_the_end = _text(hid="y", page=9)
    data, counts = pdfexport.annotated_pdf(src, [no_page, past_the_end])
    assert counts == {"highlights": 0, "ink": 0, "notes": 0, "skipped": 2}
    out = PdfReader(io.BytesIO(data))
    assert len(out.pages) == 2
    assert [a.get_object()["/Subtype"] for a in out.pages[0]["/Annots"]] == ["/Link"]
    # ...and with a highlight, the existing link stays beside it.
    data, _ = pdfexport.annotated_pdf(src, [_text()])
    assert [a["/Subtype"] for a in _annots(data, 1)] == ["/Link", "/Highlight", "/Text"]


def test_a_highlight_with_no_place_on_its_page_is_a_margin_note(tmp_path):
    """Imported without a position (or its text not found): its words and its
    note still go in, as a sticky note down the page's left margin."""
    a = Highlight(id="a", text="Motivated by these results", page=1, note="Why hyperbolic?")
    b = Highlight(id="b", text="Graph neural networks", page=1)
    data, counts = pdfexport.annotated_pdf(_pdf(tmp_path / "p.pdf"), [a, b])
    assert counts == {"highlights": 0, "ink": 0, "notes": 2, "skipped": 0}
    first, second = _annots(data, 1)
    assert first["/Subtype"] == "/Text" and first["/Name"] == "/Comment"
    assert first["/Contents"] == "Why hyperbolic?\n\n\u201cMotivated by these results\u201d"
    assert second["/Contents"] == "\u201cGraph neural networks\u201d"
    # In the left margin, the second below the first.
    assert float(first["/Rect"][0]) < 20 and float(second["/Rect"][3]) < float(first["/Rect"][3])


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_a_rotated_or_cropped_page_maps_the_readers_view_back_to_the_page(tmp_path, rotation):
    """pypdf can move a page's rotation into its content; a point on the page as
    shown must land on the same spot either way."""
    def page(transfer):
        w = PdfWriter(clone_from=PdfReader(str(_pdf(tmp_path / "p.pdf", pages=1))))
        pg = w.pages[0]
        pg.cropbox = RectangleObject([20, 30, 600, 770])
        content = DecodedStreamObject()
        content.set_data(b"0 0 m 10 10 l S")  # pypdf wraps a page's content to turn it
        pg.replace_contents(content)
        pg.rotate(rotation)
        if transfer:
            pg.transfer_rotation_to_content()
        return pg

    rotated, flat = page(False), page(True)
    m = re.search(rb"([-\d. ]+) cm", flat.get_contents().get_data()).group(1).split()
    a, b, c, d, e, f = (float(x) for x in m)
    fr, fr_flat = pdfexport.PageFrame(rotated), pdfexport.PageFrame(flat)
    assert fr_flat.rotation == 0 and fr.view_width == pytest.approx(fr_flat.view_width)
    for fx, fy in [(0, 0), (1, 0), (0, 1), (0.3, 0.7)]:
        x, y = fr.point(fx, fy)
        assert _close([a * x + c * y + e, b * x + d * y + f], fr_flat.point(fx, fy), 0.01)
        assert _close(fr.fraction(x, y), [fx, fy], 1e-9)  # and back


def test_a_damaged_pdf_is_an_export_error(tmp_path):
    bad = tmp_path / "bad.pdf"
    bad.write_bytes(b"not a pdf")
    with pytest.raises(pdfexport.ExportError):
        pdfexport.annotated_pdf(bad, [])


@pytest.fixture
def proj(tmp_path, monkeypatch):
    p = Project(tmp_path)
    p.init()
    monkeypatch.chdir(tmp_path)
    _pdf(p.open_access / "paper1.pdf")
    save_sidecar(Paper(paper_id="paper1", title="A paper", highlights=[_text(), _ink()]),
                 p.open_access / "paper1.json")
    save_sidecar(Paper(paper_id="nopdf", title="No PDF"), p.open_access / "nopdf.json")
    return p


def test_the_api_downloads_the_annotated_copy(proj):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    client = TestClient(create_app(proj))
    r = client.get("/api/papers/paper1/annotated.pdf")
    assert r.status_code == 200 and r.headers["content-type"] == "application/pdf"
    assert r.headers["content-disposition"] == 'attachment; filename="paper1.annotated.pdf"'
    assert json.loads(r.headers["x-monal-export"]) == {
        "highlights": 1, "ink": 1, "notes": 0, "skipped": 0}
    assert len(_annots(r.content, 1)) == 2 and len(_annots(r.content, 2)) == 6
    assert client.get("/api/papers/nopdf/annotated.pdf").status_code == 404
    assert client.get("/api/papers/nobody/annotated.pdf").status_code == 404


def test_the_cli_writes_the_copy_next_to_the_pdf(proj, capsys):
    cli.main(["export", "pdf", "paper1"])
    out = proj.open_access / "paper1.annotated.pdf"
    assert out.exists()
    assert "with 1 highlight and 1 ink mark" in capsys.readouterr().out
    with pytest.raises(SystemExit, match="won't overwrite"):
        cli.main(["export", "pdf", "paper1", "-o", str(proj.open_access / "paper1.pdf")])
    with pytest.raises(SystemExit, match="no PDF"):
        cli.main(["export", "pdf", "nopdf"])


def test_an_ink_marks_note_icon_has_its_strokes_colour(tmp_path):
    """An ink mark has no colour of its own (the default, yellow): its note icon
    takes its first stroke's colour, so a green box gets a green icon."""
    box = Highlight(id="b", text="", page=1, kind="ink", note="see this", listed=False,
                    rects=[{"x": 0.6, "y": 0.4, "w": 0.2, "h": 0.05}],
                    strokes=[{"tool": "box", "color": "#2e7d32", "width": 0.003,
                              "points": [[0.6, 0.4], [0.8, 0.45]]}])
    data, _ = pdfexport.annotated_pdf(_pdf(tmp_path / "p.pdf"), [box])
    [icon] = [a for a in _annots(data, 1) if a["/Subtype"] == "/Text"]
    assert _close([float(v) for v in icon["/C"]], [0x2e / 255, 0x7d / 255, 0x32 / 255], 0.01)
    # A text highlight's icon keeps the highlight's own colour.
    data, _ = pdfexport.annotated_pdf(_pdf(tmp_path / "q.pdf"), [_text(color="pink")])
    [icon] = [a for a in _annots(data, 1) if a["/Subtype"] == "/Text"]
    assert _close([float(v) for v in icon["/C"]], [0xff / 255, 0x8c / 255, 0xbe / 255], 0.01)
