"""In-text citations linked by hand (Cite → Link here).

Kept in the paper's sidecar as ``cite_links``, only when there are some, so a
sidecar without any saves exactly as before.
"""
from __future__ import annotations

import json

import pytest

from monallab.core.project import Project
from monallab.schemas import Paper, load_sidecar, save_sidecar

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from monallab.web import create_app  # noqa: E402

LINK = {"page": 3, "text": "(Yeh et al. 2016)",
        "rects": [{"x": 0.1, "y": 0.2, "w": 0.1, "h": 0.02}],
        "refs": [{"label": "Yeh et al. 2016", "query": "Yeh (2016) Matrix Profile I",
                  "title": "Matrix Profile I"}]}


def _client(tmp_path):
    proj = Project(tmp_path)
    proj.init()
    sc = proj.open_access / "nilsson2022.json"
    save_sidecar(Paper(paper_id="nilsson2022", title="Practical"), sc)
    return TestClient(create_app(proj)), sc


def test_a_sidecar_without_links_saves_as_before(tmp_path):
    _client_, sc = _client(tmp_path)
    assert "cite_links" not in json.loads(sc.read_text())
    assert Paper.from_dict({"paper_id": "x", "cite_links": "junk"}).cite_links == []


def test_a_link_is_kept_with_the_paper_and_can_be_removed(tmp_path):
    client, sc = _client(tmp_path)
    out = client.post("/api/papers/nilsson2022/cite-links", json=LINK).json()
    assert out["id"] == "c_0001" and out["page"] == 3
    assert out["refs"][0]["label"] == "Yeh et al. 2016"
    second = client.post("/api/papers/nilsson2022/cite-links", json=LINK).json()
    assert second["id"] == "c_0002"
    assert [c["id"] for c in load_sidecar(sc).cite_links] == ["c_0001", "c_0002"]
    shown = client.get("/api/papers/nilsson2022").json()["cite_links"]
    assert shown[0]["text"] == "(Yeh et al. 2016)"

    gone = client.delete("/api/papers/nilsson2022/cite-links/c_0001").json()
    assert gone == {"deleted": "c_0001"}
    assert [c["id"] for c in load_sidecar(sc).cite_links] == ["c_0002"]
    assert client.delete("/api/papers/nilsson2022/cite-links/c_0001").status_code == 404
    # A new link doesn't take an id still in use.
    assert client.post("/api/papers/nilsson2022/cite-links", json=LINK).json()["id"] == "c_0003"


@pytest.mark.parametrize("bad", [
    {**LINK, "page": 0},
    {**LINK, "rects": []},
    {**LINK, "rects": [{"x": 1.5, "y": 0.2, "w": 0.1, "h": 0.02}]},
    {**LINK, "refs": []},
    {**LINK, "refs": [{"label": "", "query": "q"}]},
])
def test_a_malformed_link_is_refused(tmp_path, bad):
    client, sc = _client(tmp_path)
    assert client.post("/api/papers/nilsson2022/cite-links", json=bad).status_code == 422
    assert load_sidecar(sc).cite_links == []
