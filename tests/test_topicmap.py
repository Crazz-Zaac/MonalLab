"""Topic map of the library (#104): layout, clusters, labels, gaps, caching."""
from __future__ import annotations

import json
import random

from monallab.core import topicmap
from monallab.core.project import Project
from monallab.llm.embeddings import EmbeddingError
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar

TOPICS = {
    "graph": "graph neural network node message passing edge citation",
    "speech": "speech audio acoustic phoneme waveform spectrogram",
}


def _library(tmp_path, n_per_topic=6) -> Project:
    proj = Project(tmp_path)
    proj.init()
    rng = random.Random(3)
    for t, words in TOPICS.items():
        w = words.split()
        for i in range(n_per_topic):
            pid = f"{t}{i}"
            save_sidecar(
                Paper(
                    paper_id=pid,
                    title=" ".join(rng.sample(w, 3)),
                    highlights=[Highlight(id="h1", text=" ".join(rng.choices(w, k=8)))],
                ),
                proj.open_access / f"{pid}.json",
            )
    return proj


def _fake_embed(calls=None):
    """Two orthogonal topic directions plus a little per-text noise."""
    def embed(texts):
        if calls is not None:
            calls.append(len(texts))
        out = []
        for text in texts:
            g = sum(w in text for w in TOPICS["graph"].split())
            s = sum(w in text for w in TOPICS["speech"].split())
            jitter = (sum(map(ord, text)) % 7) / 100
            out.append([float(g), float(s), jitter, 0.0])
        return out
    return embed


def _down(texts):
    raise EmbeddingError("Could not reach Ollama")


def test_paper_text_is_title_then_highlights_and_notes():
    p = Paper(paper_id="x", title="Attention",
              highlights=[Highlight(id="a", text="relate far words", note="key idea")])
    assert topicmap.paper_text(p) == "Attention\nrelate far words\nkey idea"


def test_clusters_separate_the_topics_and_get_their_words_as_labels(tmp_path):
    proj = _library(tmp_path)
    m = topicmap.build(proj, embed=_fake_embed())

    assert m["mode"] == "embeddings" and not m["message"]
    by_cluster: dict[int, set[str]] = {}
    for p in m["papers"]:
        by_cluster.setdefault(p["cluster"], set()).add(p["paper_id"].rstrip("0123456789"))
    assert all(len(topics) == 1 for topics in by_cluster.values()), by_cluster
    labels = " ".join(c["label"] for c in m["clusters"])
    assert any(w in labels for w in TOPICS["graph"].split())
    assert any(w in labels for w in TOPICS["speech"].split())
    for p in m["papers"]:
        assert -1 <= p["x"] <= 1 and -1 <= p["y"] <= 1


def test_the_same_library_draws_the_same_map(tmp_path):
    proj = _library(tmp_path)
    a = topicmap.build(proj, embed=_fake_embed(), refresh=True)
    b = topicmap.build(proj, embed=_fake_embed(), refresh=True)
    assert [(p["x"], p["y"], p["cluster"]) for p in a["papers"]] == \
           [(p["x"], p["y"], p["cluster"]) for p in b["papers"]]


def test_without_ollama_the_map_uses_shared_words_and_says_so(tmp_path):
    proj = _library(tmp_path)
    m = topicmap.build(proj, embed=_down)

    assert m["mode"] == "tfidf"
    assert "Ollama" in m["message"]
    assert len(m["papers"]) == 12 and len(m["clusters"]) >= 2
    # Not cached under the embeddings signature: next time, Ollama is retried.
    calls = []
    again = topicmap.build(proj, embed=_fake_embed(calls))
    assert again["mode"] == "embeddings" and calls


def test_the_layout_is_cached_until_a_paper_changes(tmp_path):
    proj = _library(tmp_path)
    calls = []
    first = topicmap.build(proj, embed=_fake_embed(calls))
    assert not first["cached"] and calls == [12]

    second = topicmap.build(proj, embed=_fake_embed(calls))
    assert second["cached"] and calls == [12]

    # A new highlight re-embeds that one paper only, then recomputes the layout.
    sc = proj.open_access / "graph0.json"
    paper = load_sidecar(sc)
    paper.highlights.append(Highlight(id="h2", text="edge message passing"))
    save_sidecar(paper, sc)
    third = topicmap.build(proj, embed=_fake_embed(calls))
    assert not third["cached"] and calls == [12, 1]


def test_reading_status_is_live_and_does_not_invalidate_the_cache(tmp_path):
    proj = _library(tmp_path)
    topicmap.build(proj, embed=_fake_embed())
    sc = proj.open_access / "speech1.json"
    paper = load_sidecar(sc)
    paper.status = "read"
    save_sidecar(paper, sc)

    m = topicmap.build(proj, embed=_fake_embed())
    assert m["cached"]
    assert next(p for p in m["papers"] if p["paper_id"] == "speech1")["status"] == "read"


