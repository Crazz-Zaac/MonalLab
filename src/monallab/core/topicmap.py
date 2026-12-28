"""Topic map of the library (#104): papers as points, grouped into labelled clusters.

The pipeline, in plain Python (no numpy), so the map works in every install:

1. **One vector per paper.** The paper's title plus its highlights and notes,
   embedded with the same local Ollama model as search. Each vector is cached
   by a hash of that text, so adding a paper embeds one paper, not the library.
   Without Ollama the map falls back to TF-IDF vectors over the same text: a
   coarser map, but a map, and the response says which one you got.
2. **Clusters** from k-means (cosine, seeded k-means++, so the same library
   always gives the same map), with k from the library size.
3. **A 2-D layout** in two levels: cluster centres from MDS of their
   similarities, as discs pushed apart until none overlap; inside each disc,
   that cluster's own principal components. One global linear projection
   can't keep ten topics apart in 2-D; this keeps clusters separate without
   UMAP's dependencies, at the cost of exact distances between clusters.
4. **Labels** from each cluster's most distinctive terms (class-based TF-IDF
   over titles and highlights).
5. **Suggested papers** (#61) are placed at the mean position of the library
   papers that cite them, so they appear inside the cluster that cites them.

The layout is cached in ``.monal/topicmap.json`` under a signature of the
inputs, and recomputed only when a paper's text changes. Metadata that does not
move points (reading status, year) is merged in live on every request.
"""
from __future__ import annotations

import hashlib
import json
import math
import random
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .. import config
from ..llm.embeddings import task_prefixes
from ..schemas import load_sidecar

LAYOUT_FILE = "topicmap.json"
VECTORS_FILE = "paper_vectors.json"
LAYOUT_VERSION = 4  # 3: stemmed TF-IDF and labels; 4: tighter clusters, wider gaps

MAX_TEXT = 4000  # characters per paper sent to the embedder
TFIDF_VOCAB = 1024  # dense TF-IDF fallback keeps this many terms
POWER_ITERS = 100
KMEANS_ITERS = 50
LABEL_TERMS = 3
SEED = 0

_TOKEN = re.compile(r"[a-z][a-z0-9\-]{2,}")
_STOPWORDS = frozenset(
    """
    about above across after again against all almost also although always among
    and another any are around based because been before being below between both
    but can cannot could did does doing done down due during each either else even
    every few for from further given had has have having here how however into its
    itself just less made make makes many may more most much must not now off often
    once one only onto other others our out over own paper papers per rather same
    see should show shown shows since some such than that the their them then there
    these they this those though three through thus too two under until upon use
    used uses using very via was way well were what when where whether which while
    who whose why will with within without would yet you your approach approaches
    need needs toward towards
    method methods model models result results work works propose proposed new
    different first second large small high low better best set sets task tasks
    """.split()
)


# --- text ----------------------------------------------------------------------


def paper_text(paper) -> str:
    """What represents a paper: its title, then its highlights and notes.

    The title is always there, so a paper you have not read yet still gets a
    place; highlights pull it towards what you found worth marking.
    """
    parts = [paper.title.strip()]
    for h in paper.highlights:
        parts.extend(s.strip() for s in (h.text, h.note) if s and s.strip())
    return "\n".join(p for p in parts if p)[:MAX_TEXT]


def tokens(text: str) -> list[str]:
    return [t for t in _TOKEN.findall(text.lower()) if t not in _STOPWORDS]


# Suffixes folded together, longest first: "recommender" and "recommendation"
# should count as the same word, or the TF-IDF fallback (and the labels) treat
# two papers about recommendation as unrelated. Deliberately light: no rule
# leaves a stem under 4 letters, and only common English endings are folded.
_SUFFIXES = ("ations", "ation", "ings", "ing", "ers", "er", "ies", "s")


def stem(term: str) -> str:
    for suf in _SUFFIXES:
        if term.endswith(suf) and len(term) - len(suf) >= 4:
            if suf == "s" and term.endswith(("ss", "us", "is")):
                continue
            return term[: -len(suf)] + ("y" if suf == "ies" else "")
    return term


def stems(text: str) -> list[str]:
    return [stem(t) for t in tokens(text)]


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


# --- vectors -------------------------------------------------------------------


def _normalize(v: list[float]) -> list[float]:
    n = math.sqrt(sum(x * x for x in v))
    return [x / n for x in v] if n else list(v)


