"""FastAPI application factory and routes.

Design notes:
- Papers are addressed by ``paper_id``, never by a client-supplied path. Each
  request resolves the id against the set of sidecars discovered under
  ``literature/`` (``_paper_map``), so a malicious id cannot escape the project
  tree (no path traversal).
- All highlight writes go through ``schemas.save_sidecar`` — the JSON sidecar
  stays the single source of truth; the index is rebuilt on demand.
- Search and reindex import ``storage.index`` lazily and translate a missing
  Ollama into a clean 503, so the reading/annotation UI works even when the
  embedding server is down.
"""
from __future__ import annotations

import logging
import os
import re
from pathlib import Path
from typing import Any

from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.gzip import GZipMiddleware

from .. import __version__, config
from ..core import trash
from ..core.project import Project
from ..core.text import dehyphenate
from ..schemas import Highlight, Paper, load_sidecar, save_sidecar
from ..schemas.models import _opacity


def _frontend_dir() -> Path:
    """Locate the web UI, now a top-level ``frontend/`` beside ``src/``.

    The UI lives outside the Python package (clean backend/frontend split), so
    we resolve it relative to the repo root: app.py is at
    ``<root>/src/monallab/web/app.py`` → ``parents[3]`` is the repo root.
    ``MONAL_FRONTEND_DIR`` overrides this (e.g. a packaged/installed layout).
    """
    env = os.environ.get("MONAL_FRONTEND_DIR")
    if env:
        return Path(env)
    return Path(__file__).resolve().parents[3] / "frontend"


STATIC_DIR = _frontend_dir()


class TrashSettingsIn(BaseModel):
    days: int  # 0: keep until the trash is emptied
    dry_run: bool = False  # only say how many entries a shorter time would delete


class Rect(BaseModel):
    x: float
    y: float
    w: float
    h: float


class CiteWorkIn(BaseModel):
    """A work that isn't in the library (a citation card's), to format."""
    title: str = Field(default="", max_length=1000)
    authors: list[str] = Field(default_factory=list, max_length=200)
    year: int | None = None
    venue: str = Field(default="", max_length=500)
    doi: str = Field(default="", max_length=300)


class CiteFormatIn(BaseModel):
    """Papers (by id) or works to format in a citation style (#156)."""
    style: str = Field(default="apa", max_length=200)
    paper_ids: list[str] = Field(default_factory=list, max_length=2000)
    works: list[CiteWorkIn] = Field(default_factory=list, max_length=50)
    bibliography: bool = False  # a reference list in the style's order, not one by one
    cached_only: bool = False  # never ask OpenAlex for volume and pages


class CiteRefIn(BaseModel):
    label: str = Field(min_length=1, max_length=200)  # "Yeh et al. 2016"
    query: str = Field(min_length=1, max_length=2000)  # what the card looks up
    title: str = Field(default="", max_length=500)  # the work found, for lists


class CiteLinkIn(BaseModel):
    """An in-text citation linked by hand (Cite → Link here)."""
    page: int = Field(ge=1)
    rects: list[Rect] = Field(min_length=1, max_length=20)
    text: str = Field(default="", max_length=500)
    refs: list[CiteRefIn] = Field(min_length=1, max_length=20)


class HighlightIn(BaseModel):
    text: str = ""  # required in practice for a text highlight; an ink mark has none
    page: int | None = None
    note: str = ""
    color: str = "yellow"
    tags: list[str] = []
    rects: list[Rect] = []
    # LaTeX for an equation highlight (#64); empty for every other kind.
    latex: str = ""
    # Where it came from: "arxiv", "ocr" or "manual" (see Highlight).
    latex_source: str = ""
    # Freehand marks (#120): "ink" with `strokes`; validated by core/ink.py, so
    # they arrive as plain JSON and a bad mark gets a precise 400.
    kind: str = "text"
    strokes: list[Any] = []
    # An ink mark sent with listed=false stays on the page and out of the
    # highlight lists until added to them. Ignored for text highlights.
    listed: bool = True
    # How strongly the colour is laid over the text (0..1); none = the default.
    opacity: float | None = None


class HighlightPatch(BaseModel):
    """A partial highlight edit. ``None`` means "leave this field alone"."""

    note: str | None = None
    tags: list[str] | None = None
    latex: str | None = None
    latex_source: str | None = None
    # Redraw an ink mark (#120). `kind` may be sent, but can't change.
    kind: str | None = None
    strokes: list[Any] | None = None
    # Add an ink mark to the highlight lists, or take it off (page only).
    listed: bool | None = None
    # Where a text highlight sits on its page, for one saved without (an
    # imported or CLI-added highlight): the reader finds its text and sends it.
    rects: list[Rect] | None = Field(default=None, max_length=200)


HIGHLIGHT_KINDS = {"text", "ink"}


def _ink(raw: list[Any]) -> tuple[list[dict[str, Any]], dict[str, float]]:
    """Validated strokes and their bounding box, or a 400 saying what's wrong."""
    from ..core import ink

    try:
        strokes = ink.clean_strokes(raw)
    except ink.InkError as e:
        raise HTTPException(status_code=400, detail=str(e)) from None
    return strokes, ink.bounding_rect(strokes)


LATEX_SOURCES = {"", "arxiv", "ocr", "manual"}


def _latex_source(value: str, latex: str) -> str:
    if value not in LATEX_SOURCES:
        raise HTTPException(status_code=400,
                            detail=f"latex_source must be one of {sorted(LATEX_SOURCES)}")
    # LaTeX with no stated origin was typed by the user.
    return value or ("manual" if latex else "")


class EquationMatchIn(BaseModel):
    """A region the user selected, described by what PDF.js found in it."""

    page: int | None = None
    number: str = ""    # the "(n)" printed beside the region, if found
    text: str = ""      # the region's extracted text (garbled maths is fine)


class EquationOcrIn(BaseModel):
    """A cropped equation as a base64 PNG (optionally a data: URL).

    Base64 in JSON rather than a multipart upload: the rest of the API is JSON,
    a canvas gives base64 directly via toDataURL, and multipart would add
    python-multipart as a dependency for this one route. ``page`` and ``bbox``
    (page fractions) key the result cache; without them nothing is cached.
    """

    image: str
    page: int | None = None
    bbox: Rect | None = None


def normalize_tags(tags: list[str]) -> list[str]:
    """Clean a tag list: trimmed, lower-cased, de-duplicated, order preserved.

    Lower-casing is deliberate — "Claim" and "claim" would otherwise split one
    filter into two, and the default vocabulary is lower-case.
    """
    out: list[str] = []
    for raw in tags:
        tag = " ".join(str(raw).split()).lower()
        if tag and tag not in out:
            out.append(tag)
    return out


class PaperPatch(BaseModel):
    """A partial paper edit. ``None`` means "leave this field alone"."""

    status: str | None = None
    # The whole list of removed figures (#182), "page|label" each.
    hidden_figures: list[str] | None = None
    # How it cites: "numeric", "author-year", or "" to detect.
    cite_format: str | None = None


class CreditIn(BaseModel):
    """A figure exported (or copied) from a paper, for the credits list (#105)."""

    paper_id: str = Field(min_length=1, max_length=200)
    figure: str = Field(min_length=3, max_length=90)  # "page|label"
    label: str = Field(min_length=1, max_length=80)
    page: int = Field(ge=1)
    how: str = Field(pattern="^(png|copy|notes)$")
    credit: str = Field(min_length=1, max_length=2000)


class ZoteroImportIn(BaseModel):
    """Which Zotero collections to import (none: the whole library)."""

    collections: list[str] = Field(default_factory=list, max_length=500)
    tier: str | None = None


class BibImportIn(BaseModel):
    """A .bib or CSL-JSON document to import."""

    text: str
    tier: str | None = None


class MatrixColumnIn(BaseModel):
    """One matrix column. ``tag`` binds it to a highlight tag (None = manual)."""

    id: str | None = None
    name: str
    tag: str | None = None


class MatrixColumnsIn(BaseModel):
    """The whole column list, replaced at once.

    Add / rename / reorder / remove are all just "the columns are now this",
    which keeps ordering unambiguous — a per-column PATCH could not express a
    reorder without an extra index field.
    """

    columns: list[MatrixColumnIn]


class MatrixCellIn(BaseModel):
    value: str = ""


class AddPdfIn(BaseModel):
    """Confirm an uploaded PDF (#143): as a new paper, or attached to one."""

    tier: str = config.TIER_OPEN
    title: str = ""
    authors: list[str] = []
    year: int | None = None
    venue: str = ""
    doi: str = ""
    # An existing paper without a PDF to attach this one to, instead.
    attach_to: str = ""
    # How it cites (its journal's style): "numeric", "author-year", or "" to detect.
    cite_format: str = ""


class CitationQuery(BaseModel):
    """A reference string to resolve (usually a raw bibliography entry)."""

    query: str = ""
    # True restricts the lookup to the on-disk cache (no network at all).
    cached_only: bool = False
    # An OpenAlex work id (W123…), for a work already identified: a suggestion,
    # a reference or a citing paper (#113). Added as is, never searched for.
    openalex_id: str = ""


def _paper_map(project: Project) -> dict[str, tuple[Path, str]]:
    """Map every known paper_id to its (sidecar_path, tier).

    Built fresh per request from the filesystem so new papers appear without a
    restart, and so an unknown/crafted id simply isn't in the map.
    """
    out: dict[str, tuple[Path, str]] = {}
    for sc, tier in project.iter_sidecars():
        out[sc.stem] = (sc, tier)
    return out


def _resolve(project: Project, paper_id: str) -> tuple[Path, str, Paper]:
    entry = _paper_map(project).get(paper_id)
    if entry is None:
        raise HTTPException(status_code=404, detail=f"unknown paper: {paper_id}")
    sc, tier = entry
    paper = load_sidecar(sc)
    paper.access_tier = tier  # folder is the source of truth for tier
    return sc, tier, paper


def _latex_fields(h) -> dict[str, Any]:
    """An equation highlight's LaTeX, for lists and copies: its text layer reads
    "F1 = 2 TP + FP + FN ," where the fraction was. Rows without stay as they were."""
    if not h.latex:
        return {}
    return {"latex": h.latex, "latex_source": h.latex_source}


def _ink_fields(h) -> dict[str, Any]:
    """What a list row needs to draw an ink mark's preview (#123): its strokes
    and its box. Text highlights carry neither, so their rows stay as they were."""
    if h.kind != "ink":
        return {}
    return {"strokes": h.strokes, "rects": h.rects, "listed": h.listed}


def _n_listed(paper: Paper) -> int:
    """The highlight count the lists show: page-only ink marks aren't in it."""
    return sum(1 for h in paper.highlights if h.in_lists)


def _paper_summary(paper: Paper, tier: str, has_pdf: bool) -> dict[str, Any]:
    return {
        "paper_id": paper.paper_id,
        "title": paper.title,
        "authors": paper.authors,
        "year": paper.year,
        "venue": paper.venue,
        "doi": paper.doi,
        "tier": tier,
        "status": paper.status,
        "arxiv_id": paper.arxiv_id,
        "arxiv_version": paper.arxiv_version,
        # Page-only ink marks are markup, not highlights, so they aren't counted.
        "n_highlights": _n_listed(paper),
        "has_pdf": has_pdf,
    }


def _repaired_cache_path(project: Project, paper_id: str) -> Path:
    """Where the PDF.js-friendly rewrite of ``paper_id`` lives (may not exist)."""
    return project.root / config.INDEX_DIR / "pdfcache" / f"{paper_id}.pdf"


def _has_fresh_repair(project: Project, paper_id: str, src: Path) -> bool:
    """True if a repaired copy exists and is at least as new as the source.

    Its presence is how we *remember* that this PDF needed repairing, so the
    client can request the repaired copy up front instead of downloading the
    broken original, failing, and downloading again.
    """
    cached = _repaired_cache_path(project, paper_id)
    return cached.exists() and src.exists() and cached.stat().st_mtime >= src.stat().st_mtime


def _readable_pdf(project: Project, paper_id: str, src: Path) -> Path:
    """The PDF to read on the server: the repaired copy when there is a fresh
    one, else the original. Read as is, a PDF with a broken xref table is
    repaired again by pypdf on every read, with a warning per object (about
    2,000 lines for one paper); its repaired copy reads clean."""
    return _repaired_cache_path(project, paper_id) if _has_fresh_repair(project, paper_id, src) \
        else src


