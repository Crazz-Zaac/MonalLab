"""Regression tests for FTS keyword-query building.

Pure-function tests — importing monallab.storage.index does not require
sqlite-vec or Ollama (those are imported lazily inside functions).
"""
from monallab.storage.index import _fts_match


def test_fts_match_quotes_terms_and_neutralizes_operators():
    # "long-range dependencies" previously crashed FTS5: no such column: range
    assert _fts_match("long-range dependencies") == '"long" "range" "dependencies"'


def test_fts_match_single_term():
    assert _fts_match("attention") == '"attention"'


def test_fts_match_returns_none_for_no_tokens():
    assert _fts_match("") is None
    assert _fts_match("   -  :  *  ") is None
