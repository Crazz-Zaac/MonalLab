"""Export an annotated PDF (#124): a copy of a paper's PDF with its highlights
and ink marks written in as real PDF annotations.

Highlights and ink live in the sidecar, so the original PDF is only read, never
written. The copy carries:

* **text highlights** as ``/Highlight`` annotations (quad points over the
  selected text), with the note as the annotation's comment, so Acrobat,
  Preview, Firefox or Zotero can show, edit or hide them;
* **notes** also as a ``/Text`` note icon in the nearer margin, level with
  the highlight or mark: most viewers show a highlight's comment only on hover;
* **highlights with no place on the page** (imported without one, say) as
  such a note icon in the left margin, with their words and their note;
* **ink marks** as ``/Ink`` (pen and highlighter strokes), ``/Square``,
  ``/Circle`` and ``/Line`` (box, ellipse, arrow, underline) annotations, in
  their colour and width.

Every annotation carries its own appearance stream, drawn the way the reader
draws it (a pen stroke's pressure included), so it looks the same in every
viewer instead of each one guessing from the bare annotation.

Coordinates: the sidecar keeps every point as a fraction of the page *as the
reader shows it* (PDF.js's viewport: the crop box, turned by the page's
``/Rotate``), from its top-left corner. ``PageFrame`` turns those back into PDF
user space.
"""
from __future__ import annotations

import io
import math
import re
from datetime import datetime
from pathlib import Path
from typing import Any

from pypdf import PdfReader, PdfWriter
from pypdf.generic import (
    ArrayObject,
    BooleanObject,
    DecodedStreamObject,
    DictionaryObject,
    FloatObject,
    NameObject,
    NumberObject,
    TextStringObject,
)

# The reader's five highlight colours (HL_SOLID in frontend/app.js), and how
# strongly it lays a text highlight and a highlighter stroke over the page.
HL_SOLID = {"yellow": "#ffd54a", "green": "#78dc78", "blue": "#78b4ff",
            "pink": "#ff8cbe", "orange": "#ffaa5a"}
TEXT_OPACITY = 0.38
TEXT_OPACITY_ORANGE = 0.40
HIGHLIGHTER_OPACITY = 0.38
_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")


class ExportError(ValueError):
    """The PDF can't be read or written, with a message fit for an API reply."""


def _rgb(color: str | None) -> tuple[float, float, float]:
    hex_ = HL_SOLID.get(color or "", color or "")
    if not _HEX.match(hex_):
        hex_ = HL_SOLID["yellow"]
    return tuple(int(hex_[i:i + 2], 16) / 255 for i in (1, 3, 5))  # type: ignore[return-value]


def _f(x: float) -> str:
    s = f"{x:.2f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def _pdf_date(iso: str | None) -> str:
    try:
        d = datetime.fromisoformat((iso or "").replace("Z", "+00:00"))
    except ValueError:
        return ""
    return d.strftime("D:%Y%m%d%H%M%S") + ("Z" if d.utcoffset() is not None else "")


