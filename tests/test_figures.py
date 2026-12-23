"""Figure and table caption extraction (#63).

The caption parsing and the region heuristic are pure, so both are tested on
plain positioned-line data rather than through a PDF.
"""
from __future__ import annotations

import pytest

from monallab.core.project import Project
from monallab.ingest import figures
from monallab.schemas import Paper, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402


def L(top, bottom, text, left=0.1):
    """One positioned line. `left` only matters to the multi-line caption tests."""
    return (top, bottom, left, text)


def test_caption_shapes_are_recognised():
    lines = [
        L(0.50, 0.52, "Figure 1: Overview of the model architecture"),
        L(0.60, 0.62, "Fig. 2. A second shape of caption"),
        L(0.70, 0.72, "Table 3 : Summary statistics of the datasets"),
        L(0.80, 0.82, "ordinary body text that is not a caption at all"),
    ]
    got = figures.figures_from_lines(4, lines)

    assert [(f["kind"], f["label"]) for f in got] == [
        # "Fig. 2." is normalised to "Figure 2", so the gallery doesn't show
        # two spellings of the same thing.
        ("figure", "Figure 1"), ("figure", "Figure 2"), ("table", "Table 3"),
    ]
    assert got[0]["caption"] == "Overview of the model architecture"
    assert got[2]["caption"] == "Summary statistics of the datasets"
    assert all(f["page"] == 4 for f in got)


def test_a_figure_region_is_the_text_free_band_above_the_caption():
    lines = [
        L(0.05, 0.07, "body text at the top of the page here"),
        # 0.07 -> 0.45 is empty: that is where the artwork sits.
        L(0.45, 0.47, "Figure 1: The thing above me"),
    ]
    (fig,) = figures.figures_from_lines(1, lines)

    assert fig["region"] == {"x": 0.0, "w": 1.0, "y": 0.07,
                             "h": pytest.approx(0.38, abs=1e-6)}


def test_a_table_region_is_the_band_below_its_caption():
    """Table captions sit above the table, unlike figure captions."""
    lines = [
        L(0.20, 0.22, "Table 1: Results"),
        L(0.60, 0.62, "body text resuming after the table"),
    ]
    (tbl,) = figures.figures_from_lines(1, lines)

    assert tbl["region"]["y"] == pytest.approx(0.22)
    assert tbl["region"]["h"] == pytest.approx(0.38)


def test_no_region_is_reported_rather_than_a_guessed_one():
    """Scientific figures contain text (axis labels), so there is often no gap.

    Measured on the real library only 12 of 46 captions have a findable band.
    Returning None is the honest answer; outlining the wrong part of a page
    would be worse than outlining nothing.
    """
    packed = [
        L(0.40, 0.42, "text immediately above the caption"),
        L(0.43, 0.45, "Figure 1: No room above me"),
    ]
    assert figures.figures_from_lines(1, packed)[0]["region"] is None

    # A band covering nearly the whole page is not a figure either.
    huge = [L(0.95, 0.97, "Figure 2: Everything above me is empty")]
    assert figures.figures_from_lines(1, huge)[0]["region"] is None


def test_captions_are_normalised():
    """PDF text brings ligatures and ragged spacing; the caption should not."""
    lines = [L(0.5, 0.52, "Figure 1:  The   e\ufb00ect of   ne-tuning   ")]
    (fig,) = figures.figures_from_lines(1, lines)

    assert fig["caption"] == "The effect of ne-tuning", (
        "the ffi/ff ligature folds and runs of spaces collapse"
    )


def test_a_caption_continues_onto_its_following_lines():
    """The first line alone is usually cut mid-word, which is what users see."""
    lines = [
        L(0.50, 0.52, "Figure 1: Overview sketch of the proposed GNN benchmark-"),
        L(0.52, 0.54, "ing framework with different modular components. This"),
        L(0.55, 0.57, "benchmark is built upon DGL."),
    ]
    (fig,) = figures.figures_from_lines(2, lines)

    assert fig["caption"] == (
        "Overview sketch of the proposed GNN benchmarking framework with "
        "different modular components. This benchmark is built upon DGL."
    ), "the hyphen at the line break is healed, not kept"


def test_the_facing_column_is_not_pulled_into_a_caption():
    """Sorting a two-column page top-to-bottom interleaves the columns.

    The caption's continuation is found by left edge, so the other column's
    body text sitting between two lines of one caption is skipped rather than
    spliced into it.
    """
    lines = [
        L(0.50, 0.52, "Figure 1: Overview of the model", left=0.52),
        L(0.52, 0.54, "infrastructure has been widely", left=0.15),   # other column
        L(0.53, 0.55, "architecture and its parts.", left=0.52),
    ]
    (fig,) = figures.figures_from_lines(2, lines)

    assert fig["caption"] == "Overview of the model architecture and its parts."


def test_a_caption_stops_at_the_heading_below_it():
    """Same column, but a paragraph away — so it belongs to the page, not the figure."""
    lines = [
        L(0.50, 0.52, "Figure 3: A standard experimental pipeline."),
        L(0.60, 0.62, "B.1 Message-Passing GCNs"),
    ]
    (fig,) = figures.figures_from_lines(7, lines)

    assert fig["caption"] == "A standard experimental pipeline."


