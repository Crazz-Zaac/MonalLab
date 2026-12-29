"""MonalLab Phase 0 command-line interface.

    monal init [DIR]                          scaffold a project
    monal paper PDF [--id --title ...]        create/update a paper sidecar
    monal add PDF|ID --text "..." [...]       add a highlight
    monal import-pdf PDF                       best-effort import of PDF highlights
    monal index                               (re)build the local index
    monal inspect db [--full]                 show what's in the local index
    monal serve [--host H --port N]           open the local reading/highlight web UI
                                              (Visualization of plots, images, videos)
    monal math status | download              optional equation OCR (#64)
    monal rm PAPER_ID [--pdf-only] [--yes]    move a paper (or just its PDF) to the trash
    monal trash list | restore ENTRY | empty [ENTRY] --yes
    monal map [--refresh] [--no-embed]        topic clusters of the library (#104)
    monal search "query" [-k N] [--keyword] [--tier TIER]
    monal list                                list papers and highlight counts
    monal project list | create NAME [PAPER...] | rename ID NAME
                  | add ID PAPER... | remove ID PAPER... | use [ID] | delete ID --yes
    monal --project ID <command>              act in one project (#76); also MONAL_PROJECT

Heavy dependencies (pypdf, sqlite-vec, Ollama) are imported lazily inside the
command handlers, so `monal --help` and metadata commands work without them.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import config
from .core.project import Project
from .schemas import Highlight, Paper, load_sidecar, save_sidecar, sidecar_path


def _infer_tier(path: Path) -> str:
    s = str(path).replace("\\", "/")
    if f"/{config.PRIVATE_DIR}/" in s:
        return config.TIER_PRIVATE
    return config.TIER_OPEN


def _resolve_sidecar(target: str) -> tuple[Path, Path | None]:
    """Resolve a PDF path, a sidecar json path, or a paper id to (sidecar, pdf?)."""
    p = Path(target)
    if p.suffix.lower() == ".pdf":
        return sidecar_path(p), p
    if p.suffix.lower() == ".json":
        pdf = p.with_suffix(".pdf")
        return p, (pdf if pdf.exists() else None)
    for sc, _tier in Project.find().iter_sidecars():  # treat as paper id
        if sc.stem == target:
            pdf = sc.with_suffix(".pdf")
            return sc, (pdf if pdf.exists() else None)
    return Path(f"{target}.json"), None


def _load_or_new(sc_path: Path, pdf_path: Path | None) -> Paper:
    if sc_path.exists():
        return load_sidecar(sc_path)
    return Paper(
        paper_id=(pdf_path.stem if pdf_path else sc_path.stem),
        access_tier=_infer_tier(sc_path),
        source_pdf=(pdf_path.name if pdf_path else ""),
    )


def cmd_init(args) -> None:
    proj = Project(Path(args.dir).resolve())
    proj.init()
    print(f"Initialized MonalLab project at {proj.root}")
    print(f"  open-access papers -> {proj.open_access}")
    print(f"  private papers     -> {proj.private}")
    print(f"  index              -> {proj.index_db}")


def cmd_paper(args) -> None:
    sc_path, pdf_path = _resolve_sidecar(args.pdf)
    paper = _load_or_new(sc_path, pdf_path)
    if args.id:
        paper.paper_id = args.id
    if args.title:
        paper.title = args.title
    if args.authors:
        paper.authors = [a.strip() for a in args.authors.split(",") if a.strip()]
    if args.year:
        paper.year = args.year
    if args.venue:
        paper.venue = args.venue
    if args.doi:
        paper.doi = args.doi
    paper.access_tier = _infer_tier(sc_path)
    if not paper.title and pdf_path and pdf_path.exists():
        try:
            from .ingest.pdf import extract_metadata

            paper.title = extract_metadata(pdf_path).get("title", "")
        except Exception:
            pass
    sc_path.parent.mkdir(parents=True, exist_ok=True)
    save_sidecar(paper, sc_path)
    print(f"Saved {sc_path}  (tier={paper.access_tier}, title={paper.title!r})")


def _trashed_ids(sc_path: Path, paper: Paper) -> list[str]:
    """Ids of the paper's highlights in the trash, so a new one skips them."""
    from .core import trash

    return trash.trashed_highlight_ids(Project.find(sc_path.parent), paper.paper_id)


def cmd_add(args) -> None:
    sc_path, pdf_path = _resolve_sidecar(args.target)
    paper = _load_or_new(sc_path, pdf_path)
    h = Highlight(
        id=paper.next_highlight_id(_trashed_ids(sc_path, paper)),
        text=args.text,
        page=args.page,
        note=args.note or "",
        color=args.color,
        tags=[t.strip() for t in (args.tags or "").split(",") if t.strip()],
    )
    paper.highlights.append(h)
    sc_path.parent.mkdir(parents=True, exist_ok=True)
    save_sidecar(paper, sc_path)
    print(f"Added {h.id} to {paper.paper_id} ({len(paper.highlights)} highlights total)")


