"""Tests for the highlight-geometry helpers.

Pure functions — importing monallab.ingest.pdf does not require pypdf (it's
imported lazily inside the backend functions).
"""
from monallab.ingest.pdf import _point_in_rects, _quad_rects


def test_quad_rects_single_span():
    # one quad (4 corner points): a span from x 10..60, y 100..112
    qp = [10, 112, 60, 112, 10, 100, 60, 100]
    assert _quad_rects(qp) == [(10.0, 100.0, 60.0, 112.0)]


def test_quad_rects_multiline_keeps_spans_separate():
    qp = [
        10, 112, 60, 112, 10, 100, 60, 100,   # line 1
        10, 88, 80, 88, 10, 76, 80, 76,       # line 2 (wider)
    ]
    rects = _quad_rects(qp)
    assert len(rects) == 2
    assert rects[0] == (10.0, 100.0, 60.0, 112.0)
    assert rects[1] == (10.0, 76.0, 80.0, 88.0)


def test_quad_rects_ignores_trailing_partial_quad():
    assert _quad_rects([1, 2, 3, 4, 5]) == []


def test_point_in_rects_inside_edge_and_tolerance():
    rects = [(10.0, 100.0, 60.0, 112.0)]
    assert _point_in_rects(30, 106, rects)      # inside
    assert _point_in_rects(10, 100, rects)      # on corner
    assert _point_in_rects(9.5, 100, rects)     # within default tolerance
    assert not _point_in_rects(200, 200, rects)  # far outside


def test_point_in_any_of_multiple_rects():
    rects = [(10, 100, 60, 112), (10, 76, 80, 88)]
    assert _point_in_rects(40, 80, rects)       # in second span
    assert not _point_in_rects(40, 94, rects)   # between the two lines