def _repaired_pdf(project: Project, paper_id: str, src: Path) -> Path:
    """Return a path to a PDF.js-friendly copy of ``src``.

    Some PDFs (notably browser re-saves and a few fetched files) carry a broken
    xref table — byte offsets that don't point at the real objects. PDF.js opens
    them far enough to count pages, then dies mid-parse ("Invalid number"). pypdf
    rebuilds the xref on read, so we rewrite a clean copy into the rebuildable
    ``.monal`` cache (the original stays the source of truth) and serve that.
    """
    from pypdf import PdfReader, PdfWriter

    cached = _repaired_cache_path(project, paper_id)
    cached.parent.mkdir(parents=True, exist_ok=True)
    if cached.exists() and cached.stat().st_mtime >= src.stat().st_mtime:
        return cached
    try:
        reader = PdfReader(str(src))
        writer = PdfWriter()
        writer.append(reader)
        tmp = cached.with_suffix(".pdf.tmp")
        with open(tmp, "wb") as fh:
            writer.write(fh)
        tmp.replace(cached)
    except Exception as e:
        raise HTTPException(status_code=422, detail=f"could not repair PDF: {e}") from e
    return cached


def _purge_trash(proj: Project) -> None:
    """Delete for good what has been in the trash longer than TRASH_DAYS.

    Never stops the app from starting: the trash listing purges again anyway.
    """
    from ..core import trash

    try:
        trash.purge_expired(proj)
    except OSError:
        pass


def _sync_index_for(proj: Project, paper: Any, h: Any) -> None:
    """Keep search current with a saved highlight, after the response: keyword
    search always, by meaning if Ollama answers within a few seconds. A Reindex
    fills in what this couldn't. Never raises (a save must not fail on search).
    """
    try:
        from ..storage.index import connect, index_one

        db = connect(proj.index_db)
    except Exception:  # noqa: BLE001
        return
    try:
        index_one(db, paper, h, timeout=4)
    except Exception:  # noqa: BLE001
        pass
    finally:
        db.close()


def _index_imported(proj: Project, paper_ids: list[str]) -> None:
    """Put the highlights a Zotero import brought (ids z_<key>) into search, as
    a saved highlight is: keyword at once, by meaning if Ollama answers. Never
    raises; a Reindex fills in what this couldn't."""
    papers = _paper_map(proj)
    for pid in dict.fromkeys(paper_ids):
        if pid not in papers:
            continue
        try:
            paper = load_sidecar(papers[pid][0])
        except (OSError, ValueError):
            continue
        for h in paper.highlights:
            if h.id.startswith("z_"):
                _sync_index_for(proj, paper, h)


def _cite_format(value: str) -> str:
    """How a paper cites: one of CITE_FORMATS, or "" to detect; 422 otherwise."""
    from ..schemas.models import CITE_FORMATS

    v = (value or "").strip().lower()
    if v and v not in CITE_FORMATS:
        raise HTTPException(status_code=422, detail="cite_format is one of "
                            f"{', '.join(CITE_FORMATS)}, or empty to detect")
    return v


def _projects() -> Any:
    from ..storage import projects

    return projects


class WritingNewIn(BaseModel):
    """A new manuscript: a template and its title."""

    template: str | None = None
    title: str | None = None


class WritingRunImportIn(BaseModel):
    experiment: str
    paths: list[str]
    dest: str = "figures"
    prefix: bool = False


class WritingRunUpdateIn(BaseModel):
    files: list[str] = []


class WritingVersionIn(BaseModel):
    label: str = ""


class WritingSettingsIn(BaseModel):
    tex: str


class WritingTitleIn(BaseModel):
    title: str


class WritingRenameIn(BaseModel):
    src: str
    dst: str


class WritingFileIn(BaseModel):
    path: str
    text: str


class NoteIn(BaseModel):
    """A new note (its title; ``kind`` "ink" for a handwritten one), or a
    note's text, or a handwritten note's pages."""

    title: str | None = None
    text: str | None = None
    kind: str | None = None
    pages: list[Any] | None = None
    name: str | None = None
    base: str | None = None  # the version read; a save over a newer one is refused (409)


class ExperimentFolderIn(BaseModel):
    """An experiment's folder (#265): ``path``, a folder or repo the person already
    has; "" for one made in the project's code folder."""

    path: str = ""


class CodeFolderIn(BaseModel):
    """A project's code folder (#264): ``create`` (``path`` or the default,
    with ``git init`` if ``git``), ``existing`` (``path``), or ``none`` to forget it."""

    mode: str
    path: str = ""
    git: bool = True


class ProjectIn(BaseModel):
    """A new project, or a change to one: its name, papers to add or remove.
    A new one can bring things from another project (``source``, ``bring``:
    as for /import)."""

    name: str | None = None
    add: list[str] | None = None
    remove: list[str] | None = None
    source: str | None = None
    bring: dict[str, Any] | None = None


class ImportIn(BaseModel):
    """What to bring from project ``source``: ``papers``, ``notes``,
    ``experiments`` ("all" or ids), ``matrix`` and ``claims`` (true, or ids)."""

    source: str
    papers: Any = None
    matrix: Any = None
    claims: Any = None
    notes: Any = None
    experiments: Any = None


