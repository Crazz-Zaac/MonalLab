"""Project settings the person chooses in the app: ``settings.json``.

Beside ``matrix.json`` and ``claims.json`` at the project root (not in
``.monal/``, which is a cache): a setting is the person's choice, like their
library, and travels with it. Only known keys are kept; a missing or unreadable
file means the defaults, and a bad value is refused rather than stored.

Today it holds how long the trash keeps things (``trash_days``); without a
choice, ``config.TRASH_DAYS`` (30, or ``MONAL_TRASH_DAYS``) applies.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .. import config

SETTINGS_FILE = "settings.json"
MAX_TRASH_DAYS = 3650  # ten years: longer is "until emptied" (0)


def path(project: Any) -> Path:
    return project.root / SETTINGS_FILE


def load(project: Any) -> dict[str, Any]:
    try:
        data = json.loads(path(project).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def trash_days(project: Any) -> int:
    """How many days a trash entry is kept (0: until the trash is emptied)."""
    v = load(project).get("trash_days")
    if isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= MAX_TRASH_DAYS:
        return v
    return config.TRASH_DAYS


def set_trash_days(project: Any, days: int) -> int:
    """Store the choice; raises ValueError outside 0..MAX_TRASH_DAYS."""
    if isinstance(days, bool) or not isinstance(days, int) or not 0 <= days <= MAX_TRASH_DAYS:
        raise ValueError(f"days must be a whole number from 0 to {MAX_TRASH_DAYS}")
    data = load(project)
    data["trash_days"] = days
    path(project).write_text(json.dumps(data, indent=1) + "\n", encoding="utf-8")
    return days


def default_project(project: Any) -> str:
    """The project the CLI and a browser without a choice start in (#76): set
    by ``monal project use``; "" is the whole library."""
    v = load(project).get("project")
    return v if isinstance(v, str) else ""


def set_default_project(project: Any, project_id: str) -> str:
    data = load(project)
    if project_id:
        data["project"] = project_id
    else:
        data.pop("project", None)
    path(project).write_text(json.dumps(data, indent=1) + "\n", encoding="utf-8")
    return project_id
