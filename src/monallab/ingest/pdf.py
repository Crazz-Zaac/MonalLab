"""Best-effort PDF metadata + highlight extraction using pypdf.

pypdf is permissively licensed (BSD), unlike PyMuPDF/fitz (AGPL) — important for
an open-source project. The trade-off: recovering the exact *text* under a
highlight annotation from its quad-points is fragile in pure pypdf. This module
does its best, but for trustworthy capture prefer ``monal add`` (manual). If you
accept AGPL for local-only use, PyMuPDF extracts highlighted text cleanly and
can be swapped in here behind the same function signatures.
"""
from __future__ import annotations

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
            except Exception:
                continue
            if annot.get("/Subtype") != "/Highlight":
                continue
            note = str(annot.get("/Contents", "") or "")
            text = _text_from_quadpoints(page, annot)
            out.append({"page": pageno, "text": text or note, "note": note})
    return out


def _text_from_quadpoints(page, annot) -> str:
    """Collect text whose glyph origin falls inside the highlight's bounding box."""
    try:
        quad = annot.get("/QuadPoints")
        if not quad:
            return ""
        xs = [float(quad[i]) for i in range(0, len(quad), 2)]
        ys = [float(quad[i]) for i in range(1, len(quad), 2)]
        x0, x1 = min(xs), max(xs)
        y0, y1 = min(ys), max(ys)
    except Exception:
        return ""

    collected: list[str] = []

    def visitor(text, cm, tm, font_dict, font_size):  # pypdf visitor_text signature
        try:
            x, y = tm[4], tm[5]
        except Exception:
            return
        if x0 - 2 <= x <= x1 + 2 and y0 - 2 <= y <= y1 + 2 and text.strip():
            collected.append(text)

    try:
        page.extract_text(visitor_text=visitor)
    except Exception:
        return ""
    return " ".join(" ".join(collected).split())
