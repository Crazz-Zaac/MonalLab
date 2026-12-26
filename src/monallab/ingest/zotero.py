"""Import from Zotero (#106): items, their PDFs and their annotations, read
from Zotero 7's local API on this computer. No cloud calls: the API is served
by the Zotero app itself at ``http://127.0.0.1:23119/api/``, and is off until
you turn it on (Zotero → Settings → Advanced → "Allow other applications on
this computer to communicate with Zotero").

What comes across, one way (Zotero → MonalLab), on demand:

* **items** in the chosen collections (or the whole library) become papers,
  or refresh the paper you already have (matched by DOI, arXiv id or title);
* **the PDF** of each item is copied in when the paper has none;
* **annotations** become highlights: highlights and underlines with their
  text, notes, image (area) and ink annotations, each with its page, colour,
  comment (as the note) and tags. Positions come from Zotero (PDF points),
  turned into the reader's page fractions; one without a usable position is
  found by its text when the page is opened (see the reader).

Re-importing updates rather than duplicates. ``.monal/zotero.json`` remembers
which Zotero item went to which paper and which annotations came in, so an
annotation you deleted in MonalLab is not brought back. Your own edits win:
a note you wrote is kept; text, page, position and colour follow Zotero.
"""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from .. import config

BASE = "http://127.0.0.1:23119/api"
TIMEOUT = 15
PAGE = 100  # items per request, the API's maximum
STATE_FILE = "zotero.json"

ENABLE_HELP = ('In Zotero 7, open Settings → Advanced and tick "Allow other '
               'applications on this computer to communicate with Zotero", then try again.')

# Zotero's eight annotation colours. Those with a close MonalLab colour take
# its name, so they filter and look like the rest of your highlights; the
# others keep Zotero's colour.
ZOTERO_COLORS = {"#ffd400": "yellow", "#5fb236": "green", "#2ea8e5": "blue",
                 "#f19837": "orange", "#e56eee": "pink"}
_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")
_ARXIV = re.compile(r"(?:arxiv[:\s/]*|arxiv\.org/(?:abs|pdf)/)(\d{4}\.\d{4,5})", re.I)


class ZoteroError(RuntimeError):
    """Something went wrong talking to Zotero; the message says what to do."""


class ZoteroUnavailable(ZoteroError):
    """Zotero isn't running, or its local API is off."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason  # "not_running" or "api_off"


# --- talking to the local API ---------------------------------------------------

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None  # a file's redirect is to a file:// URL: read it, don't follow


# Zotero is on this computer: never through a proxy from the environment.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)


def _request(path: str, params: dict[str, Any] | None = None) -> tuple[int, Any, bytes]:
    url = f"{BASE}{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"Zotero-API-Version": "3"})
    try:
        with _opener.open(req, timeout=TIMEOUT) as r:
            return r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read() or b""
    except (urllib.error.URLError, OSError) as e:
        raise ZoteroUnavailable(
            "not_running",
            "Zotero isn't running (nothing answers on 127.0.0.1:23119). Open Zotero 7 "
            "and try again.") from e


def _json(path: str, params: dict[str, Any] | None = None) -> Any:
    status, _headers, body = _request(path, params)
    if status in (403, 404) and path.startswith("/users/"):
        # Zotero answers, but its local API is off (it's off by default).
        raise ZoteroUnavailable("api_off", "Zotero is running, but its local API is off. "
                                + ENABLE_HELP)
    if status != 200:
        raise ZoteroError(f"Zotero answered {status} for {path}")
    try:
        return json.loads(body.decode("utf-8") or "null")
    except ValueError as e:
        raise ZoteroError(f"Zotero sent something that isn't JSON for {path}") from e


def _all(path: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Every result of a list request, a page at a time."""
    out: list[dict[str, Any]] = []
    start = 0
    while True:
        batch = _json(path, {**(params or {}), "limit": PAGE, "start": start})
        if not isinstance(batch, list):
            raise ZoteroError(f"Zotero sent an unexpected answer for {path}")
        out.extend(batch)
        if len(batch) < PAGE:
            return out
        start += PAGE