class _ProjectScope:
    """Sets the active project (core.project.ACTIVE) for each request, from the
    ``monal_project`` cookie; without one, the server's default (MONAL_PROJECT,
    ``monal serve --project``). An empty cookie is the whole library."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        from http.cookies import SimpleCookie

        from ..core.project import ACTIVE

        pid = None
        for k, v in scope.get("headers") or []:
            if k == b"cookie":
                try:
                    c = SimpleCookie(v.decode("latin-1"))
                except Exception:  # noqa: BLE001 — a malformed cookie is no choice
                    continue
                if "monal_project" in c:
                    pid = c["monal_project"].value
        token = ACTIVE.set(pid) if pid is not None else None
        try:
            await self.app(scope, receive, send)
        finally:
            if token is not None:
                ACTIVE.reset(token)


def create_app(project: Project | None = None) -> FastAPI:
    """Build the FastAPI app. ``project`` defaults to the one found from CWD."""
    proj = project or Project.find()
    app = FastAPI(title="MonalLab", version=__version__)
    _purge_trash(proj)
    # pypdf logs a warning for every quirk it works around in a damaged PDF
    # (a broken xref table: "Ignoring wrong pointing object", "Object N found",
    # "Token exceeds maximum length", thousands of lines for one file). The
    # reader handles them; only its errors are worth showing.
    logging.getLogger("pypdf").setLevel(logging.ERROR)

    def _sync_index(paper: Any, h: Any) -> None:
        _sync_index_for(proj, paper, h)

    # Compress text responses (the 1.1 MB PDF.js worker and 320 KB main build
    # shrink several-fold); already-compressed PDFs/images gain little but stay
    # correct (the browser transparently decompresses).
    app.add_middleware(GZipMiddleware, minimum_size=1024)
    # Which project (#76) each request is about: the browser's choice, kept in a
    # cookie so every request carries it (the app's, Visualization's, a download).
    app.add_middleware(_ProjectScope)

    @app.middleware("http")
    async def cache_control(request, call_next):
        response = await call_next(request)
        if request.url.path.startswith("/vendor/"):
            # Vendored PDF.js is large and effectively static — cache it hard so
            # it isn't re-downloaded on every open. (Bump the path on upgrade, or
            # hard-refresh, to bust it.)
            response.headers["Cache-Control"] = "public, max-age=31536000"
        else:
            # Single-user dev server: never cache our own JS/CSS/HTML or API JSON
            # (a cached has_pdf=false once made a paper look PDF-less).
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/api/papers")
    def list_papers(scope: str = "") -> list[dict[str, Any]]:
        """The active project's papers; ``scope=all``: the whole library."""
        items = []
        each = proj.iter_sidecars if scope == "all" else proj.iter_scope
        for sc, tier in each():
            try:
                paper = load_sidecar(sc)
            except Exception:
                continue
            has_pdf = sc.with_suffix(".pdf").exists()
            items.append(_paper_summary(paper, tier, has_pdf))
        return items

    @app.get("/api/recent")
    def recent(papers: int = 6, highlights: int = 8) -> dict[str, Any]:
        """Recent papers and highlights, for the empty-state view.

        Papers are ordered by their most recent highlight (then by how many
        they have); highlights are the newest across the whole library.
        """
        paper_rows: list[dict[str, Any]] = []
        hl_rows: list[dict[str, Any]] = []
        for sc, tier in proj.iter_scope():
            try:
                paper = load_sidecar(sc)
            except Exception:
                continue
            has_pdf = sc.with_suffix(".pdf").exists()
            listed = [h for h in paper.highlights if h.in_lists]
            latest = max((h.created_at for h in listed), default="")
            summary = _paper_summary(paper, tier, has_pdf)
            paper_rows.append((latest, summary))
            for h in listed:
                hl_rows.append({
                    "paper_id": paper.paper_id,
                    "title": paper.title,
                    "id": h.id,
                    "text": h.text or h.note,
                    "kind": h.kind,
                    "page": h.page,
                    "color": h.color,
                    "created_at": h.created_at,
                    **_ink_fields(h),
                    **_latex_fields(h),
                })
        paper_rows.sort(key=lambda r: (r[0], r[1]["n_highlights"]), reverse=True)
        hl_rows.sort(key=lambda r: r.get("created_at") or "", reverse=True)
        return {
            "papers": [s for _latest, s in paper_rows[: max(0, papers)]],
            "highlights": hl_rows[: max(0, highlights)],
        }

    @app.get("/api/highlights")
    def all_highlights() -> list[dict[str, Any]]:
        """Every highlight in the library, newest first, with its paper.

        Backs the Highlights page (filter by colour/tag/paper, group by paper).
        Search stays on /api/search; this is the unfiltered list it narrows.
        """
        rows: list[dict[str, Any]] = []
        for sc, tier in proj.iter_scope():
            try:
                paper = load_sidecar(sc)
            except Exception:
                continue
            for h in paper.highlights:
                if not h.in_lists:
                    continue  # a page-only ink mark
                rows.append({
                    "paper_id": paper.paper_id,
                    "title": paper.title,
                    "authors": paper.authors,
                    "year": paper.year,
                    "tier": tier,
                    "id": h.id,
                    "text": h.text,
                    "note": h.note,
                    "tags": h.tags,
                    "page": h.page,
                    "color": h.color,
                    "kind": h.kind,
                    "created_at": h.created_at,
                    **_ink_fields(h),
                    **_latex_fields(h),
                })
        rows.sort(key=lambda r: r.get("created_at") or "", reverse=True)
        return rows

    @app.get("/api/export/bib")
    def export_bib(tier: str | None = None) -> Response:
        """The library as a .bib download (#59)."""
        from ..storage import bibtex

        if tier and tier not in (config.TIER_OPEN, config.TIER_PRIVATE):
            raise HTTPException(status_code=400, detail=f"unknown tier: {tier}")
        return Response(
            content=bibtex.library(proj, tier=tier),
            media_type="application/x-bibtex",
            headers={"Content-Disposition": 'attachment; filename="monallab.bib"'},
        )

    @app.post("/api/import/bib")
    def import_bib(body: BibImportIn) -> dict[str, Any]:
        """Create sidecars from pasted/uploaded BibTeX or CSL-JSON."""
        from ..storage import bibtex

        records = bibtex.parse(body.text)
        if not records:
            raise HTTPException(
                status_code=400, detail="no entries found (expected BibTeX or CSL-JSON)")
        tier = body.tier or config.TIER_OPEN
        if tier not in (config.TIER_OPEN, config.TIER_PRIVATE):
            raise HTTPException(status_code=400, detail=f"unknown tier: {tier}")
        out = bibtex.import_records(proj, records, tier=tier)
        _projects().include(proj, out.get("keys") or [])
        return out

    @app.get("/api/papers/{paper_id}/licence")
    def paper_licence(paper_id: str, cached_only: bool = False) -> dict[str, Any]:
        """The paper's licence, for crediting a figure (#105)."""
        from ..core import credits

        _sc, _tier, paper = _resolve(proj, paper_id)
        return credits.licence(proj, paper, allow_network=not cached_only)

    @app.get("/api/credits")
    def list_credits() -> dict[str, Any]:
        from ..core import credits

        return {"credits": credits.load(proj)}

    @app.post("/api/credits")
    def add_credit(body: CreditIn) -> dict[str, Any]:
        from ..core import credits

        _sc, _tier, paper = _resolve(proj, body.paper_id)
        lic = credits.licence(proj, paper, allow_network=False)
        return credits.record(proj, paper, body.figure, body.page, body.label, body.how,
                              lic, body.credit)

    @app.delete("/api/credits")
    def delete_credit(paper_id: str, figure: str) -> dict[str, Any]:
        from ..core import credits

        if not credits.remove(proj, paper_id, figure):
            raise HTTPException(status_code=404, detail="no such credit")
        return {"deleted": figure}

    @app.get("/api/credits/export")
    def export_credits(format: str = "md") -> Response:
        from ..core import credits

        items = credits.load(proj)
        if format == "tex":
            return Response(credits.to_latex(items), media_type="application/x-tex", headers={
                "Content-Disposition": 'attachment; filename="figure-credits.tex"'})
        if format != "md":
            raise HTTPException(status_code=400, detail="format is md or tex")
        return Response(credits.to_markdown(items), media_type="text/markdown", headers={
            "Content-Disposition": 'attachment; filename="figure-credits.md"'})

    # --- experiments and datasets (#158) ------------------------------------------

    def _ex():
        from ..storage import experiments as ex

        return ex

    def _kind(collection: str) -> str:
        if collection not in ("experiments", "datasets"):
            raise HTTPException(status_code=404, detail="not found")
        return "experiment" if collection == "experiments" else "dataset"

    @app.get("/api/experiments/export")
    def export_experiments(format: str = "csv", ids: str = "") -> Response:
        """The log (or the experiments in ``ids``, comma-separated) as CSV or
        Markdown, with pandoc citations for their sources."""
        ex = _ex()
        items = ex.list_items(proj, "experiment")
        if ids:
            want = [i for i in ids.split(",") if i]
            items = [e for e in items if e["id"] in want]
        if format == "csv":
            return Response(ex.to_csv(items), media_type="text/csv", headers={
                "Content-Disposition": 'attachment; filename="experiments.csv"'})
        if format != "md":
            raise HTTPException(status_code=400, detail="format is csv or md")
        lib, cl = ex._library(proj), ex._claims(proj)
        datasets = {d["id"]: d for d in ex.list_items(proj, "dataset")}
        resolved = {e["id"]: ex.resolve(proj, e["links"], lib, cl) for e in items}
        return Response(ex.to_markdown(items, datasets, resolved), media_type="text/markdown",
                        headers={"Content-Disposition": 'attachment; filename="experiments.md"'})

    @app.post("/api/experiments/import")
    def import_experiment(body: dict[str, Any]) -> dict[str, Any]:
        """A run a script wrote (JSON or CSV text): a new experiment, or into
        the one named by ``into``."""
        ex = _ex()
        text = str(body.get("text") or "")
        if len(text) > 2_000_000:
            raise HTTPException(status_code=413, detail="the file is too large (2 MB at most)")
        try:
            fields = ex.parse_import(text, str(body.get("filename") or ""))
        except ex.ExperimentError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        into = str(body.get("into") or "")
        if into:
            old = ex.get(proj, "experiment", into)
            if old is None:
                raise HTTPException(status_code=404, detail=f"no experiment {into}")
            merged = {**old}
            for key in ("settings", "results"):
                if key in fields:
                    new = dict(ex._pairs(fields[key]))
                    merged[key] = [[k, new.pop(k, v)] for k, v in old[key]] + list(new.items())
            for key in ("title", "date", "status", "question", "notes", "table", "datasets"):
                if fields.get(key):
                    merged[key] = fields[key]
            return ex.update(proj, "experiment", into, merged)
        if not fields.get("title"):
            stem = str(body.get("filename") or "").rsplit("/", 1)[-1].rsplit(".", 1)[0]
            fields["title"] = stem or "Imported run"
        fields.setdefault("status", "done")
        return ex.create(proj, "experiment", fields)

    @app.get("/api/uses")
    def experiment_uses(paper_id: str = "", claim_id: str = "") -> dict[str, Any]:
        """Experiments and datasets linked to a paper or a claim."""
        return _ex().uses(proj, paper_id=paper_id, claim_id=claim_id)

    # Explicit routes for each collection, not /api/{collection}: a pattern
    # there would shadow every single-segment route registered after it.
    def _collection_routes(collection: str) -> None:
        kind = _kind(collection)

        def list_items() -> dict[str, Any]:
            ex = _ex()
            items = ex.list_items(proj, kind)
            if kind == "dataset":
                for d in items:
                    d["used_by"] = ex.used_by(proj, d["id"])
            return {collection: items, "statuses": list(ex.STATUSES), "roles": list(ex.LINK_ROLES)}

        def create_item(body: dict[str, Any]) -> dict[str, Any]:
            return _ex().create(proj, kind, body)

        def get_item(item_id: str) -> dict[str, Any]:
            ex = _ex()
            item = ex.get(proj, kind, item_id)
            if item is None:
                raise HTTPException(status_code=404, detail=f"no {kind} {item_id}")
            item["resolved"] = ex.resolve(proj, item["links"])
            item["cite_keys"] = ex.cite_keys(item)
            if kind == "dataset":
                item["used_by"] = ex.used_by(proj, item_id)
            return item

        def put_item(item_id: str, body: dict[str, Any]) -> dict[str, Any]:
            try:
                return _ex().update(proj, kind, item_id, body)
            except KeyError as e:
                raise HTTPException(status_code=404, detail=f"no {kind} {item_id}") from e

        def delete_item(item_id: str) -> dict[str, Any]:
            """To the trash, as a paper or a highlight goes: Undo and Restore put
            it back (with a dataset's links to the experiments that used it)."""
            try:
                m = trash.delete_ex_item(proj, kind, item_id)
            except KeyError as e:
                raise HTTPException(status_code=404, detail=f"no {kind} {item_id}") from e
            return {"deleted": item_id, "entry": m["entry"], "title": m["title"],
                    "used_by": m["used_by"]}

        def item_bib(item_id: str) -> Response:
            """The papers it builds on, as BibTeX, keyed as everywhere else (#59)."""
            from ..storage import bibtex

            ex = _ex()
            item = ex.get(proj, kind, item_id)
            if item is None:
                raise HTTPException(status_code=404, detail=f"no {kind} {item_id}")
            lib = ex._library(proj)
            bib = "\n".join(bibtex.to_bibtex(lib[k]) for k in ex.cite_keys(item) if k in lib)
            return Response(bib, media_type="application/x-bibtex", headers={
                "Content-Disposition": f'attachment; filename="{item_id}-sources.bib"'})

        base = f"/api/{collection}"
        app.get(base)(list_items)
        app.post(base)(create_item)
        app.get(base + "/{item_id}")(get_item)
        app.put(base + "/{item_id}")(put_item)
        app.delete(base + "/{item_id}")(delete_item)
        app.get(base + "/{item_id}/bib")(item_bib)

    # An experiment's own folder (#265), in the project's code folder when there
    # is one: made with an experiment created under a real title (an import),
    # and for one being edited when its title is done (the page asks then, so
    # a title half typed doesn't name a folder).
    def _with_folder(item: dict[str, Any], force: bool = False) -> dict[str, Any]:
        from ..storage import codefolder as cf

        ex = _ex()
        if item.get("folder") or (not force and ex._PLACEHOLDER.match(item["id"])
                                  and item["title"].lower() in ex._DEFAULT_TITLES):
            return item
        try:
            out = cf.make_experiment_folder(proj, proj.active, item)
        except cf.CodeFolderError:
            if force:
                raise
            return item
        return ex.update(proj, "experiment", item["id"], {**item, **out["fields"]})

    @app.post("/api/experiments/{item_id}/folder")
    def make_experiment_folder(item_id: str,
                               body: ExperimentFolderIn | None = None) -> dict[str, Any]:
        """Its folder: made in the project's code folder, or (``path``) a folder or
        repo the person already has."""
        from ..storage import codefolder as cf

        if body is not None and body.path.strip():
            ex = _ex()
            item = ex.get(proj, "experiment", item_id)
            if item is None:
                raise HTTPException(status_code=404, detail=f"no experiment {item_id}")
            try:
                out = cf.use_existing_folder(proj, item, body.path)
            except cf.CodeFolderError as e:
                raise HTTPException(status_code=422, detail=str(e)) from e
            return ex.update(proj, "experiment", item_id, {**item, **out["fields"]})

        ex = _ex()
        item = ex.get(proj, "experiment", item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"no experiment {item_id}")
        if " ".join(item["title"].lower().split()) in ex._DEFAULT_TITLES:
            raise HTTPException(status_code=422,
                                detail="give it a title of its own first: "
                                       "the folder is named after it")
        if ex._PLACEHOLDER.match(item_id):  # a title, but saved while typed: name it now
            item = ex.update(proj, "experiment", item_id, item)
        try:
            return _with_folder(item, force=True)
        except cf.CodeFolderError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/experiments/{item_id}/tree")
    def experiment_tree(item_id: str) -> dict[str, Any]:
        """Its folder, two levels down, for its page."""
        from ..storage import codefolder as cf

        item = _ex().get(proj, "experiment", item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"no experiment {item_id}")
        return cf.tree(proj, item)

    @app.post("/api/experiments/{item_id}/vscode")
    def open_experiment_in_vscode(item_id: str) -> dict[str, Any]:
        """Open its workspace in VS Code (its `code` command, on this machine). Without
        one, ``opened`` is false and the page opens a vscode:// link to ``path``."""
        from ..storage import codefolder as cf

        item = _ex().get(proj, "experiment", item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"no experiment {item_id}")
        try:
            return cf.open_in_vscode(proj, item)
        except cf.CodeFolderError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    _collection_routes("experiments")
    _collection_routes("datasets")

    # --- Notes (#75) ---------------------------------------------------------------

    def _nb() -> Any:
        from ..storage import notes

        return notes

    # --- Writing (#223): the project's manuscript in LaTeX --------------------------

    def _wr() -> Any:
        from ..storage import writing

        return writing

    def _bib_lookup() -> Any:
        from ..storage import bibtex

        lib = _paper_map(proj)

        def lookup(key: str) -> str | None:
            if key not in lib:
                return None
            try:
                return bibtex.to_bibtex(load_sidecar(lib[key][0]))
            except Exception:  # noqa: BLE001 - a broken sidecar is a missing entry
                return None

        return lookup

    def _ms(m: str = "") -> Any:
        """The manuscript asked for (?m=its id), or the last edited one."""
        try:
            return _wr().manuscript(proj, m or None)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no manuscript {m}".strip()) from e

    @app.get("/api/writing")
    def writing_listing(m: str = "") -> dict[str, Any]:
        """The project's manuscripts, and one of them (?m=, else the last edited):
        its files, whether it's been built, and the compiler found."""
        wr = _wr()
        found = wr.manuscripts(proj)
        try:
            ms = wr.manuscript(proj, m or None)
        except KeyError:
            ms = None
        base = wr.listing(ms) if ms is not None else {
            **wr.listing(wr.Manuscript(proj, "none")), "exists": False, "id": "", "files": [],
            "dirs": [], "pdf": False, "folder": str(wr.root(proj))}
        return {**base, "manuscripts": found, "engine_info": wr.engine()}

    @app.post("/api/writing")
    def writing_create(body: WritingNewIn) -> dict[str, Any]:
        """A new manuscript from a template, beside the others."""
        wr = _wr()
        try:
            return wr.create(proj, body.template or "article", body.title or "")
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.post("/api/writing/import")
    async def writing_import(request: Request, title: str = "",
                             filename: str = "") -> dict[str, Any]:
        """A LaTeX project from a .zip (the request body) as a new manuscript."""
        wr = _wr()
        if int(request.headers.get("content-length") or 0) > wr.MAX_IMPORT:
            raise HTTPException(status_code=413, detail="a .zip here is at most 200 MB")
        data = await request.body()
        if len(data) > wr.MAX_IMPORT:
            raise HTTPException(status_code=413, detail="a .zip here is at most 200 MB")
        try:
            return wr.import_zip(proj, data, title, filename)
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    def _snap(ms: Any, reason: str, force: bool = False) -> None:
        """A snapshot for History; never in the way of what was asked."""
        from ..storage import writing_history

        try:
            writing_history.snapshot(ms, reason, force=force)
        except Exception:  # noqa: BLE001 - history is best effort
            pass

    @app.get("/api/writing/history")
    def writing_history_list(m: str = "") -> dict[str, Any]:
        """The manuscript's versions, newest first, with what changed in each."""
        from ..storage import writing_history

        return {"versions": writing_history.listing(_ms(m))}

    @app.post("/api/writing/history")
    def writing_history_save(body: WritingVersionIn, m: str = "") -> dict[str, Any]:
        """Save a version now, with a name."""
        from ..storage import writing_history

        try:
            got = writing_history.snapshot(_ms(m), "manual", label=body.label or "", force=True)
        except writing_history.HistoryError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        return {"saved": got is not None, "version": got}

    @app.get("/api/writing/history/file")
    def writing_history_file(v: str, path: str, m: str = "") -> dict[str, Any]:
        """A file as it was in a version (text null: it wasn't there)."""
        from ..storage import writing_history

        try:
            return {"path": path, "text": writing_history.file_at(_ms(m), v, path)}
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no such version") from e

    @app.post("/api/writing/history/restore")
    def writing_history_restore(v: str, path: str = "", m: str = "") -> dict[str, Any]:
        """Put back a file (or all of them) as in a version; what's there now is
        kept as a version first."""
        from ..storage import writing_history

        try:
            return writing_history.restore(_ms(m), v, path or None)
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no such version or file") from e
        except writing_history.HistoryError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.post("/api/writing/settings")
    def writing_settings(body: WritingSettingsIn, m: str = "") -> dict[str, Any]:
        """A manuscript's TeX engine: auto, pdflatex, xelatex or lualatex."""
        wr = _wr()
        try:
            return wr.set_settings(_ms(m), body.tex)
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    # --- pictures from a run's outputs folder (#242) ---
    @app.get("/api/writing/runs")
    def writing_runs_list() -> dict[str, Any]:
        """The experiments with an outputs folder, to take pictures from."""
        from ..storage import writing_runs

        return {"runs": writing_runs.runs(proj)}

    @app.get("/api/writing/runs/{exp_id}/figures")
    def writing_run_figures(exp_id: str) -> dict[str, Any]:
        """The pictures of a run LaTeX can include (PNG, JPEG, PDF, EPS; SVG shown)."""
        from ..storage import writing_runs

        try:
            return writing_runs.figures(proj, exp_id)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no experiment {exp_id}") from e

    @app.get("/api/writing/runs/{exp_id}/file")
    def writing_run_file(exp_id: str, path: str) -> FileResponse:
        """One picture of a run, to show before importing it."""
        import mimetypes

        from ..storage import writing_runs

        try:
            fp = writing_runs.figure_file(proj, exp_id, path)
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no such picture") from e
        kind = mimetypes.guess_type(fp.name)[0] or "application/octet-stream"
        return FileResponse(fp, media_type=kind, headers={"Cache-Control": "no-store"})

    @app.post("/api/writing/runs/import")
    def writing_run_import(body: WritingRunImportIn, m: str = "") -> dict[str, Any]:
        """Copy pictures of a run into a folder of the manuscript."""
        from ..storage import writing_runs

        ms = _ms(m)
        try:
            return writing_runs.import_figures(proj, ms, body.experiment, body.paths,
                                               body.dest, body.prefix)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"not found: {e.args[0]}") from e
        except writing_runs.RunsError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/writing/runs/sources")
    def writing_run_sources(m: str = "") -> dict[str, Any]:
        """The manuscript's pictures that came from runs: same, changed or gone there."""
        from ..storage import writing_runs

        return {"figures": writing_runs.from_runs(proj, _ms(m))}

    @app.post("/api/writing/runs/update")
    def writing_run_update(body: WritingRunUpdateIn, m: str = "") -> dict[str, Any]:
        """Bring pictures up to date with their runs."""
        from ..storage import writing_runs

        return writing_runs.update(proj, _ms(m), body.files or None)

    @app.get("/api/writing/overview")
    def writing_overview() -> dict[str, Any]:
        """Writing's home page: every manuscript of the project, as a card."""
        wr = _wr()
        return {"manuscripts": wr.overview(proj), "engine_info": wr.engine(),
                "folder": str(wr.root(proj))}

    @app.get("/api/writing/outline")
    def writing_outline(m: str = "") -> dict[str, Any]:
        """The headings across the manuscript's files, and \\refs with no \\label."""
        wr = _wr()
        ms = _ms(m)
        return {"outline": wr.outline(ms), **wr.references(ms)}

    @app.get("/api/writing/search")
    def writing_search(q: str, case: bool = False, regex: bool = False,
                       m: str = "") -> dict[str, Any]:
        """Find in every text file of the manuscript."""
        wr = _wr()
        try:
            return wr.search(_ms(m), q, case, regex)
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/writing/count")
    def writing_count(m: str = "") -> dict[str, Any]:
        """The manuscript's words: total, abstract, body, captions, per section."""
        return _wr().word_count(_ms(m))

    @app.post("/api/writing/title")
    def writing_title(body: WritingTitleIn, m: str = "") -> dict[str, Any]:
        """Rename a manuscript: its \\title, and its folder and address to match."""
        wr = _wr()
        try:
            return wr.retitle(_ms(m), body.title)
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.post("/api/writing/duplicate")
    def writing_duplicate(m: str = "") -> dict[str, Any]:
        """A copy of a manuscript, beside it."""
        return {"id": _wr().duplicate(_ms(m))}

    @app.get("/api/writing/file")
    def writing_read(path: str, m: str = "") -> dict[str, Any]:
        try:
            return {"path": path, "text": _wr().read(_ms(m), path)}
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no file {path}") from e

    @app.put("/api/writing/file")
    def writing_write(body: WritingFileIn, m: str = "") -> dict[str, Any]:
        wr = _wr()
        try:
            wr.write(_ms(m), body.path, body.text)
        except KeyError as e:
            raise HTTPException(status_code=400, detail=f"not a file name here: {body.path}") from e
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        return {"path": body.path, "saved": True}

    @app.post("/api/writing/upload")
    async def writing_upload(path: str, request: Request, m: str = "") -> dict[str, Any]:
        """A picture (or a .sty, …) into the manuscript's folder."""
        wr = _wr()
        if int(request.headers.get("content-length") or 0) > wr.MAX_FILE:
            raise HTTPException(status_code=413, detail="a file here is at most 25 MB")
        try:
            return {"path": wr.put_file(_ms(m), path, await request.body())}
        except KeyError as e:
            raise HTTPException(status_code=400, detail=f"not a file name here: {path}") from e
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.delete("/api/writing/file")
    def writing_remove(path: str, m: str = "") -> dict[str, Any]:
        """A file or folder of the manuscript, to the trash, with Restore."""
        from ..core import trash as trash_mod

        wr = _wr()
        try:
            ms = _ms(m)
            _snap(ms, "before deleting " + path, force=True)
            return trash_mod.delete_writing(ms, path)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no file {path}") from e
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.delete("/api/writing")
    def writing_remove_all(m: str = "") -> dict[str, Any]:
        """A whole manuscript to the trash, with Restore."""
        from ..core import trash as trash_mod

        try:
            return trash_mod.delete_writing(_ms(m), None)
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no manuscript here") from e

    @app.post("/api/writing/folder")
    def writing_folder(path: str, m: str = "") -> dict[str, Any]:
        wr = _wr()
        try:
            return {"path": wr.make_folder(_ms(m), path)}
        except KeyError as e:
            raise HTTPException(status_code=400, detail=f"not a folder name here: {path}") from e
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.post("/api/writing/rename")
    def writing_rename(body: WritingRenameIn, m: str = "") -> dict[str, Any]:
        wr = _wr()
        try:
            ms = _ms(m)
            _snap(ms, f"before renaming {body.src}", force=True)
            out = {"path": wr.rename(ms, body.src, body.dst)}
            from ..storage import writing_runs

            writing_runs.renamed(ms, body.src, body.dst)  # where its pictures came from
            return out
        except KeyError as e:
            raise HTTPException(status_code=400, detail=f"not a name here: {e.args[0]}") from e
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.post("/api/writing/compile")
    def writing_compile(clean: bool = False, m: str = "") -> dict[str, Any]:
        """refs.bib from the library, then the PDF, on this computer. ``clean``
        first throws away the build files (.aux, .bbl, …) a bad run can leave."""
        wr = _wr()
        try:
            ms = _ms(m)
            if clean:
                wr.clean_build(ms)
            out = wr.compile_pdf(ms, _bib_lookup())
            _snap(ms, "compile")  # the text as compiled, for History
            return out
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no manuscript yet") from e
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/writing/pdf")
    def writing_pdf(m: str = "") -> FileResponse:
        try:
            p = _wr().pdf_path(_ms(m))
        except KeyError as e:
            raise HTTPException(status_code=404, detail="not compiled yet") from e
        return FileResponse(str(p), media_type="application/pdf",
                            headers={"Cache-Control": "no-store"})

    @app.get("/api/writing/synctex/source")
    def writing_to_source(page: int, x: float, y: float, m: str = "") -> dict[str, Any]:
        """The source line at a point of the PDF (points from the page's top left)."""
        wr = _wr()
        try:
            return wr.to_source(_ms(m), page, x, y)
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no source line there") from e
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/writing/synctex/pdf")
    def writing_to_pdf(path: str, line: int, m: str = "") -> dict[str, Any]:
        wr = _wr()
        try:
            return wr.to_pdf(_ms(m), path, line)
        except KeyError as e:
            raise HTTPException(status_code=404, detail="that line isn't in the PDF") from e
        except wr.WritingError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/writing/export")
    def writing_export(m: str = "") -> Response:
        """The manuscript's folder as a zip (no build output), e.g. for Overleaf."""
        try:
            data = _wr().zip_bytes(_ms(m))
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no manuscript yet") from e
        return Response(data, media_type="application/zip",
                        headers={"Content-Disposition": 'attachment; filename="writing.zip"'})


    @app.get("/api/notes")
    def list_notes() -> dict[str, Any]:
        """The active project's notes, newest first, and whether pandoc is there."""
        nb = _nb()
        return {"notes": nb.list_notes(proj), "pandoc": nb.pandoc_available(),
                "folder": str(nb.folder(proj))}

    @app.post("/api/notes")
    def create_note(body: NoteIn) -> dict[str, Any]:
        return _nb().create(proj, body.title or "", "ink" if body.kind == "ink" else "md",
                            name=body.name)

    @app.get("/api/notes/{name}")
    def get_note(name: str) -> dict[str, Any]:
        try:
            return _nb().get(proj, name)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no note {name}") from e

    @app.put("/api/notes/{name}")
    def save_note(name: str, body: NoteIn) -> dict[str, Any]:
        nb = _nb()
        try:
            return nb.save(proj, name, body.text, pages=body.pages, title=body.title,
                           base=body.base)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no note {name}") from e
        except nb.NoteChanged as e:
            raise HTTPException(status_code=409, detail=str(e)) from e
        except nb.NotebookError as e:
            raise HTTPException(status_code=413, detail=str(e)) from e

    @app.delete("/api/notes/{name}")
    def delete_note(name: str) -> dict[str, Any]:
        """To the trash, with Restore."""
        from ..core import trash as trash_mod

        try:
            return trash_mod.delete_note(proj, name)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no note {name}") from e

    @app.post("/api/note-assets")
    async def add_note_asset(request: Request, hint: str = "") -> dict[str, Any]:
        """A picture for a note (the request body: PNG, JPEG, WebP or SVG): a
        figure from a paper, a plot from Visualization. Returns its path."""
        nb = _nb()
        if int(request.headers.get("content-length") or 0) > nb.MAX_ASSET:
            raise HTTPException(status_code=413, detail="the picture is too large")
        data = await request.body()
        try:
            return {"path": nb.add_asset(proj, data, request.headers.get("content-type", ""), hint)}
        except nb.NotebookError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.put("/api/note-assets/{file}")
    async def put_sketch(file: str, request: Request) -> dict[str, Any]:
        """A sketch drawn in a note (an SVG keeping its strokes), new or drawn on
        again, or the PNG beside it that LaTeX takes."""
        nb = _nb()
        if int(request.headers.get("content-length") or 0) > nb.MAX_ASSET:
            raise HTTPException(status_code=413, detail="the picture is too large")
        try:
            return {"path": nb.put_sketch(proj, file, await request.body(),
                                          request.headers.get("content-type", ""))}
        except KeyError as e:
            raise HTTPException(status_code=404,
                                detail="a sketch is named sketch….svg or .png") from e
        except nb.NotebookError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/note-assets/{file}")
    def get_note_asset(file: str) -> FileResponse:
        import mimetypes

        try:
            p = _nb().asset_path(proj, file)
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no such picture") from e
        kind = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        # An SVG is shown as a picture, never run as a page.
        return FileResponse(str(p), media_type=kind,
                            headers={"Content-Security-Policy": "script-src 'none'; sandbox"})

    @app.get("/api/notes/{name}/export")
    def export_note(name: str, format: str = "md", style: str = "apa") -> Response:
        """The note as Markdown (as written), the .bib of the papers it cites,
        LaTeX (pandoc: a zip with the .tex, refs.bib and its pictures) or Word
        (pandoc, citations in ``style``). PDF is made in the browser, as printed."""
        from ..storage import bibtex

        nb = _nb()
        try:
            note = nb.get(proj, name)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no note {name}") from e
        lib = _paper_map(proj)
        keys = [k for k in nb.cited_keys(note.get("text") or "") if k in lib]
        bib = "\n".join(bibtex.to_bibtex(load_sidecar(lib[k][0])) for k in keys)
        if note.get("kind") == "ink":
            if format != "json":
                raise HTTPException(status_code=400, detail="a handwritten note exports as json")
            import json as _json

            return Response(_json.dumps(note, ensure_ascii=False, indent=1),
                            media_type="application/json", headers={
                                "Content-Disposition": f'attachment; filename="{name}.ink.json"'})
        if format == "md":
            return Response(note["text"], media_type="text/markdown", headers={
                "Content-Disposition": f'attachment; filename="{name}.md"'})
        if format == "bib":
            return Response(bib, media_type="application/x-bibtex", headers={
                "Content-Disposition": f'attachment; filename="{name}.bib"'})
        if format == "docx":
            from ..core import citestyles

            try:
                csl = citestyles._style_path(proj, style)
            except citestyles.StyleError:
                csl = citestyles._style_path(proj, citestyles.DEFAULT_STYLE)
            try:
                data = nb.docx_bytes(proj, name, bib, csl)
            except nb.NotebookError as e:
                raise HTTPException(status_code=422, detail=str(e)) from e
            return Response(data, media_type="application/vnd.openxmlformats-officedocument"
                            ".wordprocessingml.document", headers={
                                "Content-Disposition": f'attachment; filename="{name}.docx"'})
        if format != "latex":
            raise HTTPException(status_code=400, detail="format is md, bib, latex or docx")
        try:
            data = nb.latex_bundle(proj, name, bib)
        except nb.NotebookError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        return Response(data, media_type="application/zip", headers={
            "Content-Disposition": f'attachment; filename="{name}-latex.zip"'})

    # --- projects (#76) -------------------------------------------------------------

    @app.get("/api/projects")
    def list_projects() -> dict[str, Any]:
        """The projects, with how many papers each holds, and the active one."""
        return _projects().summary(proj)

    def _pid(project_id: str) -> str:
        pm = _projects()
        return pm.MAIN if project_id in (pm.MAIN_ALIAS, "") else project_id

    @app.post("/api/projects")
    def create_project(body: ProjectIn) -> dict[str, Any]:
        pm = _projects()
        try:
            made = pm.create(proj, body.name, body.add or [])
            if body.source is not None and body.bring:
                made["brought"] = pm.copy_into(proj, _pid(body.source), made["id"], body.bring)
            return made
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no project {body.source}") from e
        except pm.ProjectError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/projects/{project_id}/code")
    def project_code(project_id: str, mode: str = "", path: str = "") -> dict[str, Any]:
        """The project's code folder (#264); with ``mode`` (and ``path``), whether
        that setting would work, without changing anything."""
        from ..storage import codefolder as cf

        pid = _pid(project_id)
        try:
            if mode:
                return {"ok": True, "path": str(cf.check(proj, pid, mode, path))}
            return cf.get(proj, pid)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no project {project_id}") from e
        except cf.CodeFolderError as e:
            if mode:
                return {"ok": False, "detail": str(e)}
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.put("/api/projects/{project_id}/code")
    def set_project_code(project_id: str, body: CodeFolderIn) -> dict[str, Any]:
        """Set the code folder: create it (a Git repo by default) or use an existing
        one; README.md, .gitignore and .monallab/project.json are added only where
        missing, and nothing there is changed or deleted."""
        from ..storage import codefolder as cf

        pid = _pid(project_id)
        try:
            if body.mode == "none":
                return cf.clear(proj, pid)
            return cf.set_folder(proj, pid, body.mode, body.path, body.git)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no project {project_id}") from e
        except cf.CodeFolderError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.get("/api/projects/{project_id}/contents")
    def project_contents(project_id: str) -> dict[str, Any]:
        """What a project holds that another can bring in."""
        try:
            return _projects().contents(proj, _pid(project_id))
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no project {project_id}") from e

    @app.post("/api/projects/{project_id}/import")
    def import_into_project(project_id: str, body: ImportIn) -> dict[str, Any]:
        """Bring papers (shared), the table, claims, notes and experiments
        (copies) from another project."""
        pm = _projects()
        what = body.model_dump(exclude={"source"})
        try:
            return pm.copy_into(proj, _pid(body.source), _pid(project_id), what)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no project {e.args[0]}") from e
        except pm.ProjectError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.patch("/api/projects/{project_id}")
    def update_project(project_id: str, body: ProjectIn) -> dict[str, Any]:
        """Rename it, or add and remove papers (they stay in the library)."""
        pm = _projects()
        try:
            return pm.update(proj, _pid(project_id), name=body.name, add=body.add,
                             remove=body.remove)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no project {project_id}") from e
        except pm.ProjectError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e

    @app.delete("/api/projects/{project_id}")
    def delete_project(project_id: str) -> dict[str, Any]:
        """To the trash, with its table, claims, experiments and datasets; its
        papers stay in the library."""
        from ..core import trash as trash_mod

        if _pid(project_id) == _projects().MAIN:
            raise HTTPException(status_code=400, detail="the main project can't be deleted: it "
                                "keeps every paper no other project holds")
        try:
            return trash_mod.delete_project(proj, project_id)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"no project {project_id}") from e

    @app.get("/api/experiments/{item_id}/outputs")
    def experiment_outputs(item_id: str) -> dict[str, Any]:
        """The plots, images and videos in the experiment's outputs folder, for
        Visualization to open (it re-reads this list to pick up new ones)."""
        ex = _ex()
        item = ex.get(proj, "experiment", item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"no experiment {item_id}")
        return {"id": item["id"], "title": item["title"], **ex.list_outputs(proj, item)}

    @app.get("/api/experiments/{item_id}/outputs/files/{rel:path}")
    def experiment_output_file(item_id: str, rel: str) -> FileResponse:
        """One file of the outputs folder; nothing outside it, and only the kinds
        Visualization shows."""
        import mimetypes

        ex = _ex()
        item = ex.get(proj, "experiment", item_id)
        if item is None:
            raise HTTPException(status_code=404, detail=f"no experiment {item_id}")
        try:
            fp = ex.output_file(proj, item, rel)
        except KeyError as e:
            raise HTTPException(status_code=404, detail="no such output") from e
        kind = mimetypes.guess_type(fp.name)[0] or "application/octet-stream"
        # Written while the run goes on: always ask again. These files come from
        # outside the app (a plotting script, a downloaded dataset): an SVG
        # opened on its own must not run script as the app, so they are served
        # sandboxed, and never sniffed as another type.
        return FileResponse(str(fp), media_type=kind, headers={
            "Cache-Control": "no-cache",
            "Content-Security-Policy": "default-src 'none'; img-src data:; "
                                       "style-src 'unsafe-inline'; media-src 'self'; sandbox",
            "X-Content-Type-Options": "nosniff",
        })

    @app.get("/api/zotero/status")
    def zotero_status() -> dict[str, Any]:
        """Whether Zotero's local API answers on this computer (#106)."""
        from ..ingest import zotero

        return zotero.status()

    @app.get("/api/zotero/collections")
    def zotero_collections() -> dict[str, Any]:
        from ..ingest import zotero

        try:
            return {"collections": zotero.collections()}
        except zotero.ZoteroError as e:
            raise HTTPException(status_code=503, detail=str(e)) from e

    @app.post("/api/zotero/import")
    def zotero_import(body: ZoteroImportIn, background: BackgroundTasks) -> dict[str, Any]:
        """Items in the chosen collections, with their PDFs and annotations.
        The imported highlights go into search after the reply, as a saved
        highlight does (keyword at once, by meaning if Ollama answers)."""
        from ..ingest import zotero

        try:
            out = zotero.import_items(proj, body.collections or None, tier=body.tier)
            _projects().include(proj, out.get("papers") or [])
            background.add_task(_index_imported, proj, out.get("papers") or [])
            return out
        except zotero.ZoteroUnavailable as e:
            raise HTTPException(status_code=503, detail=str(e)) from e
        except zotero.ZoteroError as e:
            raise HTTPException(status_code=502, detail=str(e)) from e

    @app.get("/api/matrix")
    def get_matrix() -> dict[str, Any]:
        """The matrix resolved against the library (tag cells computed live)."""
        from ..storage import matrix

        return matrix.build(proj)

    @app.put("/api/matrix/columns")
    def put_matrix_columns(body: MatrixColumnsIn) -> dict[str, Any]:
        """Replace the column list, then return the rebuilt matrix."""
        from ..storage import matrix

        data = matrix.load(proj)
        data["columns"] = [c.model_dump() for c in body.columns]
        matrix.save(proj, data)
        return matrix.build(proj)

    @app.put("/api/matrix/cells/{paper_id}/{column_id}")
    def put_matrix_cell(paper_id: str, column_id: str, body: MatrixCellIn) -> dict[str, Any]:
        """Set a manual cell value; an empty value clears it (back to derived)."""
        from ..storage import matrix

        _resolve(proj, paper_id)  # reject ids that aren't real papers
        try:
            matrix.set_cell(proj, paper_id, column_id, body.value)
        except KeyError:
            raise HTTPException(status_code=404, detail=f"unknown column: {column_id}") from None
        return matrix.build(proj)

    @app.get("/api/matrix/export")
    def export_matrix(format: str = "csv") -> Response:
        """Download the matrix as CSV, Markdown or LaTeX."""
        from ..storage import matrix

        fmt = format.lower()
        if fmt not in matrix.EXPORTERS:
            raise HTTPException(
                status_code=400,
                detail=f"unknown format: {format} (use {', '.join(matrix.EXPORTERS)})",
            )
        text = matrix.EXPORTERS[fmt](matrix.build(proj))
        return Response(
            content=text,
            media_type=matrix.MEDIA_TYPES[fmt],
            headers={"Content-Disposition": f'attachment; filename="matrix.{fmt}"'},
        )

    # --- claims (#102) ---------------------------------------------------------

    @app.get("/api/claims")
    def get_claims() -> dict[str, Any]:
        """Claims with their evidence resolved, and highlights tagged ``claim``
        that aren't a claim yet."""
        from ..storage import claims
        from ..storage import experiments as ex_mod

        built = claims.build(proj)
        by_claim = ex_mod.uses_by_claim(proj)  # #158: the runs that test each claim
        for c in built.get("claims", []):
            c["uses"] = by_claim.get(c["id"], {"experiments": [], "datasets": []})
        return built

    @app.put("/api/claims")
    def put_claims(body: dict[str, Any]) -> dict[str, Any]:
        """Replace the claims document (question, claims in order, links), then
        return it resolved. The client keeps the whole document; one user."""
        from ..storage import claims

        saved = claims.save(proj, body)
        out = claims.build(proj)
        if saved.get("kept"):
            out["kept"] = saved["kept"]  # an unreadable claims.json, set aside
        return out

    @app.get("/api/claims/export")
    def export_claims(format: str = "md") -> Response:
        """The review outline as Markdown (pandoc citations) or LaTeX (\\cite)."""
        from ..storage import claims

        fmt = format.lower()
        if fmt not in claims.EXPORTERS:
            known = ", ".join(claims.EXPORTERS)
            raise HTTPException(status_code=400,
                                detail=f"unknown format: {format} (use {known})")
        text = claims.EXPORTERS[fmt](claims.build(proj))
        return Response(content=text, media_type=claims.MEDIA_TYPES[fmt],
                        headers={"Content-Disposition": f'attachment; filename="outline.{fmt}"'})

    @app.get("/api/papers/{paper_id}")
    def get_paper(paper_id: str) -> dict[str, Any]:
        sc, tier, paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        data = paper.to_dict()
        data["tier"] = tier
        data["has_pdf"] = pdf.exists()
        from ..storage import claims as claims_mod

        data["claims"] = claims_mod.for_paper(proj, paper.paper_id)  # #102
        from ..storage import experiments as ex_mod

        data["uses"] = ex_mod.uses(proj, paper_id=paper.paper_id)  # #158
        # Tells the client to load the repaired copy up front (one fetch) when we
        # already know this PDF needed repairing on a previous open.
        data["pdf_repaired"] = _has_fresh_repair(proj, paper_id, pdf)
        return data

    @app.patch("/api/papers/{paper_id}")
    def update_paper(paper_id: str, body: PaperPatch) -> dict[str, Any]:
        """Edit paper-level fields: the reading status (#62), the detected
        figures taken off the list (#182), and how it cites."""
        sc, tier, paper = _resolve(proj, paper_id)
        if body.cite_format is not None:
            paper.cite_format = _cite_format(body.cite_format)
        if body.status is not None:
            status = body.status.strip().lower()
            if status and status not in config.READING_STATUSES:
                raise HTTPException(
                    status_code=400,
                    detail=f"unknown status: {body.status} "
                           f"(use one of {', '.join(config.READING_STATUSES)}, or empty to clear)",
                )
            paper.status = status
        if body.hidden_figures is not None:
            keys = [k.strip() for k in body.hidden_figures]
            bad = [k for k in keys if not re.fullmatch(r"\d{1,5}\|.{1,80}", k)]
            if bad or len(keys) > 1000:
                raise HTTPException(
                    status_code=422,
                    detail="hidden_figures: each entry is \"page|label\" (e.g. \"3|Figure 2\")",
                )
            paper.hidden_figures = list(dict.fromkeys(keys))  # once each, in order
        save_sidecar(paper, sc)
        return _paper_summary(paper, tier, sc.with_suffix(".pdf").exists())

    @app.put("/api/papers/{paper_id}/digitized")
    def put_digitized(paper_id: str, body: dict[str, Any]) -> dict[str, Any]:
        """Save one figure's digitized data (#101): its calibration and series."""
        from ..core import digitize

        sc, _tier, paper = _resolve(proj, paper_id)
        try:
            entry = digitize.clean(body)
            paper.digitized = digitize.upsert(paper.digitized, entry)
        except digitize.DigitizeError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        save_sidecar(paper, sc)
        return entry

    @app.delete("/api/papers/{paper_id}/digitized")
    def delete_digitized(paper_id: str, figure: str) -> dict[str, Any]:
        sc, _tier, paper = _resolve(proj, paper_id)
        kept = [e for e in paper.digitized if e.get("figure") != figure]
        if len(kept) == len(paper.digitized):
            raise HTTPException(status_code=404, detail=f"nothing digitized for {figure}")
        paper.digitized = kept
        save_sidecar(paper, sc)
        return {"deleted": figure}

    # --- deleting, into a recoverable trash (#81) ---------------------------
    # Ids go through _resolve (only papers found on disk); trash entries are
    # found by listing the trash. Deleting for good (emptying it, one entry,
    # or a shorter retention) is offered here too; the page asks first.

    @app.get("/api/papers/{paper_id}/delete-plan")
    def delete_plan(paper_id: str, pdf_only: bool = False) -> dict[str, Any]:
        """What a delete would move, for the confirmation shown first."""
        from ..core import trash

        _resolve(proj, paper_id)
        return trash.plan(proj, paper_id, pdf_only=pdf_only)

    def _trash_delete(paper_id: str, pdf_only: bool) -> dict[str, Any]:
        from ..core import trash

        _resolve(proj, paper_id)
        try:
            return trash.delete(proj, paper_id, pdf_only=pdf_only)
        except trash.NothingToDelete as e:
            raise HTTPException(status_code=404, detail=str(e)) from e

    @app.post("/api/papers/{paper_id}/pdf/fetch")
    def fetch_pdf(paper_id: str) -> dict[str, Any]:
        """Download a missing PDF from arXiv or OpenAlex (#113), on request only.

        404: nowhere to look (no arXiv id or DOI); 409: it already has one;
        502: the lookup or the download failed, with the reason.
        """
        from ..ingest import pdffetch

        sc, _tier, paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        if pdf.exists():
            raise HTTPException(status_code=409, detail="this paper already has its PDF")
        if not pdffetch.can_fetch(paper):
            raise HTTPException(status_code=404, detail="no arXiv id or DOI to look it up by")
        try:
            got = pdffetch.fetch(paper, pdf)
        except pdffetch.FetchError as e:
            raise HTTPException(status_code=502, detail=str(e)) from None
        save_sidecar(paper, sc)
        return {"paper_id": paper_id, "has_pdf": True, **got}

    @app.delete("/api/papers/{paper_id}/pdf")
    def delete_pdf(paper_id: str) -> dict[str, Any]:
        """Move the paper's PDF to the trash; the sidecar and highlights stay."""
        return _trash_delete(paper_id, pdf_only=True)

    @app.delete("/api/papers/{paper_id}")
    def delete_paper(paper_id: str) -> dict[str, Any]:
        """Move the paper (PDFs and sidecar) to the trash; drop it from the index."""
        return _trash_delete(paper_id, pdf_only=False)

    @app.get("/api/trash/settings")
    def trash_settings() -> dict[str, Any]:
        """How long the trash keeps things (0: until emptied by hand)."""
        from ..core import trash as trash_mod

        return {"days": trash_mod.retention(proj), "default": config.TRASH_DAYS}

    @app.put("/api/trash/settings")
    def set_trash_settings(body: TrashSettingsIn) -> dict[str, Any]:
        """Choose how long the trash keeps things. A shorter time deletes the
        entries already older than it, so the page asks first: ``dry_run``
        answers how many would go without changing anything."""
        from ..core import trash as trash_mod
        from ..storage import settings as settings_mod

        gone = trash_mod.would_purge(proj, body.days)
        if body.dry_run:
            return {"days": trash_mod.retention(proj), "would_delete": gone}
        try:
            settings_mod.set_trash_days(proj, body.days)
        except ValueError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        deleted = len(trash_mod.purge_expired(proj))
        return {"days": body.days, "deleted": deleted}

    @app.delete("/api/trash")
    def empty_trash() -> dict[str, Any]:
        """Empty the trash: every entry deleted for good. The page confirms first."""
        from ..core import trash as trash_mod

        return trash_mod.empty(proj)

    @app.delete("/api/trash/{entry}")
    def delete_trash_entry(entry: str) -> dict[str, Any]:
        """Delete one trash entry for good. The page confirms first."""
        from ..core import trash as trash_mod

        try:
            return trash_mod.empty(proj, entry)
        except trash_mod.TrashError as e:
            raise HTTPException(status_code=404, detail=str(e)) from e

    @app.get("/api/trash")
    def list_trash() -> list[dict[str, Any]]:
        from ..core import trash

        return trash.list_trash(proj)

    @app.post("/api/trash/{entry}/restore")
    def restore_trash(entry: str) -> dict[str, Any]:
        """Put a trash entry's files back. 409, moving nothing, on a conflict."""
        from ..core import trash

        try:
            return trash.restore(proj, entry)
        except trash.UnknownEntry as e:
            raise HTTPException(status_code=404, detail=f"no trash entry: {entry}") from e
        except trash.RestoreConflict as e:
            raise HTTPException(status_code=409, detail=str(e)) from e
        except trash.TrashError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e

    @app.get("/api/papers/{paper_id}/pdf")
    def get_pdf(paper_id: str, repair: bool = False) -> FileResponse:
        sc, _tier, _paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        if not pdf.exists():
            raise HTTPException(status_code=404, detail="no PDF for this paper")
        if repair:
            pdf = _repaired_pdf(proj, paper_id, pdf)
        return FileResponse(str(pdf), media_type="application/pdf")

    @app.get("/api/papers/{paper_id}/annotated.pdf")
    def annotated_pdf(paper_id: str) -> Response:
        """A copy of the PDF with the paper's highlights and ink marks as PDF
        annotations (#124). The original file is only read."""
        import json

        from ..core import pdfexport

        sc, _tier, paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        if not pdf.exists():
            raise HTTPException(status_code=404, detail="no PDF for this paper")
        try:
            # A damaged PDF's repaired copy, when there is one (#197): the same
            # pages, without pypdf rebuilding the broken xref on every export.
            data, counts = pdfexport.annotated_pdf(_readable_pdf(proj, paper_id, pdf),
                                                   paper.highlights)
        except pdfexport.ExportError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        name = pdfexport.export_name(paper_id)
        return Response(data, media_type="application/pdf", headers={
            "Content-Disposition": f'attachment; filename="{name}"',
            "X-Monal-Export": json.dumps(counts),
            "Cache-Control": "no-store",
        })

    @app.get("/api/papers/{paper_id}/citations")
    def get_citations(paper_id: str) -> dict[str, Any]:
        """Parsed bibliography, for mapping in-text markers to entries.

        Cached against the PDF's mtime, so the parse cost is paid once.
        """
        from ..ingest import citations

        sc, _tier, paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        if not pdf.exists():
            return {"style": "none", "entries": [], "format": paper.cite_format}
        bib = citations.bibliography(proj, paper_id, _readable_pdf(proj, paper_id, pdf),
                                     prefer=paper.cite_format)
        return {**bib, "format": paper.cite_format}

    @app.get("/api/papers/{paper_id}/outline")
    def get_outline(paper_id: str) -> dict[str, Any]:
        """Section outline: the PDF's bookmarks, or headings detected from text.

        Cached against the PDF's mtime, so the page scan is paid once.
        """
        from ..ingest import outline as outline_mod

        sc, _tier, paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        if not pdf.exists():
            return {"source": "none", "sections": []}
        return outline_mod.outline(proj, paper_id, _readable_pdf(proj, paper_id, pdf),
                                   title=paper.title)

    @app.get("/api/papers/{paper_id}/arxiv")
    def check_arxiv(paper_id: str) -> dict[str, Any]:
        """Is a newer arXiv version out? (#66)

        Manual only — nothing checks on a timer or on page load. Always 200:
        a lookup failure is reported, not raised.
        """
        from ..ingest import arxiv

        _sc, _tier, paper = _resolve(proj, paper_id)
        return arxiv.check(paper)

    @app.post("/api/papers/{paper_id}/arxiv/update")
    def update_arxiv(paper_id: str) -> dict[str, Any]:
        """Fetch the newest version, keeping the old PDF, and move highlights.

        The previous PDF is archived beside the new one rather than replaced,
        and no highlight is ever deleted: ones whose text can't be found are
        left untouched and returned for review.
        """
        from ..ingest import arxiv

        sc, _tier, paper = _resolve(proj, paper_id)
        info = arxiv.check(paper)
        if not info["known"]:
            raise HTTPException(status_code=400, detail="not an arXiv paper")
        if info["error"]:
            raise HTTPException(status_code=502, detail=info["error"])

        pdf = sc.with_suffix(".pdf")
        version = info["latest"]
        url = arxiv.pdf_url(info["arxiv_id"], version)
        tmp = pdf.with_suffix(f".v{version}.download")
        try:
            # Saved as bytes and never executed, like any downloaded PDF.
            openalex_mod = __import__("monallab.ingest.openalex", fromlist=["x"])
            openalex_mod.download_pdf(url, tmp)
        except Exception as e:  # noqa: BLE001
            tmp.unlink(missing_ok=True)
            raise HTTPException(status_code=502, detail=f"download failed: {e}") from None

        archived = ""
        if pdf.exists():
            old_name = pdf.with_suffix(f".v{paper.arxiv_version or 'prev'}.pdf")
            pdf.replace(old_name)
            archived = old_name.name
        tmp.replace(pdf)

        report = arxiv.migrate(paper.highlights, arxiv.page_texts(pdf))
        paper.arxiv_id = info["arxiv_id"]
        paper.arxiv_version = version
        paper.source_pdf = pdf.name
        save_sidecar(paper, sc)
        return {"paper_id": paper_id, "version": version,
                "archived_pdf": archived, "migration": report}

    @app.get("/api/papers/{paper_id}/figures")
    def get_figures(paper_id: str) -> dict[str, Any]:
        """Figure and table captions for a paper (#63), cached by PDF mtime."""
        from ..ingest import figures as figures_mod

        sc, _tier, _paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        if not pdf.exists():
            return {"figures": []}
        return figures_mod.figures(proj, paper_id, _readable_pdf(proj, paper_id, pdf))

    @app.get("/api/papers/{paper_id}/citegraph")
    def get_citegraph(paper_id: str, cached_only: bool = False) -> dict[str, Any]:
        """References and citing papers for one paper (#61).

        Always 200: a lookup failure comes back as `error` so the panel can
        explain itself rather than the reader breaking.
        """
        from ..ingest import citegraph

        _resolve(proj, paper_id)  # 404 for an id that isn't a real paper
        return citegraph.graph(proj, paper_id, allow_network=not cached_only)

    @app.get("/api/suggested")
    def get_suggested(limit: int = 25, refresh: bool = False) -> list[dict[str, Any]]:
        """Papers the library cites but doesn't hold, most co-cited first.

        Cache-only by default, so opening the panel never fires a burst of
        lookups; `refresh=true` is the explicit "go and fetch".
        """
        from ..ingest import citegraph

        return citegraph.suggestions(proj, limit=limit, allow_network=refresh)

    @app.get("/api/map")
    def get_map(refresh: bool = False) -> dict[str, Any]:
        """The library's topic map (#104): points, labelled clusters, gaps.

        Cached until a paper's text changes; `refresh=true` recomputes. Never
        touches the network for suggestions (cache only), and falls back to a
        word-overlap map when Ollama is down: the response's `mode` and
        `message` say which map you got.
        """
        from ..core import topicmap
        from ..ingest import citegraph
        from ..llm.embeddings import embed

        try:
            suggested = citegraph.suggestions(proj, allow_network=False)
        except Exception:  # noqa: BLE001 — the map must not fail on #61
            suggested = []
        return topicmap.build(proj, embed=embed, suggestions=suggested, refresh=refresh)

    @app.post("/api/citations/resolve")
    def resolve_citation(body: CitationQuery) -> dict[str, Any]:
        """Look a reference string up in OpenAlex (disk-cached).

        Always 200: the reader must never block on the network, so a failure
        comes back as found=false and the card falls back to the raw string.
        """
        from ..ingest import citations

        rec = citations.resolve(proj, body.query, allow_network=not body.cached_only)
        if rec.get("found"):
            rec["in_library"] = rec.get("paper_id") in _paper_map(proj)
            rec["bibtex"] = citations.to_bibtex(rec)
        return rec

    @app.post("/api/citations/add")
    def add_citation(body: CitationQuery) -> dict[str, Any]:
        """Add a resolved citation to the library (the `monal fetch` path).

        Open-access tier only, like the CLI: never writes into private/.
        """
        from ..ingest import citations, citegraph, openalex

        if body.openalex_id:
            # Already identified (#113): its record, from the cache the Suggested
            # and citation-graph views filled, else from OpenAlex. Searching for
            # it again by title and author missed real papers and matched wrong
            # ones ("Gated Graph Sequence Neural Networks" -> a paper you have).
            wid = openalex.short_id(body.openalex_id)
            try:
                recs = citegraph.records_by_ids(proj, [wid], allow_network=True)
            except openalex.OpenAlexError as e:
                raise HTTPException(
                    status_code=503, detail=f"could not reach OpenAlex ({e})") from None
            if not recs:
                raise HTTPException(status_code=404, detail=f"OpenAlex has no work {wid}")
            rec = recs[0]
        else:
            if not body.query.strip():
                raise HTTPException(status_code=400, detail="give a query or an openalex_id")
            rec = citations.resolve(proj, body.query)
            if not rec.get("found"):
                if rec.get("error") and not rec.get("cached"):
                    # Offline is not "no such paper": say so, and it can be retried.
                    raise HTTPException(status_code=503, detail=rec["error"])
                raise HTTPException(status_code=404, detail="could not resolve this citation")

        pid = rec["paper_id"]
        proj.open_access.mkdir(parents=True, exist_ok=True)
        sc_dest = proj.open_access / f"{pid}.json"
        pdf_dest = proj.open_access / f"{pid}.pdf"

        # Preserve highlights if this paper is somehow already present.
        paper = load_sidecar(sc_dest) if sc_dest.exists() else Paper(paper_id=pid)
        paper.title = rec.get("title") or paper.title
        paper.authors = rec.get("authors") or paper.authors
        paper.year = rec.get("year") or paper.year
        paper.doi = rec.get("doi") or paper.doi
        paper.venue = rec.get("venue") or paper.venue
        paper.access_tier = config.TIER_OPEN

        pdf_note = "metadata only"
        if not pdf_dest.exists():
            # The same search as "Download PDF" (#113): arXiv, the record's own
            # links, then every copy OpenAlex lists. Saved as untrusted bytes.
            from ..ingest import pdffetch

            try:
                got = pdffetch.fetch(paper, pdf_dest,
                                     extra_urls=(rec.get("pdf_url") or "", rec.get("oa_url") or ""))
                pdf_note = f"pdf -> {pdf_dest.name} ({got['source']})"
            except pdffetch.FetchError as e:
                pdf_note = f"no pdf ({e})"
        save_sidecar(paper, sc_dest)
        _projects().include(proj, [pid])
        return {"paper_id": pid, "title": paper.title, "pdf": pdf_note,
                "has_pdf": pdf_dest.exists()}

    # --- adding a paper from the app (#143) -----------------------------------

    @app.get("/api/add/find")
    def add_find(q: str = "") -> dict[str, Any]:
        """Look up a title, author, DOI, arXiv id, OpenAlex id or Scholar link."""
        from ..ingest import addpaper, openalex

        try:
            return addpaper.find(proj, q)
        except addpaper.AddError as e:
            raise HTTPException(status_code=400, detail=str(e)) from None
        except openalex.OpenAlexError as e:
            raise HTTPException(status_code=503, detail=f"could not reach OpenAlex ({e})") from None

    @app.post("/api/add/pdf")
    async def add_pdf_upload(request: Request) -> dict[str, Any]:
        """Keep an uploaded PDF (the request body) until it is confirmed, and say
        what it is: its DOI, arXiv id and title, read from the file alone."""
        from ..ingest import addpaper

        limit = addpaper.MAX_PDF_BYTES
        too_big = f"the file is over {limit // (1024 * 1024)} MB"
        try:
            if int(request.headers.get("content-length") or 0) > limit:
                raise HTTPException(status_code=413, detail=too_big)
        except ValueError:
            raise HTTPException(status_code=400, detail="bad Content-Length") from None
        # Read at most the limit, whatever the header says: a chunked upload has
        # no Content-Length, and would otherwise be read into memory whole.
        data = bytearray()
        async for chunk in request.stream():
            data += chunk
            if len(data) > limit:
                raise HTTPException(status_code=413, detail=too_big)
        try:
            token = addpaper.stage(proj, bytes(data))
        except addpaper.AddError as e:
            raise HTTPException(status_code=400, detail=str(e)) from None
        found = addpaper.identify(addpaper.staged(proj, token))
        return {"token": token, "found": found}

    @app.post("/api/add/pdf/{token}")
    def add_pdf_confirm(token: str, body: AddPdfIn) -> dict[str, Any]:
        """Add the uploaded PDF as a new paper, or attach it to one without a PDF.
        A paper already in the library is reported (``exists``), not overwritten."""
        from ..ingest import addpaper, openalex

        try:
            upload = addpaper.staged(proj, token)
        except addpaper.AddError as e:
            raise HTTPException(status_code=404, detail=str(e)) from None

        if body.attach_to:
            sc, _tier, paper = _resolve(proj, body.attach_to)
            pdf = sc.with_suffix(".pdf")
            if pdf.exists():
                raise HTTPException(status_code=409, detail=f"{paper.paper_id} already has a PDF")
            upload.replace(pdf)
            paper.source_pdf = pdf.name
            save_sidecar(paper, sc)
            _projects().include(proj, [paper.paper_id], fresh=False)
            return {"paper_id": paper.paper_id, "title": paper.title, "attached": True}

        title = " ".join(body.title.split())
        if not title:
            raise HTTPException(status_code=400, detail="give the paper a title")
        if body.tier not in (config.TIER_OPEN, config.TIER_PRIVATE):
            raise HTTPException(status_code=400, detail=f"unknown tier: {body.tier}")
        authors = [" ".join(a.split()) for a in body.authors if a.strip()]
        pid = openalex.citation_key(title, authors, body.year)
        known = _paper_map(proj).get(pid)
        if known is not None:
            # In the library already: into this project, and still where it was.
            _projects().include(proj, [pid], fresh=False)
            return {"exists": pid, "has_pdf": known[0].with_suffix(".pdf").exists()}
        dest = proj.private if body.tier == config.TIER_PRIVATE else proj.open_access
        dest.mkdir(parents=True, exist_ok=True)
        paper = Paper(paper_id=pid, title=title, authors=authors, year=body.year,
                      venue=body.venue.strip(), doi=body.doi.strip(), access_tier=body.tier,
                      cite_format=_cite_format(body.cite_format))
        from ..ingest import arxiv

        aid, version = arxiv.extract_id(paper)
        if aid:
            paper.arxiv_id, paper.arxiv_version = aid, version
        pdf = dest / f"{pid}.pdf"
        upload.replace(pdf)
        paper.source_pdf = pdf.name
        save_sidecar(paper, dest / f"{pid}.json")
        _projects().include(proj, [pid])
        return {"paper_id": pid, "title": title, "tier": body.tier}

    # --- citation styles (#156) ---------------------------------------------------

    @app.get("/api/cite-styles")
    def cite_styles() -> dict[str, Any]:
        """The styles to choose from: bundled, then the project's styles/*.csl."""
        from ..core import citestyles

        return {"styles": citestyles.list_styles(proj), "default": citestyles.DEFAULT_STYLE,
                "folder": str(proj.root / "styles")}

    @app.post("/api/cite")
    def cite(body: CiteFormatIn) -> dict[str, Any]:
        """Format papers or works in a style, as plain text and as HTML (for a
        paste that keeps the italics). Volume, issue and pages, which the
        library doesn't keep, come from OpenAlex by DOI, cached."""
        from ..core import citestyles

        papers = _paper_map(proj)
        recs: list[tuple[str, dict[str, Any]]] = []
        for pid in body.paper_ids:
            if pid not in papers:
                raise HTTPException(status_code=404, detail=f"no paper {pid}")
            p = load_sidecar(papers[pid][0])
            recs.append((pid, {"title": p.title, "authors": p.authors, "year": p.year,
                               "venue": p.venue, "doi": p.doi}))
        for i, w in enumerate(body.works):
            recs.append((f"work{i + 1}", w.model_dump()))
        if not recs:
            raise HTTPException(status_code=422, detail="nothing to format")
        # Lookups in parallel: a first bibliography of a large library asks
        # OpenAlex once per paper with a DOI (cached from then on).
        from concurrent.futures import ThreadPoolExecutor

        def filled(rec: dict[str, Any]) -> dict[str, Any]:
            return citestyles.with_biblio(proj, rec, allow_network=not body.cached_only)

        with ThreadPoolExecutor(max_workers=8) as pool:
            done = list(pool.map(filled, [rec for _rid, rec in recs]))
        items = [citestyles.csl_item(rid, rec) for (rid, _r), rec in zip(recs, done)]
        try:
            if body.bibliography:
                entries = citestyles.format_bibliography(proj, body.style, items)
            else:
                entries = [citestyles.format_one(proj, body.style, it) for it in items]
        except citestyles.StyleError as e:
            raise HTTPException(status_code=404, detail=str(e)) from e
        except citestyles.CiteprocMissing as e:
            raise HTTPException(status_code=503, detail=str(e)) from e
        return {
            "style": body.style,
            "entries": entries,
            "text": "\n".join(e["text"] for e in entries),
            "html": "".join(f"<p>{e['html']}</p>" for e in entries),
        }

    # --- citations linked by hand ---------------------------------------------

    @app.post("/api/papers/{paper_id}/cite-links")
    def add_cite_link(paper_id: str, body: CiteLinkIn) -> dict[str, Any]:
        """Keep an in-text citation that detection missed, so it is a marker
        from now on. Rects are page fractions, as for highlights."""
        sc, _tier, paper = _resolve(proj, paper_id)
        for r in body.rects:
            if not (0 <= r.x <= 1 and 0 <= r.y <= 1 and 0 < r.w <= 1 and 0 < r.h <= 1):
                raise HTTPException(status_code=422,
                                    detail="rects are fractions of the page (0 to 1)")
        taken = {c.get("id") for c in paper.cite_links}
        n = len(paper.cite_links) + 1
        while f"c_{n:04d}" in taken:
            n += 1
        link = {"id": f"c_{n:04d}", "page": body.page,
                "rects": [r.model_dump() for r in body.rects], "text": body.text.strip(),
                "refs": [r.model_dump() for r in body.refs]}
        paper.cite_links.append(link)
        save_sidecar(paper, sc)
        return link

    @app.delete("/api/papers/{paper_id}/cite-links/{link_id}")
    def delete_cite_link(paper_id: str, link_id: str) -> dict[str, Any]:
        sc, _tier, paper = _resolve(proj, paper_id)
        kept = [c for c in paper.cite_links if c.get("id") != link_id]
        if len(kept) == len(paper.cite_links):
            raise HTTPException(status_code=404, detail=f"no linked citation {link_id}")
        paper.cite_links = kept
        save_sidecar(paper, sc)
        return {"deleted": link_id}

    @app.post("/api/papers/{paper_id}/highlights")
    def add_highlight(
        paper_id: str, body: HighlightIn, background: BackgroundTasks
    ) -> dict[str, Any]:
        sc, _tier, paper = _resolve(proj, paper_id)
        if body.kind not in HIGHLIGHT_KINDS:
            raise HTTPException(status_code=400, detail="kind must be \"text\" or \"ink\"")
        if body.kind == "ink":
            # A mark is its strokes: no text, and a note is optional.
            if body.page is None or body.page < 1:
                raise HTTPException(status_code=400, detail="an ink mark needs its page")
            if body.text.strip():
                raise HTTPException(status_code=400, detail="an ink mark has no text; use note")
            strokes, box = _ink(body.strokes)
            h = Highlight(
                id=paper.next_highlight_id(trash.trashed_highlight_ids(proj, paper.paper_id)),
                text="",
                page=body.page,
                note=body.note,
                color=body.color,
                tags=normalize_tags(body.tags),
                rects=[box],
                kind="ink",
                strokes=strokes,
                # A note makes it worth listing; otherwise as the client asks.
                listed=body.listed or bool(body.note.strip()),
            )
            paper.highlights.append(h)
            save_sidecar(paper, sc)
            background.add_task(_sync_index, paper, h)
            return {"id": h.id, "n_highlights": _n_listed(paper),
                    "rects": h.rects, "strokes": h.strokes, "listed": h.listed}
        if body.strokes:
            raise HTTPException(status_code=400,
                                detail="strokes belong to an ink mark (kind \"ink\")")
        if not body.text.strip() and not body.note.strip():
            raise HTTPException(status_code=400, detail="text or note required")
        def clamp(v: float) -> float:
            return max(0.0, min(1.0, v))

        h = Highlight(
            id=paper.next_highlight_id(trash.trashed_highlight_ids(proj, paper.paper_id)),
            text=dehyphenate(body.text),
            page=body.page,
            note=body.note,
            color=body.color,
            tags=normalize_tags(body.tags),
            rects=[
                {"x": clamp(r.x), "y": clamp(r.y), "w": clamp(r.w), "h": clamp(r.h)}
                for r in body.rects
            ],
            latex=body.latex.strip(),
            latex_source=_latex_source(body.latex_source, body.latex.strip()),
            opacity=_opacity(body.opacity),
        )
        paper.highlights.append(h)
        save_sidecar(paper, sc)
        background.add_task(_sync_index, paper, h)
        return {"id": h.id, "n_highlights": _n_listed(paper)}

    @app.patch("/api/papers/{paper_id}/highlights/{highlight_id}")
    def update_highlight(
        paper_id: str, highlight_id: str, body: HighlightPatch, background: BackgroundTasks
    ) -> dict[str, Any]:
        """Edit a highlight's note and/or tags.

        PATCH semantics: a field left out (None) is untouched, so sending only
        `tags` can't wipe the note. An empty string/list clears explicitly.
        """
        sc, _tier, paper = _resolve(proj, paper_id)
        h = next((x for x in paper.highlights if x.id == highlight_id), None)
        if h is None:
            raise HTTPException(status_code=404, detail=f"unknown highlight: {highlight_id}")
        if body.kind is not None and body.kind != h.kind:
            raise HTTPException(status_code=400,
                                detail=f"a highlight's kind can't change (it is {h.kind})")
        if body.strokes is not None:
            if h.kind != "ink":
                raise HTTPException(status_code=400, detail="only an ink mark has strokes")
            h.strokes, box = _ink(body.strokes)
            h.rects = [box]
        if body.listed is not None:
            if h.kind != "ink":
                raise HTTPException(status_code=400,
                                    detail="only an ink mark can be kept off the lists")
            h.listed = body.listed
        if body.rects is not None:
            if h.kind == "ink":
                raise HTTPException(status_code=400,
                                    detail="an ink mark's box comes from its strokes")
            for r in body.rects:
                if not (0 <= r.x <= 1 and 0 <= r.y <= 1 and 0 < r.w <= 1 and 0 < r.h <= 1):
                    raise HTTPException(status_code=422,
                                        detail="rects are fractions of the page (0 to 1)")
            h.rects = [r.model_dump() for r in body.rects]
        if body.note is not None:
            h.note = body.note
            if h.kind == "ink" and h.note.strip():
                h.listed = True  # a mark you wrote a note on is a highlight
        if body.tags is not None:
            h.tags = normalize_tags(body.tags)
        if body.latex is not None:
            h.latex = body.latex.strip()
            # Editing the LaTeX without saying where it came from is a manual
            # correction, so it can no longer claim to be from source or OCR.
            h.latex_source = _latex_source(body.latex_source or "", h.latex)
        elif body.latex_source is not None:
            h.latex_source = _latex_source(body.latex_source, h.latex)
        if not h.latex:
            h.latex_source = ""
        save_sidecar(paper, sc)
        background.add_task(_sync_index, paper, h)
        out = {"id": h.id, "note": h.note, "tags": h.tags, "latex": h.latex,
               "latex_source": h.latex_source}
        if h.kind == "ink":
            out.update(kind="ink", strokes=h.strokes, rects=h.rects, listed=h.listed)
        elif body.rects is not None:
            out["rects"] = h.rects
        return out

    @app.get("/api/latex/status")
    def latex_status() -> dict[str, Any]:
        """Whether equation OCR is installed here (#64).

        Gates the OCR path in the UI, so it must be quick and must never fail:
        "off" is a normal answer, not an error. The arXiv-source path and
        manual entry work either way.
        """
        from ..llm import latexocr

        return latexocr.status()

    @app.get("/api/papers/{paper_id}/equations")
    def paper_equations(paper_id: str) -> dict[str, Any]:
        """Every equation in the paper's arXiv LaTeX source (#64).

        Fetches the e-print once, when first asked, then serves the cache.
        "source": "none" (200) for a paper with no arXiv source; 502 when the
        download fails, e.g. offline.
        """
        from ..ingest import equations
        from ..ingest.arxiv import ArxivError

        sc, _tier, paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        try:
            return equations.source_equations(proj, paper_id, paper, pdf if pdf.exists() else None)
        except ArxivError as e:
            raise HTTPException(status_code=502, detail=str(e)) from e

    @app.post("/api/papers/{paper_id}/equations/match")
    def match_equation(paper_id: str, body: EquationMatchIn) -> dict[str, Any]:
        """The arXiv-source LaTeX for a selected region, if there is one.

        Always 200: "source": "none" with a reason (not on arXiv, offline, no
        confident match) tells the client to fall back to OCR or manual entry.
        """
        from ..ingest import equations
        from ..ingest.arxiv import ArxivError

        sc, _tier, paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        try:
            src = equations.source_equations(proj, paper_id, paper, pdf if pdf.exists() else None)
        except ArxivError as e:
            return {"source": "none", "reason": f"arXiv source unavailable: {e}"}
        if src["source"] != "arxiv":
            return {"source": "none", "reason": src["reason"]}
        found = equations.match(src["equations"], page=body.page, number=body.number,
                                text=body.text)
        eq = found["equation"]
        if eq is None:
            return {"source": "none", "reason": "no equation in the source matched this region"}
        row = found["row"]
        latex = row["latex"] if row else eq["latex"]
        return {
            "source": "arxiv",
            "latex": latex,
            "katex": latex if row else eq["katex"],
            "number": row["number"] if row else (eq["numbers"][0] if eq["numbers"] else ""),
            "label": eq["label"],
            "by": found["by"],
            "score": found["score"],
            "macros": src["macros"],
        }

    @app.post("/api/papers/{paper_id}/equations/ocr")
    def ocr_equation(paper_id: str, body: EquationOcrIn) -> dict[str, Any]:
        """Recognise one cropped equation locally (#64). No network request.

        503 (not 500) when the optional engine isn't installed: the feature is
        off, which the client reports as such rather than as a failure.
        """
        import base64

        from ..ingest import equations
        from ..llm import latexocr

        sc, _tier, _paper = _resolve(proj, paper_id)
        pdf = sc.with_suffix(".pdf")
        pdf_or_none = pdf if pdf.exists() else None
        key = (equations.bbox_key(body.page, body.bbox.model_dump())
               if body.page is not None and body.bbox is not None else "")
        if key:
            hit = equations.cached_ocr(proj, paper_id, pdf_or_none, key)
            if hit:
                return {"source": "ocr", **hit, "cached": True}

        raw = body.image.strip()
        if raw.startswith("data:"):
            _header, _, raw = raw.partition(",")
        try:
            image = base64.b64decode(raw, validate=True)
        except (ValueError, TypeError) as e:
            raise HTTPException(status_code=400, detail=f"image is not valid base64: {e}") from e
        if len(image) > latexocr.MAX_IMAGE_BYTES:
            raise HTTPException(status_code=413, detail="image too large")
        try:
            result = latexocr.to_latex(image)
        except latexocr.LatexOcrUnavailable as e:
            raise HTTPException(status_code=503, detail=str(e)) from e
        except latexocr.LatexOcrError as e:
            raise HTTPException(status_code=422, detail=str(e)) from e
        if key:
            equations.store_ocr(proj, paper_id, pdf_or_none, key, result)
        return {"source": "ocr", **result, "cached": False}

    @app.get("/api/tags")
    def list_tags() -> dict[str, Any]:
        """The default vocabulary plus every tag already in use, with counts.

        Backs the tag picker (suggestions) and the highlights filter.
        """
        counts: dict[str, int] = {}
        for sc, _tier in proj.iter_scope():
            try:
                paper = load_sidecar(sc)
            except Exception:
                continue
            for h in paper.highlights:
                if not h.in_lists:
                    continue
                for t in h.tags:
                    counts[t] = counts.get(t, 0) + 1
        used = [{"tag": t, "count": n} for t, n in
                sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))]
        return {"vocabulary": list(config.RESEARCH_TAGS), "used": used}

    @app.delete("/api/papers/{paper_id}/highlights/{highlight_id}")
    def delete_highlight(
        paper_id: str, highlight_id: str, permanent: bool = False
    ) -> dict[str, Any]:
        """Move a highlight to the trash (30 days, then gone) and out of search.

        Returns the trash entry, so the page can offer Undo, and the paper's
        new count. ``permanent`` skips the trash: Ctrl+Z on a mark just made.
        """
        from ..core import trash

        _sc, _tier, paper = _resolve(proj, paper_id)
        try:
            return trash.delete_highlight(proj, paper.paper_id, highlight_id, keep=not permanent)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=f"unknown highlight: {highlight_id}") from e

    @app.get("/api/search")
    def search(q: str, mode: str = "semantic", k: int = 8, tier: str | None = None):
        """Search highlights. Search by meaning falls back to keyword search,
        and says why, when it can't run: Ollama off ("ollama") or nothing
        indexed by meaning yet ("no-vectors").

        ``{"results": [...], "mode": "semantic"|"keyword", "fallback": null|str,
        "note": str, "indexed": n}``; ``indexed`` 0 means a Reindex is due.
        """
        from ..llm.embeddings import EmbeddingError
        from ..storage.index import connect, search_keyword, search_semantic

        # One index for the library; a project's search keeps its papers' hits,
        # asking for more so it still gets k of them.
        keep = proj.scope()
        want = k if keep is None else max(k * 6, 60)
        db = connect(proj.index_db)
        try:
            indexed = db.execute("SELECT COUNT(*) FROM highlights").fetchone()[0]
            vectors = db.execute("SELECT COUNT(*) FROM vec_highlights").fetchone()[0]
            used, fallback, note, rows = mode, None, "", []
            if q.strip():
                if mode != "keyword" and indexed and not vectors:
                    used, fallback = "keyword", "no-vectors"
                elif mode != "keyword":
                    try:
                        rows = search_semantic(db, q, k=want, tier=tier)
                    except EmbeddingError as e:
                        used, fallback, note = "keyword", "ollama", str(e)
                if used == "keyword":
                    rows = search_keyword(db, q, k=want, tier=tier)
        finally:
            db.close()
        if keep is not None:
            rows = [r for r in rows if r[0] in keep][:k]
        results = [
            {
                "paper_id": r[0], "title": r[1], "text": r[2], "note": r[3],
                "page": r[4], "tags": r[5], "tier": r[6], "score": r[7], "id": r[8],
            }
            for r in rows
        ]
        return {"results": results, "mode": "keyword" if used == "keyword" else "semantic",
                "fallback": fallback, "note": note, "indexed": indexed}

    @app.post("/api/reindex")
    def reindex() -> dict[str, Any]:
        """Rebuild the index. Keyword search is built even when Ollama is off;
        then ``vectors`` is 0 and ``note`` says why."""
        from ..storage.index import connect, rebuild_index

        db = connect(proj.index_db)
        try:
            return rebuild_index(db, proj)
        finally:
            db.close()

    @app.get("/api/status")
    def service_status() -> dict[str, Any]:
        """What the app depends on, in one place: Ollama, the search index, the
        library on disk. Read-only and quick (Ollama is asked with a short
        timeout)."""
        from ..core import trash as trash_mod
        from ..llm import embeddings
        from ..storage.index import embed_payload

        listed = 0
        papers = 0
        for sidecar, _tier in proj.iter_sidecars():
            papers += 1
            try:
                listed += sum(1 for h in load_sidecar(sidecar).highlights
                              if h.in_lists and embed_payload(h))
            except (OSError, ValueError):
                continue
        index = {"highlights": listed, "keyword": 0, "vectors": 0, "error": "",
                 "outdated": False}
        try:
            from ..storage.index import connect, embedding_outdated

            db = connect(proj.index_db)
            try:
                index["keyword"] = db.execute("SELECT COUNT(*) FROM highlights").fetchone()[0]
                index["vectors"] = db.execute("SELECT COUNT(*) FROM vec_highlights").fetchone()[0]
                # Vectors made before the model's task prefixes (#116).
                index["outdated"] = embedding_outdated(db)
            finally:
                db.close()
        except Exception as e:  # noqa: BLE001  (sqlite-vec missing, unreadable file)
            index["error"] = str(e)
        return {
            "version": __version__,
            "ollama": embeddings.status(),
            "index": index,
            "library": {"root": str(proj.root), "literature": str(proj.literature),
                        "papers": papers, "index_file": str(proj.index_db)},
            "trash_days": trash_mod.retention(proj),
            "trash_items": len(trash_mod.list_trash(proj)),
        }

    # Static frontend (mounted last so it doesn't shadow /api routes).
    if STATIC_DIR.exists():
        app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")

    return app