def test_one_caption_does_not_swallow_the_next():
    lines = [
        L(0.50, 0.52, "Figure 1: The first one"),
        L(0.52, 0.54, "Figure 2: The second one"),
    ]
    got = figures.figures_from_lines(2, lines)

    assert [f["caption"] for f in got] == ["The first one", "The second one"]


def test_a_label_followed_by_only_a_space_is_a_caption():
    # Springer / BMC / Nature: "Fig. 2 Summary…" with the label in bold, and
    # pypdf sometimes joins the two fonts' runs without the space.
    lines = [
        L(0.50, 0.52, "Fig. 2 Summary and examples of performance metrics."),
        L(0.60, 0.62, "Table 1Overview of the benchmark datasets"),
        L(0.70, 0.72, "Figure S3 (a) Supplementary results"),
    ]
    got = figures.figures_from_lines(6, lines)
    assert [(f["label"], f["caption"][:20]) for f in got] == [
        ("Figure 2", "Summary and examples"),
        ("Table 1", "Overview of the benc"),
        ("Figure S3", "(a) Supplementary re"),
    ]


def test_body_text_starting_with_a_label_is_not_a_caption():
    lines = [
        L(0.50, 0.52, "Figure 2 shows that the method holds up"),
        L(0.60, 0.62, "Table 3 lists the datasets"),
        L(0.70, 0.72, "Fig. 3A shows the same"),
    ]
    assert figures.figures_from_lines(1, lines) == []


def test_pages_without_captions_yield_nothing():
    assert figures.figures_from_lines(1, [L(0.1, 0.2, "just prose")]) == []
    assert figures.figures_from_lines(1, []) == []


# --- the pypdf glue, on a real (hand-built) PDF -------------------------------


def _pdf_bytes(lines, width=612, height=792):
    """A one-page PDF with text at known positions, built without a dependency.

    `lines` are (x, y, size, text) in PDF points, y measured from the bottom.
    The pure tests above cover the parsing; this is what checks that positions
    come off a real page correctly, which is what `left` and the bands rely on.
    """
    content = ["BT"]
    for x, y, size, text in lines:
        content.append(f"/F1 {size} Tf 1 0 0 1 {x} {y} Tm ({text}) Tj")
    content.append("ET")
    stream = "\n".join(content).encode("latin-1")

    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] "
         f"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>").encode(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode() + b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += (f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n").encode()
    return bytes(out)


def test_page_lines_reports_fractions_of_the_page(tmp_path):
    pytest.importorskip("pypdf")
    from pypdf import PdfReader

    pdf = tmp_path / "one.pdf"
    # x=306 is exactly half of a 612pt page; y=400 from the bottom of 792.
    pdf.write_bytes(_pdf_bytes([(306, 400, 10, "Figure 1: Centre column")]))
    (top, bottom, left, text) = figures._page_lines(PdfReader(str(pdf)).pages[0])[0]

    assert left == pytest.approx(0.5)
    assert bottom == pytest.approx((792 - 400) / 792, abs=1e-4)
    assert top == pytest.approx((792 - 400 - 10) / 792, abs=1e-4)
    assert "Figure 1" in text


def test_a_real_page_yields_a_whole_caption(tmp_path):
    """End to end: the caption wraps, and the facing column interleaves it."""
    pytest.importorskip("pypdf")

    pdf = tmp_path / "two-column.pdf"
    pdf.write_bytes(_pdf_bytes([
        (306, 400, 10, "Figure 1: Overview of the model benchmark-"),
        (73, 396, 10, "other column body text here"),     # between the two lines
        (306, 388, 10, "ing framework for everything."),
    ]))
    (fig,) = figures.build(pdf)["figures"]

    assert fig["caption"] == "Overview of the model benchmarking framework for everything."
    assert fig["page"] == 1


def _project(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    save_sidecar(Paper(paper_id="demo2020", title="Demo"), proj.open_access / "demo2020.json")
    return proj


def test_figures_endpoint_is_empty_without_a_pdf(tmp_path):
    client = TestClient(create_app(_project(tmp_path)))

    r = client.get("/api/papers/demo2020/figures")
    assert r.status_code == 200 and r.json() == {"figures": []}
    assert client.get("/api/papers/nope/figures").status_code == 404


def test_a_cache_from_an_older_extraction_is_rebuilt(tmp_path):
    """Captions changed shape between builds; a stale cache must not be served."""
    from monallab.ingest.citations import _cache_path, _read_cache, _write_cache

    proj = _project(tmp_path)
    pdf = proj.open_access / "demo2020.pdf"
    pdf.write_bytes(b"not a pdf")  # extraction yields nothing, which is enough here
    path = _cache_path(proj, "figs", "demo2020")
    _write_cache(path, {
        "stamp": pdf.stat().st_mtime_ns,
        "figures": [{"label": "Figure 1", "caption": "a stale first line only-"}],
    })

    got = figures.figures(proj, "demo2020", pdf)

    assert got["figures"] == [], "the unversioned entry should have been ignored"
    assert _read_cache(path)["v"] == figures.CACHE_VERSION


def test_unreadable_pdf_degrades_quietly(tmp_path):
    proj = _project(tmp_path)
    (proj.open_access / "demo2020.pdf").write_bytes(b"not a pdf")
    r = TestClient(create_app(proj)).get("/api/papers/demo2020/figures")

    assert r.status_code == 200 and r.json()["figures"] == []
