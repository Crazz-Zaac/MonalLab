"""BibTeX and CSL-JSON: getting citations out, and other tools' metadata in (#59).

Table stakes rather than a differentiator, so this is deliberately a format
layer, not a reference manager. The JSON sidecar stays the
source of truth; BibTeX is a derived export, and an import just creates sidecars.

Correctness notes, which is where BibTeX bites:

* **Case.** BibTeX lower-cases title words unless they are braced, which turns
  "Benchmarking Graph Neural Networks" into "Benchmarking graph neural
  networks". Titles are therefore wrapped in a second pair of braces.
* **Author order.** Fields are emitted as "Surname, Given" joined by " and ",
  which is the form both natbib and biblatex parse. Our sidecars store display
  names ("Thomas Kipf"), so the last whitespace-separated token is taken as the
  surname — right for the overwhelming majority, and the import side reverses it
  exactly, so a round trip is lossless even where the guess is wrong.
* **Entry type.** Chosen from the venue: proceedings-like venues become
  @inproceedings, a plain venue @article, and anything else @misc (with arXiv's
  eprint fields when we can see an arXiv id).
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from ..schemas import Paper

# Order is not arbitrary: backslash must be replaced first or it would double
# up the backslashes introduced by the other replacements.
_ESCAPES = (
    ("\\", r"\textbackslash{}"),
    ("&", r"\&"), ("%", r"\%"), ("$", r"\$"), ("#", r"\#"),
    ("_", r"\_"), ("~", r"\textasciitilde{}"), ("^", r"\textasciicircum{}"),
)
_PROCEEDINGS = re.compile(
    r"\b(proceedings|conference|conf\.|symposium|workshop|neurips|nips|icml|iclr|"
    r"cvpr|iccv|eccv|acl|emnlp|naacl|aaai|ijcai|kdd|sigir|www|"
    # OpenAlex often spells the venue out, e.g. "neural information processing
    # systems" — a conference, which the acronyms above would miss.
    r"neural information processing)\b", re.I)
_ARXIV = re.compile(r"arxiv[:\s.]*((?:\d{4}\.\d{4,5})(?:v\d+)?|[a-z-]+/\d{7})", re.I)
# A venue that is only a preprint server is not a journal, with or without an id.
_PREPRINT_VENUE = re.compile(r"^\s*(arxiv|corr|biorxiv|medrxiv|ssrn)\b", re.I)


def escape(value: str) -> str:
    out = str(value)
    for ch, rep in _ESCAPES:
        out = out.replace(ch, rep)
    return out


def _surname_first(name: str) -> str:
    """"Thomas Kipf" -> "Kipf, Thomas"; an already-inverted name is left alone."""
    name = " ".join(str(name).split())
    if not name or "," in name:
        return name
    parts = name.split()
    if len(parts) == 1:
        return name
    return f"{parts[-1]}, {' '.join(parts[:-1])}"


def _display_name(name: str) -> str:
    """The inverse of _surname_first, for import."""
    name = " ".join(str(name).split())
    if "," not in name:
        return name
    surname, _, given = name.partition(",")
    given = given.strip()
    return f"{given} {surname.strip()}".strip()


def entry_type(paper: Paper) -> str:
    venue = paper.venue or ""
    if _PROCEEDINGS.search(venue):
        return "inproceedings"
    if venue and not _ARXIV.search(venue) and not _PREPRINT_VENUE.match(venue):
        return "article"
    return "misc"


def arxiv_id(paper: Paper) -> str:
    for field in (paper.venue or "", paper.source_pdf or "", paper.doi or ""):
        m = _ARXIV.search(field)
        if m:
            return m.group(1)
    return ""


def to_bibtex(paper: Paper) -> str:
    """One BibTeX entry for a paper. ``paper_id`` is the citation key."""
    kind = entry_type(paper)
    fields: list[tuple[str, str]] = []
    if paper.title:
        # Double braces: keeps the title's capitalisation under BibTeX.
        fields.append(("title", "{" + escape(paper.title) + "}"))
    if paper.authors:
        fields.append(("author", " and ".join(escape(_surname_first(a)) for a in paper.authors)))
    if paper.year:
        fields.append(("year", str(paper.year)))
    if paper.venue:
        key = {"inproceedings": "booktitle", "article": "journal"}.get(kind)
        if key:
            fields.append((key, escape(paper.venue)))
        else:
            fields.append(("howpublished", escape(paper.venue)))
    if paper.doi:
        fields.append(("doi", escape(paper.doi)))
    eprint = arxiv_id(paper)
    if eprint:
        fields.append(("eprint", eprint))
        fields.append(("archivePrefix", "arXiv"))
    body = ",\n".join(f"  {name} = {{{value}}}" for name, value in fields)
    return f"@{kind}{{{paper.paper_id},\n{body}\n}}\n"


def library(project: Any, tier: str | None = None) -> str:
    """The whole library (or one tier) as a .bib file.

    Keys are the paper ids, which are unique per project by construction (they
    are the sidecar filenames), so no de-duplication pass is needed.
    """
    from ..schemas import load_sidecar

    entries = []
    for sidecar, found_tier in project.iter_scope():  # the active project's papers
        if tier and found_tier != tier:
            continue
        try:
            paper = load_sidecar(sidecar)
        except Exception:  # noqa: BLE001 — one bad sidecar must not kill the export
            continue
        entries.append((paper.year or 0, paper.paper_id, to_bibtex(paper)))
    entries.sort(key=lambda e: (e[0], e[1]))
    header = "% Exported by MonalLab. The JSON sidecars remain the source of truth.\n"
    return header + "\n".join(e[2] for e in entries)


# --- import ------------------------------------------------------------------

_ENTRY_START = re.compile(r"@(\w+)\s*\{\s*([^,\s]+)\s*,", re.S)


def _unescape(value: str) -> str:
    out = value
    for ch, rep in reversed(_ESCAPES):
        out = out.replace(rep, ch)
    return " ".join(out.split())


def _text(value: str) -> str:
    """Unescape a field and drop case-protection braces.

    In BibTeX, braces are markup that stops a word being lower-cased — in
    `{Community detection, and {SBM}s}` the inner pair protects the acronym.
    They are not part of the text, so once the depth-aware split has run they
    are removed; otherwise titles import as "and {SBM}s".
    """
    return _unescape(value).replace("{", "").replace("}", "").strip()


def _split_fields(body: str) -> dict[str, str]:
    """Field parsing that respects nesting, which a regex alone cannot do.

    Walks the entry body tracking brace depth, so `title = {{A} study}` and a
    comma inside a braced value are handled instead of splitting the entry.
    """
    fields: dict[str, str] = {}
    name, buf, depth, in_quotes = "", [], 0, False
    reading_name = True
    for ch in body:
        if reading_name:
            if ch == "=":
                reading_name = False
            elif ch == ",":
                name = ""
            else:
                name += ch
            continue
        if ch == "{" :
            depth += 1
            if depth == 1:
                continue
        elif ch == "}":
            depth -= 1
            if depth == 0:
                continue
        elif ch == '"' and depth == 0:
            in_quotes = not in_quotes
            continue
        elif ch == "," and depth == 0 and not in_quotes:
            key = name.strip().lower()
            if key:
                fields[key] = "".join(buf).strip()
            name, buf, reading_name = "", [], True
            continue
        buf.append(ch)
    key = name.strip().lower()
    if key and buf:
        fields[key] = "".join(buf).strip()
    return fields


def parse_bibtex(text: str) -> list[dict[str, Any]]:
    """Parse a .bib file into records. Unknown fields are ignored, not an error."""
    out = []
    for m in _ENTRY_START.finditer(text):
        # The entry ends where its opening brace closes.
        depth, end = 1, None
        for i in range(m.end(), len(text)):
            if text[i] == "{":
                depth += 1
            elif text[i] == "}":
                depth -= 1
                if depth == 0:
                    end = i
                    break
        fields = _split_fields(text[m.end(): end if end is not None else len(text)])
        title = _text(fields.get("title", ""))
        authors = [
            _display_name(_text(a))
            for a in re.split(r"\s+and\s+", fields.get("author", "")) if a.strip()
        ]
        year = re.search(r"(\d{4})", fields.get("year", ""))
        out.append({
            "key": m.group(2),
            "entry_type": m.group(1).lower(),
            "title": title,
            "authors": authors,
            "year": int(year.group(1)) if year else None,
            "doi": _text(fields.get("doi", "")),
            "venue": _text(fields.get("journal") or fields.get("booktitle")
                           or fields.get("howpublished") or ""),
            "file": fields.get("file", ""),
        })
    return out


def parse_csl_json(text: str) -> list[dict[str, Any]]:
    """Parse Zotero's CSL-JSON export into the same record shape."""
    try:
        data = json.loads(text)
    except ValueError:
        return []
    if isinstance(data, dict):
        data = data.get("items") or [data]
    out = []
    for item in data:
        if not isinstance(item, dict):
            continue
        authors = []
        for a in item.get("author") or []:
            if not isinstance(a, dict):
                continue
            name = " ".join(x for x in (a.get("given"), a.get("family")) if x)
            if not name:
                name = a.get("literal") or ""
            if name:
                authors.append(" ".join(name.split()))
        year = None
        issued = (item.get("issued") or {}).get("date-parts") or []
        if issued and issued[0]:
            try:
                year = int(issued[0][0])
            except (TypeError, ValueError):
                year = None
        out.append({
            "key": str(item.get("id") or ""),
            "entry_type": str(item.get("type") or "misc"),
            "title": " ".join(str(item.get("title") or "").split()),
            "authors": authors,
            "year": year,
            "doi": str(item.get("DOI") or ""),
            "venue": str(item.get("container-title") or ""),
            "file": "",
        })
    return out


