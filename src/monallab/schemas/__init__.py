"""Data models and sidecar persistence — MonalLab's core on-disk contract.

Import from here rather than the submodules::

    from monallab.schemas import Paper, Highlight, load_sidecar, save_sidecar
"""
from .models import SCHEMA_VERSION, Highlight, Paper
from .sidecar import load_sidecar, save_sidecar, sidecar_path

__all__ = [
    "SCHEMA_VERSION",
    "Highlight",
    "Paper",
    "load_sidecar",
    "save_sidecar",
    "sidecar_path",
]