def cmd_import_pdf(args) -> None:
    from .ingest.pdf import extract_highlights, extract_metadata

    pdf_path = Path(args.pdf)
    sc_path = sidecar_path(pdf_path)
    paper = _load_or_new(sc_path, pdf_path)
    if not paper.title:
        try:
            paper.title = extract_metadata(pdf_path).get("title", "")
        except Exception:
            pass
    added = 0
    trashed = _trashed_ids(sc_path, paper)
    for item in extract_highlights(pdf_path):
        if not (item.get("text") or "").strip():
            continue
        paper.highlights.append(
            Highlight(
                id=paper.next_highlight_id(trashed),
                text=item["text"],
                page=item.get("page"),
                note=item.get("note", ""),
            )
        )
        added += 1
    save_sidecar(paper, sc_path)
    print(f"Imported {added} highlight(s) from {pdf_path.name} -> {sc_path.name}")
    if added == 0:
        print(
            "  (No highlight annotations recovered. Highlight-text extraction is "
            "best-effort in pypdf; use `monal add` to capture them manually.)"
        )


def cmd_index(args) -> None:
    from .storage.index import connect, rebuild_index

    proj = Project.find()
    db = connect(proj.index_db)
    try:
        out = rebuild_index(db, proj)
    finally:
        db.close()
    n = out["indexed"]
    print(f"Indexed {n} highlight(s) into {proj.index_db}")
    if n and out["note"]:
        print("  Keyword search is ready. Search by meaning is not: " + out["note"])
    if n == 0:
        print("  No highlights to index yet. The index holds your highlights, not")
        print("  whole papers — so fetched/added papers aren't searchable until you")
        print("  highlight them. Try:")
        print("    monal seed                         # bundled demo (has highlights)")
        print('    monal add <pdf> --text "..."       # capture one, then `monal index`')


def cmd_fetch(args) -> None:
    from .ingest import openalex

    proj = Project.find()
    proj.open_access.mkdir(parents=True, exist_ok=True)  # OA tier only, never private/

    try:
        records = openalex.search(
            args.query,
            limit=args.limit,
            oa_only=not args.include_closed,
            venue=args.venue,
        )
    except openalex.OpenAlexError as e:
        print(f"error: {e}", file=sys.stderr)
        return
    if not records:
        print("No results.")
        return

    print(f"Found {len(records)} result(s):\n")
    for rec in records:
        pid = rec["paper_id"]
        sc_dest = proj.open_access / f"{pid}.json"
        pdf_dest = proj.open_access / f"{pid}.pdf"

        # Preserve any existing highlights; refresh metadata.
        paper = load_sidecar(sc_dest) if sc_dest.exists() else Paper(paper_id=pid)
        paper.title = rec["title"] or paper.title
        paper.authors = rec["authors"] or paper.authors
        paper.year = rec["year"] or paper.year
        paper.doi = rec["doi"] or paper.doi
        paper.venue = rec["venue"] or paper.venue
        paper.access_tier = config.TIER_OPEN

        pdf_status = "metadata only"
        url = rec["pdf_url"] or rec["oa_url"]
        if not args.no_pdf and url:
            try:
                openalex.download_pdf(url, pdf_dest)
                paper.source_pdf = pdf_dest.name
                pdf_status = f"pdf -> {pdf_dest.name}"
            except openalex.OpenAlexError as e:
                pdf_status = f"no pdf ({e})"
        save_sidecar(paper, sc_dest)

        byline = rec["authors"][0] if rec["authors"] else "?"
        if len(rec["authors"]) > 1:
            byline += " et al."
        meta = f"{byline}, {rec['year'] or '?'}"
        if rec["venue"]:
            meta += f" · {rec['venue']}"
        if rec["doi"]:
            meta += f" · doi:{rec['doi']}"
        print(f"  {pid}")
        print(f"    {rec['title']}")
        print(f"    {meta}")
        print(f"    {pdf_status}")
        print()
    print(f"-> {proj.open_access}")
    print("Next:  monal index   (then `monal search ...`)")


