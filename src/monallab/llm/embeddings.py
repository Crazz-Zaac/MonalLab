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


def embed(texts: list[str], model: str | None = None, timeout: float = 120) -> list[list[float]]:
    """Return one embedding vector per input string (order preserved).

    ``timeout`` (seconds) bounds the wait: a whole reindex may take a while,
    one highlight saved in the reader should not hang on a stuck Ollama.
    """
    if not texts:
        return []
    model = model or config.EMBED_MODEL
    url = f"{config.OLLAMA_URL}/api/embed"
    payload = json.dumps({"model": model, "input": texts}).encode("utf-8")
    req = urllib.request.Request(
        url, data=payload, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        # Ollama answered: running, but (most often) without this model.
        raise EmbeddingError(
            f"Ollama is running but could not embed with {model} "
            f"(HTTP {e.code}). Pull the model with `ollama pull {model}`."
        ) from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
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


def status(timeout: float = 1.5) -> dict:
    """Is Ollama up, and does it have the embedding model? Never raises.

    ``{"state": "running" | "model-missing" | "off", "url", "model", "models"}``.
    """
    model = config.EMBED_MODEL
    out = {"state": "off", "url": config.OLLAMA_URL, "model": model, "models": []}
    try:
        with urllib.request.urlopen(f"{config.OLLAMA_URL}/api/tags", timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return out
    names = [m.get("name", "") for m in data.get("models", []) if isinstance(m, dict)]
    out["models"] = names
    # "nomic-embed-text" is listed as "nomic-embed-text:latest".
    have = any(n == model or n.split(":")[0] == model.split(":")[0] for n in names)
    out["state"] = "running" if have else "model-missing"
    return out