def _dot(a: list[float], b: list[float]) -> float:
    return math.fsum(x * y for x, y in zip(a, b))


def tfidf_vectors(texts: list[str]) -> list[list[float]]:
    """Dense, L2-normalised TF-IDF vectors over the most common terms.

    The fallback when Ollama is not running. It only sees shared words, so it
    groups papers by vocabulary rather than meaning.
    """
    docs = [stems(t) for t in texts]
    df: dict[str, int] = {}
    for d in docs:
        for term in set(d):
            df[term] = df.get(term, 0) + 1
    # Terms in one document can't relate two papers; keep the shared ones.
    vocab = sorted((t for t, n in df.items() if n >= 2), key=lambda t: (-df[t], t))
    vocab = vocab[:TFIDF_VOCAB] or sorted(df, key=lambda t: (-df[t], t))[:TFIDF_VOCAB]
    col = {t: i for i, t in enumerate(vocab)}
    n = len(docs)
    out = []
    for d in docs:
        v = [0.0] * len(vocab)
        for term in d:
            if term in col:
                v[col[term]] += 1.0
        for term, i in col.items():
            if v[i]:
                v[i] *= math.log((1 + n) / (1 + df[term])) + 1.0
        out.append(_normalize(v))
    return out


def _load_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data), encoding="utf-8")
    tmp.replace(path)


def embedding_vectors(
    root: Path,
    items: list[tuple[str, str]],
    embed: Callable[[list[str]], list[list[float]]],
) -> list[list[float]]:
    """Embed (paper_id, text) pairs, reusing cached vectors for unchanged text.

    Raises whatever ``embed`` raises (EmbeddingError when Ollama is down), so
    the caller can fall back to TF-IDF.
    """
    path = root / config.INDEX_DIR / VECTORS_FILE
    # Papers are compared with each other, a clustering task: its own prefix
    # (#116). A cache made another way (model or prefix) is started afresh.
    prefix = task_prefixes()["clustering"]
    cache = _load_json(path)
    if cache.get("model") != config.EMBED_MODEL or cache.get("prefix", "") != prefix:
        cache = {"model": config.EMBED_MODEL, "prefix": prefix, "vectors": {}}
    vectors: dict[str, dict[str, Any]] = cache.setdefault("vectors", {})

    todo = [(pid, text) for pid, text in items
            if vectors.get(pid, {}).get("hash") != _digest(text)]
    if todo:
        fresh = embed([prefix + text for _pid, text in todo])
        for (pid, text), vec in zip(todo, fresh):
            vectors[pid] = {"hash": _digest(text), "vector": vec}
    # Drop papers that left the library, so the cache can't grow forever (a
    # project's map embeds some of them: the others' vectors stay).
    on_disk = {sc.stem for sc in (root / config.LITERATURE_DIR).rglob("*.json")}
    keep = {pid for pid, _t in items} | on_disk
    cache["vectors"] = {pid: v for pid, v in vectors.items() if pid in keep}
    if todo or len(cache["vectors"]) != len(vectors):
        _save_json(path, cache)
    return [_normalize(cache["vectors"][pid]["vector"]) for pid, _t in items]


# --- layout --------------------------------------------------------------------


def pca_2d(vectors: list[list[float]]) -> list[tuple[float, float]]:
    """Project onto the top two principal components, scaled into [-1, 1]."""
    return _scale(_pca_raw(vectors))


def _pca_raw(vectors: list[list[float]]) -> list[tuple[float, float]]:
    """Scores on the top two principal components, unscaled.

    Power iteration on XᵀX without forming it (X·v, then Xᵀ·(X·v)), with the
    first component deflated out for the second. The start vector is fixed and
    each axis's sign is pinned, so the same library always draws the same way.
    """
    n = len(vectors)
    if n == 0:
        return []
    if n == 1:
        return [(0.0, 0.0)]
    dim = len(vectors[0])
    mean = [math.fsum(v[j] for v in vectors) / n for j in range(dim)]
    X = [[a - b for a, b in zip(v, mean)] for v in vectors]

    def component(deflate: list[float] | None) -> list[float]:
        rng = random.Random(SEED + (1 if deflate else 0))
        w = _normalize([rng.uniform(-1, 1) for _ in range(dim)])
        for _ in range(POWER_ITERS):
            if deflate:
                d = _dot(w, deflate)
                w = [a - d * b for a, b in zip(w, deflate)]
            scores = [_dot(row, w) for row in X]
            nxt = [0.0] * dim
            for s, row in zip(scores, X):
                if s:
                    nxt = [a + s * b for a, b in zip(nxt, row)]
            if deflate:
                d = _dot(nxt, deflate)
                nxt = [a - d * b for a, b in zip(nxt, deflate)]
            norm = math.sqrt(_dot(nxt, nxt))
            if norm < 1e-12:  # no variance left in this direction
                return [0.0] * dim
            nxt = [a / norm for a in nxt]
            if _dot(nxt, w) > 1 - 1e-10:
                w = nxt
                break
            w = nxt
        # Pin the sign: the largest-magnitude loading is positive.
        k = max(range(dim), key=lambda j: abs(w[j]))
        return [-a for a in w] if w[k] < 0 else w

    c1 = component(None)
    c2 = component(c1)
    return [(_dot(row, c1), _dot(row, c2)) for row in X]


