"""Ink marks as highlights (#120): format, simplification, API and search."""
from __future__ import annotations

import copy
import json
import math
import re
from pathlib import Path

import pytest

from monallab import config
from monallab.core import ink
from monallab.core.project import Project
from monallab.schemas import Highlight, Paper, load_sidecar, save_sidecar
from monallab.storage.index import embed_payload

STROKE = json.loads(
    (Path(__file__).parent / "fixtures" / "ink" / "circle_stroke.json").read_text()
)["stroke"]


def _s(points, tool="pen", color="#000000", width=0.002):
    """One stroke, as a client would send it."""
    return {"tool": tool, "color": color, "width": width, "points": points}


def _seg_dist(p, a, b):
    ax, ay, bx, by = a[0], a[1], b[0], b[1]
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    t = 0.0 if L2 == 0 else max(0.0, min(1.0, ((p[0] - ax) * dx + (p[1] - ay) * dy) / L2))
    return math.hypot(p[0] - (ax + t * dx), p[1] - (ay + t * dy))


def _deviation(original, simplified):
    """Largest distance from an original point to the simplified polyline."""
    return max(min(_seg_dist(p, a, b) for a, b in zip(simplified, simplified[1:]))
               for p in original)


# --- simplification and rounding ------------------------------------------------


def test_the_recorded_stroke_is_simplified_within_tolerance_and_rounded():
    [out] = ink.clean_strokes([copy.deepcopy(STROKE)])
    pts = out["points"]
    assert len(STROKE["points"]) == 240
    assert len(pts) < 60, f"240 samples should simplify to a few dozen, got {len(pts)}"
    # Every original sample stays within the tolerance (plus rounding) of the line.
    assert _deviation(STROKE["points"], pts) <= ink.EPSILON + 1e-4
    # The ends stay, pressure stays with its point, and everything is 4 decimals.
    assert pts[0][:2] == [round(v, 4) for v in STROKE["points"][0][:2]]
    assert pts[-1][:2] == [round(v, 4) for v in STROKE["points"][-1][:2]]
    assert all(len(p) == 3 for p in pts)
    assert all(v == round(v, 4) for p in pts for v in p)
    # Readable in a diff: the whole mark is a few hundred characters.
    assert len(json.dumps(out)) < 1500


def test_a_straight_line_keeps_only_its_ends():
    line = [[0.1 + i * 0.001, 0.5] for i in range(300)]
    assert ink.simplify(line) == [line[0], line[-1]]


def test_a_straight_line_keeps_where_its_pressure_changes():
    # Pressing harder in the middle of a straight stroke (#122): the swell stays.
    line = [[0.1 + i * 0.001, 0.5, 0.2 + 0.6 * (1 - abs(i - 150) / 150)] for i in range(301)]
    out = ink.simplify(line)
    assert 3 <= len(out) < 40
    assert [0.25, 0.5, 0.8] in [[round(v, 6) for v in p] for p in out], "the hardest point"
    # Between kept points, pressure is within tolerance of the straight-line guess.
    kept = [line.index(p) for p in out]
    for a, b in zip(kept, kept[1:]):
        for i in range(a, b + 1):
            t = (i - a) / (b - a)
            want = line[a][2] + t * (line[b][2] - line[a][2])
            assert abs(line[i][2] - want) <= ink.PRESSURE_EPSILON + 1e-9


def test_even_pressure_on_a_straight_line_keeps_only_its_ends():
    line = [[0.1 + i * 0.001, 0.5, 0.5] for i in range(300)]
    assert ink.simplify(line) == [line[0], line[-1]]


def test_rounding_drops_points_that_become_the_same():
    [out] = ink.clean_strokes([_s([[0.10001, 0.2], [0.10002, 0.2]])])
    assert out["points"] == [[0.1, 0.2]]


def test_shapes_keep_their_defining_points():
    corners = [[0.2, 0.3], [0.5, 0.6]]
    [out] = ink.clean_strokes([_s(corners, tool="box", color="#2C5FB8", width=0.003)])
    assert out == _s(corners, tool="box", color="#2c5fb8", width=0.003)


def test_a_long_stroke_does_not_hit_the_recursion_limit():
    zigzag = [[(i % 2) * 0.01 + 0.1, i / 5000] for i in range(5000)]
    [out] = ink.clean_strokes([_s(zigzag)])
    assert len(out["points"]) > 2


