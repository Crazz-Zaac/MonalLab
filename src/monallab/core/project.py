"""Project layout: a self-contained, human-readable research directory.

    <root>/
      literature/
        open_access/   # cloud + local AI permitted (Phase 0 uses local only)
        private/       # local-only tier; never leaves the machine
      .monal/
        index.db       # rebuildable SQLite + sqlite-vec index (never source of truth)

Privacy tier is derived *structurally* from which folder a paper lives in, not
from a flag inside the JSON — the filesystem is the enforcement boundary.

Projects (#76): a thesis, a survey and a grant each get a workspace of their
own under ``projects/<id>/`` (see storage/projects.py): the papers it holds
(by reference: one copy of each paper, its highlights shared), and its own
Synthesis table, Argument map, credits, experiment log and datasets. The
library folder itself is the default workspace, holding every paper, so a
library made before projects works unchanged. Which project a request is
about is a context variable (``using``), set from the browser's choice.
"""
from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path

from .. import config

PROJECTS_DIR = "projects"
PROJECT_FILE = "project.json"
# The active project's id; "" is the default workspace (the whole library).
# The CLI takes MONAL_PROJECT; the web app sets it per request.
ACTIVE: ContextVar[str] = ContextVar("monal_project", default=os.environ.get("MONAL_PROJECT", ""))


@dataclass
class Project:
    root: Path

    @property
    def literature(self) -> Path:
        return self.root / config.LITERATURE_DIR

    @property
    def open_access(self) -> Path:
        return self.literature / config.OPEN_ACCESS_DIR

    @property
    def private(self) -> Path:
        return self.literature / config.PRIVATE_DIR

    @property
    def index_db(self) -> Path:
        return self.root / config.INDEX_DIR / config.INDEX_DB

    @property
    def matrix_file(self) -> Path:
        """The literature matrix JSON (may not exist yet), of the active project."""
        return self.workspace / config.MATRIX_FILE

    # --- projects (#76) ---------------------------------------------------------

    @property
    def active(self) -> str:
        """The active project's id, "" for the default workspace; an id with no
        project behind it (deleted, mistyped) counts as the default."""
        pid = ACTIVE.get()
        if pid and (self.root / PROJECTS_DIR / pid / PROJECT_FILE).is_file():
            return pid
        return ""

    @property
    def workspace(self) -> Path:
        """Where the active project's own files live: its folder, or the library
        folder itself for the default workspace."""
        pid = self.active
        return self.root / PROJECTS_DIR / pid if pid else self.root

    @contextmanager
    def using(self, project_id: str) -> Iterator[None]:
        """Act on one project for the duration (a restore into the project an
        item came from, the CLI's --project)."""
        token = ACTIVE.set(project_id or "")
        try:
            yield
        finally:
            ACTIVE.reset(token)

    def scope(self) -> set[str] | None:
        """The paper ids the active project holds; None for the whole library."""
        if not self.active:
            return None
        from ..storage import projects

        return set(projects.papers(self, self.active))

    def iter_scope(self) -> Iterator[tuple[Path, str]]:
        """iter_sidecars, narrowed to the active project's papers: what its
        paper list, highlights, search, table, map and .bib show. Lookups of
        one paper (a link, a citation, "is it in the library?") use
        iter_sidecars, which is always the whole library."""
        keep = self.scope()
        for sc, tier in self.iter_sidecars():
            if keep is None or sc.stem in keep:
                yield sc, tier

    def init(self) -> None:
        for d in (self.open_access, self.private, self.root / config.INDEX_DIR):
            d.mkdir(parents=True, exist_ok=True)
        # Keep the rebuildable index out of version control by default.
        (self.root / config.INDEX_DIR / ".gitignore").write_text("*\n", encoding="utf-8")

    def iter_sidecars(self) -> Iterator[tuple[Path, str]]:
        """Yield (sidecar_json_path, tier) for every paper under literature/."""
        for tier, base in (
            (config.TIER_OPEN, self.open_access),
            (config.TIER_PRIVATE, self.private),
        ):
            if not base.exists():
                continue
            for p in sorted(base.rglob("*.json")):
                yield p, tier

    @classmethod
    def find(cls, start: Path | None = None) -> Project:
        """Walk upward from ``start`` to locate a project root."""
        start = (start or Path.cwd()).resolve()
        for d in [start, *start.parents]:
            if (d / config.INDEX_DIR).exists() or (d / config.LITERATURE_DIR).exists():
                return cls(d)
        return cls(start)