def _mds_2d(dist: list[list[float]]) -> list[tuple[float, float]]:
    """Classical MDS of a small distance matrix (the cluster centres)."""
    k = len(dist)
    if k == 1:
        return [(0.0, 0.0)]
    sq = [[d * d for d in row] for row in dist]
    rmean = [math.fsum(r) / k for r in sq]
    total = math.fsum(rmean) / k
    B = [[-0.5 * (sq[i][j] - rmean[i] - rmean[j] + total) for j in range(k)] for i in range(k)]
    coords = []
    found: list[list[float]] = []
    for c in range(2):
        rng = random.Random(SEED + 10 + c)
        v = _normalize([rng.uniform(-1, 1) for _ in range(k)])
        lam = 0.0
        for _ in range(POWER_ITERS):
            for f in found:
                d = _dot(v, f)
                v = [a - d * b for a, b in zip(v, f)]
            w = [_dot(row, v) for row in B]
            lam = math.sqrt(_dot(w, w))
            if lam < 1e-12:
                break
            v = [a / lam for a in w]
        j = max(range(k), key=lambda i: abs(v[i]))
        if v[j] < 0:
            v = [-a for a in v]
        found.append(v)
        coords.append([a * math.sqrt(max(lam, 0.0)) for a in v])
    return list(zip(coords[0], coords[1]))


def _sunflower_slots(n: int, radius: float) -> list[tuple[float, float]]:
    """``n`` evenly spaced points filling a disc (Vogel's golden-angle spiral)."""
    golden = math.pi * (3 - math.sqrt(5))
    return [
        (radius * math.sqrt((i + 0.5) / n) * math.cos(i * golden),
         radius * math.sqrt((i + 0.5) / n) * math.sin(i * golden))
        for i in range(n)
    ]


def _assign_slots(targets: list[tuple[float, float]], slots: list[tuple[float, float]]):
    """Give each paper the free slot nearest its projected position (greedy).

    Papers far from the centre choose first, so a cluster's outliers keep the
    rim and its core keeps the middle. Slots are spaced evenly, so no two
    papers can land on the same spot, however alike they are.
    """
    order = sorted(range(len(targets)), key=lambda i: (-math.hypot(*targets[i]), i))
    free = list(range(len(slots)))
    out: list[tuple[float, float]] = [(0.0, 0.0)] * len(targets)
    for i in order:
        tx, ty = targets[i]
        best = min(free, key=lambda s: ((slots[s][0] - tx) ** 2 + (slots[s][1] - ty) ** 2, s))
        free.remove(best)
        out[i] = slots[best]
    return out


