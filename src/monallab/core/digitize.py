"""Digitized figure data (#101): points read off a plot by hand, kept in the
paper's sidecar so they reopen on the same figure.

One entry per figure::

    {"figure": "3|Figure 2", "page": 3, "label": "Figure 2",
     "region": {"x": .1, "y": .2, "w": .6, "h": .3},
     "axes": {"x": [{"x": .08, "y": .95, "v": 0}, {"x": .92, "y": .95, "v": 100}],
              "y": [{"x": .05, "y": .9, "v": 0}, {"x": .05, "y": .1, "v": 1}],
              "xlog": false, "ylog": false},
     "series": [{"name": "Ours", "color": "#d55e00", "points": [[.3, .4], ...]}],
     "updated_at": "2026-12-26T20:00:00+00:00"}

Every position (calibration marks and points) is a fraction (0..1) of the
figure's crop, from its top-left: independent of the size it is drawn at.
Data values are worked out from the calibration when read (in the browser),
never stored, so fixing a calibration value fixes every point. They are
estimates read off a picture, not the authors' data, and are labelled so
wherever they appear.
"""
from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any

MAX_FIGURES = 500
MAX_SERIES = 20
MAX_POINTS = 2000  # per series
_KEY = re.compile(r"^\d{1,5}\|.{1,80}$")
_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


class DigitizeError(ValueError):
    """Input that can't be stored, with a message fit for an API reply."""


def _unit(v: Any, what: str) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise DigitizeError(f"{what} must be a number")
    if not -0.05 <= v <= 1.05:  # a mark can sit just outside the crop's edge
        raise DigitizeError(f"{what} must be a fraction of the figure (0 to 1)")
    return round(float(v), 5)


def _value(v: Any, what: str) -> float | None:
    if v is None or v == "":
        return None  # not typed yet
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise DigitizeError(f"{what} must be a number")
    return float(v)


def _mark(raw: Any, what: str) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise DigitizeError(f"{what} must be an object")
    return {"x": _unit(raw.get("x"), f"{what} x"), "y": _unit(raw.get("y"), f"{what} y"),
            "v": _value(raw.get("v"), f"{what} value")}


def clean(raw: Any) -> dict[str, Any]:
    """A validated entry, or :class:`DigitizeError` saying what's wrong."""
    if not isinstance(raw, dict):
        raise DigitizeError("expected an object")
    key = str(raw.get("figure") or "").strip()
    if not _KEY.match(key):
        raise DigitizeError('figure must be "page|label", e.g. "3|Figure 2"')
    page = raw.get("page")
    if isinstance(page, bool) or not isinstance(page, int) or page < 1:
        raise DigitizeError("page must be a page number")
    region = raw.get("region")
    if not isinstance(region, dict):
        raise DigitizeError("region must be the figure's box on the page")
    reg = {k: _unit(region.get(k), f"region {k}") for k in ("x", "y", "w", "h")}
    if reg["w"] <= 0 or reg["h"] <= 0:
        raise DigitizeError("region must have a width and a height")

    axes_in = raw.get("axes") or {}
    if not isinstance(axes_in, dict):
        raise DigitizeError("axes must be an object")
    axes: dict[str, Any] = {"xlog": bool(axes_in.get("xlog")), "ylog": bool(axes_in.get("ylog"))}
    for ax in ("x", "y"):
        marks = axes_in.get(ax) or []
        if not isinstance(marks, list) or len(marks) > 2:
            raise DigitizeError(f"axes {ax}: at most two calibration points")
        axes[ax] = [_mark(m, f"{ax}{i + 1}") for i, m in enumerate(marks)]
        for m in axes[ax]:
            if m and m["v"] is not None and axes[f"{ax}log"] and m["v"] <= 0:
                raise DigitizeError(f"a log {ax} axis needs values above zero")

    series_in = raw.get("series") or []
    if not isinstance(series_in, list) or len(series_in) > MAX_SERIES:
        raise DigitizeError(f"at most {MAX_SERIES} series")
    series = []
    for i, s in enumerate(series_in, 1):
        if not isinstance(s, dict):
            raise DigitizeError(f"series {i} must be an object")
        name = " ".join(str(s.get("name") or "").split())[:80] or f"Series {i}"
        color = str(s.get("color") or "#d55e00")
        if not _COLOR.match(color):
            raise DigitizeError(f"series {i}: color must look like #rrggbb")
        pts = s.get("points") or []
        if not isinstance(pts, list) or len(pts) > MAX_POINTS:
            raise DigitizeError(f"series {i}: at most {MAX_POINTS} points")
        points = []
        for j, p in enumerate(pts, 1):
            if not isinstance(p, (list, tuple)) or len(p) != 2:
                raise DigitizeError(f"series {i}, point {j}: must be [x, y]")
            what = f"series {i}, point {j}"
            points.append([_unit(p[0], what), _unit(p[1], what)])
        series.append({"name": name, "color": color.lower(), "points": points})
    return {"figure": key, "page": page, "label": key.split("|", 1)[1], "region": reg,
            "axes": axes, "series": series,
            "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}


def upsert(entries: list[dict[str, Any]], entry: dict[str, Any]) -> list[dict[str, Any]]:
    """``entries`` with ``entry`` in place of the one for the same figure."""
    out = [e for e in entries if e.get("figure") != entry["figure"]]
    if len(out) >= MAX_FIGURES:
        raise DigitizeError(f"at most {MAX_FIGURES} digitized figures per paper")
    out.append(entry)
    return sorted(out, key=lambda e: (e.get("page") or 0, e.get("figure") or ""))
