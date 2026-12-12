"""Shared text cleanup for PDF-derived strings.

PDF text carries the page layout: words split across lines and newlines in the
middle of sentences. Both the highlight path (web) and the bibliography parser
(ingest.citations) need the same normalization, so it lives here.
"""
from __future__ import annotations

import re

_HYPHEN_BREAK = re.compile(r"-[ \t]*\n[ \t]*")
_NEWLINES = re.compile(r"[ \t]*\n[ \t]*")
_RUNS = re.compile(r"[ \t]{2,}")


def dehyphenate(text: str) -> str:
    """Clean PDF line-break artifacts out of extracted text.

    Joins words split across a line break ("bench-\\nmark" -> "benchmark") and
    folds the remaining newlines to single spaces, so the stored text — and its
    embedding — read naturally. Real hyphens ("self-attention") are kept: only a
    hyphen immediately before a line break is removed.
    """
    text = _HYPHEN_BREAK.sub("", text)
    text = _NEWLINES.sub(" ", text)
    text = _RUNS.sub(" ", text)
    return text.strip()