def test_suggestions_sit_among_the_papers_citing_them(tmp_path):
    proj = _library(tmp_path)
    sugg = [
        {"openalex_id": "W1", "title": "Graph survey", "via": ["graph0", "graph1"],
         "cited_by_library": 2},
        {"openalex_id": "W2", "title": "Nobody here cites me", "via": ["gone"]},
    ]
    m = topicmap.build(proj, embed=_fake_embed(), suggestions=sugg)

    assert [s["title"] for s in m["suggested"]] == ["Graph survey"]
    s = m["suggested"][0]
    pts = {p["paper_id"]: p for p in m["papers"]}
    mx = (pts["graph0"]["x"] + pts["graph1"]["x"]) / 2
    my = (pts["graph0"]["y"] + pts["graph1"]["y"]) / 2
    assert abs(s["x"] - mx) <= 0.05 and abs(s["y"] - my) <= 0.05


def test_small_libraries(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    empty = topicmap.build(proj, embed=_fake_embed())
    assert empty["papers"] == [] and empty["clusters"] == []

    save_sidecar(Paper(paper_id="only", title="A lone paper"),
                 proj.open_access / "only.json")
    one = topicmap.build(proj, embed=_fake_embed())
    assert one["papers"][0]["x"] == 0 and one["papers"][0]["cluster"] == 0
    assert len(one["clusters"]) == 1


def test_the_vector_cache_forgets_papers_that_left(tmp_path):
    proj = _library(tmp_path, n_per_topic=2)
    topicmap.build(proj, embed=_fake_embed())
    (proj.open_access / "graph1.json").unlink()
    topicmap.build(proj, embed=_fake_embed())
    cache = json.loads((tmp_path / ".monal" / topicmap.VECTORS_FILE).read_text())
    assert "graph1" not in cache["vectors"] and "graph0" in cache["vectors"]


def test_api_map(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from monallab.ingest import citegraph
    from monallab.llm import embeddings
    from monallab.web import create_app

    proj = _library(tmp_path)
    monkeypatch.setattr(embeddings, "embed", _fake_embed())
    monkeypatch.setattr(citegraph, "suggestions", lambda p, **kw: [
        {"openalex_id": "W1", "title": "Speech survey", "via": ["speech0"]}])
    client = TestClient(create_app(proj))

    r = client.get("/api/map")
    assert r.status_code == 200
    body = r.json()
    assert body["mode"] == "embeddings" and len(body["papers"]) == 12
    assert body["suggested"][0]["title"] == "Speech survey"
    assert client.get("/api/map").json()["cached"]
    assert not client.get("/api/map?refresh=true").json()["cached"]


def test_cli_map_without_ollama(tmp_path, monkeypatch, capsys):
    from monallab import cli

    _library(tmp_path)
    monkeypatch.chdir(tmp_path)
    cli.main(["map", "--no-embed"])
    out = capsys.readouterr().out
    assert "12 papers in" in out and "shared words" in out


def test_clusters_are_separate_regions_and_no_paper_hides_another(tmp_path):
    proj = _library(tmp_path, n_per_topic=10)
    m = topicmap.build(proj, embed=_fake_embed())

    discs = []
    for c in m["clusters"]:
        pts = [(p["x"], p["y"]) for p in m["papers"] if p["cluster"] == c["id"]]
        cx = sum(x for x, _ in pts) / len(pts)
        cy = sum(y for _, y in pts) / len(pts)
        discs.append((cx, cy, max(((x - cx) ** 2 + (y - cy) ** 2) ** 0.5 for x, y in pts)))
    for i, (xi, yi, ri) in enumerate(discs):
        for xj, yj, rj in discs[i + 1:]:
            assert ((xi - xj) ** 2 + (yi - yj) ** 2) ** 0.5 > ri + rj
    xy = [(p["x"], p["y"]) for p in m["papers"]]
    assert len(set(xy)) == len(xy)
    assert min(((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) ** 0.5
               for i, a in enumerate(xy) for b in xy[i + 1:]) > 0.01


def test_word_forms_are_folded_so_related_papers_meet():
    from monallab.core.topicmap import stem
    assert stem("recommender") == stem("recommendation") == stem("recommend")
    assert stem("networks") == "network" and stem("graphs") == "graph"
    assert stem("benchmarking") == "benchmark"
    # Short words and "-ss"/"-us"/"-is" endings are left alone.
    assert stem("class") == "class" and stem("corpus") == "corpus" and stem("user") == "user"


def test_labels_skip_words_every_cluster_shares():
    from monallab.core.topicmap import cluster_labels
    texts = [
        "graph networks hyperbolic space curvature",
        "graph networks hyperbolic manifold",
        "graph networks recommender social",
        "graph networks recommendation users",
    ]
    labels = cluster_labels(texts, [0, 0, 1, 1], ["", "", "", ""])
    # "graph" and "networks" are in both clusters, so they don't label either.
    assert labels[0][0] == "hyperbolic"
    assert labels[1][0] in {"recommender", "recommendation"}
    assert "graph" not in labels[0][:2] and "graph" not in labels[1][:2]


def test_without_ollama_the_message_is_plain_and_the_error_kept_apart(tmp_path):
    from monallab.core import topicmap

    def down(_texts):
        raise ConnectionError("connection refused")

    items = [
        ("a", "A", "graph networks"), ("b", "B", "graph nodes"),
        ("c", "C", "speech audio"), ("d", "D", "audio phoneme"),
    ]
    out = topicmap.compute_layout(tmp_path, items, down)
    assert out["mode"] == "tfidf"
    assert "Ollama" in out["message"] and "Error" not in out["message"]
    assert out["detail"].startswith("ConnectionError")