def status() -> dict[str, Any]:
    """Whether Zotero's local API answers, and if not, how to turn it on."""
    try:
        _json("/users/0/collections", {"limit": 1})
    except ZoteroUnavailable as e:
        return {"ok": False, "reason": e.reason, "message": str(e)}
    except ZoteroError as e:
        return {"ok": False, "reason": "error", "message": str(e)}
    return {"ok": True}


def collections() -> list[dict[str, Any]]:
    """Every collection, in tree order: {key, name, parent, depth, items}."""
    raw = _all("/users/0/collections")
    rows = [{"key": c.get("key", ""), "name": (c.get("data") or {}).get("name", ""),
             "parent": (c.get("data") or {}).get("parentCollection") or "",
             "items": (c.get("meta") or {}).get("numItems")} for c in raw]
    by_parent: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        by_parent.setdefault(r["parent"] or "", []).append(r)
    keys = {r["key"] for r in rows}
    out: list[dict[str, Any]] = []

    def walk(parent: str, depth: int) -> None:
        for r in sorted(by_parent.get(parent, []), key=lambda r: r["name"].lower()):
            out.append({**r, "depth": depth})
            walk(r["key"], depth + 1)

    walk("", 0)
    # A collection whose parent isn't listed (shouldn't happen): at the top.
    for r in rows:
        if r["parent"] and r["parent"] not in keys:
            out.append({**r, "depth": 0})
    return out


def _attachment_pdf(att: dict[str, Any]) -> Path | None:
    """Where an attachment's PDF is on this computer, if it is."""
    data = att.get("data") or {}
    raw_path = data.get("path") or ""
    if raw_path and not raw_path.startswith(("storage:", "attachments:")):
        p = Path(raw_path)
        if p.is_file():
            return p
    for suffix in ("/file/view/url", "/file"):
        try:
            code, headers, body = _request(f"/users/0/items/{att['key']}{suffix}")
        except ZoteroUnavailable:
            return None
        url = ""
        if code in (301, 302, 303, 307, 308):
            url = headers.get("Location", "")
        elif code == 200 and suffix.endswith("/url"):
            url = body.decode("utf-8", "replace").strip()
        if url.startswith("file://"):
            p = Path(urllib.parse.unquote(urllib.parse.urlparse(url).path))
            if p.is_file():
                return p
    return None


# --- items to records -------------------------------------------------------------

def _authors(data: dict[str, Any]) -> list[str]:
    out = []
    for c in data.get("creators") or []:
        if c.get("creatorType") not in (None, "author", "contributor", "presenter",
                                         "programmer", "inventor"):
            continue
        name = c.get("name") or " ".join(x for x in (c.get("firstName"), c.get("lastName")) if x)
        if name.strip():
            out.append(name.strip())
    return out


def item_record(item: dict[str, Any]) -> dict[str, Any]:
    """A Zotero item's metadata in the shape the BibTeX import uses."""
    data = item.get("data") or {}
    year = None
    m = re.search(r"\b(1[5-9]\d\d|20\d\d)\b", data.get("date") or "")
    if m:
        year = int(m.group(1))
    venue = next((data[k] for k in ("publicationTitle", "proceedingsTitle", "conferenceName",
                                     "bookTitle", "repository", "university", "websiteTitle")
                  if data.get(k)), "")
    arxiv = ""
    for text in (data.get("extra") or "", data.get("url") or "", data.get("archiveID") or ""):
        m = _ARXIV.search(text)
        if m:
            arxiv = m.group(1)
            break
    doi = (data.get("DOI") or "").strip().lower().removeprefix("https://doi.org/")
    if not doi:
        m = re.search(r"^DOI:\s*(10\.\S+)", data.get("extra") or "", re.I | re.M)
        doi = m.group(1).lower() if m else ""
    return {"key": data.get("citationKey") or "", "title": (data.get("title") or "").strip(),
            "authors": _authors(data), "year": year, "venue": venue.strip(), "doi": doi,
            "arxiv_id": arxiv}