class PageFrame:
    """A page as the reader shows it: fractions of that view -> PDF points."""

    def __init__(self, page: Any) -> None:
        media = [float(v) for v in page.mediabox]
        crop = [float(v) for v in page.cropbox]
        # PDF.js shows the crop box clipped to the media box.
        x0, y0 = max(min(crop[0], crop[2]), min(media[0], media[2])), \
            max(min(crop[1], crop[3]), min(media[1], media[3]))
        x1, y1 = min(max(crop[0], crop[2]), max(media[0], media[2])), \
            min(max(crop[1], crop[3]), max(media[1], media[3]))
        if x1 <= x0 or y1 <= y0:  # a broken crop box: PDF.js falls back to the media box
            x0, y0, x1, y1 = (min(media[0], media[2]), min(media[1], media[3]),
                              max(media[0], media[2]), max(media[1], media[3]))
        self.x0, self.y0, self.x1, self.y1 = x0, y0, x1, y1
        self.rotation = int(page.rotation or 0) % 360
        w, h = x1 - x0, y1 - y0
        # The width of the page as shown: a stroke's width is a fraction of it.
        self.view_width = h if self.rotation in (90, 270) else w
        self.view_height = w if self.rotation in (90, 270) else h

    def fraction(self, x: float, y: float) -> tuple[float, float]:
        """A point in PDF user space as fractions of the page as shown: the
        inverse of :meth:`point` (Zotero keeps annotations in PDF points)."""
        w, h = self.x1 - self.x0, self.y1 - self.y0
        if self.rotation == 90:
            return (y - self.y0) / h, (x - self.x0) / w
        if self.rotation == 180:
            return (self.x1 - x) / w, (y - self.y0) / h
        if self.rotation == 270:
            return (self.y1 - y) / h, (self.x1 - x) / w
        return (x - self.x0) / w, (self.y1 - y) / h

    def point(self, fx: float, fy: float) -> tuple[float, float]:
        w, h = self.x1 - self.x0, self.y1 - self.y0
        if self.rotation == 90:
            return self.x0 + fy * w, self.y0 + fx * h
        if self.rotation == 180:
            return self.x1 - fx * w, self.y0 + fy * h
        if self.rotation == 270:
            return self.x1 - fy * w, self.y1 - fx * h
        return self.x0 + fx * w, self.y1 - fy * h


# --- building annotations ---------------------------------------------------------

def _bbox(points: list[tuple[float, float]], pad: float) -> list[float]:
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return [min(xs) - pad, min(ys) - pad, max(xs) + pad, max(ys) + pad]


def _arr(nums: list[float]) -> ArrayObject:
    return ArrayObject(FloatObject(round(n, 2)) for n in nums)


def _gs(opacity: float | None, multiply: bool) -> DictionaryObject | None:
    if opacity is None and not multiply:
        return None
    gs = DictionaryObject({NameObject("/Type"): NameObject("/ExtGState")})
    if opacity is not None:
        gs[NameObject("/CA")] = FloatObject(round(opacity, 3))
        gs[NameObject("/ca")] = FloatObject(round(opacity, 3))
    if multiply:
        gs[NameObject("/BM")] = NameObject("/Multiply")
    return gs


def _appearance(writer: PdfWriter, rect: list[float], ops: str,
                gs: DictionaryObject | None) -> DictionaryObject:
    """A normal appearance (/AP /N): a form drawn in page coordinates."""
    form = DecodedStreamObject()
    form.set_data(((("/GS0 gs\n") if gs is not None else "") + ops).encode("ascii"))
    form.update({
        NameObject("/Type"): NameObject("/XObject"),
        NameObject("/Subtype"): NameObject("/Form"),
        NameObject("/BBox"): _arr(rect),
    })
    if gs is not None:
        form[NameObject("/Resources")] = DictionaryObject({
            NameObject("/ExtGState"): DictionaryObject({NameObject("/GS0"): gs})})
    return DictionaryObject({NameObject("/N"): writer._add_object(form)})


def _base(subtype: str, rect: list[float], rgb: tuple[float, float, float],
          h: Any, note: str) -> DictionaryObject:
    a = DictionaryObject({
        NameObject("/Type"): NameObject("/Annot"),
        NameObject("/Subtype"): NameObject(subtype),
        NameObject("/Rect"): _arr(rect),
        NameObject("/C"): _arr(list(rgb)),
        NameObject("/F"): NumberObject(4),  # print
        NameObject("/NM"): TextStringObject(f"monallab-{h.id}"),
    })
    if note:
        a[NameObject("/Contents")] = TextStringObject(note)
    date = _pdf_date(getattr(h, "created_at", ""))
    if date:
        a[NameObject("/M")] = TextStringObject(date)
        a[NameObject("/CreationDate")] = TextStringObject(date)
    return a