def parse(text: str) -> list[dict[str, Any]]:
    """Parse either format, chosen by what the content looks like."""
    stripped = text.lstrip()
    if stripped.startswith("[") or stripped.startswith("{"):
        records = parse_csl_json(text)
        if records:
            return records
    return parse_bibtex(text)


def record_to_paper(rec: dict[str, Any]) -> Paper:
    """Build a Paper from an OpenAlex-shaped or parsed-citation record."""
    return Paper(
        paper_id=str(rec.get("paper_id") or rec.get("key") or "unknown"),
        title=str(rec.get("title") or ""),
        authors=list(rec.get("authors") or []),
        year=rec.get("year"),
        doi=str(rec.get("doi") or ""),
        venue=str(rec.get("venue") or ""),
    )


_SAFE_KEY = re.compile(r"[^A-Za-z0-9:_.-]+")
# Zotero writes file = {Label:/abs/path.pdf:application/pdf}; also accept a
# bare path, and several entries separated by semicolons.
_FILE_FIELD = re.compile(r"[^;:]*:?([^;:]*\.pdf)", re.I)


def _key_for(rec: dict[str, Any]) -> str:
    """Keep the source's citation key when it is usable, else derive one.

    Preserving the incoming key is the point of interop: a Zotero library's
    keys are what the user's .tex files already \\cite{}.
    """
    from ..ingest import openalex

    key = _SAFE_KEY.sub("", str(rec.get("key") or ""))
    if key:
        return key
    return openalex.citation_key(rec.get("title") or "", rec.get("authors") or [],
                                 rec.get("year"))


