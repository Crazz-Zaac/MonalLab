"""MonalLab Phase-1 local web UI.

A thin FastAPI layer over the existing ``monallab`` package (schemas, storage,
llm, ingest). It adds no new logic and no new data model: highlights created in
the browser are written straight to the same portable JSON sidecars the CLI
uses, so the CLI and the UI interoperate on identical files.

The server is meant to bind to localhost only — it is a local-first reading
tool, not a web service.
"""
from .app import create_app

__all__ = ["create_app"]