def cluster_layout(vectors: list[list[float]], labels: list[int]) -> list[tuple[float, float]]:
    """Place clusters as separate discs, then each cluster's papers inside its disc.

    One global projection can't keep ten topics apart in two dimensions, so the
    layout is two-level, like the bubbles of Open Knowledge Maps:

    * cluster centres from classical MDS of the centroid distances, so similar
      clusters sit near each other; discs sized by sqrt(cluster size) and pushed
      apart until none overlap;
    * inside a disc, the cluster's own principal components, scaled to fill it,
      then snapped to evenly spaced slots so every dot can be seen and clicked.

    Deterministic, and all in [-1, 1] after the final scaling.
    """
    n = len(vectors)
    if n == 0:
        return []
    k = max(labels) + 1
    members = [[i for i, lab in enumerate(labels) if lab == c] for c in range(k)]
    dim = len(vectors[0])
    cents = [
        _normalize([math.fsum(vectors[i][j] for i in m) for j in range(dim)]) for m in members
    ]
    radii = [math.sqrt(len(m)) for m in members]

    dist = [[math.sqrt(max(0.0, 2 - 2 * _dot(a, b))) for b in cents] for a in cents]
    centres = [list(p) for p in _mds_2d(dist)]
    if k > 1:
        # Scale so the most clearly separated neighbours just touch; clusters
        # that are nearly the same topic then overlap and are pushed apart
        # below. Scaling for those instead would fling the others far away
        # and shrink every disc to a speck.
        near = [min(math.hypot(centres[i][0] - centres[j][0], centres[i][1] - centres[j][1])
                    for j in range(k) if j != i) for i in range(k)]
        want = [radii[i] + min(radii[j] for j in range(k) if j != i) for i in range(k)]
        ratios = [w / nr for w, nr in zip(want, near) if nr > 1e-9]
        scale = min(ratios) if ratios else 1.0
        centres = [[x * scale, y * scale] for x, y in centres]
        # Clear space between clusters, so each reads as its own group.
        gap = 0.6 * max(radii)
        for _ in range(400):
            moved = False
            for i in range(k):
                for j in range(i + 1, k):
                    dx = centres[j][0] - centres[i][0]
                    dy = centres[j][1] - centres[i][1]
                    d = math.hypot(dx, dy)
                    need = radii[i] + radii[j] + gap
                    if d >= need:
                        continue
                    if d < 1e-9:
                        ang = (i + j) * 2.399963
                        dx, dy, d = math.cos(ang), math.sin(ang), 1.0
                    push = (need - d) / 2
                    centres[i][0] -= dx / d * push
                    centres[i][1] -= dy / d * push
                    centres[j][0] += dx / d * push
                    centres[j][1] += dy / d * push
                    moved = True
            if not moved:
                break

    pts: list[tuple[float, float]] = [(0.0, 0.0)] * n
    for c, m in enumerate(members):
        # Papers fill the inner part of their cluster's disc: close enough to
        # read as one group, with the rest of the disc as a margin.
        disc = radii[c] * 0.6
        local = _pca_raw([vectors[i] for i in m]) if len(m) > 1 else [(0.0, 0.0)]
        reach = max((math.hypot(x, y) for x, y in local), default=0.0)
        s = disc / reach if reach > 1e-9 else 0.0
        placed = _assign_slots([(x * s, y * s) for x, y in local], _sunflower_slots(len(m), disc))
        for i, (x, y) in zip(m, placed):
            pts[i] = (centres[c][0] + x, centres[c][1] + y)
    return _scale(pts)