def _norm_title(t: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (t or "").lower())


# --- annotations to highlights ----------------------------------------------------

def _tags(tags: list[str]) -> list[str]:
    """As the app keeps tags: trimmed, lower case, each once, in order."""
    out: list[str] = []
    for raw in tags:
        tag = " ".join(str(raw).split()).lower()
        if tag and tag not in out:
            out.append(tag)
    return out


def _color(c: str | None) -> str:
    c = (c or "").lower()
    if c in ZOTERO_COLORS:
        return ZOTERO_COLORS[c]
    return c if _HEX.match(c) else "yellow"


def _rects(frame: Any, rects: list[Any]) -> list[dict[str, float]]:
    out = []
    for r in rects or []:
        if not (isinstance(r, (list, tuple)) and len(r) == 4):
            continue
        try:
            x1, y1, x2, y2 = (float(v) for v in r)
        except (TypeError, ValueError):
            continue
        (ax, ay), (bx, by) = frame.fraction(x1, y1), frame.fraction(x2, y2)
        x0, y0 = max(0.0, min(ax, bx)), max(0.0, min(ay, by))
        w, h = min(1.0, max(ax, bx)) - x0, min(1.0, max(ay, by)) - y0
        if w > 0 and h > 0:
            out.append({k: round(v, 5) for k, v in (("x", x0), ("y", y0), ("w", w), ("h", h))})
    return out


def _ink_strokes(frame: Any, pos: dict[str, Any], color: str) -> list[dict[str, Any]]:
    from ..core import ink

    width = float(pos.get("width") or 2) / frame.view_width
    strokes = []
    for path in pos.get("paths") or []:
        pts = []
        for i in range(0, len(path) - 1, 2):
            fx, fy = frame.fraction(float(path[i]), float(path[i + 1]))
            pts.append([min(max(fx, 0.0), 1.0), min(max(fy, 0.0), 1.0)])
        if pts:
            strokes.append({"tool": "pen", "color": color, "width": min(max(width, 0.0005),
                                                                         ink.MAX_WIDTH),
                            "points": pts[: ink.MAX_POINTS]})
    return ink.clean_strokes(strokes) if strokes else []


def annotation_fields(ann: dict[str, Any], frames: list[Any]) -> dict[str, Any] | None:
    """A Zotero annotation as highlight fields, or None for one with nothing in
    it (an image or note annotation with no comment, say)."""
    from ..core import ink

    data = ann.get("data") or {}
    kind = data.get("annotationType") or ""
    text = (data.get("annotationText") or "").strip()
    comment = (data.get("annotationComment") or "").strip()
    try:
        pos = json.loads(data.get("annotationPosition") or "{}")
    except ValueError:
        pos = {}
    page_index = pos.get("pageIndex")
    page = page_index + 1 if isinstance(page_index, int) else None
    frame = frames[page - 1] if page and 0 < page <= len(frames) else None
    color = _color(data.get("annotationColor"))
    tags = _tags([t.get("tag", "") for t in data.get("tags") or [] if isinstance(t, dict)])
    out: dict[str, Any] = {"page": page, "note": comment, "color": color, "tags": tags,
                           "created_at": data.get("dateAdded") or ""}
    if kind == "ink":
        hex_color = (data.get("annotationColor") or "#000000").lower()
        if frame is None or not _HEX.match(hex_color):
            return None
        try:
            strokes = _ink_strokes(frame, pos, hex_color)
        except ink.InkError:
            return None
        if not strokes:
            return None
        return {**out, "kind": "ink", "text": "", "strokes": strokes,
                "rects": [ink.bounding_rect(strokes)], "listed": bool(comment)}
    if kind in ("highlight", "underline"):
        if not text and not comment:
            return None
        rects = _rects(frame, pos.get("rects")) if frame is not None else []
        return {**out, "kind": "text", "text": text, "rects": rects}
    if kind in ("note", "text", "image"):
        if not comment and not text:
            return None
        rects = _rects(frame, pos.get("rects")) if frame is not None else []
        return {**out, "kind": "text", "text": text, "rects": rects}
    return None