def _text_highlight(writer: PdfWriter, frame: PageFrame, h: Any) -> DictionaryObject | None:
    quads: list[list[tuple[float, float]]] = []
    for r in h.rects or []:
        try:
            x, y, w, hh = (float(r[k]) for k in ("x", "y", "w", "h"))
        except (KeyError, TypeError, ValueError):
            continue
        if w <= 0 or hh <= 0:
            continue
        # Top-left, top-right, bottom-left, bottom-right as the reader shows the
        # text, the order every viewer reads quad points in.
        quads.append([frame.point(x, y), frame.point(x + w, y),
                      frame.point(x, y + hh), frame.point(x + w, y + hh)])
    if not quads:
        return None
    rgb = _rgb(h.color)
    opacity = h.opacity if isinstance(h.opacity, (int, float)) else (
        TEXT_OPACITY_ORANGE if h.color == "orange" else TEXT_OPACITY)
    rect = _bbox([p for q in quads for p in q], 0.5)
    ops = [f"{_f(rgb[0])} {_f(rgb[1])} {_f(rgb[2])} rg"]
    for tl, tr, bl, br in quads:
        ops.append(f"{_f(tl[0])} {_f(tl[1])} m {_f(tr[0])} {_f(tr[1])} l "
                   f"{_f(br[0])} {_f(br[1])} l {_f(bl[0])} {_f(bl[1])} l h f")
    a = _base("/Highlight", rect, rgb, h, h.note or "")
    a[NameObject("/QuadPoints")] = _arr([c for q in quads for p in q for c in p])
    a[NameObject("/CA")] = FloatObject(round(float(opacity), 3))
    # Multiply over the page: the colour lies on the paper, the text stays dark.
    a[NameObject("/AP")] = _appearance(writer, rect, "\n".join(ops) + "\n",
                                       _gs(float(opacity), multiply=True))
    return a


class _Margin:
    """Where note icons go down a page's left and right margins, as fractions
    of the page as shown, so two notes near each other don't overlap."""

    GAP = 0.004

    def __init__(self, frame: PageFrame) -> None:
        self.frame = frame
        self.taken: dict[str, list[tuple[float, float]]] = {"left": [], "right": []}

    def place(self, side: str, fy: float) -> tuple[float, float, float, float]:
        """The icon's box (fx, fy, w, h) in the margin at ``side``, as near
        ``fy`` (the top of what it annotates) as it fits."""
        fw, fh = ICON / self.frame.view_width, ICON / self.frame.view_height
        y = min(max(fy, 0.01), 0.99 - fh)
        moved = True
        while moved:
            moved = False
            for a, b in self.taken[side]:
                if y < b + self.GAP and y + fh + self.GAP > a:
                    y, moved = b + self.GAP, True
        y = min(y, 0.99 - fh)
        self.taken[side].append((y, y + fh))
        fx = 0.012 if side == "left" else 0.988 - fw
        return fx, y, fw, fh


ICON = 16.0  # a note icon's size, in points


def _icon_color(h: Any) -> str | None:
    """A note icon's colour: the highlight's, or for an ink mark (which has no
    colour of its own) its first stroke's, so a green box gets a green icon."""
    if getattr(h, "kind", "text") == "ink":
        for st in h.strokes or []:
            c = st.get("color") if isinstance(st, dict) else None
            if isinstance(c, str) and _HEX.match(c):
                return c
    return h.color


