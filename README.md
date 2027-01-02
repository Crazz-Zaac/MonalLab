# MonalLab — Phase 0 wedge

A tiny, local-first prototype that tests **one** hypothesis before any of the
bigger product is built:

> **Does semantic search over my _own_ highlights change how I read papers —
> enough to beat a keyword-only reference manager like Zotero?**

Everything else in the MonalLab concept (LaTeX studio, experiment provenance,
Git collaboration, the Tauri/Rust desktop shell, the network firewall) is
deliberately **out of scope** here. If this wedge doesn't delight you in your
own research, none of the rest is worth building yet. If it does, this Python
code becomes the reference implementation to port to Rust later.

## How it works

```
PDF ──► highlights (portable JSON sidecar) ──► embed (local Ollama)
                                                      │
                                           SQLite + sqlite-vec (+ FTS5)
                                                      │
                                     monal search "..."  (semantic or --keyword)
```

- **Portable annotations.** Each `paper.pdf` gets a sibling `paper.json` you can
  read, `grep`, and `git diff`. That on-disk format is the real asset.
- **Privacy by directory.** Papers live under `literature/open_access/` or
  `literature/private/`; the tier is derived from the folder, not a flag.
- **Local-only.** Embeddings run through a local [Ollama](https://ollama.com)
  model. No text leaves your machine.
- **One rebuildable index.** Vectors + metadata + keyword search all live in a
  single SQLite file at `.monal/index.db`. Delete it and `monal index` rebuilds
  it from the sidecars.

## Setup

```bash
# 1. Local embedding model
ollama pull nomic-embed-text

# 2. Install the CLI (editable)
python -m venv .venv && source .venv/bin/activate
pip install -e .

# (dev extras: pip install -e ".[dev]")
```

### Optional: LaTeX for equation highlights

Click **∑ Equation** in the reader's toolbar (or press `E`): the equations on
the visible pages are outlined, found from the fonts PDF.js reports (TeX sets
maths in its own fonts, such as CMMI and CMSY), so no detection model is
involved. Click one, or drag a box around any region. A text selection that
contains maths also offers **∑ LaTeX**, and so does any saved highlight with
maths under it. The LaTeX opens with a KaTeX preview, labelled **from source**
or **recognised**, for you to correct before saving it to the highlight.

The reader gets the LaTeX by the cheapest method that works for the paper:

1. **The paper's own LaTeX (arXiv papers).** The arXiv e-print is fetched once,
   when you first ask for an equation, and cached under `.monal/equations/`.
   The equation is matched by the number printed beside it, or by its symbols,
   and comes back exactly as the authors wrote it. This needs nothing installed.
2. **Recognition from the page (any PDF).** An optional local model reads the
   selected region. It is [RapidLaTeXOCR](https://github.com/RapidAI/RapidLaTeXOCR)
   (Apache-2.0): pix2tex converted to ONNX, so no PyTorch, and about 0.4–1.5 s
   per equation on a laptop CPU. It loads on first use, so `monal serve` starts
   no slower.

```bash
pip install "monallab[math]"   # Python 3.10–3.12 (the engine doesn't support 3.13 yet)
monal math download            # once: ~180 MB, checked against pinned SHA-256 sums
monal math status              # is it ready?
```

After the download, recognition makes **no network requests**: the model files
are only ever fetched by `monal math download`, never implicitly. They live in
`~/.cache/monallab/latexocr/` (override with `MONAL_MATH_MODEL_DIR`) and are
shared by all your projects. Results are cached per (paper, page, region).

To measure all of this on real papers (detection against each paper's LaTeX
source, matching by text, and with `--ocr` the recognition quality and time):
`python scripts/eval_equations.py` (needs `node`; it downloads 15 arXiv papers
once into `~/.cache/monallab/eval-equations/`).

Recognition is good on typical formulas and weak on long words set in maths
(`lrate = d_model^{-0.5} …`), so every result is labelled **from source** or
**recognised**, and you can correct it before saving. Without the extra,
arXiv-source equations and typing LaTeX by hand still work.

### Optional: run it in Docker

Published images are on Docker Hub as
[`rabinbk588/monallab`](https://hub.docker.com/r/rabinbk588/monallab). Pull a
specific version rather than `latest` if you want a fixed one:

```bash
docker pull rabinbk588/monallab:0.3.0     # a release
docker pull rabinbk588/monallab:0.3       # newest 0.3.x
docker pull rabinbk588/monallab:latest    # current master
```

To build it yourself instead: the Docker files live in `docker/`, and the build
context is the repository root, so run Compose against the file rather than
from inside that folder:

```bash
docker compose -f docker/docker-compose.yml up --build
```

This brings up MonalLab on <http://localhost:8787> alongside an Ollama
container for embeddings. Your library is the `workspace/` directory at the
repository root, bind-mounted into the container; everything else stays in
named volumes, including `~/.cache/monallab`, so `monal math download` is paid
once rather than on every rebuild:

```bash
docker compose -f docker/docker-compose.yml exec monallab monal math download
docker compose -f docker/docker-compose.yml exec ollama ollama pull nomic-embed-text
```

`.dockerignore` stays at the repository root because Docker only reads it from
the root of the build context, not from beside the Dockerfile.

## Quick demo (30 seconds)

Load a few bundled sample papers and feel the wedge before committing your own
reading:

```bash
monal init ~/research/demo && cd ~/research/demo
monal seed            # copies sample papers + highlights, builds the index

# Semantic search finds it; keyword search finds nothing (no shared key words):
monal search "context across a long sentence"
monal search "context across a long sentence" --keyword
```

The Attention highlight ("...hard to relate words that sit far apart...") shares
no key words with the query "context across a long sentence", so it comes first under
semantic search and is invisible to keyword search. That gap *is* the wedge.

(Use `monal seed --no-index` to copy the samples without needing Ollama yet.)

## Usage

```bash
# Scaffold a research project
monal init ~/research/my-thesis
cd ~/research/my-thesis

# Discover + download open-access papers from OpenAlex (OA-only by default):
monal fetch "graph neural networks" --limit 3
monal fetch "attention" --venue NeurIPS --limit 5
# PDFs + metadata sidecars land in literature/open_access/ — never private/.

# Or put your own PDFs under literature/open_access/ (or literature/private/):
monal paper literature/open_access/vaswani2017.pdf \
    --title "Attention Is All You Need" --authors "A. Vaswani, N. Shazeer" --year 2017

# Capture highlights (the reliable path)
monal add literature/open_access/vaswani2017.pdf \
    --text "self-attention relates different positions of a single sequence" \
    --page 3 --tags method,attention --note "core idea"

# Or best-effort import of highlights you already made in another reader
monal import-pdf literature/open_access/vaswani2017.pdf

# Build the index, then search by meaning
monal index
monal search "how do transformers handle long-range dependencies"

# A/B against plain keyword search over the same highlights
monal search "long-range dependencies" --keyword

# See exactly what's in the index (counts + per-highlight, needs no Ollama)
monal inspect db           # add --full to stop truncating snippets

# Remove things (moved to .monal/trash/, never unlinked)
monal rm kipf2017 --pdf-only   # just the PDF: the paper and its highlights stay
monal rm kipf2017              # the whole paper: PDF, sidecar and highlights
monal trash list               # what's in the trash
monal trash restore <entry>    # put it back (refuses to overwrite anything)
monal trash empty --yes        # delete for good (also on the Trash and Settings pages)

# Topic map: the library's clusters, labelled, with suggested papers per cluster
monal map                  # add --no-embed to group by shared words, without Ollama

# Share a marked-up paper: a copy of its PDF with your highlights and ink marks
# as real PDF annotations (the original is never changed)
monal export pdf vaswani2017attention   # -> vaswani2017attention.annotated.pdf

# From Zotero 7 (its local API, on this computer; turn it on in Zotero → Settings →
# Advanced): items, their PDFs, and your highlights and notes. Re-running updates.
monal import zotero --list                 # the collections
monal import zotero -c "Literature review" # one collection (repeatable); none: everything
```

Figures exported from the reader (PNG, or Copy with credit) carry their credit and the
paper's licence (from OpenAlex or arXiv) inside the PNG, and go on the project's
credits list, `credits.json`, exportable as Markdown or LaTeX from the Figures tab.

## Projects

Work is organised in projects: a thesis, a survey, a grant. Each has its own papers,
highlights view, Synthesis table, Argument map, notes, figure credits, experiment log
and datasets; the paper list, search, topic map and `.bib` export follow the project
in use. A new project starts empty. Papers are held by reference: each paper, its PDF
and its highlights exist once, so a paper in two projects is the same paper in both.

The library folder is the **main project**, a project like the others (renamable, in
the same panel) with one difference: a paper that is in no other project is in the
main one, so nothing is ever out of sight (a paper fetched on the command line, the
papers of a deleted project). It can't be deleted.

- In the app: the tile under the logo (the project's initials on its colour) shows the
  project in use, and the menu's first heading carries its name; the tile opens the
  Projects panel, a card per project with ⋯ to rename, import into or delete it, and
  New project.
- **Bringing things across.** New project can start with things from another project:
  its papers (shared) and Synthesis table by default, its Argument map, notes and
  experiments (with their datasets) when ticked. Later, **Import from project…**
  (Papers) brings some papers, or everything of a kind, and **Copy to project…** sends
  one paper (its ⋯), note (⋯ in its head), claim (its "copy to…") or experiment. Papers
  are shared; the rest are copies that then change apart. A paper's ⋯ also takes it
  out of a project.
- On disk: `projects/<id>/project.json` (its name and papers) beside its own
  `matrix.json`, `claims.json`, `credits.json`, `notes/`, `experiments/` and
  `datasets/`; the main project's `project.json` is at the top of the library folder.
  A deleted project goes to the trash.
- From the command line:

```bash
monal project create "GNN survey" kipf2017semi velickovic2018graph
monal project add gnn-survey xu2019powerful
monal project use gnn-survey        # where the CLI (and a new browser) starts
monal project list
monal --project "" list             # the main project, once
```

## Notes

Each project has its notes (Literature → Notes, listed under Notes in the menu with
**New note** below them): notes and drafts in
Markdown, one plain `.md` file each in `notes/` (in a project,
`projects/<id>/notes/`), written on the left and shown on the right.

- The bar above the text formats the selection: bold, italic, strikethrough, code,
  headings 1–3, bulleted, numbered and task lists, quote, code block, link, table and a
  line across. Each one toggles (bold on bold text takes it off), lists and headings
  take whole lines, and Ctrl+Z takes each back in one step. Keys (Cmd on a Mac):
  Ctrl+B bold, Ctrl+I italic, Ctrl+E code, Ctrl+K link, Ctrl+Shift+X strikethrough,
  Ctrl+Shift+7 / 8 numbered / bulleted list, Ctrl+Shift+9 quote, Ctrl+Alt+1–3 headings.
- `[@kipf2017semi]`, `[@kipf2017semi, p. 3]` or `[see @a; @b]` cite papers (pandoc's
  syntax), shown as "(Kipf & Welling, 2017, p. 3)"; `$…$` and `$$…$$` are math (KaTeX).
- **Insert a highlight** puts in a quote whose citation links back to the highlight;
  **To notes** on a highlight or a figure in the reader and **Add to Notes** in
  Visualization's Save annotated do the same from where you are, the pictures kept in
  `notes/assets/` with a line saying where they came from.
- **Export**: PDF (printed from the browser: Save as PDF, with a References list in
  your citation style), Word `.docx` (via [pandoc](https://pandoc.org), when
  installed: citations and references in your citation style), LaTeX (a zip with the
  `.tex`, `refs.bib` and its pictures, ready for `pdflatex` and `bibtex`), the `.md` as
  written, or a `.bib` of the papers it cites.
- **Sketch…** draws a picture into a Markdown note (pen, highlighter, eraser, text).
  It is kept as `notes/assets/sketch-….svg` with its strokes inside, so **Redraw** on it
  in the preview opens it to draw on again; a PNG beside it goes into the LaTeX export.
- **New note** asks which kind: a typed note (all of the above), or a **handwritten
  note** of pages to write and draw on with a pen, mouse or
  finger: pen (pressure from a stylus), highlighter, eraser, text boxes, and Select to
  move, resize or delete. Highlights, figures and plots sent to it land on its page,
  linked back to where they came from; pictures can be dropped on a page. Stored as
  `notes/<name>.ink.json`, a plain JSON of strokes, text and pictures; exports to PDF
  (its pages, A4) or JSON.

## Writing

Each project can hold your own papers in LaTeX (Review → **Writing**), as many as you
start (**New writing** under Writing in the menu): each a plain LaTeX folder,
`writing/<name>/` (in a project, `projects/<id>/writing/<name>/`), with the source on
the left and the PDF on the right, **compiled on this computer**: nothing is sent
anywhere. A manuscript from before (`writing/main.tex`) moves into a folder named for
its title the first time Writing opens.

- **Writing's home** (Writing in the menu): every manuscript of the project as a card, with
  the first page of its PDF, its class and compiler, its words, pages and citations, and
  one line on how it stands (compiled, an error at the last compile, changed since the
  PDF, citations not in the library), when it was edited and its last named version.
  Filter by title, sort, open, or ⋮ to rename, duplicate, export or delete.
- Or **Import a .zip** (on the New writing page, or drop it there): an Overleaf download,
  arXiv sources or a co-author's folder. Build files are left out, a folder around
  everything is unwrapped, and its main file becomes `main.tex`. Its own `.bib` files stay
  as they are (a `refs.bib` of its own is never written over), and `refs` is added to its
  `\bibliography{…}` so papers from your library can be cited too. Up to 200 MB.
- Start from a template: a plain article, IEEE conference, ACM, Springer LNCS or a
  thesis chapter (the IEEE, ACM and LNCS classes come with a full TeX Live, or Tectonic
  fetches them).
- It recompiles a moment after you stop typing (or **Compile**, Ctrl+S). Errors and
  undefined citations are listed under the source; click one to go to its line.
- **Suggestions as you type**: after a backslash, commands with their braces and the
  cursor inside (and your own `\newcommand`s); after `\begin{`, environments that come
  with their `\end` and a body to fill; after `\ref{`, your labels; after
  `\includegraphics{`, `\input{` and `\usepackage{`, the pictures, files and packages
  there are. Tab or Enter takes one; Ctrl+Space asks anywhere.
- `\cite{` suggests the library's papers (Ctrl+Space too), and keys the library doesn't
  have are underlined. `refs.bib` is written from the library on every compile, with
  only the papers the text cites. **Cite…** and **Highlight…** (a highlight as a quote,
  cited with its page) put them in from a list.
- **Show in PDF** (Ctrl+Enter, or double-click a line) marks where the line is in the PDF, and clicking
  the PDF goes to its line in the source (SyncTeX).
- **Files**, **Source** and **PDF** (top right) show or hide each pane, as in Overleaf;
  drag the dividers between them to resize (double-click one to put it back), or click the
  green tab on a divider to hide the pane beside it and bring it back. The layout is
  remembered in this browser.
- **PDF**, **Problems** and **Log** are tabs over the output: Problems lists errors and
  undefined citations (click one to go to its line) with a badge, red for errors and amber
  for warnings; when there's no PDF it opens by itself. Log has the whole compile log.
- Click a manuscript's title to rename it; its ⋮ in the menu renames, duplicates, exports,
  downloads the PDF or deletes it.
- Over the PDF: the page in view (type a number to go there), zoom (fit width, fit page,
  50–300%, or Ctrl+scroll), download, and open in a new tab. The ▾ beside **Compile**: turn
  compiling as you type off or on, and **Clean build and compile** throws away `.aux`, `.bbl` and the like for errors that stay after a fix.
- The side panel has three tabs. **Files**; **Outline**: the headings across every
  file, in reading order (through `\input`), the one you're in marked, a click to go there;
  **Search** (Ctrl+Shift+F): find in every file, with match case and regular expressions,
  a click to go to the match.
- A `\ref` whose `\label` is nowhere gets a wavy line, and is listed in Problems where the
  `\ref` is (not where the log says).
- **Import diagrams from run** (a folder's ⋮ in Files, or More): an experiment's outputs folder as
  a grid of its plots (PNG, JPEG, PDF, EPS, SVG) to tick, some or all, copied into a folder
  of the manuscript with names LaTeX reads, optionally each put in as a figure. They
  remember their run: when a later run writes a newer plot, the picture is marked
  *newer* in Files, and **Update from the run** brings it in. **Add a diagram** in the
  same menu takes a picture from your computer instead.
- **Drag and drop**: drag a file or folder onto a folder in Files (or the panel's empty
  space, for the top) to move it; drop files or whole folders from your computer there to
  add them. Drop a picture onto the source and it goes in as a figure, a `.tex` file as
  `\input`, where you drop it; pictures from your computer land in `figures/`. A
  figure never goes into the middle of a sentence: it follows the line.
- The **Files** panel is the folder as a tree, as in Overleaf: new files, folders and
  pictures from its buttons, and each row's ⋯ (or a right-click) renames, moves or
  deletes it (to the Trash). Clicking a picture puts it in the text as a figure.
- **More**: **Export as zip** for Overleaf or a co-author, and **Start over…** with
  another template (the manuscript goes to the Trash). A template whose class your LaTeX
  lacks says which package to install.
- **History** (a tab beside PDF, Problems and Log): versions of the manuscript's text,
  kept on this computer in its hidden `.history/`: after a compile when the text changed
  (at most every 5 minutes), before a restore, a delete or a rename, and when you **Save a
  version…** with a name. Compare any version with now, line by line, and restore a file
  or everything; a restore keeps what was there as a version first. Old versions thin out
  to one a day; named ones stay.
- **Compiler per manuscript** (Compile's ▾): the default, pdfLaTeX, XeLaTeX or LuaLaTeX.
  An import that uses `fontspec`, `unicode-math` or `polyglossia` is set to XeLaTeX.
- **Spell check**, MonalLab's own, the same in every browser: English (US) or (UK), in
  More. Only the words are checked, not commands, environments, keys, labels, maths or
  comments, nor acronyms. A misspelt word gets a wavy line; right-click it for suggestions
  or **Add to your dictionary** (kept in this browser). It runs in the background
  ([nspell](https://github.com/wooorm/nspell) with the SCOWL Hunspell dictionaries, both
  MIT/BSD, in `frontend/vendor/spell/`), loaded only when Writing opens.
- **Word count** in the bar, with pages: the words of the text across `\input` files,
  without commands, maths, comments or references. Click it for the abstract, body,
  captions and each section (click a section to go to it).
- Needs one of [Tectonic](https://tectonic-typesetting.github.io) (preferred; a single
  program that fetches packages as needed), or TeX Live's `latexmk` or `pdflatex` with
  `bibtex`. Without them you can still write, and compile later. The Docker image has
  no LaTeX (it would add gigabytes), so in Docker, Writing edits but doesn't compile.

## Experiments

Beside Literature, the **Experiments** space holds your runs (Experiments, Datasets)
and Visualization:

- **Experiments** — one entry per run or study: its question, **Settings** (what it ran
  with, its datasets) and **Log** (results, and a small table, and notes), status. An
  experiment reads as a page; **Edit** changes it, and nothing is written until **Save**
  (or **Create experiment** for a new one; Cancel and leaving ask before losing changes).
  Its folder is one in the project's code folder or a folder or repo you already have
  (only `outputs/` is added to it), shown as a tree beside it. Compare runs side by side (differences marked), log a run from a
  file a script writes (`{"settings": {...}, "results": {...}}` JSON, or a `key,value` CSV),
  and **Export all…** every experiment as a table (`.csv`, a column per setting and result)
  or as Markdown with `[@key]` citations. **Open in VS Code** on a row opens that
  experiment's folder.
- **Outputs** — each experiment can name the folder its run writes plots, images or
  videos to (relative to the project folder, or a full path). **Open in Visualization**
  shows them, and new plots appear as the run writes them; from Compare, **Compare
  their plots** puts two or more runs side by side, matched by file name. They open
  read-only, through the server, so they work in any browser.
- **Datasets** — source, version, licence, size, notes, and the experiments that use each.
  A folder opened in Visualization can be registered as a dataset.
- Both link to papers, highlights and claims; a paper's Info tab and a claim card list the
  experiments and datasets that use them. Stored as `experiments/*.json` and
  `datasets/*.json` beside `matrix.json`, one file each.

## Reading UI (Phase 1, optional)

A local web app for reading PDFs and highlighting *in the app* — selections are
written straight to the same JSON sidecars the CLI uses, so there's no "save the
annotated PDF" dance and no separate data model.

```bash
pip install -e ".[web]"     # fastapi + uvicorn (kept out of the core install)
monal serve --open          # http://127.0.0.1:8787  (localhost only)
```

Pick a paper, select text in the PDF, click **+ Highlight** → it lands in the
sidecar and the semantic index picks it up on **Reindex**. The CLI (`monal add`,
`monal search`) and the UI operate on identical files.

**Papers** is the home page. At the top, **your literature as a timeline**: a row
per topic (from the topic map), a column per year, a circle per paper, hollow to
read, half filled skimmed, solid read, its size how many highlights it has; dashed
circles are suggested papers, in the row of the papers that cite them. Below it the
list, with how far you've read each paper ("3 of 39") and a tick per highlight, and
beside it the paper you picked (or read last): **Continue on page N**, its topic,
whether its highlights are in a claim or the Synthesis table yet, and **Next in your
review**, a few steps drawn from your own data (tagged highlights that could become
claims, tags that could become table columns, suggested papers, missing details or
PDFs). The menu is one column: the project switcher, then Literature, Review,
Experiments and Visualization, and Settings last (Trash and the theme are inside it).

**Suggested** (a tab beside the list) holds the works several of your papers cite
but you don't have yet (from cached reference lists; **Refresh from OpenAlex**
fetches any that are missing). A paper's highlight count opens Highlights filtered
to that paper. Import, export, Copy bibliography and Check arXiv are under **More**.

To remove a paper, use **Delete PDF** or **Delete** on its row in Papers, or in
the reader's Info tab. *Delete PDF* frees the disk and keeps every highlight: the
paper still opens and shows them. *Delete* takes the sidecar too, so its
highlights and notes go and leave search. Both show exactly what will move
first, put the files in `.monal/trash/`, and offer **Undo** in the status bar.

**Map** shows the shape of your library: each paper is a dot placed by what it
is about (its title, highlights and notes, embedded with the same local model as
search), grouped into clusters labelled by their most distinctive words. Rings are
suggested papers, sitting among the papers that cite them, so thin areas of your
reading stand out. Colour by cluster, reading status, year or a highlight tag;
hover to name a dot, click to open it, or drag across empty space to select a
group and set its reading status in one go. Without Ollama the map falls back to
grouping by shared words and says so. It needs no extra dependencies, and is
cached until a paper's text changes.

Reader controls: zoom (`+` / `−` / `Fit`, or Ctrl/Cmd-scroll), page navigation
(`←` / `→`, or type a page number), and sidebar search that jumps to the page of
a matching highlight. PDF.js is **vendored locally** (not a CDN), so rendering
works fully offline.

To give the page more width, collapse the left menu to an icon rail (`L`, or
**« Collapse** at its foot) and hide the paper panel on the right (`P`, or
**» Hide** in its tab strip). Each comes back from its rail, and both choices are
remembered across reloads. In fit-to-width or fit-page mode, the page re-fits to
the new width.
Drag the panel's left edge to widen it (double-click it for the usual width).

The panel's first tab, **Notes**, is your note on the paper while you read it:
type and it is kept as a note in Notes ("Notes on <title>", citing the paper), with
**Open in Notes** for the full editor. **To note** on a highlight quotes it at the
end, with its page (`> … [@key, p. 3]`). Below, the other notes that cite the
paper. The tab you open last is the one the next paper opens on.

### Code for experiments

A project has one code folder for its experiments (one repo, many runs). A new
project asks for it: **Create a folder for it** (inside the project, as `code/`,
a Git repo by default), **Use a folder or repo I have**, or **Later**. Projects
made before this ask on the Experiment log, and the project's ⋯ has **Code
folder…** to change it. MonalLab adds `README.md` (with a suggested layout),
`.gitignore` and `.monallab/project.json` (which project this is, for VS Code and
`monal run`) only where missing, and never changes or deletes anything there.

Each experiment gets its own folder there, `experiments/<id>/`, once its title is
typed: a `README.md` with its question and settings (written once), `outputs/`
(its outputs folder, unless one was set: Visualization reads its plots from
there), and `<id>.code-workspace`. **Open in VS Code** on the experiment opens
that workspace, the whole repo with the terminal in the experiment's folder:
with VS Code's `code` command when it is on the PATH, else through a `vscode://`
link. Experiments from before get **Create its folder**. Deleting an experiment
leaves its folder as it is.

## Visualization

The app's Experiments space holds, below the experiment log and datasets,
**Visualization** (`http://127.0.0.1:8787/#/visualization/browse`): where you look
at what a run produced. Point it at a run's output folder (it stays in sync as
new plots are written) or add files for the session, then compare plots side
by side across runs or settings, annotate them and save the annotated images.
It also reviews videos and extracts frames. It reads folders straight from disk through
the browser's File System Access API (Chromium-based browsers; others fall back
to a folder upload). Nothing is uploaded to the server: the page is static and
makes no network calls.

```bash
monal serve --open --visualization   # opens Visualization directly
```

Visualization sits in the page beside the menu, like the other views; it keeps
its open folders while you look at Literature. Its three workspaces (Browse,
Compare, Videos) are in the menu. The old `/vision/` and `#/vision/...`
addresses still lead there.

## What to look for (the actual experiment)

Spend a week reading in this, then ask yourself:

1. When you search by *meaning*, does it surface highlights that keyword search
   misses? Run the same query with and without `--keyword` and compare.
2. Does keeping highlights as portable JSON feel freeing vs. a locked-in library?
3. Would you keep using this over your current tool?

If the answers trend "yes," proceed to a real Tauri build (shell in Rust,
porting this logic across incrementally). If "meh," you've saved yourself months.

## Known limits (intentional)

- **Highlight-text extraction from existing PDFs is best-effort.** `pypdf`
  (permissive license) reconstructs highlighted text by matching glyph
  positions to each line's quad-points — good for simple layouts, weaker on
  rotated/multi-column pages. `monal add` is the trustworthy path. For higher
  accuracy you can opt into PyMuPDF (`MONAL_PDF_BACKEND=pymupdf`) *if you have
  it installed and accept its AGPL license for local use* — it is never a
  dependency or bundled, to keep MonalLab permissively licensed.
- No UI yet — this is a CLI on purpose, to test the idea, not the polish.
- Requires Ollama running locally for embeddings.

## Layout

```
src/monallab/
  config.py            # paths, embedding model, tiers
  schemas/             # the portable annotation contract (the core asset)
    models.py          #   Paper, Highlight (pure data, stdlib only)
    sidecar.py         #   load/save/sidecar_path (JSON IO)
  core/
    project.py         # project dirs + tier-by-folder
  ingest/
    pdf.py             # pypdf metadata + best-effort highlight extraction
    openalex.py        # OpenAlex discovery + open-access PDF fetch (stdlib only)
    arxiv_source.py    # equations + macros from an arXiv e-print (read in memory)
    equations.py       # per-paper equation cache, page placement, region matching
  llm/
    embeddings.py      # local Ollama embeddings (stdlib only)
    latexocr.py        # optional local equation OCR (RapidLaTeXOCR, loaded on first use)
  storage/
    index.py           # SQLite + sqlite-vec + FTS5: build & search
  web/                 # Phase-1 reading + highlighter backend (FastAPI)
    app.py             #   thin HTTP layer over the package; serves ../../frontend
  data/seed/           # bundled sample papers for `monal seed`
  cli.py               # the `monal` command
frontend/              # web UI, served by `monal serve` (not bundled in the wheel)
  index.html  app.js  style.css
  mathdetect.js        #   finds equations from PDF.js font info (pure, tested on real pages)
  assets/              #   MonalLab logos
  vendor/pdfjs/        #   PDF.js, vendored locally (fully offline)
  vendor/katex/        #   KaTeX (MIT), renders equation highlights offline
  vendor/codemirror/   #   CodeMirror 5 (MIT), Writing's LaTeX editor, loaded on first use
  vendor/spell/        #   nspell (MIT) + English Hunspell dictionaries (SCOWL), Writing's spell check
  vision/index.html    #   Visualization: plots, images, videos, shown in the app at #/visualization/
tests/
  test_schema.py       # round-trips the sidecar format
  test_seed.py         # keeps the bundled seed library schema-valid
  test_web.py          # web API: list/get papers, add/delete highlights; static pages
docker/
  Dockerfile           # built with the repository root as the context
  docker-compose.yml   # MonalLab + Ollama; run with `-f docker/docker-compose.yml`
.dockerignore          # stays at the root: Docker reads it from the context root
```