# --- the import -------------------------------------------------------------------

def _state_path(project: Any) -> Path:
    return project.root / config.INDEX_DIR / STATE_FILE


def _load_state(project: Any) -> dict[str, Any]:
    try:
        st = json.loads(_state_path(project).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        st = {}
    return {"items": dict(st.get("items") or {}), "annotations": dict(st.get("annotations") or {})}


def _save_state(project: Any, st: dict[str, Any]) -> None:
    p = _state_path(project)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(st, indent=1, sort_keys=True), encoding="utf-8")
    tmp.replace(p)


def _frames(pdf: Path | None) -> list[Any]:
    if pdf is None:
        return []
    from pypdf import PdfReader

    from ..core.pdfexport import PageFrame

    try:
        return [PageFrame(p) for p in PdfReader(str(pdf)).pages]
    except Exception:  # a damaged PDF: annotations are placed by their text later
        return []


def import_items(project: Any, collection_keys: list[str] | None = None, *,
                 tier: str | None = None) -> dict[str, Any]:
    """Import the items in ``collection_keys`` (None: the whole library), with
    their PDFs and annotations. Returns counts for the UI and the CLI."""
    from ..core import trash
    from ..schemas import Highlight, Paper, load_sidecar, save_sidecar
    from ..storage import bibtex

    dest_tier = tier or config.TIER_OPEN
    if dest_tier not in (config.TIER_OPEN, config.TIER_PRIVATE):
        raise ZoteroError(f"unknown tier: {dest_tier}")
    dest = project.private if dest_tier == config.TIER_PRIVATE else project.open_access
    dest.mkdir(parents=True, exist_ok=True)

    items: dict[str, dict[str, Any]] = {}
    if collection_keys:
        for ck in collection_keys:
            for it in _all(f"/users/0/collections/{urllib.parse.quote(ck)}/items/top"):
                items.setdefault(it.get("key", ""), it)
    else:
        for it in _all("/users/0/items/top"):
            items.setdefault(it.get("key", ""), it)

    # What's in the library already, to match an item to its paper.
    papers: dict[str, tuple[Path, Paper]] = {}
    by_doi: dict[str, str] = {}
    by_arxiv: dict[str, str] = {}
    by_title: dict[str, str] = {}
    for sc, _tier in project.iter_sidecars():
        p = load_sidecar(sc)
        papers[p.paper_id] = (sc, p)
        if p.doi:
            by_doi[p.doi.lower()] = p.paper_id
        if p.arxiv_id:
            by_arxiv[p.arxiv_id.split("v")[0]] = p.paper_id
        if p.title:
            by_title[_norm_title(p.title)] = p.paper_id

    st = _load_state(project)
    counts = {"items": 0, "created": 0, "updated": 0, "pdfs": 0, "highlights_added": 0,
              "highlights_updated": 0, "skipped_items": 0, "papers": []}
    for key, item in items.items():
        data = item.get("data") or {}
        if data.get("itemType") in ("attachment", "note", "annotation") or not key:
            continue
        rec = item_record(item)
        if not (rec["title"] or rec["authors"]):
            counts["skipped_items"] += 1
            continue
        counts["items"] += 1
        pid = st["items"].get(key)
        if pid not in papers:
            pid = (by_doi.get(rec["doi"]) if rec["doi"] else None) \
                or (by_arxiv.get(rec["arxiv_id"]) if rec["arxiv_id"] else None) \
                or by_title.get(_norm_title(rec["title"]))
        if pid in papers:
            sc, paper = papers[pid]
            counts["updated"] += 1
        else:
            pid = bibtex._key_for(rec)
            n = 2
            while pid in papers or (dest / f"{pid}.json").exists():
                pid = f"{bibtex._key_for(rec)}-{n}"
                n += 1
            sc, paper = dest / f"{pid}.json", Paper(paper_id=pid, access_tier=dest_tier)
            counts["created"] += 1
        # Metadata: fill what's missing, don't overwrite what you have.
        paper.title = paper.title or rec["title"]
        paper.authors = paper.authors or rec["authors"]
        paper.year = paper.year or rec["year"]
        paper.doi = paper.doi or rec["doi"]
        paper.venue = paper.venue or rec["venue"]
        paper.arxiv_id = paper.arxiv_id or rec["arxiv_id"]
        st["items"][key] = pid

        # The PDF, and the annotations on it.
        children = _all(f"/users/0/items/{urllib.parse.quote(key)}/children")
        pdfs = [c for c in children if (c.get("data") or {}).get("itemType") == "attachment"
                and (c.get("data") or {}).get("contentType") == "application/pdf"]
        own_pdf = sc.with_suffix(".pdf")
        zotero_pdf: Path | None = None
        anns: list[dict[str, Any]] = []
        for att in pdfs:
            found = [a for a in _all(f"/users/0/items/{urllib.parse.quote(att['key'])}/children")
                     if (a.get("data") or {}).get("itemType") == "annotation"]
            path = _attachment_pdf(att)
            if zotero_pdf is None and path is not None:
                zotero_pdf = path
            # The annotations of the PDF we use, or of the first one that has any.
            if found and (not anns or path == zotero_pdf):
                anns = found
                if path is not None:
                    zotero_pdf = path
        if zotero_pdf is not None and not own_pdf.exists():
            try:
                own_pdf.write_bytes(zotero_pdf.read_bytes())  # copied, never run
                paper.source_pdf = own_pdf.name
                counts["pdfs"] += 1
            except OSError:
                pass
        # Zotero's positions are in its PDF's points; the page boxes come from it.
        frames = _frames(zotero_pdf or (own_pdf if own_pdf.exists() else None))

        trashed = set(trash.trashed_highlight_ids(project, pid)) if sc.exists() else set()
        by_id = {h.id: h for h in paper.highlights}
        for ann in anns:
            akey = ann.get("key") or ""
            fields = annotation_fields(ann, frames)
            if not akey or fields is None:
                continue
            hid = f"z_{akey}"
            h = by_id.get(hid)
            if h is None:
                if akey in st["annotations"] or hid in trashed:
                    continue  # came in before and you deleted it: stays deleted
                h = Highlight(id=hid, text=fields["text"], page=fields["page"],
                              note=fields["note"], color=fields["color"],
                              tags=list(fields["tags"]), rects=fields["rects"],
                              kind=fields["kind"])
                if fields["created_at"]:
                    h.created_at = fields["created_at"]
                if fields["kind"] == "ink":
                    h.strokes = fields["strokes"]
                    h.listed = fields["listed"]
                paper.highlights.append(h)
                by_id[hid] = h
                counts["highlights_added"] += 1
            else:
                before = (h.text, h.page, h.rects, h.color, h.strokes, h.note, h.tags)
                h.text, h.page, h.color = fields["text"], fields["page"], fields["color"]
                if fields["rects"]:
                    h.rects = fields["rects"]
                if fields["kind"] == "ink":
                    h.strokes = fields["strokes"]
                h.note = h.note or fields["note"]  # a note you wrote stays
                h.tags = _tags([*h.tags, *fields["tags"]])
                if before != (h.text, h.page, h.rects, h.color, h.strokes, h.note, h.tags):
                    counts["highlights_updated"] += 1
            st["annotations"][akey] = pid
        save_sidecar(paper, sc)
        papers[pid] = (sc, paper)
        counts["papers"].append(pid)
    _save_state(project, st)
    return counts
