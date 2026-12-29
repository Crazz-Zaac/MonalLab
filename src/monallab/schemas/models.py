"""Core data models — the portable annotation contract.

Pure data, standard library only: no IO and no third-party dependencies. Each
PDF's sibling ``paper_id.json`` is a serialization of :class:`Paper`. This is the
piece worth designing most carefully — the index, search, and the eventual Rust
port all depend on it.
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any

SCHEMA_VERSION = 1


def _now_iso() -> str:
    """ISO-8601 timestamp in UTC, e.g. '2026-11-29T10:15:30.123456+00:00'."""
    return datetime.now(timezone.utc).isoformat()


def _opacity(v: Any) -> float | None:
    """A highlight's opacity, kept within what still reads (0.05..0.95)."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f:  # NaN
        return None
    return round(min(0.95, max(0.05, f)), 2)


@dataclass
class Highlight:
    id: str
    text: str
    page: int | None = None
    note: str = ""
    color: str = "yellow"
    tags: list[str] = field(default_factory=list)
    # Selection geometry for drawing the highlight back onto the page. Each rect
    # is {x, y, w, h} as fractions (0..1) of the page's width/height, so it is
    # independent of zoom and the page's absolute pixel size.
    rects: list[dict[str, float]] = field(default_factory=list)
    # LaTeX source for an equation highlight (#64). Empty for every other
    # highlight, and additive, so a sidecar written before it loads unchanged.
    latex: str = ""
    # Where `latex` came from, so the reader can say how far to trust it:
    # "arxiv" (the paper's own source, exact), "ocr" (recognised from the page
    # image) or "manual" (typed, or a recognised result the user corrected).
    latex_source: str = ""
    created_at: str = field(default_factory=_now_iso)
    # Freehand marks (#120): "text" for a highlight of selected text, "ink" for
    # strokes drawn on the page. An ink mark's `strokes` are vector strokes in
    # page fractions (format in core/ink.py and docs/sidecar-format.md); its
    # `rects` is one box around them. Both are written only for ink marks, so
    # a text highlight's JSON is exactly what it was before they existed.
    kind: str = "text"
    strokes: list[dict[str, Any]] = field(default_factory=list)
    # Whether the mark shows in the highlight lists. A new ink mark is page
    # markup only (False) until you add it to Highlights or give it a note; a
    # text highlight is always listed. Written only when False, so every
    # sidecar from before this field loads and saves byte-identically.
    listed: bool = True
    # How strongly a text highlight's colour is laid over the page (0..1);
    # None means the reader's default. Written only when set.
    opacity: float | None = None

    @property
    def in_lists(self) -> bool:
        return self.kind != "ink" or self.listed

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        if self.kind == "text":
            del d["kind"]
            if not self.strokes:
                del d["strokes"]
        if self.listed or self.kind != "ink":
            del d["listed"]
        if self.opacity is None:
            del d["opacity"]
        return d

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Highlight:
        return cls(
            id=d["id"],
            text=d.get("text", ""),
            page=d.get("page"),
            note=d.get("note", ""),
            color=d.get("color", "yellow"),
            tags=list(d.get("tags", [])),
            rects=list(d.get("rects", [])),
            latex=d.get("latex", ""),
            latex_source=d.get("latex_source", ""),
            created_at=d.get("created_at") or _now_iso(),
            kind=d.get("kind") or "text",
            strokes=list(d.get("strokes", [])),
            listed=d.get("listed", True) is not False,
            opacity=_opacity(d.get("opacity")),
        )


def _str_list(v: Any) -> list[str]:
    """The strings of a JSON list; anything else (a lone string, a number) is []."""
    return [k for k in v if isinstance(k, str)] if isinstance(v, list) else []


# How a paper cites its references (Paper.cite_format); "" means detect.
CITE_FORMATS = ("numeric", "author-year")


