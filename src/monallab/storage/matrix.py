"""The literature matrix: papers × user-defined columns (#60).

A survey table — papers down the side, comparison dimensions across the top.
Two things make it more than a spreadsheet:

* A column can be **bound to a highlight tag**, so the cell fills itself from
  that paper's highlights carrying the tag. Tag a passage ``dataset`` while
  reading and it shows up in the Dataset column.
* Derived cells are computed on read, never stored, so the table follows the
  highlights instead of going stale. A typed value is stored and *overrides*
  the derived one, because a human correction should win.

Stored at ``<root>/matrix.json``: plain, diffable JSON meant to be committed
(see config.MATRIX_FILE for why it is not under literature/ or .monal/).
"""
from __future__ import annotations

import csv
import io
import json
import re
from typing import Any

from ..core.text import dehyphenate
from ..schemas import load_sidecar

SCHEMA_VERSION = 1
JOIN = "; "  # between several highlights in one derived cell


def empty() -> dict[str, Any]:
    return {"schema_version": SCHEMA_VERSION, "columns": [], "cells": {}}


def _clean_column(raw: Any, used_ids: set[str]) -> dict[str, Any] | None:
    """Validate one incoming column; returns None if it isn't usable."""
    if not isinstance(raw, dict):
        return None
    name = " ".join(str(raw.get("name") or "").split())
    if not name:
        return None
    cid = str(raw.get("id") or "").strip() or re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    cid = cid or "col"
    base, n = cid, 2
    while cid in used_ids:  # ids address stored cells, so they must be unique
        cid = f"{base}-{n}"
        n += 1
    used_ids.add(cid)
    tag = raw.get("tag")
    tag = " ".join(str(tag).split()).lower() or None if tag else None
    return {"id": cid, "name": name, "tag": tag}


def normalize(data: Any) -> dict[str, Any]:
    """Coerce anything on disk (or from a client) into a valid matrix.

    The file is meant to be hand-edited, so it must survive being wrong.
    """
    if not isinstance(data, dict):
        return empty()
    used: set[str] = set()
    columns = []
    for raw in data.get("columns") or []:
        col = _clean_column(raw, used)
        if col:
            columns.append(col)
    known = {c["id"] for c in columns}
    cells: dict[str, dict[str, str]] = {}
    for pid, row in (data.get("cells") or {}).items():
        if not isinstance(row, dict):
            continue
        kept = {
            cid: str(val) for cid, val in row.items()
            if cid in known and str(val).strip()  # drop blanks and dead columns
        }
        if kept:
            cells[str(pid)] = kept
    return {"schema_version": SCHEMA_VERSION, "columns": columns, "cells": cells}


def load(project: Any) -> dict[str, Any]:
    path = project.matrix_file
    try:
        return normalize(json.loads(path.read_text(encoding="utf-8")))
    except FileNotFoundError:
        return empty()
    except (OSError, ValueError):
        # A corrupt or unreadable file must not take the whole view down.
        return empty()