def cmd_seed(args) -> None:
    from importlib import resources

    proj = Project.find()
    proj.open_access.mkdir(parents=True, exist_ok=True)

    seed_dir = resources.files("monallab.data.seed")
    copied = 0
    for entry in sorted(seed_dir.iterdir(), key=lambda e: e.name):
        if entry.name.endswith(".json"):
            dest = proj.open_access / entry.name
            dest.write_text(entry.read_text(encoding="utf-8"), encoding="utf-8")
            copied += 1
    print(f"Seeded {copied} sample paper(s) into {proj.open_access}")

    if args.no_index:
        print("Skipped indexing (--no-index). Run `monal index` when Ollama is up.")
        return
    try:
        from .storage.index import connect, rebuild

        db = connect(proj.index_db)
        try:
            n = rebuild(db, proj)
        finally:
            db.close()
        print(f"Indexed {n} highlight(s).\n")
        print("Now feel the difference — semantic finds it, keyword does not:")
        print('  monal search "context across a long sentence"')
        print('  monal search "context across a long sentence" --keyword')
    except Exception as e:
        print(f"(Samples copied, but indexing was skipped: {e})")
        print("Run `monal index` once Ollama is running and deps are installed.")


def cmd_inspect_db(args) -> None:
    from .storage.index import connect, index_overview

    proj = Project.find()
    if not proj.index_db.exists():
        print("No index yet. Run `monal index` (or `monal seed`) first.")
        return
    db = connect(proj.index_db)
    try:
        info = index_overview(db)
    finally:
        db.close()

    c = info["counts"]
    print(f"Index: {proj.index_db}")
    print(f"  highlights : {c['highlights']}")
    print(f"  vectors    : {c['vectors']}  (dim {info['dim']})")
    print(f"  fts rows   : {c['fts']}")
    if c["highlights"] != c["vectors"]:
        print("  ! highlight/vector counts differ — run `monal index` to rebuild")
    print()

    rows = info["rows"]
    if not rows:
        print('No highlights indexed. Add some (`monal add <pdf> --text "..."`),')
        print("then `monal index`.")
        return

    width = 200 if args.full else 57
    print(f"{'ROWID':>5} {'VEC':3} {'PAGE':>4} {'TIER':11} {'PAPER':24} SNIPPET")
    for r in rows:
        vec = "ok" if r["has_vector"] else "--"
        page = str(r["page"]) if r["page"] else "?"
        snip = r["snippet"]
        if not args.full and len(snip) > width:
            snip = snip[: width - 3] + "..."
        print(
            f"{r['rowid']:>5} {vec:3} {page:>4} {(r['tier'] or ''):11} "
            f"{r['paper_id'][:24]:24} {snip}"
        )


def cmd_serve(args) -> None:
    try:
        import uvicorn
    except ImportError as e:
        raise SystemExit(
            "The web UI needs extra deps. Install them with:\n"
            '    pip install -e ".[web]"\n'
            f"(missing: {e.name})"
        ) from e
    proj = Project.find()
    url = f"http://{args.host}:{args.port}"
    print(f"MonalLab reading UI for {proj.root}")
    print(f"  serving on {url}  (Ctrl-C to stop)")
    print(f"  visualization at {url}/#/visualization/browse")
    if args.vision:
        url = f"{url}/#/visualization/browse"
    if args.open:
        import threading
        import webbrowser

        threading.Timer(1.0, lambda: webbrowser.open(url)).start()

    if args.reload:
        # Dev mode: auto-restart on code changes (uvicorn needs an import string).
        uvicorn.run(
            "monallab.web.app:create_app",
            factory=True,
            host=args.host,
            port=args.port,
            reload=True,
            log_level="warning",
        )
    else:
        from .web import create_app

        uvicorn.run(create_app(proj), host=args.host, port=args.port, log_level="warning")


def cmd_search(args) -> None:
    from .llm.embeddings import EmbeddingError
    from .storage.index import connect, search_keyword, search_semantic

    proj = Project.find()
    db = connect(proj.index_db)
    try:
        fallback = ""
        if args.keyword:
            results = search_keyword(db, args.query, k=args.k, tier=args.tier)
        else:
            try:
                results = search_semantic(db, args.query, k=args.k, tier=args.tier)
            except EmbeddingError as e:
                fallback = str(e)
                args.keyword = True
                results = search_keyword(db, args.query, k=args.k, tier=args.tier)
    finally:
        db.close()
    if fallback:
        print(f"Search by meaning isn't available ({fallback}); keyword matches instead.")

    if not results:
        print("No results. The index holds your highlights, not whole papers — so")
        print("you need some first. Try `monal seed` for a demo, or")
        print('`monal add <pdf> --text "..."` then `monal index`.')
        return

    mode = "keyword" if args.keyword else "semantic"
    print(f"\nTop {len(results)} {mode} matches for: {args.query!r}\n")
    for i, r in enumerate(results, 1):
        paper_id, title, text, note, page, tags, tier, score = r[:8]
        snippet = (text or note or "").strip().replace("\n", " ")
        if len(snippet) > 240:
            snippet = snippet[:237] + "..."
        loc = f"p.{page}" if page else "p.?"
        print(f"[{i}] {score:+.3f}  {title or paper_id}  ({loc}, {tier})")
        if tags:
            print(f"      tags: {tags}")
        print(f"      {snippet}")
        if note and note.strip() and note != text:
            print(f"      note: {note.strip()}")
        print()


