# The sidecar format

Every paper in a MonalLab project is a PDF and a JSON file of the same name
beside it, for example `literature/open_access/kipf2017.pdf` and
`kipf2017.json`. The JSON file, the *sidecar*, holds everything you added:
the paper's details, its reading status and its highlights. It is the
portable contract: the search index, the Matrix and the topic map are caches
rebuilt from it, and it is meant to be read, diffed and committed.

New fields are always additive and optional, so a sidecar written by an older
version loads unchanged.

## A paper

```json
{
  "paper_id": "kipf2017",
  "title": "Semi-Supervised Classification with Graph Convolutional Networks",
  "authors": ["Thomas N. Kipf", "Max Welling"],
  "year": 2017,
  "doi": "",
  "venue": "ICLR",
  "access_tier": "open_access",
  "source_pdf": "kipf2017.pdf",
  "status": "read",
  "arxiv_id": "1609.02907",
  "arxiv_version": 4,
  "schema_version": 1,
  "highlights": []
}
```

`status` is `""`, `"to-read"`, `"skimmed"`, `"read"` or `"cited"`.

**Removed figures (#182).** `hidden_figures` lists the detected figures and
tables you removed from the paper's Figures list, each as `"page|label"`, for
example `["3|Figure 2", "7|Table 1"]`. It is written only when it has entries,
and it changes nothing in the PDF.

**Linked citations (Cite → Link here).** `cite_links` keeps in-text citations
that detection missed and you linked by hand, so they are markers on the page
from then on. Each entry is
`{"id": "c_0001", "page": 1, "rects": [...], "text": "Deng et al., 2013",
"refs": [{"label": "Deng et al., 2013", "query": "...", "title": "..."}]}`:
`rects` are page fractions, as for highlights, and `query` is the reference
string the card looks up. It is written only when it has entries.

**Digitized figure data (#101).** `digitized` holds data read off a figure
by hand, one entry per figure: `{"figure": "3|Figure 2", "page": 3, "label":
"Figure 2", "region": {...}, "axes": {"x": [two ticks], "y": [two ticks],
"xlog": false, "ylog": false}, "series": [{"name", "color", "points": [[x,
y], ...]}], "updated_at": "..."}`. Ticks and points are fractions of the
figure's crop; data values are worked out from the ticks when read, never
stored, and are estimates, not the authors' data. It is written only when it
has entries.

## A text highlight

```json
{
  "id": "h_0001",
  "text": "we introduce a layer-wise propagation rule",
  "page": 2,
  "note": "the key idea",
  "color": "yellow",
  "tags": ["method"],
  "rects": [{"x": 0.118, "y": 0.402, "w": 0.764, "h": 0.013}],
  "latex": "",
  "latex_source": "",
  "created_at": "2026-12-20T10:15:30.123456+00:00"
}
```

**Coordinates.** `rects` are boxes as fractions (0..1) of the page's width and
height, measured from the top-left corner, so they don't depend on zoom or on
the page's size in pixels.

**Equations (#64).** `latex` and `latex_source` are set only for an equation
highlight. `latex_source` is `"arxiv"` (from the paper's own source), `"ocr"`
(recognised from the page image) or `"manual"` (typed or corrected by you).

## An ink mark (#120)

A freehand mark on the page, such as a circled figure, an underlined term,
a box around a result or an arrow between two claims, is a highlight with
`"kind": "ink"`. It shares the highlight's note, tags, colour and page, so it
appears in the Highlights views and can be searched by its note.

```json
{
  "id": "h_0007",
  "text": "",
  "page": 4,
  "note": "compare with Table 2",
  "color": "red",
  "tags": ["result"],
  "rects": [{"x": 0.3988, "y": 0.2177, "w": 0.2155, "h": 0.1405}],
  "latex": "",
  "latex_source": "",
  "created_at": "2026-12-23T18:02:11.000000+00:00",
  "kind": "ink",
  "strokes": [
    {
      "tool": "pen",
      "color": "#c0392b",
      "width": 0.0025,
      "points": [[0.412, 0.233, 0.5], [0.462, 0.219, 0.58], [0.588, 0.231, 0.62],
                 [0.613, 0.29, 0.6], [0.571, 0.355, 0.55], [0.43, 0.357, 0.5],
                 [0.4, 0.29, 0.5], [0.414, 0.236, 0.5]]
    }
  ]
}
```

- **`kind`:** `"text"` (the default) or `"ink"`. Written only for ink marks:
  a text highlight never gains `kind` or `strokes`, so its JSON is exactly what
  it was before ink marks existed.
- **`strokes`:** one or more strokes, each with:
  - `tool`: `pen`, `highlighter`, `underline`, `box`, `ellipse` or `arrow`.
    Shapes keep only the points that define them: two corners for a box or an
    ellipse's bounding box, a start and an end for an arrow or an underline.
  - `color`: `#rrggbb`.
  - `width`: line width as a fraction of the page width (at most 0.05).
  - `points`: `[x, y]` or `[x, y, pressure]`, as page fractions, with pressure
    from 0 to 1. Either every point in a stroke has a pressure or none does.
    The reader records pressure only for the pen tool used with a stylus, and
    draws such a stroke 0.6× its `width` at no pressure, 1× at 0.5 and 1.6× at 1.
- **`rects`:** one box around all the strokes, widened by half the widest line,
  so scrolling to a mark and the page's hit-testing work as for text.
- **`text`:** always empty. Describe a mark in its `note`.

**Size.** On save, points are simplified with the Ramer-Douglas-Peucker
algorithm (tolerance 0.0015 of the page, and 0.05 for pressure, so a stroke
that swells keeps its shape) and rounded to 4 decimals, so a mark
stays a few lines in the sidecar and its diffs stay readable. A mark can have
at most 5,000 points (counted before simplification) and 200 strokes.

**Search.** An ink mark has no text, so the index uses its note and its tags
(both semantic and keyword search); a mark with neither isn't searchable.

### Saving an ink mark

Ink marks use the same endpoints as text highlights:

```
POST  /api/papers/{paper_id}/highlights
      {"kind": "ink", "page": 4, "note": "", "color": "red",
       "strokes": [{"tool": "pen", "color": "#c0392b", "width": 0.0025,
                    "points": [[0.412, 0.233], [0.414, 0.236], ...]}]}

PATCH /api/papers/{paper_id}/highlights/{highlight_id}
      {"strokes": [...]}        redraw the mark
      {"note": "...", "tags": [...]}
```

The server validates the strokes (tool names, colours, widths, point counts,
coordinates within 0..1), simplifies and rounds them, computes `rects`, and
answers 400 with the reason when a mark can't be stored. A highlight's `kind`
can't change after it is created.
