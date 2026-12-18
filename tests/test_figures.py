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


def L(top, bottom, text):
    return (top, bottom, text)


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


def test_pages_without_captions_yield_nothing():
    assert figures.figures_from_lines(1, [L(0.1, 0.2, "just prose")]) == []
    assert figures.figures_from_lines(1, []) == []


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


def test_unreadable_pdf_degrades_quietly(tmp_path):
    proj = _project(tmp_path)
    (proj.open_access / "demo2020.pdf").write_bytes(b"not a pdf")
    r = TestClient(create_app(proj)).get("/api/papers/demo2020/figures")

    assert r.status_code == 200 and r.json()["figures"] == []