def cmd_export(args) -> None:
    """Write the library (or one tier) out as BibTeX."""
    from .storage import bibtex

    proj = Project.find()
    text = bibtex.library(proj, tier=args.tier)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
        n = text.count("\n@")
        print(f"wrote {n} entr{'y' if n == 1 else 'ies'} to {args.out}")
    else:
        print(text, end="")


def cmd_export_pdf(args) -> None:
    """Write a paper's PDF with its highlights and ink marks as annotations."""
    from .core import pdfexport

    sc_path, pdf_path = _resolve_sidecar(args.paper)
    pdf_path = pdf_path or sc_path.with_suffix(".pdf")
    if not pdf_path.exists():
        raise SystemExit(f"no PDF for {args.paper}")
    highlights = load_sidecar(sc_path).highlights if sc_path.exists() else []
    try:
        data, counts = pdfexport.annotated_pdf(pdf_path, highlights)
    except pdfexport.ExportError as e:
        raise SystemExit(str(e)) from e
    out = Path(args.out) if args.out else pdf_path.with_name(pdfexport.export_name(sc_path.stem))
    if out.resolve() == pdf_path.resolve():
        raise SystemExit("won't overwrite the original PDF: give another --out")
    out.write_bytes(data)
    parts = [f"{counts['highlights']} highlight{'' if counts['highlights'] == 1 else 's'}",
             f"{counts['ink']} ink mark{'' if counts['ink'] == 1 else 's'}"]
    if counts["notes"]:
        parts.append(f"{counts['notes']} margin note{'' if counts['notes'] == 1 else 's'}")
    skipped = f" ({counts['skipped']} without a page left out)" if counts["skipped"] else ""
    print(f"wrote {out} with {', '.join(parts[:-1])} and {parts[-1]}{skipped}")


def cmd_import_bib(args) -> None:
    """Create sidecars from a .bib or CSL-JSON export (e.g. from Zotero)."""
    from .storage import bibtex

    proj = Project.find()
    src = Path(args.path)
    records = bibtex.parse(src.read_text(encoding="utf-8", errors="replace"))
    if not records:
        print("no entries found (expected BibTeX or CSL-JSON)", file=sys.stderr)
        return
    out = bibtex.import_records(proj, records, tier=args.tier)
    print(f"{out['created']} created, {out['updated']} updated, "
          f"{out['pdfs']} PDF(s) attached")
    print("Run `monal index` to make the new papers searchable.")


def cmd_import_zotero(args) -> None:
    """Items, PDFs and annotations from Zotero 7's local API (#106)."""
    from .ingest import zotero

    proj = Project.find()
    try:
        if args.list:
            for c in zotero.collections():
                n = f" ({c['items']})" if c.get("items") is not None else ""
                print(f"{'  ' * c['depth']}{c['name']}{n}  [{c['key']}]")
            return
        keys = []
        if args.collection:
            cols = zotero.collections()
            for want in args.collection:
                hit = [c for c in cols if want in (c["key"], c["name"])]
                if not hit:
                    raise SystemExit(f"no Zotero collection {want!r} (see --list)")
                keys += [c["key"] for c in hit]
        out = zotero.import_items(proj, keys or None, tier=args.tier)
    except zotero.ZoteroError as e:
        raise SystemExit(str(e)) from e
    print(f"{out['items']} item(s): {out['created']} added, {out['updated']} already here; "
          f"{out['pdfs']} PDF(s) copied; {out['highlights_added']} annotation(s) added, "
          f"{out['highlights_updated']} updated")
    print("Run `monal index` to make the new highlights searchable.")


def cmd_list(args) -> None:
    proj = Project.find()
    rows = []
    for sc, tier in proj.iter_scope():  # the project's papers (#76)
        try:
            paper = load_sidecar(sc)
        except Exception as e:
            print(f"  ! could not read {sc}: {e}")
            continue
        listed = sum(1 for h in paper.highlights if h.in_lists)
        rows.append((paper.paper_id, listed, tier, paper.title))
    if not rows:
        print("No papers yet. Add one with `monal paper <pdf>` then `monal add`.")
        return
    print(f"{'PAPER':30} {'#HL':>4} {'TIER':12} TITLE")
    for pid, n, tier, title in rows:
        print(f"{pid[:30]:30} {n:>4} {tier:12} {title[:60]}")