def _attached_pdf(rec: dict[str, Any]) -> Path | None:
    raw = rec.get("file") or ""
    if not raw:
        return None
    for part in str(raw).split(";"):
        m = _FILE_FIELD.search(part)
        if not m:
            continue
        candidate = Path(m.group(1).strip())
        # Only ever read a file the record actually points at, and only a file.
        if candidate.is_file():
            return candidate
    return None


def import_records(
    project: Any, records: list[dict[str, Any]], *, tier: str | None = None
) -> dict[str, Any]:
    """Create or refresh sidecars from parsed records.

    Existing highlights are preserved: an import refreshes metadata, it never
    discards your own work. Returns a small summary for the CLI/API to report.
    """
    from .. import config
    from ..schemas import load_sidecar, save_sidecar

    dest_tier = tier or config.TIER_OPEN
    dest = project.private if dest_tier == config.TIER_PRIVATE else project.open_access
    dest.mkdir(parents=True, exist_ok=True)

    created, updated, pdfs, keys = 0, 0, 0, []
    for rec in records:
        if not (rec.get("title") or rec.get("authors")):
            continue  # nothing identifying; skip rather than write an empty paper
        key = _key_for(rec)
        sidecar = dest / f"{key}.json"
        if sidecar.exists():
            paper = load_sidecar(sidecar)
            updated += 1
        else:
            paper = Paper(paper_id=key)
            created += 1
        paper.title = rec.get("title") or paper.title
        paper.authors = rec.get("authors") or paper.authors
        paper.year = rec.get("year") or paper.year
        paper.doi = rec.get("doi") or paper.doi
        paper.venue = rec.get("venue") or paper.venue
        paper.access_tier = dest_tier

        src_pdf = _attached_pdf(rec)
        if src_pdf is not None:
            target = dest / f"{key}.pdf"
            if not target.exists():
                try:
                    # Copied as bytes and never executed; a referenced PDF is
                    # untrusted data like any other download.
                    target.write_bytes(src_pdf.read_bytes())
                    paper.source_pdf = target.name
                    pdfs += 1
                except OSError:
                    pass
        save_sidecar(paper, sidecar)
        keys.append(key)
    return {"created": created, "updated": updated, "pdfs": pdfs, "keys": keys}
