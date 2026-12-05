"""PDF metadata + highlight extraction.

Highlight-text recovery is inherently best-effort: a PDF `/Highlight`
annotation stores *geometry* (quad-points), not the text under it, so the text
must be reconstructed by matching glyph positions to those quads.

Backends (choose via the ``MONAL_PDF_BACKEND`` env var):

- ``pypdf`` (default): permissive licence (BSD). Reconstructs highlighted text
  by matching each glyph's origin to the per-line quad rectangles. Good for
  single- and multi-line highlights in simple layouts; weaker on rotated pages,
  heavy multi-column layouts, and PDFs whose text is drawn as outlines/images.

- ``pymupdf`` (opt-in): PyMuPDF/``fitz`` extracts highlighted text cleanly, but
  it is **AGPL-3.0** (viral) — so it is never a dependency and never bundled.
  Set ``MONAL_PDF_BACKEND=pymupdf`` to use it *if you have it installed* and
  accept AGPL for local use. Falls back to pypdf if ``fitz`` is unavailable.

For trustworthy capture regardless of backend, ``monal add`` (manual) remains
the reliable path.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any


def extract_metadata(pdf_path: Path) -> dict[str, Any]:
    from pypdf import PdfReader

    reader = PdfReader(str(pdf_path))
    meta = reader.metadata
    title = (meta.title or "").strip() if meta and meta.title else ""
    return {"title": title, "num_pages": len(reader.pages)}


def extract_highlights(pdf_path: Path) -> list[dict[str, Any]]:
    """Return a best-effort list of {page, text, note} for /Highlight annotations."""
    backend = os.environ.get("MONAL_PDF_BACKEND", "pypdf").lower()
    if backend == "pymupdf":
        try:
            return _extract_pymupdf(pdf_path)
        except ImportError:
            pass  # fitz not installed → fall through to pypdf
    return _extract_pypdf(pdf_path)


# --- geometry helpers (pure; unit-tested without pypdf) ----------------------

def _quad_rects(quadpoints) -> list[tuple[float, float, float, float]]:
    """Parse a PDF /QuadPoints array into one (x0, y0, x1, y1) rect per span.

    /QuadPoints is a flat array of 8 numbers (four corner points) per
    highlighted span — typically one span per line. Returning a rect *per span*
    (rather than one box spanning all of them) avoids over-selecting text
    between lines or across columns.
    """
    nums = [float(x) for x in quadpoints]
    rects: list[tuple[float, float, float, float]] = []
    for i in range(0, len(nums) - 7, 8):
        xs = nums[i : i + 8 : 2]
        ys = nums[i + 1 : i + 8 : 2]
        rects.append((min(xs), min(ys), max(xs), max(ys)))
    return rects


def _point_in_rects(x: float, y: float, rects, tol: float = 1.0) -> bool:
    for x0, y0, x1, y1 in rects:
        if x0 - tol <= x <= x1 + tol and y0 - tol <= y <= y1 + tol:
            return True
    return False


# --- pypdf backend -----------------------------------------------------------

def _extract_pypdf(pdf_path: Path) -> list[dict[str, Any]]:
    from pypdf import PdfReader

    reader = PdfReader(str(pdf_path))
    out: list[dict[str, Any]] = []
    for pageno, page in enumerate(reader.pages, start=1):
        annots = page.get("/Annots")
        if not annots:
            continue
        for ref in annots:
            try:
                annot = ref.get_object()
            except Exception:  # noqa: BLE001 (skip any unreadable annotation)
                continue
            if annot.get("/Subtype") != "/Highlight":
                continue
            note = str(annot.get("/Contents", "") or "")
            text = _text_from_quadpoints(page, annot)
            out.append({"page": pageno, "text": text or note, "note": note})
    return out


def _text_from_quadpoints(page, annot) -> str:
    """Reconstruct highlighted text by matching glyphs to the per-line quads."""
    quad = annot.get("/QuadPoints")
    if not quad:
        return ""
    try:
        rects = _quad_rects(quad)
    except Exception:  # noqa: BLE001
        return ""
    if not rects:
        return ""

    # Collect matching fragments with position, to re-sort into reading order.
    fragments: list[tuple[float, float, str]] = []

    def visitor(text, cm, tm, font_dict, font_size):  # pypdf visitor_text signature
        if not text or not text.strip():
            return
        try:
            x, y = float(tm[4]), float(tm[5])
        except Exception:  # noqa: BLE001
            return
        if _point_in_rects(x, y, rects):
            # PDF origin is bottom-left; negate y so top lines sort first.
            fragments.append((round(-y, 1), round(x, 1), text))

    try:
        page.extract_text(visitor_text=visitor)
    except Exception:  # noqa: BLE001
        return ""
    fragments.sort(key=lambda f: (f[0], f[1]))
    return " ".join(" ".join(f[2] for f in fragments).split())


# --- optional PyMuPDF backend (AGPL; never bundled) --------------------------

def _extract_pymupdf(pdf_path: Path) -> list[dict[str, Any]]:
    import fitz  # PyMuPDF — imported only when explicitly opted in

    out: list[dict[str, Any]] = []
    doc = fitz.open(str(pdf_path))
    try:
        for pageno, page in enumerate(doc, start=1):
            annot = page.first_annot
            while annot is not None:
                if annot.type[0] == 8:  # 8 == Highlight
                    note = (annot.info or {}).get("content", "") or ""
                    text = _pymupdf_highlight_text(fitz, page, annot)
                    out.append({"page": pageno, "text": text or note, "note": note})
                annot = annot.next
    finally:
        doc.close()
    return out


def _pymupdf_highlight_text(fitz, page, annot) -> str:
    verts = annot.vertices or []
    quads = [verts[i : i + 4] for i in range(0, len(verts), 4)]
    chunks: list[str] = []
    for q in quads:
        if len(q) < 4:
            continue
        rect = fitz.Quad(q).rect
        chunks.append(page.get_text("text", clip=rect).strip())
    return " ".join(" ".join(chunks).split())