def _note_icon(writer: PdfWriter, frame: PageFrame, margin: _Margin, h: Any, contents: str,
               side: str, fy: float) -> DictionaryObject:
    """A note as a sticky-note icon in the margin, level with what it's about:
    a highlight's comment only shows on hover in most viewers, and an icon says
    there is something to read. Clicking or hovering it shows the note."""
    fx, y, fw, fh = margin.place(side, fy)
    (x0, y0), (x1, y1) = frame.point(fx, y), frame.point(fx + fw, y + fh)
    rect = [min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)]
    rgb = _rgb(_icon_color(h))
    bx, by, bs = rect[0], rect[1], rect[2] - rect[0]
    # A coloured note card with three lines of "text" on it.
    ops = (f"{_f(rgb[0])} {_f(rgb[1])} {_f(rgb[2])} rg 0.3 0.3 0.3 RG 0.6 w "
           f"{_f(bx + 0.5)} {_f(by + 0.5)} {_f(bs - 1)} {_f(rect[3] - rect[1] - 1)} re B "
           "0.3 0.3 0.3 RG 0.9 w " + " ".join(
               f"{_f(bx + 3.5)} {_f(rect[3] - 4.5 - 3.2 * i)} m "
               f"{_f(bx + bs - 3.5)} {_f(rect[3] - 4.5 - 3.2 * i)} l S" for i in range(3)) + "\n")
    a = _base("/Text", rect, rgb, h, contents)
    a[NameObject("/Name")] = NameObject("/Comment")
    a[NameObject("/Open")] = BooleanObject(False)
    a[NameObject("/F")] = NumberObject(4 | 16)  # print, and upright on a turned page
    a[NameObject("/AP")] = _appearance(writer, rect, ops, None)
    return a


def _unplaced(writer: PdfWriter, frame: PageFrame, margin: _Margin,
              h: Any) -> DictionaryObject | None:
    """A highlight that has no place on the page (imported, or its text not
    found) as a note icon down the left margin, with its words and its note,
    so they still reach whoever opens the PDF."""
    text, note = (h.text or "").strip(), (h.note or "").strip()
    if not text and not note:
        return None
    quote = f"\u201c{text}\u201d" if text else ""
    contents = "\n\n".join(x for x in (note, quote) if x)
    return _note_icon(writer, frame, margin, h, contents, "left", 0.03)


def _mark_box(h: Any) -> tuple[float, float, float] | None:
    """The left, right and top of a highlight or mark, as page fractions."""
    xs, top = [], None
    for r in h.rects or []:
        try:
            x, y, w = float(r["x"]), float(r["y"]), float(r["w"])
        except (KeyError, TypeError, ValueError):
            continue
        xs += [x, x + w]
        top = y if top is None else min(top, y)
    return (min(xs), max(xs), top) if xs and top is not None else None


def _pressure_factor(p: float) -> float:
    # As the reader (inkPressureFactor in app.js): 0.6x light, 1x at 0.5, 1.6x hard.
    return 0.6 + 0.8 * p if p <= 0.5 else 1 + 1.2 * (p - 0.5)


def _ellipse_ops(x0: float, y0: float, x1: float, y1: float) -> str:
    """An ellipse in the box as four Bezier curves, stroked."""
    cx, cy, rx, ry = (x0 + x1) / 2, (y0 + y1) / 2, abs(x1 - x0) / 2, abs(y1 - y0) / 2
    k = 0.5523
    # Each quarter: two control points and the end, from the right going round.
    quarters = [
        ((cx + rx, cy + k * ry), (cx + k * rx, cy + ry), (cx, cy + ry)),
        ((cx - k * rx, cy + ry), (cx - rx, cy + k * ry), (cx - rx, cy)),
        ((cx - rx, cy - k * ry), (cx - k * rx, cy - ry), (cx, cy - ry)),
        ((cx + k * rx, cy - ry), (cx + rx, cy - k * ry), (cx + rx, cy)),
    ]
    curves = " ".join(" ".join(f"{_f(x)} {_f(y)}" for x, y in q) + " c" for q in quarters)
    return f"{_f(cx + rx)} {_f(cy)} m {curves} S"