def cmd_math_status(args) -> None:
    from .llm import latexocr

    st = latexocr.status()
    missing = 'not installed (pip install "monallab[math]")'
    engine = "installed" if st["engine_installed"] else missing
    model = "present" if st["models_present"] else "not downloaded"
    print(f"engine     {st['engine']}: {engine}")
    print(f"model      {st['model_dir']}: {model}")
    print("equation OCR is " + ("ready" if st["available"] else "off"))
    if st["detail"]:
        print(st["detail"])


def cmd_math_download(args) -> None:
    from .llm import latexocr

    missing = latexocr.missing_models()
    if not missing:
        print(f"model already present in {latexocr.model_dir()}")
        return
    total = sum(latexocr.MODEL_FILES[n][1] for n in missing)
    print(f"downloading {len(missing)} file(s), {total / 1e6:.0f} MB, to {latexocr.model_dir()}")
    print(f"  from {latexocr.MODEL_URL} (checked against pinned SHA-256 sums)")
    last = {"pct": -1}

    def progress(name: str, got: int, size: int) -> None:
        pct = got * 100 // size
        if pct != last["pct"] and (pct % 10 == 0 or got == size):
            last["pct"] = pct
            print(f"  {name:20} {pct:3d}%", flush=True)

    try:
        latexocr.download_models(progress=progress)
    except latexocr.LatexOcrError as e:
        raise SystemExit(f"download failed: {e}") from None
    print("done. Recognition now runs offline."
          + ("" if latexocr.engine_installed() else
             ' Install the engine too: pip install "monallab[math]"'))


def _size(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n} B"


def cmd_rm(args) -> None:
    from .core import trash

    proj = Project.find()
    try:
        plan = trash.plan(proj, args.paper_id, pdf_only=args.pdf_only)
    except KeyError:
        raise SystemExit(f"unknown paper: {args.paper_id}") from None
    if not plan["files"]:
        raise SystemExit(f"{args.paper_id} has no PDF on disk; nothing to delete")
    what = "its PDF" if args.pdf_only else "the paper"
    print(f"Move {what} to the trash: {plan['title']} ({plan['tier']})")
    for f in plan["files"]:
        print(f"  {f['path']}  ({_size(f['bytes'])})")
    if args.pdf_only:
        print(f"  The paper and its {plan['n_highlights']} highlight(s) stay.")
    else:
        print(f"  {plan['highlights_lost']} highlight(s) go with it, and leave the search index.")
    if not args.yes:
        try:
            answer = input("Continue? [y/N] ").strip().lower()
        except EOFError:
            answer = ""
        if answer not in ("y", "yes"):
            raise SystemExit("cancelled; nothing was moved")
    out = trash.delete(proj, args.paper_id, pdf_only=args.pdf_only)
    print(f"moved to {trash.trash_root(proj).relative_to(proj.root)}/{out['entry']}")
    print(f"undo: monal trash restore {out['entry']}")


def cmd_map(args) -> None:
    from .core import topicmap
    from .ingest import citegraph

    proj = Project.find()
    embed = None
    if not args.no_embed:
        from .llm.embeddings import embed
    try:
        suggested = citegraph.suggestions(proj, allow_network=False)
    except Exception:  # noqa: BLE001 — the map must not fail on #61
        suggested = []
    m = topicmap.build(proj, embed=embed, suggestions=suggested, refresh=args.refresh)
    if not m["papers"]:
        print("no papers yet: add some, or try `monal seed`")
        return
    if m["message"]:
        print(m["message"])
    how = "meaning (embeddings)" if m["mode"] == "embeddings" else "shared words (TF-IDF)"
    print(f"{len(m['papers'])} papers in {len(m['clusters'])} cluster(s), placed by {how}"
          + ("  [cached]" if m["cached"] else ""))
    for c in m["clusters"]:
        print(f"\n[{c['id'] + 1}] {c['label']}  ({c['size']} paper(s))")
        for p in m["papers"]:
            if p["cluster"] == c["id"]:
                year = f" ({p['year']})" if p["year"] else ""
                print(f"    {p['title'] or p['paper_id']}{year}")
        gaps = [s for s in m["suggested"]
                if any(_cluster_of(m, pid) == c["id"] for pid in s["via"])]
        for s in gaps[:3]:
            print(f"    + suggested: {s['title']}  (cited by {s['cited_by_library']})")


def _cluster_of(m, paper_id):
    return next((p["cluster"] for p in m["papers"] if p["paper_id"] == paper_id), None)


