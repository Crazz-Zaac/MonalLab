"""Reading and writing the portable JSON sidecar files on disk.

``paper.pdf`` <-> ``paper.json``. Kept separate from the pure data models so the
models stay IO-free and trivially testable.
"""
from __future__ import annotations

import json
from pathlib import Path

from .models import Paper


def sidecar_path(pdf_path: Path) -> Path:
    """Sidecar JSON path for a given PDF (``paper.pdf`` -> ``paper.json``)."""
    return Path(pdf_path).with_suffix(".json")


def load_sidecar(path: Path) -> Paper:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return Paper.from_dict(data)


def save_sidecar(paper: Paper, path: Path) -> None:
    Path(path).write_text(
        json.dumps(paper.to_dict(), indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