@dataclass
class Paper:
    paper_id: str
    title: str = ""
    authors: list[str] = field(default_factory=list)
    year: int | None = None
    doi: str = ""
    venue: str = ""
    access_tier: str = "open_access"
    source_pdf: str = ""
    # Reading status (#62): "", "to-read", "skimmed", "read" or "cited".
    # Additive and defaulted, so a sidecar written before it loads unchanged.
    status: str = ""
    # arXiv tracking (#66). Also additive; empty means "not known to be arXiv".
    arxiv_id: str = ""
    arxiv_version: int | None = None
    # Detected figures and tables taken off this paper's list (#182), each as
    # "page|label" (e.g. "3|Figure 2"). Additive; the PDF is never touched.
    hidden_figures: list[str] = field(default_factory=list)
    # In-text citations linked by hand (Cite → Link here): where they are and
    # what to look up. Each {"id", "page", "rects", "text", "refs": [{"label",
    # "query", "title"}]}. Additive; detection draws the rest.
    cite_links: list[dict[str, Any]] = field(default_factory=list)
    # Data read off figures by hand (#101): one entry per figure, see
    # core/digitize.py. Written only when there is some.
    digitized: list[dict[str, Any]] = field(default_factory=list)
    # How the paper cites its references, as the reader knows it (its journal's
    # style): "numeric" ([12]), "author-year" ((Smith, 2019)), or "" to detect.
    # A hint for reading the reference list and the in-text citations.
    cite_format: str = ""
    schema_version: int = SCHEMA_VERSION
    highlights: list[Highlight] = field(default_factory=list)

    def next_highlight_id(self, taken: Iterable[str] = ()) -> str:
        """One past the highest id in use: after a delete, the count would hand
        out an id that is still taken (erasing ink marks makes that common).

        ``taken`` adds ids held elsewhere, those of this paper's highlights in
        the trash, so a restored highlight never finds its id given away."""
        top = 0
        for hid in [*(h.id for h in self.highlights), *taken]:
            head, _, num = hid.rpartition("_")
            if head == "h" and num.isdigit():
                top = max(top, int(num))
        return f"h_{max(top, len(self.highlights)) + 1:04d}"

    def to_dict(self) -> dict[str, Any]:
        return {
            "paper_id": self.paper_id,
            "title": self.title,
            "authors": self.authors,
            "year": self.year,
            "doi": self.doi,
            "venue": self.venue,
            "access_tier": self.access_tier,
            "source_pdf": self.source_pdf,
            "status": self.status,
            "arxiv_id": self.arxiv_id,
            "arxiv_version": self.arxiv_version,
            # Only when there are some, so a sidecar nobody removed a figure
            # from saves exactly as before (no new line in every diff).
            **({"hidden_figures": self.hidden_figures} if self.hidden_figures else {}),
            **({"cite_links": self.cite_links} if self.cite_links else {}),
            **({"digitized": self.digitized} if self.digitized else {}),
            **({"cite_format": self.cite_format} if self.cite_format else {}),
            "schema_version": self.schema_version,
            "highlights": [h.to_dict() for h in self.highlights],
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> Paper:
        return cls(
            paper_id=d["paper_id"],
            title=d.get("title", ""),
            authors=list(d.get("authors", [])),
            year=d.get("year"),
            doi=d.get("doi", ""),
            venue=d.get("venue", ""),
            access_tier=d.get("access_tier", "open_access"),
            source_pdf=d.get("source_pdf", ""),
            status=d.get("status", ""),
            arxiv_id=d.get("arxiv_id", ""),
            arxiv_version=d.get("arxiv_version"),
            hidden_figures=_str_list(d.get("hidden_figures")),
            cite_links=[c for c in d.get("cite_links") or [] if isinstance(c, dict)]
            if isinstance(d.get("cite_links"), list) else [],
            digitized=[e for e in d.get("digitized") or [] if isinstance(e, dict)]
            if isinstance(d.get("digitized"), list) else [],
            cite_format=d.get("cite_format") if d.get("cite_format") in CITE_FORMATS else "",
            schema_version=d.get("schema_version", SCHEMA_VERSION),
            highlights=[Highlight.from_dict(h) for h in d.get("highlights", [])],
        )
