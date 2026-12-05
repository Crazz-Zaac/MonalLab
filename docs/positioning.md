# MonalLab — Positioning vs Zotero & Paperpile

_Last reviewed: 2025-12-05 (Paperpile facts checked against paperpile.com)._

This note records where MonalLab's wedge actually differs from the two closest
reference managers, so feature scope stays aimed at real differentiation rather
than rebuilding table stakes. It feeds the go/no-go in issue #7.

## Shared table stakes (NOT differentiators)

Both Zotero and Paperpile already do all of these — building them better is not
how MonalLab wins:

- Discovery / import of papers
- PDF reading + annotations
- BibTeX / citation export
- Shared collaboration
- Paperpile additionally has source-linked AI (see below)

So "a nicer PDF reader + AI chat" is **not** a defensible position.

## Where MonalLab is structurally different

| Dimension | Zotero | Paperpile | MonalLab |
|---|---|---|---|
| Data ownership | Opaque local SQLite DB | Cloud-first (their cloud + Google Drive) | Plain files on disk, source of truth |
| Annotations | Locked in DB | Locked in cloud | **Portable JSON sidecars** (grep/git-diff-able) |
| AI | None native | **Routes PDFs to 3rd-party cloud LLMs** | **Local Ollama; privacy tiers** |
| Offline | Partial | Bolted-on storage/citing only | **Offline-first by design** |
| Semantic search over *your* highlights | No (keyword) | No (outsources to external LLM per session) | **Local semantic index** |
| LaTeX writing studio | No | No (Google Docs/Word) | Planned, first-class |
| Experiment/figure provenance | No | No | Planned, first-class |
| License / cost | Open-source / free | Closed / subscription (~$3–5/mo academic) | Open-source / free |

### Key finding on Paperpile's AI

Paperpile's "Ask AI" (private beta) is a **router to third-party cloud
assistants** — it sends your PDFs out to ChatGPT, Gemini, Claude, Copilot, or
NotebookLM through your own accounts ("bring your research library to any AI
assistant"). It builds **no local index** and has **no local-model path**, so
unpublished / NDA / confidential work must leave the machine to use AI.

MonalLab's `private/` tier + local Ollama removes exactly that objection. This
is the differentiator that competitors cannot copy without abandoning their
model (Zotero its DB/sync, Paperpile its cloud).

## Implication for scope

- Paperpile *validates* rather than threatens the wedge. The reading loop alone
  will not out-polish Paperpile.
- The win is: **"I own my data, it runs offline, AI stays local, and the
  writing + experiment half of the research lifecycle lives here too."**
- Therefore the **LaTeX studio** and **experiment/provenance** phases are real
  differentiators and should not be treated as afterthoughts.

## Caveat

Paperpile's "Ask AI" and its macOS Word plugin are both **private beta** as of
Dec 2025 — Paperpile is actively moving here. Re-check before any public launch.

## Sources

- https://paperpile.com/blog/pdf-ai-assistant/
- https://paperpile.com/changelog/
- https://forum.paperpile.com/t/add-support-for-offline-mode/26
- https://forum.paperpile.com/t/ai-reading-assistant/10811
