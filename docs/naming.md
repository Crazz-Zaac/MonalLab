# Naming decision: MonalLab (resolves #6)

_Decided: 2025-12-05._

The early concept draft used **MonalLab**, **MunalLab**, and the index dir
`.munal/` interchangeably. This records the one canonical set of spellings so
the inconsistency does not propagate into code, schemas, or directory layouts.

## Canonical forms

| Use | Canonical | Notes |
|---|---|---|
| Product / brand name | **MonalLab** | matches the GitHub repo |
| Python package / import root | **`monallab`** | `src/monallab/`, `from monallab...` |
| CLI command | **`monal`** | the `monal` console script |
| Hidden index directory | **`.monal/`** | `config.INDEX_DIR` |
| Environment-variable prefix | **`MONAL_`** | e.g. `MONAL_EMBED_MODEL`, `MONAL_OLLAMA_URL` |

**Rejected:** "MunalLab" and `.munal/` (the "u" spellings). They appear only in
the original concept draft, never in code.

## Status

- **Code, README, `config.py`:** already consistent with the above
  (verified — no "u"-variant spelling exists in tracked files).
- **Concept draft PDF (`idea_draft/`):** still uses `MunalLab` / `.munal`. It is
  gitignored and binary, so update its source when convenient; it does not
  affect the codebase.

## Guard

A quick check that no stray spelling has crept in:

```bash
git grep -i "munal" -- . ':(exclude)idea_draft/*'   # expect: no matches
```
