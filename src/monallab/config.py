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
OLLAMA_URL = os.environ.get("MONAL_OLLAMA_URL", "http://localhost:11434").rstrip("/")

# --- LaTeX OCR for equation highlights (#64) ----------------------------------
# A pix2tex ("LaTeX-OCR") API server, which the user runs themselves:
#   pip install "pix2tex[api]"
#   python -m uvicorn pix2tex.api.app:app --port 8502
# 8502 is pix2tex's own default. The default host is loopback and no other
# address is ever contacted, so page images never leave the machine; override
# it only if you knowingly want to use a server elsewhere.
LATEX_OCR_URL = os.environ.get("MONAL_LATEX_OCR_URL", "http://127.0.0.1:8502").rstrip("/")
# Generous: the first request after start-up pays for the model load.
LATEX_OCR_TIMEOUT = float(os.environ.get("MONAL_LATEX_OCR_TIMEOUT", "120"))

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
