"""Ink marks (#120): freehand strokes stored as a highlight of kind "ink".

A circled figure, an underlined term or an arrow between two results is kept
in the sidecar as vector strokes, following the same rules as ``Highlight.rects``:

* **Independent of zoom:** every coordinate is a fraction (0..1) of the page's
  width or height, measured from its top-left corner.
* **Readable in Git:** points are simplified (Ramer-Douglas-Peucker) and rounded
  to 4 decimals on save, so one mark is tens of numbers, not thousands.
* **Additive:** a text highlight never gains these fields (see ``Highlight``),
  so sidecars written before ink existed load and save byte-identically.

One stroke::

    {"tool": "pen", "color": "#c0392b", "width": 0.0025,
     "points": [[0.412, 0.233, 0.5], [0.414, 0.236, 0.62]]}

``points`` are ``[x, y]`` or ``[x, y, pressure]``, pressure in 0..1. ``width``
is a fraction of the page width. A mark's ``rects`` is one bounding box around
all of its strokes, so the code that scrolls to and hit-tests a highlight works
unchanged.
"""
from __future__ import annotations

import math
import re
from typing import Any

# The tools a mark can be drawn with. The eraser removes marks, so it is never
# stored; shapes (box, ellipse, arrow, underline) keep the points that define
# them (two corners, or a start and an end).
TOOLS = ("pen", "highlighter", "underline", "box", "ellipse", "arrow")
MAX_POINTS = 5000  # per mark, across its strokes, before simplification
MAX_STROKES = 200
MAX_WIDTH = 0.05  # 5% of the page width is already a very broad brush
# Simplification tolerance, as a fraction of the page width: 0.1% is about
# a pixel on a page shown 1200 px wide, and the reader draws gentle bends as
# curves (#152), so a curve keeps its shape (at 0.15% it came back as visible
# straight facets, and curves were drawn as such); a mark is still tens of
# points, not the thousands a stroke is drawn with.
EPSILON = 0.001
PRESSURE_EPSILON = 0.05  # and for pressure, which sets a pen's width (#122)
DECIMALS = 4
_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


class InkError(ValueError):
    """Ink input that can't be stored, with a message fit for an API reply."""


def _num(v: Any, what: str) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise InkError(f"{what} must be a number")
    return float(v)


def _unit(v: Any, what: str) -> float:
    x = _num(v, what)
    if not 0.0 <= x <= 1.0:
        raise InkError(f"{what} must be within 0..1 (got {x})")
    return x


def simplify(points: list[list[float]], epsilon: float = EPSILON) -> list[list[float]]:
    """Ramer-Douglas-Peucker on the x, y of each point, and on pressure.

    A point also stays where its pressure is more than ``PRESSURE_EPSILON``
    off the line between its neighbours, so a straight stroke that presses
    harder in the middle keeps its swell. Iterative, so a long stroke can't
    hit Python's recursion limit. The first and last points always stay.
    """
    n = len(points)
    if n < 3:
        return [list(p) for p in points]
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = points[a][0], points[a][1]
        bx, by = points[b][0], points[b][1]
        dx, dy = bx - ax, by - ay
        length = math.hypot(dx, dy)
        far, far_d = -1, -1.0
        for i in range(a + 1, b):
            px, py = points[i][0], points[i][1]
            if length < 1e-12:
                d = math.hypot(px - ax, py - ay)
            else:
                d = abs(dy * px - dx * py + bx * ay - by * ax) / length
            if len(points[i]) > 2 and len(points[a]) > 2 and len(points[b]) > 2:
                # Pressure, interpolated along a -> b, on the same scale as d.
                t = 0.5
                if length >= 1e-12:
                    t = min(1.0, max(0.0, ((px - ax) * dx + (py - ay) * dy) / (length * length)))
                want = points[a][2] + t * (points[b][2] - points[a][2])
                d = max(d, abs(points[i][2] - want) * epsilon / PRESSURE_EPSILON)
            if d > far_d:
                far, far_d = i, d
        if far_d > epsilon:
            keep[far] = True
            stack.append((a, far))
            stack.append((far, b))
    return [list(p) for p, k in zip(points, keep) if k]


def _round(points: list[list[float]]) -> list[list[float]]:
    out: list[list[float]] = []
    for p in points:
        q = [round(v, DECIMALS) for v in p]
        if not out or q != out[-1]:  # rounding can make neighbours equal
            out.append(q)
    return out


def clean_strokes(raw: Any) -> list[dict[str, Any]]:
    """Validate strokes from a client, then simplify and round them.

    Raises :class:`InkError` for anything that isn't a well-formed mark:
    an unknown tool, a bad colour or width, coordinates outside 0..1, or more
    than :data:`MAX_POINTS` points in the mark.
    """
    if not isinstance(raw, list) or not raw:
        raise InkError("an ink mark needs at least one stroke")
    if len(raw) > MAX_STROKES:
        raise InkError(f"at most {MAX_STROKES} strokes per mark")
    total = sum(len(s.get("points", [])) if isinstance(s, dict) else 0 for s in raw)
    if total > MAX_POINTS:
        raise InkError(f"at most {MAX_POINTS} points per mark (got {total})")

    strokes: list[dict[str, Any]] = []
    for i, s in enumerate(raw, 1):
        if not isinstance(s, dict):
            raise InkError(f"stroke {i} must be an object")
        tool = s.get("tool")
        if tool not in TOOLS:
            raise InkError(f"stroke {i}: tool must be one of {', '.join(TOOLS)}")
        color = s.get("color", "")
        if not isinstance(color, str) or not _COLOR.match(color):
            raise InkError(f"stroke {i}: color must look like #rrggbb")
        width = _num(s.get("width"), f"stroke {i}: width")
        if not 0.0 < width <= MAX_WIDTH:
            raise InkError(f"stroke {i}: width must be within (0, {MAX_WIDTH}]")
        pts_in = s.get("points")
        if not isinstance(pts_in, list) or not pts_in:
            raise InkError(f"stroke {i}: needs at least one point")
        points: list[list[float]] = []
        for j, p in enumerate(pts_in, 1):
            if not isinstance(p, (list, tuple)) or len(p) not in (2, 3):
                raise InkError(f"stroke {i}, point {j}: must be [x, y] or [x, y, pressure]")
            points.append([_unit(v, f"stroke {i}, point {j}") for v in p])
        if len({len(p) for p in points}) > 1:
            raise InkError(f"stroke {i}: give pressure for every point or for none")
        strokes.append({
            "tool": tool,
            "color": color.lower(),
            "width": round(width, DECIMALS + 1),
            "points": _round(simplify(points)),
        })
    return strokes


def bounding_rect(strokes: list[dict[str, Any]]) -> dict[str, float]:
    """One box around every stroke, widened by half the widest line.

    It is what scrolling to the mark and the page's hit-testing use, so a thin
    vertical line still gets a box with some width.
    """
    xs = [p[0] for s in strokes for p in s["points"]]
    ys = [p[1] for s in strokes for p in s["points"]]
    pad = max(s["width"] for s in strokes) / 2
    x0, y0 = max(0.0, min(xs) - pad), max(0.0, min(ys) - pad)
    x1, y1 = min(1.0, max(xs) + pad), min(1.0, max(ys) + pad)
    return {k: round(v, DECIMALS) for k, v in
            (("x", x0), ("y", y0), ("w", x1 - x0), ("h", y1 - y0))}
