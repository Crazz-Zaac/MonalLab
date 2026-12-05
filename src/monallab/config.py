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

# --- Project layout (relative to a project root) -----------------------------
LITERATURE_DIR = "literature"
OPEN_ACCESS_DIR = "open_access"
PRIVATE_DIR = "private"
INDEX_DIR = ".monal"
INDEX_DB = "index.db"

# --- Privacy tiers -----------------------------------------------------------
TIER_OPEN = "open_access"
TIER_PRIVATE = "private"
