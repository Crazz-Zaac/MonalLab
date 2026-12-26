"""Local embeddings via Ollama's HTTP API.

Uses only the Python standard library (urllib) so the wedge has no network
dependencies beyond a locally running Ollama. No text ever leaves the machine.
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request

from .. import config


class EmbeddingError(RuntimeError):
    pass


# Task prefixes (#116). Retrieval models are trained with a marker in front of
# the text saying what it is for; left out, the query and the passages land in
# the wrong places and ranking suffers (an unrelated highlight first). Keyed by
# model family; MONAL_EMBED_QUERY_PREFIX / MONAL_EMBED_DOC_PREFIX override.
_NOMIC = {"query": "search_query: ", "document": "search_document: ",
          "clustering": "clustering: "}
_E5 = {"query": "query: ", "document": "passage: ", "clustering": "query: "}
_ASK = "Represent this sentence for searching relevant passages: "
_QUERY_ONLY = {"query": _ASK, "document": "", "clustering": ""}
# Arctic Embed 2.0 (Ollama: snowflake-arctic-embed2) changed its query prefix
# to "query: ", still on queries only; v1 keeps the sentence above.
_ARCTIC2 = {"query": "query: ", "document": "", "clustering": ""}
TASKS = ("query", "document", "clustering")


def task_prefixes(model: str | None = None) -> dict[str, str]:
    """The prefix for each task (``query``, ``document``, ``clustering``) that
    ``model`` was trained with; empty strings for a model that takes none."""
    base = (model or config.EMBED_MODEL).split(":")[0].split("/")[-1].lower()
    if base.startswith("nomic-embed"):
        out = dict(_NOMIC)
    elif "e5" in base.split("-"):
        out = dict(_E5)
    elif base.startswith("snowflake-arctic-embed") and (
            base.startswith("snowflake-arctic-embed2") or re.search(r"-v2(\.\d+)?$", base)):
        out = dict(_ARCTIC2)
    elif base.startswith(("mxbai-embed", "snowflake-arctic-embed")):
        out = dict(_QUERY_ONLY)
    else:
        out = {t: "" for t in TASKS}
    q, d = os.environ.get("MONAL_EMBED_QUERY_PREFIX"), os.environ.get("MONAL_EMBED_DOC_PREFIX")
    if q is not None:
        out["query"] = q
    if d is not None:
        out["document"] = out["clustering"] = d
    return out


def embed(texts: list[str], model: str | None = None, timeout: float = 120,
          prefix: str = "") -> list[list[float]]:
    """Return one embedding vector per input string (order preserved).

    ``timeout`` (seconds) bounds the wait: a whole reindex may take a while,
    one highlight saved in the reader should not hang on a stuck Ollama.
    ``prefix`` goes in front of every text: a task prefix (``task_prefixes``).
    """
    if not texts:
        return []
    if prefix:
        texts = [prefix + t for t in texts]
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


def embed_one(text: str, model: str | None = None, prefix: str = "") -> list[float]:
    return embed([text], model=model, prefix=prefix)[0]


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