def cmd_trash_list(args) -> None:
    from .core import trash

    entries = trash.list_trash(Project.find())
    if not entries:
        print("the trash is empty")
        return
    for m in entries:
        when = f"deleted {m['deleted_at'][:16].replace('T', ' ')}"
        if m.get("expires_at"):
            when += f", gone for good after {m['expires_at'][:10]}"
        if m["kind"] == "highlight":
            h = m.get("highlight", {})
            text = (h.get("text") or h.get("note") or "a mark").replace("\n", " ")
            page = f", p. {h['page']}" if h.get("page") else ""
            print(f"{m['entry']}\n  highlight from {m['title']}{page}: “{text[:60]}”  ({when})")
            continue
        what = "PDF of" if m["kind"] == "pdf" else "paper"
        print(f"{m['entry']}\n  {what} {m['title']}  ({_size(m['bytes'])}, "
              f"{len(m['files'])} file(s), {when})")


def cmd_trash_restore(args) -> None:
    from .core import trash

    try:
        out = trash.restore(Project.find(), args.entry)
    except trash.UnknownEntry:
        raise SystemExit(f"no trash entry: {args.entry} (see `monal trash list`)") from None
    except trash.TrashError as e:
        raise SystemExit(f"not restored: {e}") from None
    if out["kind"] == "highlight":
        print(f"restored highlight {out['restored'][0]} to {out['title']}")
        if out["index"]["note"]:
            print(f"  {out['index']['note']}")
        return
    for path in out["restored"]:
        print(f"restored {path}")
    if out["kind"] == "paper" and out["n_highlights"]:
        print("its highlights are back; run `monal index` to make them searchable again")


def cmd_trash_empty(args) -> None:
    from .core import trash

    if not args.yes:
        raise SystemExit("this deletes for good; run again with --yes to confirm")
    try:
        out = trash.empty(Project.find(), args.entry)
    except trash.UnknownEntry:
        raise SystemExit(f"no trash entry: {args.entry}") from None
    print(f"deleted {out['entries']} entr{'y' if out['entries'] == 1 else 'ies'} "
          f"for good, {_size(out['bytes'])} freed")


def _known_project(proj: Project, pid: str) -> dict:
    from .storage import projects

    item = projects.get(proj, pid)
    if item is None:
        names = ", ".join(p["id"] for p in projects.list_projects(proj)) or "none yet"
        raise SystemExit(f"no project {pid} (projects: {names})")
    return item


def cmd_project_list(args) -> None:
    from .storage import projects

    proj = Project.find()
    s = projects.summary(proj)
    mark = lambda pid: "*" if s["active"] == pid else " "  # noqa: E731
    print(f"{mark('')} {'(library)':<24} {s['library']['papers']:>4} papers  the whole library")
    for p in s["projects"]:
        print(f"{mark(p['id'])} {p['id']:<24} {p['papers']:>4} papers  {p['name']}")


def cmd_project_create(args) -> None:
    from .storage import projects

    proj = Project.find()
    known = {sc.stem for sc, _t in proj.iter_sidecars()}
    missing = [p for p in args.papers if p not in known]
    if missing:
        raise SystemExit("not in the library: " + ", ".join(missing))
    item = projects.create(proj, args.name, args.papers)
    print(f"created project {item['id']} ({item['name']}) with {len(item['papers'])} papers")


def cmd_project_rename(args) -> None:
    from .storage import projects

    proj = Project.find()
    _known_project(proj, args.id)
    print(f"renamed {args.id} to {projects.update(proj, args.id, name=args.name)['name']}")


def cmd_project_papers(args) -> None:
    from .storage import projects

    proj = Project.find()
    _known_project(proj, args.id)
    if args.op == "add":
        known = {sc.stem for sc, _t in proj.iter_sidecars()}
        missing = [p for p in args.papers if p not in known]
        if missing:
            raise SystemExit("not in the library: " + ", ".join(missing))
        item = projects.update(proj, args.id, add=args.papers)
    else:
        item = projects.update(proj, args.id, remove=args.papers)
    print(f"{args.id}: {len(item['papers'])} papers")


def cmd_project_use(args) -> None:
    from .storage import settings

    proj = Project.find()
    if args.id:
        _known_project(proj, args.id)
    settings.set_default_project(proj, args.id or "")
    print(f"now in {args.id}" if args.id else "now in the whole library")


