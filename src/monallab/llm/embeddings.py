"""Local embeddings via Ollama's HTTP API.

Uses only the Python standard library (urllib) so the wedge has no network
dependencies beyond a locally running Ollama. No text ever leaves the machine.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request

from .. import config


class EmbeddingError(RuntimeError):
    pass


def embed(texts: list[str], model: str | None = None) -> list[list[float]]:
    """Return one embedding vector per input string (order preserved)."""
    if not texts:
        return []
    model = model or config.EMBED_MODEL
    url = f"{config.OLLAMA_URL}/api/embed"
    payload = json.dumps({"model": model, "input": texts}).encode("utf-8")
    req = urllib.request.Request(
        url, data=payload, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as e:
        raise EmbeddingError(
            f"Could not reach Ollama at {config.OLLAMA_URL}. "
            f"Start it with `ollama serve` and pull the model with "
            f"`ollama pull {model}`. Detail: {e}"
        ) from e
    embeddings = data.get("embeddings")
    if not embeddings:
        raise EmbeddingError(f"Ollama returned no embeddings (response: {data!r})")
    return embeddings


def embed_one(text: str, model: str | None = None) -> list[float]:
    return embed([text], model=model)[0]
