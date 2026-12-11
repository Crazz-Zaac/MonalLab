# Spike: react-pdf-highlighter for the reader (resolves #35)

_Decided: 2026-12-11. Decision spike — evaluates, does not migrate._

**Recommendation: NO-GO (for now).** Keep the vanilla PDF.js viewer. Add
area/figure highlights to it directly — the one capability that motivated the
spike already fits our sidecar and does not need the library. Revisit only if
we adopt React for other reasons (Decision B in [stack.md](../stack.md)).

## What was evaluated

- [`react-pdf-highlighter`](https://www.npmjs.com/package/react-pdf-highlighter)
  (agentcooper, the original).
- [`react-pdf-highlighter-extended`](https://github.com/DanielArnould/react-pdf-highlighter-extended)
  (DanielArnould, the fork named in the issue as "more active").

Both are React component sets that render text **and** area (rectangle)
highlights over PDF.js, with position persistence, scroll-to and popups.

## Facts (npm registry, checked 2026-12-11)

| | react-pdf-highlighter | react-pdf-highlighter-extended |
|---|---|---|
| Latest published | `8.0.0-rc.0` | `8.1.0` |
| Published on | **2024-09-14** | **2024-07-05** |
| Stable? | No — a release candidate; no stable 8.x ever shipped | Yes, but only 3 versions exist (7.0.0, 8.0.0, 8.1.0) |
| `pdfjs-dist` pin | `4.4.168` | `^4.4.168` |
| React | peer `>=18` | peer `^18.3.1` |
| Other direct deps | `react-rnd`, `ts-debounce` | `react-rnd`, `lodash.debounce` |

Both packages have been **dormant for ~1.5 years** as of this writing. The
original's newest release is a release candidate that never stabilised; the
fork, despite its reputation, has three releases total and none newer than
mid-2024. Both are effectively single-maintainer.

## Against the issue's hard constraints

1. **Sidecar schema stays authoritative — ✅ not a blocker, and it cuts the
   other way.** Our `Highlight.rects` is already a list of fractional
   `{x, y, w, h}` boxes (0–1), independent of zoom and page pixel size, with
   `text` *and* `note` optional (the API requires only one of them). That is
   exactly what an area highlight is: a box plus a label. So the format the
   library would have to map *into* is a format we can already write *without*
   it. The schema is not a reason to adopt — it's a reason we don't need to.
2. **Fully offline — ⚠️ possible but we own a build.** Unlike PDF.js today
   (one vendored UMD/IIFE file dropped in `frontend/vendor/`), these ship as
   ESM/CJS React modules meant to be imported and bundled. "Vendor the built
   bundle" means *we* produce and commit a self-built bundle and own that
   output. Doable, but it is not drop-in like `pdf.min.js`.
3. **Supply chain — ⚠️ worse posture.** Adoption adds React + react-dom +
   `pdfjs-dist@4` + `react-rnd` (→ `re-resizable`, `react-draggable`) + a
   debounce lib, plus the whole dev-time bundler tree. For a local-first,
   privacy-first tool that currently ships **zero** `node_modules` at runtime
   and has no lockfile, that is a real increase in attack surface behind a
   dormant, single-maintainer dependency.
4. **Build toolchain — ✖️ this is the deciding ground.** The project today has
   **no** `package.json`, no bundler, no build step; the frontend is hand-
   written JS served as-is. These libraries require React 18 + a bundler
   (Vite/esbuild/webpack) + a build step to produce the vendored asset. That is
   precisely the net-new toolchain [stack.md](../stack.md) chose to avoid
   ("no new language", minimal tech, keep the shell decision open). Introducing
   it to gain one feature we can already express is the wrong trade now.

### Extra friction: PDF.js major

Both libraries bring **`pdfjs-dist@4.4.168`**; we vendor **3.11.174**. Adopting
either means either running two PDF.js majors at once or migrating the whole
viewer to v4 (ESM worker, top-level await, different integration than our v3
global). Non-trivial, and unrelated to the highlighting win.

## The alternative: area highlights on the current viewer

The spike's headline benefit is figure/table (area) highlights. On the vanilla
viewer this is a **frontend-only** addition, no new dependency:

- **Store:** already supported. `POST /api/papers/{id}/highlights` with
  `{ note, page, rects: [ {x,y,w,h} ], color }` — `text` empty, `note` as the
  label. `Highlight.rects` and the API's "text **or** note" rule already cover
  it ([app.py](../../src/monallab/web/app.py), `add_highlight`).
- **Render:** already supported. `drawPageHighlights` paints saved `rects`
  regardless of how they were made ([app.js](../../frontend/app.js)).
- **Create:** the missing ~day of work — a drag-to-draw-rectangle tool that
  emits one fractional rect and a short label, reusing the existing POST.

So we get the one capability that motivated the spike while keeping the offline,
zero-runtime-dependency, no-build-step posture intact.

## Recommendation

**No-go on adopting react-pdf-highlighter / -extended now.** Add area
highlights to the existing viewer instead (new follow-up issue). The library's
maintenance status, the React + bundler + build-step requirement, and the
PDF.js v4 jump all cut against a local-first tool, and its headline benefit is
already reachable through our own sidecar.

Per the issue, the "if no-go, finish the highlighter on the vanilla viewer via
#19 and #22" path is already done (both merged).

### When to revisit

- If **Decision B** brings React into the stack for other reasons, re-evaluate
  against a *then-current, maintained* release (not a 2024 RC), re-checking the
  `pdfjs-dist` pin and maintenance activity at that time.
- If area highlights on the vanilla viewer prove too fiddly to align reliably
  across zoom levels, that would be concrete evidence to reopen this.

## No throwaway prototype branch — and why

The issue asked for a throwaway branch round-tripping a text + area highlight
offline. Building it would require standing up the exact React + bundler
toolchain this spike recommends against, to demonstrate a round-trip that is
already trivially true: an area highlight is a `rects` box with a `note`, which
the current sidecar and API accept unchanged. If a hands-on demo is wanted, the
higher-value one is the vanilla-viewer area-highlight tool described above.