def _stroke(writer: PdfWriter, frame: PageFrame, h: Any, stroke: dict[str, Any],
            note: str) -> DictionaryObject | None:
    raw = [p for p in stroke.get("points") or [] if isinstance(p, (list, tuple)) and len(p) >= 2]
    if not raw:
        return None
    tool = stroke.get("tool") or "pen"
    pts = [frame.point(float(p[0]), float(p[1])) for p in raw]
    width = max(float(stroke.get("width") or 0.0025) * frame.view_width, 0.5)
    rgb = _rgb(stroke.get("color"))
    color = f"{_f(rgb[0])} {_f(rgb[1])} {_f(rgb[2])} RG"
    a_, b_ = pts[0], pts[-1]
    head = max(width * 5, 6.0)  # the arrow head, as the reader draws it

    if tool in ("box", "ellipse"):
        x0, y0 = min(a_[0], b_[0]), min(a_[1], b_[1])
        x1, y1 = max(a_[0], b_[0]), max(a_[1], b_[1])
        rect = [x0 - width / 2, y0 - width / 2, x1 + width / 2, y1 + width / 2]
        shape = (f"{_f(x0)} {_f(y0)} {_f(x1 - x0)} {_f(y1 - y0)} re S" if tool == "box"
                 else _ellipse_ops(x0, y0, x1, y1))
        ops = f"{color} {_f(width)} w 1 J 1 j\n{shape}\n"
        a = _base("/Square" if tool == "box" else "/Circle", rect, rgb, h, note)
        a[NameObject("/BS")] = DictionaryObject({NameObject("/W"): FloatObject(round(width, 2))})
        a[NameObject("/AP")] = _appearance(writer, rect, ops, None)
        return a

    if tool in ("arrow", "underline"):
        ops = [f"{color} {_f(width)} w 1 J 1 j",
               f"{_f(a_[0])} {_f(a_[1])} m {_f(b_[0])} {_f(b_[1])} l S"]
        extra = [a_, b_]
        if tool == "arrow":
            ang = math.atan2(b_[1] - a_[1], b_[0] - a_[0])
            h1 = (b_[0] - head * math.cos(ang - 0.45), b_[1] - head * math.sin(ang - 0.45))
            h2 = (b_[0] - head * math.cos(ang + 0.45), b_[1] - head * math.sin(ang + 0.45))
            ops.append(f"{_f(h1[0])} {_f(h1[1])} m {_f(b_[0])} {_f(b_[1])} l "
                       f"{_f(h2[0])} {_f(h2[1])} l S")
            extra += [h1, h2]
        rect = _bbox(extra, width)
        a = _base("/Line", rect, rgb, h, note)
        a[NameObject("/L")] = _arr([a_[0], a_[1], b_[0], b_[1]])
        a[NameObject("/LE")] = ArrayObject([NameObject("/None"), NameObject(
            "/OpenArrow" if tool == "arrow" else "/None")])
        a[NameObject("/BS")] = DictionaryObject({NameObject("/W"): FloatObject(round(width, 2))})
        a[NameObject("/AP")] = _appearance(writer, rect, "\n".join(ops) + "\n", None)
        return a

    # pen and highlighter: an /Ink annotation through every point.
    highlighter = tool == "highlighter"
    cap = "0 J" if highlighter else "1 J"
    if len(pts) == 1:  # a dot
        ops = [f"{color} {_f(width)} w 1 J 1 j",
               f"{_f(a_[0])} {_f(a_[1])} m {_f(a_[0] + 0.01)} {_f(a_[1])} l S"]
        max_w = width
    elif tool == "pen" and len(raw[0]) > 2:
        # Pressure sets the width: runs of one width each, as the reader draws them.
        ops, max_w, run_w, run = [color + " 1 J 1 j"], width, None, ""
        for i in range(1, len(pts)):
            pr = (float(raw[i - 1][2] if len(raw[i - 1]) > 2 else 0.5)
                  + float(raw[i][2] if len(raw[i]) > 2 else 0.5)) / 2
            level = round(_pressure_factor(pr) * 10) / 10
            if level != run_w:
                if run:
                    ops.append(f"{_f(width * run_w)} w {run} S")
                run_w, run = level, f"{_f(pts[i - 1][0])} {_f(pts[i - 1][1])} m"
                max_w = max(max_w, width * level)
            run += f" {_f(pts[i][0])} {_f(pts[i][1])} l"
        ops.append(f"{_f(width * run_w)} w {run} S")
    else:
        path = f"{_f(a_[0])} {_f(a_[1])} m " + " ".join(
            f"{_f(x)} {_f(y)} l" for x, y in pts[1:]) + " S"
        ops, max_w = [f"{color} {_f(width)} w {cap} 1 j", path], width
    rect = _bbox(pts, max_w)
    a = _base("/Ink", rect, rgb, h, note)
    a[NameObject("/InkList")] = ArrayObject([_arr([c for p in pts for c in p])])
    a[NameObject("/BS")] = DictionaryObject({NameObject("/W"): FloatObject(round(width, 2))})
    gs = None
    if highlighter:
        a[NameObject("/CA")] = FloatObject(HIGHLIGHTER_OPACITY)
        gs = _gs(HIGHLIGHTER_OPACITY, multiply=True)
    a[NameObject("/AP")] = _appearance(writer, rect, "\n".join(ops) + "\n", gs)
    return a