@pytest.mark.parametrize(("stroke", "message"), [
    (_s([[0.1, 0.1]], tool="spray"), "tool must be one of"),
    (_s([[0.1, 0.1]], tool="eraser"), "tool must be one of"),  # erasing isn't a mark
    (_s([[0.1, 0.1]], color="red"), "#rrggbb"),
    (_s([[0.1, 0.1]], width=0), "width must be within"),
    (_s([[0.1, 0.1]], width=0.2), "width must be within"),
    (_s([]), "at least one point"),
    (_s([[1.2, 0.1]]), "within 0..1"),
    (_s([[0.1, -0.01]]), "within 0..1"),
    (_s([[0.1]]), "[x, y] or [x, y, pressure]"),
    (_s([[0.1, "a"]]), "must be a number"),
    (_s([[0.1, float("nan")]]), "must be a number"),
    (_s([[0.1, 0.1, 0.5], [0.2, 0.2]]), "for every point or for none"),
])
def test_bad_strokes_are_rejected_with_the_reason(stroke, message):
    with pytest.raises(ink.InkError, match=re.escape(message)):
        ink.clean_strokes([stroke])


def test_a_mark_has_at_most_5000_points():
    big = _s([[0.5, 0.5]] * 2600)
    with pytest.raises(ink.InkError, match="at most 5000 points"):
        ink.clean_strokes([big, copy.deepcopy(big)])
    with pytest.raises(ink.InkError, match="at least one stroke"):
        ink.clean_strokes([])


def test_the_bounding_box_covers_every_stroke_and_its_line_width():
    strokes = ink.clean_strokes([
        _s([[0.2, 0.3], [0.2, 0.5]], width=0.01),
        _s([[0.25, 0.4], [0.6, 0.45]], tool="arrow"),
    ])
    # Half the widest line (0.01 / 2) on every side.
    assert ink.bounding_rect(strokes) == {"x": 0.195, "y": 0.295, "w": 0.41, "h": 0.21}
    edge = ink.clean_strokes([_s([[0.0, 0.0], [1.0, 1.0]], width=0.02)])
    assert ink.bounding_rect(edge) == {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}


# --- the model -----------------------------------------------------------------


def _paper_with(*highlights) -> Paper:
    return Paper(paper_id="p", title="T", highlights=list(highlights))


def test_a_text_highlight_writes_no_ink_fields():
    d = Highlight(id="h_0001", text="a passage", page=2).to_dict()
    assert "kind" not in d and "strokes" not in d
    assert list(d) == ["id", "text", "page", "note", "color", "tags", "rects",
                       "latex", "latex_source", "created_at"]