def _scale(pts: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Centre and scale into [-1, 1], keeping the aspect ratio."""
    if not pts:
        return []
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    cx, cy = (max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2
    half = max(max(xs) - min(xs), max(ys) - min(ys)) / 2
    if half < 1e-12:
        return [(0.0, 0.0) for _ in pts]
    return [((x - cx) / half, (y - cy) / half) for x, y in pts]


def choose_k(n: int) -> int:
    """About sqrt(n/2) clusters: 2 for a handful of papers, 10 at most."""
    if n < 4:
        return 1
    return max(2, min(10, round(math.sqrt(n / 2)), n // 2))


def kmeans(vectors: list[list[float]], k: int) -> list[int]:
    """Spherical k-means (cosine) with seeded k-means++ starts; deterministic."""
    n = len(vectors)
    if n == 0:
        return []
    k = max(1, min(k, n))
    if k == 1:
        return [0] * n
    rng = random.Random(SEED)
    centres = [vectors[0]]  # first centre fixed: the input order is stable
    while len(centres) < k:
        dist = [min(1 - _dot(v, c) for c in centres) for v in vectors]
        total = math.fsum(max(d, 0.0) for d in dist)
        if total <= 1e-12:
            break  # every remaining paper duplicates a centre
        r, acc = rng.uniform(0, total), 0.0
        for v, d in zip(vectors, dist):
            acc += max(d, 0.0)
            if acc >= r:
                centres.append(v)
                break
    labels = [0] * n
    for it in range(KMEANS_ITERS):
        new = [max(range(len(centres)), key=lambda c: _dot(v, centres[c])) for v in vectors]
        if new == labels and it:
            break
        labels = new
        dim = len(vectors[0])
        for c in range(len(centres)):
            members = [v for v, lab in zip(vectors, labels) if lab == c]
            if members:
                centres[c] = _normalize(
                    [math.fsum(m[j] for m in members) for j in range(dim)]
                )
    # Renumber by size (largest first) so cluster ids are stable and meaningful.
    sizes: dict[int, int] = {}
    for lab in labels:
        sizes[lab] = sizes.get(lab, 0) + 1
    order = sorted(sizes, key=lambda c: (-sizes[c], labels.index(c)))
    remap = {old: new for new, old in enumerate(order)}
    return [remap[lab] for lab in labels]


def cluster_labels(texts: list[str], labels: list[int], titles: list[str]) -> list[list[str]]:
    """Each cluster's most distinctive terms (class-based TF-IDF).

    A term scores high when it is frequent in this cluster and rare in the
    others. Title words count double: a title is the author's own summary.
    Words are compared by stem ("recommender" = "recommendation") and shown in
    the spelling the cluster uses most. A word found in every cluster ("graph"
    in a library of graph papers) tells clusters apart not at all, so it labels
    a cluster only when nothing more distinctive is left.
    """
    k = max(labels, default=-1) + 1
    counts: list[dict[str, float]] = [{} for _ in range(k)]
    spelling: dict[str, dict[str, int]] = {}

    def add(lab: int, text: str, weight: float) -> None:
        for term in tokens(text):
            st = stem(term)
            counts[lab][st] = counts[lab].get(st, 0.0) + weight
            forms = spelling.setdefault(st, {})
            forms[term] = forms.get(term, 0) + 1

    for text, title, lab in zip(texts, titles, labels):
        add(lab, text, 1.0)
        add(lab, title, 1.0)  # +1 on top of the text's count = x2
    in_clusters: dict[str, int] = {}
    for c in counts:
        for term in c:
            in_clusters[term] = in_clusters.get(term, 0) + 1

    def shown(st: str) -> str:
        forms = spelling.get(st, {st: 1})
        return min(forms, key=lambda f: (-forms[f], len(f), f))

    out = []
    for c in counts:
        total = math.fsum(c.values()) or 1.0
        scored = sorted(
            c.items(),
            key=lambda kv: (-(kv[1] / total) * math.log(1 + k / in_clusters[kv[0]]), kv[0]),
        )
        distinctive = [kv for kv in scored if k < 2 or in_clusters[kv[0]] < k]
        common = [kv for kv in scored if not (k < 2 or in_clusters[kv[0]] < k)]
        picked: list[str] = []
        for st, _n in distinctive + common:
            if st in picked:
                continue
            picked.append(st)
            if len(picked) == LABEL_TERMS:
                break
        out.append([shown(st) for st in picked])
    return out


# --- the map -------------------------------------------------------------------


def _library(project) -> list[tuple[Any, str]]:
    papers = []
    each = getattr(project, "iter_scope", project.iter_sidecars)
    for sidecar, tier in each():  # the active project's papers
        try:
            paper = load_sidecar(sidecar)
        except Exception:  # noqa: BLE001 — one unreadable sidecar is not fatal
            continue
        papers.append((paper, tier))
    papers.sort(key=lambda pt: pt[0].paper_id)
    return papers


def compute_layout(
    root: Path,
    items: list[tuple[str, str, str]],
    embed: Callable[[list[str]], list[list[float]]] | None,
) -> dict[str, Any]:
    """Layout for (paper_id, title, text) items: points, clusters, labels."""
    texts = [t for _pid, _title, t in items]
    mode, message, detail = "tfidf", "", ""
    vectors: list[list[float]] | None = None
    if embed is not None and items:
        try:
            vectors = embedding_vectors(root, [(pid, t) for pid, _ti, t in items], embed)
            mode = "embeddings"
        except Exception as e:  # noqa: BLE001 — Ollama down, model missing, ...
            message = (
                "Ollama isn't running, so papers are grouped by the words they "
                f"share rather than by meaning. Start Ollama and pull "
                f"{config.EMBED_MODEL}, then Recompute, for a better map."
            )
            detail = f"{type(e).__name__}: {e}"
    if vectors is None:
        vectors = tfidf_vectors(texts)

    labels = kmeans(vectors, choose_k(len(vectors)))
    points = cluster_layout(vectors, labels)
    terms = cluster_labels(texts, labels, [ti for _pid, ti, _t in items])
    clusters = []
    for c, words in enumerate(terms):
        members = [p for p, lab in zip(points, labels) if lab == c]
        clusters.append({
            "id": c,
            "label": ", ".join(words) or f"cluster {c + 1}",
            "terms": words,
            "size": len(members),
            "x": math.fsum(p[0] for p in members) / len(members),
            "y": math.fsum(p[1] for p in members) / len(members),
        })
    return {
        "mode": mode,
        "message": message,
        "detail": detail,
        "points": {
            pid: {"x": round(p[0], 5), "y": round(p[1], 5), "cluster": lab}
            for (pid, _ti, _t), p, lab in zip(items, points, labels)
        },
        "clusters": clusters,
    }


def _jitter(key: str, scale: float = 0.04) -> tuple[float, float]:
    h = hashlib.sha256(key.encode("utf-8")).digest()
    return ((h[0] / 255 - 0.5) * 2 * scale, (h[1] / 255 - 0.5) * 2 * scale)


def place_suggestions(
    suggestions: list[dict[str, Any]], points: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    """Put each suggested paper at the mean position of the papers citing it.

    A small, deterministic offset keeps a suggestion from sitting exactly on
    top of its only citing paper. Suggestions cited by no mapped paper are left
    out: there is nowhere honest to put them.
    """
    out = []
    for s in suggestions:
        via = [points[pid] for pid in s.get("via", []) if pid in points]
        if not via:
            continue
        dx, dy = _jitter(s.get("openalex_id") or s.get("title") or "")
        x = math.fsum(p["x"] for p in via) / len(via) + dx
        y = math.fsum(p["y"] for p in via) / len(via) + dy
        out.append({
            "openalex_id": s.get("openalex_id", ""),
            "title": s.get("title", ""),
            "year": s.get("year"),
            "doi": s.get("doi", ""),
            "cited_by_library": s.get("cited_by_library", len(via)),
            "via": s.get("via", []),
            "x": round(max(-1.0, min(1.0, x)), 5),
            "y": round(max(-1.0, min(1.0, y)), 5),
        })
    return out


def build(
    project,
    *,
    embed: Callable[[list[str]], list[list[float]]] | None = None,
    suggestions: list[dict[str, Any]] | None = None,
    refresh: bool = False,
) -> dict[str, Any]:
    """The topic map for a project, from cache when the library is unchanged.

    ``embed`` is the embedder (callers pass the Ollama one); ``None`` gives the
    TF-IDF map. ``suggestions`` are #61 records (with ``via``); placing them
    never touches the network.
    """
    library = _library(project)
    items = [(p.paper_id, p.title, paper_text(p)) for p, _tier in library]
    signature = _digest(json.dumps({
        "v": LAYOUT_VERSION,
        "model": config.EMBED_MODEL if embed else "tfidf",
        "items": [(pid, _digest(t)) for pid, _ti, t in items],
    }))

    # One layout per project: switching back and forth recomputes nothing.
    active = getattr(project, "active", "")
    name = LAYOUT_FILE.replace(".json", f"-{active}.json") if active else LAYOUT_FILE
    path = Path(project.root) / config.INDEX_DIR / name
    cached = None if refresh else _load_json(path)
    cache_hit = bool(cached) and cached.get("signature") == signature
    if cache_hit:
        layout = cached["layout"]
    else:
        layout = compute_layout(Path(project.root), items, embed)
        # A TF-IDF map made because Ollama was down is not cached under the
        # embeddings signature: the next request should try Ollama again.
        if not (embed and layout["mode"] != "embeddings"):
            _save_json(path, {"signature": signature, "layout": layout})

    points = layout["points"]
    papers = []
    for paper, tier in library:
        p = points.get(paper.paper_id)
        if p is None:
            continue
        papers.append({
            "paper_id": paper.paper_id,
            "title": paper.title,
            "authors": paper.authors,
            "year": paper.year,
            "status": paper.status,
            "tier": tier,
            "highlights": sum(1 for h in paper.highlights if h.in_lists),
            "tags": sorted({t for h in paper.highlights if h.in_lists for t in h.tags}),
            "x": p["x"],
            "y": p["y"],
            "cluster": p["cluster"],
        })
    return {
        "mode": layout["mode"],
        "message": layout.get("message", ""),
        "detail": layout.get("detail", ""),
        "cached": cache_hit,
        "papers": papers,
        "clusters": layout["clusters"],
        "suggested": place_suggestions(suggestions or [], points),
    }