def cmd_project_delete(args) -> None:
    from .core import trash
    from .storage import settings

    proj = Project.find()
    _known_project(proj, args.id)
    if not args.yes:
        raise SystemExit("this moves the project's table, claims and experiments to the trash; "
                         "run again with --yes (its papers stay in the library)")
    m = trash.delete_project(proj, args.id)
    if settings.default_project(proj) == args.id:
        settings.set_default_project(proj, "")
    print(f"moved project {args.id} to the trash ({m['entry']}); "
          "`monal trash restore` brings it back")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="monal", description="MonalLab Phase 0 wedge")
    p.add_argument("--project", default=None,
                   help="act in this project (#76); default: `monal project use`, or the library")
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("project", help="projects: workspaces in the library (#76)")
    psub = s.add_subparsers(dest="pcmd", required=True)
    psub.add_parser("list", help="the projects, * marks the one in use").set_defaults(
        func=cmd_project_list)
    t = psub.add_parser("create", help="a new project, optionally with papers")
    t.add_argument("name")
    t.add_argument("papers", nargs="*")
    t.set_defaults(func=cmd_project_create)
    t = psub.add_parser("rename", help="rename a project")
    t.add_argument("id")
    t.add_argument("name")
    t.set_defaults(func=cmd_project_rename)
    for op, what in (("add", "add papers to a project"), ("remove", "take papers off a project")):
        t = psub.add_parser(op, help=what)
        t.add_argument("id")
        t.add_argument("papers", nargs="+")
        t.set_defaults(func=cmd_project_papers, op=op)
    t = psub.add_parser("use", help="the project to start in (none: the whole library)")
    t.add_argument("id", nargs="?", default="")
    t.set_defaults(func=cmd_project_use)
    t = psub.add_parser("delete", help="move a project to the trash (its papers stay)")
    t.add_argument("id")
    t.add_argument("--yes", action="store_true")
    t.set_defaults(func=cmd_project_delete)

    s = sub.add_parser("init", help="scaffold a project directory")
    s.add_argument("dir", nargs="?", default=".")
    s.set_defaults(func=cmd_init)

    s = sub.add_parser("paper", help="create/update a paper sidecar")
    s.add_argument("pdf", help="PDF path, sidecar json, or paper id")
    s.add_argument("--id")
    s.add_argument("--title")
    s.add_argument("--authors", help="comma-separated")
    s.add_argument("--year", type=int)
    s.add_argument("--venue")
    s.add_argument("--doi")
    s.set_defaults(func=cmd_paper)

    s = sub.add_parser("add", help="add a highlight to a paper")
    s.add_argument("target", help="PDF path, sidecar json, or paper id")
    s.add_argument("--text", required=True)
    s.add_argument("--page", type=int)
    s.add_argument("--note")
    s.add_argument("--tags", help="comma-separated")
    s.add_argument("--color", default="yellow")
    s.set_defaults(func=cmd_add)

    s = sub.add_parser("import-pdf", help="best-effort import of PDF highlight annotations")
    s.add_argument("pdf")
    s.set_defaults(func=cmd_import_pdf)

    s = sub.add_parser("fetch", help="search OpenAlex and download open-access papers")
    s.add_argument("query")
    s.add_argument("--limit", type=int, default=5)
    s.add_argument("--venue", help="only keep results whose venue contains this text")
    s.add_argument(
        "--include-closed",
        action="store_true",
        help="include non-open-access results (metadata only, no PDF)",
    )
    s.add_argument("--no-pdf", action="store_true", help="fetch metadata only, skip PDF downloads")
    s.set_defaults(func=cmd_fetch)

    s = sub.add_parser("index", help="(re)build the local index")
    s.set_defaults(func=cmd_index)

    s = sub.add_parser("seed", help="load bundled sample papers + highlights for a quick demo")
    s.add_argument("--no-index", action="store_true", help="copy samples but skip indexing")
    s.set_defaults(func=cmd_seed)

    s = sub.add_parser("serve", help="open the local reading + highlighter web UI")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=8787)
    s.add_argument("--open", action="store_true", help="open a browser tab on start")
    s.add_argument("--visualization", "--vision", dest="vision", action="store_true",
                   help="with --open, open Visualization instead of Home")
    s.add_argument("--reload", action="store_true", help="auto-restart on code changes (dev)")
    s.set_defaults(func=cmd_serve)

    s = sub.add_parser("inspect", help="inspect local state (e.g. the index)")
    isub = s.add_subparsers(dest="target", required=True)
    s_db = isub.add_parser("db", help="show what's stored in the local index db")
    s_db.add_argument("--full", action="store_true", help="don't truncate snippets")
    s_db.set_defaults(func=cmd_inspect_db)

    s = sub.add_parser("math", help="equation OCR: status, model download (#64)")
    msub = s.add_subparsers(dest="target", required=True)
    msub.add_parser("status", help="is equation OCR installed?").set_defaults(func=cmd_math_status)
    msub.add_parser("download", help="fetch the OCR model once (~180 MB, verified)").set_defaults(
        func=cmd_math_download)

    s = sub.add_parser("rm", help="move a paper, or just its PDF, to the trash (#81)")
    s.add_argument("paper_id")
    s.add_argument("--pdf-only", action="store_true",
                   help="delete only the PDF; keep the paper and its highlights")
    s.add_argument("--yes", action="store_true", help="don't ask for confirmation")
    s.set_defaults(func=cmd_rm)

    s = sub.add_parser("map", help="topic clusters of the library (#104)")
    s.add_argument("--refresh", action="store_true", help="recompute instead of using the cache")
    s.add_argument("--no-embed", action="store_true",
                   help="place papers by shared words (TF-IDF), without Ollama")
    s.set_defaults(func=cmd_map)

    s = sub.add_parser("trash", help="list, restore or empty the trash (#81)")
    tsub = s.add_subparsers(dest="target", required=True)
    tsub.add_parser("list", help="what is in the trash").set_defaults(func=cmd_trash_list)
    t = tsub.add_parser("restore", help="put an entry's files back")
    t.add_argument("entry")
    t.set_defaults(func=cmd_trash_restore)
    t = tsub.add_parser("empty", help="delete trash entries for good")
    t.add_argument("entry", nargs="?", help="one entry (default: all)")
    t.add_argument("--yes", action="store_true", help="required: this cannot be undone")
    t.set_defaults(func=cmd_trash_empty)

    s = sub.add_parser("search", help="search your highlights")
    s.add_argument("query")
    s.add_argument("-k", type=int, default=8)
    s.add_argument("--keyword", action="store_true", help="FTS keyword search instead of semantic")
    s.add_argument("--tier", choices=[config.TIER_OPEN, config.TIER_PRIVATE])
    s.set_defaults(func=cmd_search)

    s = sub.add_parser("list", help="list papers and highlight counts")
    s.set_defaults(func=cmd_list)

    s = sub.add_parser("export", help="export citations (BibTeX) or an annotated PDF")
    esub = s.add_subparsers(dest="what", required=True)
    s_bib = esub.add_parser("bib", help="write the library as a .bib file")
    s_bib.add_argument("-o", "--out", help="file to write (default: stdout)")
    # --collection awaits the projects/workspaces work (#76); tier is the
    # grouping that exists today, and it is the privacy boundary besides.
    s_bib.add_argument("--tier", choices=[config.TIER_OPEN, config.TIER_PRIVATE],
                       help="only this tier (default: the whole library)")
    s_bib.set_defaults(func=cmd_export)

    s_pdf = esub.add_parser("pdf", help="a paper's PDF with its highlights and ink as annotations")
    s_pdf.add_argument("paper", help="paper id or sidecar path")
    s_pdf.add_argument("-o", "--out",
                       help="file to write (default: <paper>.annotated.pdf next to the PDF)")
    s_pdf.set_defaults(func=cmd_export_pdf)

    s = sub.add_parser("import", help="import citations from another tool")
    isub2 = s.add_subparsers(dest="what", required=True)
    s_ib = isub2.add_parser("bib", help="import a .bib or CSL-JSON export")
    s_ib.add_argument("path", help="the .bib / .json file")
    s_ib.add_argument("--tier", choices=[config.TIER_OPEN, config.TIER_PRIVATE],
                      default=config.TIER_OPEN, help="where to file the papers")
    s_ib.set_defaults(func=cmd_import_bib)
    s_iz = isub2.add_parser("zotero", help="items, PDFs and annotations from Zotero 7 (local API)")
    s_iz.add_argument("-c", "--collection", action="append",
                      help="a collection's name or key (repeatable; default: the whole library)")
    s_iz.add_argument("--list", action="store_true", help="list the collections and stop")
    s_iz.add_argument("--tier", choices=[config.TIER_OPEN, config.TIER_PRIVATE],
                      default=config.TIER_OPEN, help="where to file new papers")
    s_iz.set_defaults(func=cmd_import_zotero)
    return p


def _choose_project(args) -> None:
    """--project, else MONAL_PROJECT, else `monal project use`: the project every
    command (and a browser without a choice of its own) acts in."""
    import os

    from .core.project import ACTIVE

    pid = args.project if args.project is not None else os.environ.get("MONAL_PROJECT")
    if pid is None:
        try:
            from .storage import settings

            pid = settings.default_project(Project.find())
        except Exception:  # noqa: BLE001 — no project folder yet: the library
            pid = ""
    ACTIVE.set(pid or "")
    os.environ["MONAL_PROJECT"] = pid or ""  # for `serve --reload`'s worker


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        _choose_project(args)
        args.func(args)
    except Exception as e:  # keep the CLI friendly; surface the message, not a traceback
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
