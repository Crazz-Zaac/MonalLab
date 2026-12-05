# Stack decision: keep the logic in Python, defer the shell (resolves part of #7)

_Decided: 2026-12-05. Supersedes the original "#7 GO → Tauri/Rust" assumption._

With the Phase-0 wedge accepted (see #7), the open question was no longer
_"is the idea good?"_ but _"what do we build it in?"_. This records the
decision and — more importantly — what we deliberately **do not** decide yet.

## The decision in one line

**Keep all logic in Python; build the next UI as a local web app on FastAPI;
defer the desktop-shell / Rust question until that UI exists.**

## Two decisions, not one

The instinct is to pick "the stack" in one move. In reality there are two
separable decisions, and only the first is urgent:

| | Decision | When | Choice |
|---|---|---|---|
| A | **What to build next** | now | the reading + in-app highlighter UX (#10) |
| B | **What to ship it in** | later | TBD — Tauri, Wails, or just the web app |

Decision A is what validates the product further. Decision B is a
packaging/distribution choice that any candidate can satisfy *after* the UX
exists, so making it now would be guessing.

## Why not rewrite in Rust (yet)

- **The working Python logic is the validated asset.** Embeddings (Ollama),
  `sqlite-vec`, the portable sidecar format, and OpenAlex ingest all work and
  were just accepted as the wedge. A rewrite throws that away.
- **The performance argument doesn't hold at this scale.** The compute
  bottleneck is Ollama embedding latency, which is identical regardless of the
  language wrapping it. Semantic search over even thousands of highlights is
  single-digit milliseconds. A Rust port buys performance we cannot perceive.
- **Premature-rewrite risk.** Betting months and the existing codebase on a
  first Rust project, before the UX is proven, is the classic trap.

## Why FastAPI + a browser frontend

- **Reuses 100% of the existing logic** — the API is a thin HTTP layer over
  `monallab.*` (schemas, storage.index, llm.embeddings, ingest). No port.
- **Shell-agnostic.** A web UI + Python backend can later be wrapped by Tauri,
  Wails, or shipped as a plain local web app — Decision B stays open.
- **No new language** to test the next hypothesis (#10): does in-app
  highlighting that writes straight to the sidecar beat `monal add` /
  `import-pdf`?
- PDF.js in the browser gives the reading surface for free.

## Where Rust fits

Rust/Tauri stays a **possible outer shell later**, never a rewrite of the
logic. A Tauri window around the proven web UI is a low-stakes way to learn
Rust once the product earns it: if the Rust shell breaks, the product still
runs as a web app. We don't bet the project on the first Rust codebase.

## Status / next

- `docs/stack.md` (this file) — the decision of record.
- Next build: Phase-1 reading + highlighter UI on FastAPI, reusing the existing
  package, writing highlights directly to the JSON sidecar (#10).
- Decision B (desktop shell) revisited **after** the UI exists and the #10
  hypothesis is tested.
