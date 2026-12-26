#!/usr/bin/env python3
"""End-to-end verification for issue #1: index + search with Ollama + sqlite-vec.

This exercises the one Phase 0 path that CI can't (it needs a live Ollama and
the sqlite-vec extension). It builds a throwaway project from the bundled seed
library, indexes it, and checks the semantic/keyword pipeline.

Prerequisites:
    pip install -e .
    ollama pull nomic-embed-text      # and have `ollama serve` running

Run:
    python scripts/verify_phase0.py

Exit codes:
    0  all checks passed
    1  a check failed
    2  prerequisites missing (deps not installed, Ollama down, or no sqlite ext)
"""
from __future__ import annotations

import sys
import tempfile
from importlib import resources
from pathlib import Path

GREEN, RED, YELLOW, RESET = "\033[32m", "\033[31m", "\033[33m", "\033[0m"


def ok(msg: str) -> None:
    print(f"{GREEN}PASS{RESET} {msg}")


def fail(msg: str) -> None:
    print(f"{RED}FAIL{RESET} {msg}")


def warn(msg: str) -> None:
    print(f"{YELLOW}WARN{RESET} {msg}")


def main() -> int:
    # --- 1. dependencies importable ------------------------------------------
    try:
        from monallab import config
        from monallab.core.project import Project
        from monallab.llm.embeddings import EmbeddingError, embed_one
        from monallab.storage import index as idx

        import sqlite_vec  # noqa: F401  (import-time availability check)
    except Exception as e:  # noqa: BLE001 (surface any import problem plainly)
        print(f"{RED}prerequisite missing:{RESET} {e}")
        print("Run `pip install -e .` first (needs pypdf + sqlite-vec).")
        return 2

    # --- 2. Ollama reachable + embedding dimension matches config ------------
    try:
        probe = embed_one("a short probe sentence")
    except EmbeddingError as e:
        print(f"{RED}prerequisite missing:{RESET} {e}")
        return 2
    dim = len(probe)
    if dim == config.EMBED_DIM:
        ok(f"Ollama reachable; embedding dim {dim} matches config.EMBED_DIM")
    else:
        fail(
            f"embedding dim {dim} != config.EMBED_DIM {config.EMBED_DIM} "
            f"(set MONAL_EMBED_DIM={dim}, or check MONAL_EMBED_MODEL)"
        )
        return 1

    failures = 0
    with tempfile.TemporaryDirectory() as d:
        proj = Project(Path(d))
        proj.init()

        # seed the throwaway project from the bundled sample library
        seed_dir = resources.files("monallab.data.seed")
        n_files = 0
        for entry in seed_dir.iterdir():
            if entry.name.endswith(".json"):
                (proj.open_access / entry.name).write_text(
                    entry.read_text(encoding="utf-8"), encoding="utf-8"
                )
                n_files += 1
        ok(f"seeded {n_files} sample papers into a throwaway project")

        # --- 3. index builds (needs the sqlite-vec loadable extension) -------
        try:
            db = idx.connect(proj.index_db)
        except Exception as e:  # noqa: BLE001
            print(f"{RED}prerequisite/setup error:{RESET} {e}")
            print(
                "Your Python's sqlite3 may not permit loadable extensions, "
                "which sqlite-vec needs. Try the python.org build or a conda env."
            )
            return 2

        try:
            n = idx.rebuild(db, proj)
            if n > 0:
                ok(f"indexed {n} highlights")
            else:
                fail("index built 0 highlights")
                failures += 1

            # --- 4. semantic search returns results --------------------------
            query = "context across a long sentence"
            sem = idx.search_semantic(db, query, k=5)
            if sem:
                ok(f"semantic search returned {len(sem)} results for {query!r}")
            else:
                fail(f"semantic search returned nothing for {query!r}")
                failures += 1

            # --- 5. the wedge: keyword finds nothing for the no-overlap query -
            kw = idx.search_keyword(db, query, k=5)
            if not kw:
                ok(f"keyword search returned 0 for {query!r} (expected — this is the wedge)")
            else:
                warn(
                    f"keyword search returned {len(kw)} for {query!r} "
                    f"(expected 0; FTS tokenizer may differ)"
                )

            # --- 6. quality signal: did semantic surface the right highlight? -
            top_papers = [r[0] for r in sem]
            if "vaswani2017attention" in top_papers:
                rank = top_papers.index("vaswani2017attention") + 1
                ok(f"semantic ranked the Attention highlight #{rank} for {query!r}")
            else:
                warn(
                    "semantic did not put the Attention paper in the top 5 "
                    "(embedding quality varies by model — eyeball the hit below)"
                )

            if sem:
                top = sem[0]
                print(f"\n  top semantic hit: {top[1]} (p.{top[4]})")
                print(f"    {(top[2] or '').strip()[:140]}")
        finally:
            db.close()

    print()
    if failures == 0:
        print(f"{GREEN}VERIFICATION PASSED{RESET} — index + search work end to end.")
        return 0
    print(f"{RED}VERIFICATION FAILED{RESET} — {failures} check(s) failed.")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