def test_a_sidecar_written_before_ink_loads_as_text_and_saves_byte_identically(tmp_path):
    sc = tmp_path / "p.json"
    save_sidecar(_paper_with(Highlight(id="h_0001", text="a passage", page=2, tags=["method"],
                                       rects=[{"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.01}])), sc)
    before = sc.read_bytes()
    assert b'"kind"' not in before and b'"strokes"' not in before

    paper = load_sidecar(sc)
    assert paper.highlights[0].kind == "text" and paper.highlights[0].strokes == []
    save_sidecar(paper, sc)
    assert sc.read_bytes() == before


def test_an_ink_mark_round_trips(tmp_path):
    strokes = ink.clean_strokes([copy.deepcopy(STROKE)])
    h = Highlight(id="h_0002", text="", page=4, note="compare with Table 2",
                  rects=[ink.bounding_rect(strokes)], kind="ink", strokes=strokes)
    sc = tmp_path / "p.json"
    save_sidecar(_paper_with(h), sc)
    d = json.loads(sc.read_text())["highlights"][0]
    assert d["kind"] == "ink" and d["strokes"] == strokes
    back = load_sidecar(sc).highlights[0]
    assert (back.kind, back.strokes, back.rects, back.note) == ("ink", strokes, h.rects, h.note)
    before = sc.read_bytes()
    save_sidecar(load_sidecar(sc), sc)
    assert sc.read_bytes() == before


# --- the API -------------------------------------------------------------------


def _client(tmp_path):
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    proj = Project(tmp_path)
    proj.init()
    save_sidecar(_paper_with(Highlight(id="h_0001", text="a passage", page=1)),
                 proj.open_access / "p.json")
    return proj, TestClient(create_app(proj))


def _mark(**extra):
    return {"kind": "ink", "page": 3, "note": "", "color": "red",
            "strokes": [copy.deepcopy(STROKE)], **extra}


def test_an_ink_mark_saves_through_the_highlight_endpoint(tmp_path):
    proj, client = _client(tmp_path)
    r = client.post("/api/papers/p/highlights", json=_mark(tags=["Figure"]))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["id"] == "h_0002" and body["n_highlights"] == 2
    saved = load_sidecar(proj.open_access / "p.json").highlights[1]
    assert saved.kind == "ink" and saved.text == "" and saved.page == 3
    assert saved.tags == ["figure"]
    assert saved.strokes == body["strokes"] == ink.clean_strokes([copy.deepcopy(STROKE)])
    assert saved.rects == body["rects"] == [ink.bounding_rect(saved.strokes)]
    assert len(saved.strokes[0]["points"]) < len(STROKE["points"])


@pytest.mark.parametrize(("payload", "message"), [
    (_mark(strokes=[]), "at least one stroke"),
    (_mark(page=None), "needs its page"),
    (_mark(text="some text"), "has no text"),
    (_mark(kind="sticker"), 'kind must be "text" or "ink"'),
    (_mark(strokes=[{**STROKE, "tool": "laser"}]), "tool must be one of"),
    (_mark(strokes=[{**STROKE, "points": [[0.5, 1.5]]}]), "within 0..1"),
    (_mark(strokes=[{**STROKE, "points": [[0.5, 0.5]] * 5001}]), "at most 5000 points"),
    ({"text": "a passage", "page": 1, "strokes": [STROKE]}, "strokes belong to an ink mark"),
])
def test_bad_ink_input_gets_a_400_with_the_reason(tmp_path, payload, message):
    proj, client = _client(tmp_path)
    r = client.post("/api/papers/p/highlights", json=payload)
    assert r.status_code == 400
    assert message in r.json()["detail"]
    assert len(load_sidecar(proj.open_access / "p.json").highlights) == 1


def test_a_text_highlight_still_needs_text_or_a_note(tmp_path):
    _proj, client = _client(tmp_path)
    assert client.post("/api/papers/p/highlights", json={"text": " ", "page": 1}).status_code == 400
    r = client.post("/api/papers/p/highlights", json={"text": "another passage", "page": 1})
    assert r.status_code == 200


def test_patch_redraws_an_ink_mark_and_edits_its_note(tmp_path):
    proj, client = _client(tmp_path)
    client.post("/api/papers/p/highlights", json=_mark())
    box = _s([[0.2, 0.3], [0.5, 0.6]], tool="box", color="#2c5fb8", width=0.003)
    r = client.patch("/api/papers/p/highlights/h_0002",
                     json={"strokes": [box], "note": "the main result"})
    assert r.status_code == 200, r.text
    assert r.json()["kind"] == "ink"
    assert r.json()["rects"] == [{"x": 0.1985, "y": 0.2985, "w": 0.303, "h": 0.303}]
    saved = load_sidecar(proj.open_access / "p.json").highlights[1]
    assert saved.strokes == [box] and saved.note == "the main result"
    assert saved.rects == r.json()["rects"]


def test_patch_refuses_strokes_on_text_and_a_change_of_kind(tmp_path):
    proj, client = _client(tmp_path)
    client.post("/api/papers/p/highlights", json=_mark())
    r = client.patch("/api/papers/p/highlights/h_0001", json={"strokes": [STROKE]})
    assert r.status_code == 400 and "only an ink mark" in r.json()["detail"]
    r = client.patch("/api/papers/p/highlights/h_0002", json={"kind": "text"})
    assert r.status_code == 400 and "can't change" in r.json()["detail"]
    r = client.patch("/api/papers/p/highlights/h_0002",
                     json={"strokes": [{**STROKE, "color": "blue"}]})
    assert r.status_code == 400 and "#rrggbb" in r.json()["detail"]
    # The same kind is fine, and nothing was changed by the refusals.
    assert client.patch("/api/papers/p/highlights/h_0002", json={"kind": "ink"}).status_code == 200
    assert load_sidecar(proj.open_access / "p.json").highlights[0].strokes == []


def test_listings_say_which_highlights_are_ink(tmp_path):
    _proj, client = _client(tmp_path)
    client.post("/api/papers/p/highlights", json=_mark(note="see the figure"))
    kinds = {h["id"]: h["kind"] for h in client.get("/api/highlights").json()}
    assert kinds == {"h_0001": "text", "h_0002": "ink"}
    recent = client.get("/api/recent").json()["highlights"]
    assert {h["id"]: h["kind"] for h in recent} == {"h_0001": "text", "h_0002": "ink"}
    paper = client.get("/api/papers/p").json()
    assert paper["highlights"][1]["kind"] == "ink" and paper["highlights"][1]["strokes"]
    assert "kind" not in paper["highlights"][0]


def test_a_page_only_mark_is_kept_but_left_out_of_the_lists(tmp_path):
    proj, client = _client(tmp_path)
    r = client.post("/api/papers/p/highlights", json=_mark(listed=False))
    assert r.status_code == 200 and r.json()["listed"] is False
    sc = proj.open_access / "p.json"
    assert load_sidecar(sc).highlights[1].listed is False
    assert '"listed": false' in sc.read_text()
    # The reader still gets it (it draws it on the page) ...
    shown = client.get("/api/papers/p").json()["highlights"]
    assert [h["id"] for h in shown] == ["h_0001", "h_0002"]
    # ... but the lists and counts don't.
    assert [h["id"] for h in client.get("/api/highlights").json()] == ["h_0001"]
    assert [h["id"] for h in client.get("/api/recent").json()["highlights"]] == ["h_0001"]
    assert client.get("/api/papers").json()[0]["n_highlights"] == 1


def test_adding_a_mark_to_highlights_and_taking_it_off_again(tmp_path):
    proj, client = _client(tmp_path)
    client.post("/api/papers/p/highlights", json=_mark(listed=False))
    r = client.patch("/api/papers/p/highlights/h_0002", json={"listed": True})
    assert r.status_code == 200 and r.json()["listed"] is True
    assert sorted(h["id"] for h in client.get("/api/highlights").json()) == ["h_0001", "h_0002"]
    # Listed is the default, so the sidecar no longer mentions it.
    assert '"listed"' not in (proj.open_access / "p.json").read_text()
    client.patch("/api/papers/p/highlights/h_0002", json={"listed": False})
    assert [h["id"] for h in client.get("/api/highlights").json()] == ["h_0001"]
    r = client.patch("/api/papers/p/highlights/h_0001", json={"listed": False})
    assert r.status_code == 400 and "only an ink mark" in r.json()["detail"]


def test_a_note_puts_a_mark_on_the_lists(tmp_path):
    _proj, client = _client(tmp_path)
    assert client.post("/api/papers/p/highlights",
                       json=_mark(listed=False, note="key result")).json()["listed"] is True
    client.post("/api/papers/p/highlights", json=_mark(listed=False))
    assert client.patch("/api/papers/p/highlights/h_0003",
                        json={"note": "why this works"}).json()["listed"] is True


def test_a_mark_saved_before_listed_existed_stays_listed():
    h = Highlight.from_dict({"id": "h_1", "text": "", "kind": "ink", "page": 1, "strokes": []})
    assert h.listed and h.in_lists and "listed" not in h.to_dict()
    assert Highlight(id="h_2", text="t", listed=False).in_lists  # text is always listed


# --- search --------------------------------------------------------------------


def test_search_skips_an_ink_mark_without_a_note_and_indexes_one_with(tmp_path, monkeypatch):
    import monallab.storage.index as index_mod

    strokes = ink.clean_strokes([copy.deepcopy(STROKE)])
    bare = Highlight(id="h_0002", text="", page=4, kind="ink", strokes=strokes)
    noted = Highlight(id="h_0003", text="", page=5, note="circled the ablation", kind="ink",
                      strokes=strokes)
    assert embed_payload(bare) == ""
    assert embed_payload(noted) == "circled the ablation"

    proj = Project(tmp_path)
    proj.init()
    save_sidecar(_paper_with(Highlight(id="h_0001", text="a passage", page=1), bare, noted),
                 proj.open_access / "p.json")
    seen: list[str] = []

    def fake_embed(texts):
        seen.extend(texts)
        return [[0.0] * config.EMBED_DIM for _ in texts]

    monkeypatch.setattr(index_mod, "embed", fake_embed)
    db = index_mod.connect(proj.index_db)
    assert index_mod.rebuild(db, proj) == 2
    doc = index_mod.task_prefixes()["document"]  # "search_document: " for nomic (#116)
    assert seen == [doc + "a passage", doc + "circled the ablation"]
    hits = index_mod.search_keyword(db, "ablation")
    assert [h[0] for h in hits] == ["p"]
    assert hits[0][-1] == "h_0003", "a hit names its highlight"


def test_an_ink_mark_is_found_by_its_tags_too(tmp_path, monkeypatch):
    # #123: a mark tagged "baseline" with no note is still findable, by both kinds
    # of search; a text highlight's tags stay out of its keyword text as before.
    import monallab.storage.index as index_mod

    strokes = ink.clean_strokes([copy.deepcopy(STROKE)])
    tagged = Highlight(id="h_0002", text="", page=4, kind="ink", strokes=strokes,
                       tags=["baseline", "ablation"])
    both = Highlight(id="h_0003", text="", page=5, note="the weak result", kind="ink",
                     strokes=strokes, tags=["baseline"])
    assert embed_payload(tagged) == "tags: baseline, ablation"
    assert embed_payload(both) == "the weak result\n\ntags: baseline"
    assert index_mod.fts_text(tagged) == "baseline ablation"
    text = Highlight(id="h_0001", text="a passage", page=1, tags=["baseline"])
    assert index_mod.fts_text(text) == "a passage"

    proj = Project(tmp_path)
    proj.init()
    save_sidecar(_paper_with(text, tagged, both), proj.open_access / "p.json")
    monkeypatch.setattr(index_mod, "embed", lambda texts: [[0.0] * config.EMBED_DIM for _ in texts])
    db = index_mod.connect(proj.index_db)
    assert index_mod.rebuild(db, proj) == 3
    assert sorted(h[-1] for h in index_mod.search_keyword(db, "baseline")) == ["h_0002", "h_0003"]
    assert [h[-1] for h in index_mod.search_keyword(db, "ablation")] == ["h_0002"]


def test_search_rows_carry_the_highlight_id(tmp_path, monkeypatch):
    import monallab.storage.index as index_mod

    proj, client = _client(tmp_path)
    client.post("/api/papers/p/highlights", json=_mark(note="circled the ablation"))
    monkeypatch.setattr(index_mod, "embed", lambda texts: [[0.0] * config.EMBED_DIM for _ in texts])
    db = index_mod.connect(proj.index_db)
    index_mod.rebuild(db, proj)
    db.close()

    rows = client.get("/api/search", params={"q": "ablation", "mode": "keyword"}).json()["results"]

    got = [(r["id"], r["page"], r["note"]) for r in rows]
    assert got == [("h_0002", 3, "circled the ablation")]


def test_list_rows_carry_an_ink_marks_strokes_and_box(tmp_path):
    # The Highlights page and Home draw a preview from these (#123).
    proj, client = _client(tmp_path)
    saved = client.post("/api/papers/p/highlights", json=_mark(note="see this")).json()

    rows = {r["id"]: r for r in client.get("/api/highlights").json()}
    recent = {r["id"]: r for r in client.get("/api/recent").json()["highlights"]}

    for got in (rows, recent):
        assert got["h_0002"]["kind"] == "ink"
        assert got["h_0002"]["strokes"] == saved["strokes"]
        assert got["h_0002"]["rects"] == saved["rects"]
        assert "strokes" not in got["h_0001"], "text rows unchanged"
        assert "rects" not in got["h_0001"]


def test_semantic_hits_name_their_highlight_too(tmp_path, monkeypatch):
    import monallab.storage.index as index_mod

    proj, client = _client(tmp_path)
    client.post("/api/papers/p/highlights", json=_mark(note="circled the ablation"))
    zero = [0.0] * config.EMBED_DIM
    monkeypatch.setattr(index_mod, "embed", lambda texts: [zero for _ in texts])
    monkeypatch.setattr(index_mod, "embed_one", lambda _q: zero)
    db = index_mod.connect(proj.index_db)
    index_mod.rebuild(db, proj)

    assert sorted(r[-1] for r in index_mod.search_semantic(db, "anything")) == ["h_0001", "h_0002"]


# --- page-only marks stay out of every list; ids are never reused ---------------


def test_a_new_id_is_never_one_still_in_use(tmp_path):
    # Two marks, erase the first, draw again: the count would hand out h_0003 twice.
    _proj, client = _client(tmp_path)
    assert client.post("/api/papers/p/highlights", json=_mark()).json()["id"] == "h_0002"
    assert client.post("/api/papers/p/highlights", json=_mark()).json()["id"] == "h_0003"
    client.delete("/api/papers/p/highlights/h_0002")

    new = client.post("/api/papers/p/highlights", json=_mark()).json()["id"]

    assert new == "h_0004"
    ids = [h["id"] for h in client.get("/api/papers/p").json()["highlights"]]
    assert ids == ["h_0001", "h_0003", "h_0004"]


def test_ids_that_are_not_numbered_still_get_a_fresh_one():
    paper = _paper_with(Highlight(id="imported", text="a"), Highlight(id="h_0007", text="b"))
    assert paper.next_highlight_id() == "h_0008"
    assert _paper_with(Highlight(id="x", text="a")).next_highlight_id() == "h_0002"


def test_counts_in_responses_leave_page_only_marks_out(tmp_path):
    _proj, client = _client(tmp_path)
    r = client.post("/api/papers/p/highlights", json=_mark(listed=False))
    assert r.json()["listed"] is False and r.json()["n_highlights"] == 1
    r = client.post("/api/papers/p/highlights", json={"text": "another passage", "page": 1})
    assert r.json()["n_highlights"] == 2
    assert client.delete("/api/papers/p/highlights/h_0003").json()["n_highlights"] == 1


def test_page_only_marks_are_not_indexed_tag_counted_or_in_the_matrix(tmp_path, monkeypatch):
    import monallab.storage.index as index_mod
    from monallab.storage import matrix

    proj, client = _client(tmp_path)
    client.post("/api/papers/p/highlights", json=_mark(tags=["baseline"], listed=False))
    client.post("/api/papers/p/highlights", json=_mark(tags=["baseline"]))
    hl = {h["id"]: h for h in client.get("/api/papers/p").json()["highlights"]}
    assert hl["h_0002"]["listed"] is False and hl["h_0003"].get("listed", True) is True

    monkeypatch.setattr(index_mod, "embed", lambda texts: [[0.0] * config.EMBED_DIM for _ in texts])
    db = index_mod.connect(proj.index_db)
    assert index_mod.rebuild(db, proj) == 2, "the text highlight and the listed mark"
    assert [r[-1] for r in index_mod.search_keyword(db, "baseline")] == ["h_0003"]

    used = {u["tag"]: u["count"] for u in client.get("/api/tags").json()["used"]}
    assert used["baseline"] == 1

    paper = load_sidecar(proj.open_access / "p.json")
    _value, sources = matrix._derive(paper, "baseline")
    assert [s["id"] for s in sources] == ["h_0003"]


# --- a text highlight's opacity ----------------------------------------------------


def test_a_text_highlight_keeps_the_opacity_it_was_made_with(tmp_path):
    proj, client = _client(tmp_path)
    r = client.post("/api/papers/p/highlights",
                    json={"text": "a passage", "page": 1, "color": "green", "opacity": 0.6})
    hid = r.json()["id"]
    got = [h for h in client.get("/api/papers/p").json()["highlights"] if h["id"] == hid][0]
    assert got["opacity"] == 0.6
    # Out of range is held to what still reads; none set writes nothing.
    r = client.post("/api/papers/p/highlights", json={"text": "b", "page": 1, "opacity": 3})
    assert load_sidecar(proj.open_access / "p.json").highlights[-1].opacity == 0.95
    client.post("/api/papers/p/highlights", json={"text": "c", "page": 1})
    last = load_sidecar(proj.open_access / "p.json").highlights[-1]
    assert '"opacity"' not in json.dumps(last.to_dict())
