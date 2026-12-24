"""Central configuration for the MonalLab Phase 0 wedge.

All values can be overridden via environment variables so you can point at a
different Ollama host or embedding model without touching code.
"""
from __future__ import annotations

import os

# --- Embeddings (local, via Ollama) ------------------------------------------
# Pull the model once with:  ollama pull nomic-embed-text
EMBED_MODEL = os.environ.get("MONAL_EMBED_MODEL", "nomic-embed-text")
EMBED_DIM = int(os.environ.get("MONAL_EMBED_DIM", "768"))  # nomic-embed-text -> 768
# Days a deleted paper, PDF or highlight stays in the trash before it is
# deleted for good (on the next listing of the trash, or the next start).
TRASH_DAYS = int(os.environ.get("MONAL_TRASH_DAYS", "30"))
OLLAMA_URL = os.environ.get("MONAL_OLLAMA_URL", "http://localhost:11434").rstrip("/")

# --- Equations as LaTeX (#64) ------------------------------------------------
# Model files for the optional equation OCR (`pip install "monallab[math]"`,
# then `monal math download`). Shared by every project, so they live in the
# user's cache directory rather than in one project's .monal/.
MATH_MODEL_DIR = os.environ.get("MONAL_MATH_MODEL_DIR") or os.path.join(
    os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache"),
    "monallab", "latexocr",
)

# OpenAlex asks API users for a contact address so it can reach heavy users
# ("the polite pool"). We never send one by default: an email address is
# identifying, and discovery requests are meant to leave nothing behind. Set
# MONAL_OPENALEX_MAILTO yourself if you want to opt in.
OPENALEX_MAILTO = os.environ.get("MONAL_OPENALEX_MAILTO", "").strip()

# --- Project layout (relative to a project root) -----------------------------
LITERATURE_DIR = "literature"
OPEN_ACCESS_DIR = "open_access"
PRIVATE_DIR = "private"
INDEX_DIR = ".monal"
INDEX_DB = "index.db"
# The literature matrix (#60). Deliberately at the project root, not under
# literature/ — Project.iter_sidecars() globs literature/**/*.json and would
# otherwise load it as a paper — and not under .monal/, which is rebuildable
# cache and gitignored. This file is hand-editable and meant to be committed.
MATRIX_FILE = "matrix.json"

# --- Privacy tiers -----------------------------------------------------------
TIER_OPEN = "open_access"
TIER_PRIVATE = "private"

# --- Reading status (#62) ----------------------------------------------------
# Triage for a growing library. "" means unset, which is what every paper
# written before this field existed reads back as.
READING_STATUSES = ("to-read", "skimmed", "read", "cited")

# --- Highlight tags ----------------------------------------------------------
# The default research vocabulary offered in the tag picker. Free-form tags are
# always allowed; this is a starting set, not a closed list. Tags are stored
# lower-cased so "Claim" and "claim" can never split a filter in two.
RESEARCH_TAGS = (
    "claim",
    "method",
    "dataset",
    "result",
    "limitation",
    "to-cite",
    "question",
)