# --- the export --------------------------------------------------------------------

def annotated_pdf(pdf_path: Path, highlights: list[Any]) -> tuple[bytes, dict[str, int]]:
    """The PDF at ``pdf_path`` with ``highlights`` added as annotations.

    Returns the new file's bytes and counts: ``highlights`` and ``ink`` written
    in place (one with a note also gets a note icon in the nearer margin),
    ``notes`` (highlights with no place on the page, written as a note icon in
    the left margin with their text and note) and ``skipped`` (no page, or a
    page the PDF doesn't have). ``pdf_path`` is only read.
    """
    try:
        reader = PdfReader(str(pdf_path))
        writer = PdfWriter(clone_from=reader)
    except Exception as e:  # pypdf raises many kinds for a damaged file
        raise ExportError(f"could not read the PDF: {e}") from e
    counts = {"highlights": 0, "ink": 0, "notes": 0, "skipped": 0}
    margins: dict[int, _Margin] = {}  # note icons so far, per page
    n_pages = len(writer.pages)
    for h in highlights:
        page_no = h.page if isinstance(h.page, int) else None
        if page_no is None or not 1 <= page_no <= n_pages:
            counts["skipped"] += 1
            continue
        page = writer.pages[page_no - 1]
        frame = PageFrame(page)
        margin = margins.setdefault(page_no, _Margin(frame))
        annots: list[DictionaryObject] = []
        if h.kind == "ink":
            note = h.note or ""
            for s in h.strokes or []:
                a = _stroke(writer, frame, h, s, note if not annots else "")
                if a is not None:
                    annots.append(a)
        else:
            a = _text_highlight(writer, frame, h)
            if a is None:
                a = _unplaced(writer, frame, margin, h)
                if a is not None:
                    counts["notes"] += 1
            if a is not None:
                annots.append(a)
        # A placed highlight or mark with a note: an icon in the nearer margin,
        # level with its top, so the note can be seen without hovering.
        box = _mark_box(h)
        if annots and annots[0]["/Subtype"] != "/Text" and (h.note or "").strip() and box:
            left, right, top = box
            side = "left" if (left + right) / 2 < 0.5 else "right"
            annots.append(_note_icon(writer, frame, margin, h, h.note.strip(), side, top))
        if not annots:
            counts["skipped"] += 1
            continue
        if h.kind == "ink":
            counts["ink"] += 1
        elif annots[0]["/Subtype"] == "/Highlight":
            counts["highlights"] += 1
        existing = page.get("/Annots")
        arr = existing.get_object() if existing is not None else None
        if not isinstance(arr, ArrayObject):
            arr = ArrayObject()
            page[NameObject("/Annots")] = arr
        for a in annots:
            a[NameObject("/P")] = page.indirect_reference
            arr.append(writer._add_object(a))
    out = io.BytesIO()
    try:
        writer.write(out)
    except Exception as e:
        raise ExportError(f"could not write the annotated PDF: {e}") from e
    return out.getvalue(), counts


def export_name(paper_id: str) -> str:
    return f"{paper_id}.annotated.pdf"