def save(project: Any, data: dict[str, Any]) -> dict[str, Any]:
    clean = normalize(data)
    project.matrix_file.write_text(
        json.dumps(clean, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return clean


def _derive(paper: Any, tag: str) -> tuple[str, list[dict[str, Any]]]:
    """Cell value and sources from a paper's highlights carrying `tag`."""
    hits = [h for h in paper.highlights if h.in_lists and tag in (h.tags or [])]
    sources = [
        {"id": h.id, "page": h.page, "text": dehyphenate(h.text or h.note)}
        for h in hits
    ]
    value = JOIN.join(s["text"] for s in sources if s["text"])
    return value, sources


def build(project: Any) -> dict[str, Any]:
    """The matrix resolved against the library: one row per paper.

    Each cell carries where its value came from, so the UI can show provenance
    and link a derived value back to the highlight it came from.
    """
    data = load(project)
    columns = data["columns"]
    rows: list[dict[str, Any]] = []
    for sidecar, tier in project.iter_sidecars():
        try:
            paper = load_sidecar(sidecar)
        except Exception:  # noqa: BLE001 — one bad sidecar must not break the table
            continue
        stored = data["cells"].get(paper.paper_id, {})
        cells: dict[str, Any] = {}
        for col in columns:
            manual = stored.get(col["id"], "")
            derived, sources = ("", [])
            if col["tag"]:
                derived, sources = _derive(paper, col["tag"])
            cells[col["id"]] = {
                "value": manual or derived,
                # "manual" wins over "tag" so an explicit correction sticks.
                "source": "manual" if manual else ("tag" if derived else ""),
                "derived": derived,
                "highlights": sources,
            }
        rows.append({
            "paper_id": paper.paper_id,
            "title": paper.title,
            "authors": paper.authors,
            "year": paper.year,
            "tier": tier,
            "cells": cells,
        })
    rows.sort(key=lambda r: ((r["year"] or 0), (r["title"] or "").lower()))
    return {"schema_version": SCHEMA_VERSION, "columns": columns, "rows": rows}


def set_cell(project: Any, paper_id: str, column_id: str, value: str) -> dict[str, Any]:
    """Store (or clear, with an empty value) one manual cell override."""
    data = load(project)
    if column_id not in {c["id"] for c in data["columns"]}:
        raise KeyError(column_id)
    row = data["cells"].setdefault(paper_id, {})
    if value.strip():
        row[column_id] = value
    else:
        row.pop(column_id, None)  # clearing restores the derived value
        if not row:
            data["cells"].pop(paper_id, None)
    return save(project, data)


# --- exports -----------------------------------------------------------------

def _paper_label(row: dict[str, Any]) -> str:
    first = (row["authors"] or [""])[0]
    surname = first.split()[-1] if first else row["paper_id"]
    year = row["year"] or "n.d."
    return f"{surname} {year}"


def _table(built: dict[str, Any]) -> tuple[list[str], list[list[str]]]:
    header = ["Paper"] + [c["name"] for c in built["columns"]]
    body = [
        [_paper_label(r)] + [r["cells"][c["id"]]["value"] for c in built["columns"]]
        for r in built["rows"]
    ]
    return header, body


def to_csv(built: dict[str, Any]) -> str:
    header, body = _table(built)
    buf = io.StringIO()
    # QUOTE_MINIMAL + the csv module handles embedded commas/quotes/newlines.
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(header)
    writer.writerows(body)
    return buf.getvalue()


def _md_cell(text: str) -> str:
    # A literal pipe would end the cell; newlines would end the row.
    return text.replace("|", "\\|").replace("\n", " ").strip()


def to_markdown(built: dict[str, Any]) -> str:
    header, body = _table(built)
    lines = [
        "| " + " | ".join(_md_cell(h) for h in header) + " |",
        "| " + " | ".join("---" for _ in header) + " |",
    ]
    lines += ["| " + " | ".join(_md_cell(c) for c in row) + " |" for row in body]
    return "\n".join(lines) + "\n"


_TEX = {
    "\\": r"\textbackslash{}", "&": r"\&", "%": r"\%", "$": r"\$", "#": r"\#",
    "_": r"\_", "{": r"\{", "}": r"\}", "~": r"\textasciitilde{}",
    "^": r"\textasciicircum{}",
}


def _tex_cell(text: str) -> str:
    return "".join(_TEX.get(ch, ch) for ch in text.replace("\n", " ")).strip()


def to_latex(built: dict[str, Any]) -> str:
    header, body = _table(built)
    spec = "l" * len(header)
    out = [f"\\begin{{tabular}}{{{spec}}}", "\\toprule"]
    out.append(" & ".join(_tex_cell(h) for h in header) + " \\\\")
    out.append("\\midrule")
    for row in body:
        out.append(" & ".join(_tex_cell(c) for c in row) + " \\\\")
    out += ["\\bottomrule", "\\end{tabular}"]
    return "\n".join(out) + "\n"


EXPORTERS = {"csv": to_csv, "md": to_markdown, "tex": to_latex}
MEDIA_TYPES = {"csv": "text/csv", "md": "text/markdown", "tex": "text/plain"}
