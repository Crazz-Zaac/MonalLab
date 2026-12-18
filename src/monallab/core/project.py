"""Project layout: a self-contained, human-readable research directory.

    <root>/
      literature/
        open_access/   # cloud + local AI permitted (Phase 0 uses local only)
        private/       # local-only tier; never leaves the machine
      .monal/
        index.db       # rebuildable SQLite + sqlite-vec index (never source of truth)

Privacy tier is derived *structurally* from which folder a paper lives in, not
from a flag inside the JSON — the filesystem is the enforcement boundary.
"""
from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

from .. import config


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
        """The literature matrix JSON (may not exist yet)."""
        return self.root / config.MATRIX_FILE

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
