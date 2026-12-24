"""How long the trash keeps things is the person's choice, and they can empty it.

The retention lives in the project's settings.json (not the .monal cache);
without a choice config.TRASH_DAYS applies. Shortening it deletes what is
already older, so the API can say how many first (dry_run). Emptying the
trash, or deleting one entry, is a deliberate call the page confirms.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from monallab import config
from monallab.core import trash
from monallab.storage import settings
from test_trash import _project


def _age(proj, entry, days):
    d = trash.trash_root(proj) / entry
    m = trash._manifest(d)
    m["deleted_at"] = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    (d / trash.MANIFEST).write_text(json.dumps(m), encoding="utf-8")


def test_retention_defaults_to_config_and_is_kept_in_settings_json(tmp_path):
    proj, _base = _project(tmp_path)
    assert trash.retention(proj) == config.TRASH_DAYS
    settings.set_trash_days(proj, 7)
    assert trash.retention(proj) == 7
    assert json.loads((proj.root / "settings.json").read_text()) == {"trash_days": 7}
    for bad in (-1, 3651, True, 2.5, "7"):
        with pytest.raises(ValueError):
            settings.set_trash_days(proj, bad)
    assert trash.retention(proj) == 7, "a refused value changes nothing"
    # A hand-edited, unreadable file falls back to the default.
    (proj.root / "settings.json").write_text("{ not json", encoding="utf-8")
    assert trash.retention(proj) == config.TRASH_DAYS


def test_the_chosen_retention_decides_what_expires(tmp_path):
    proj, _base = _project(tmp_path)
    young = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]
    old = trash.delete_highlight(proj, "kipf2017", "h_0002")["entry"]
    _age(proj, old, 10)
    _age(proj, young, 2)
    assert trash.would_purge(proj, 7) == 1
    assert trash.would_purge(proj, 0) == 0, "0 keeps everything"
    settings.set_trash_days(proj, 7)
    listed = trash.list_trash(proj)
    assert [m["entry"] for m in listed] == [young]
    expires = datetime.fromisoformat(listed[0]["expires_at"])
    assert timedelta(days=4) < expires - datetime.now(timezone.utc) <= timedelta(days=5)


def _client(proj):
    pytest.importorskip("fastapi")
    pytest.importorskip("httpx")
    from fastapi.testclient import TestClient

    from monallab.web import create_app

    return TestClient(create_app(proj))


def test_the_api_asks_before_a_shorter_time_deletes_anything(tmp_path):
    proj, _base = _project(tmp_path)
    client = _client(proj)
    old = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]
    _age(proj, old, 20)
    want = {"days": config.TRASH_DAYS, "default": config.TRASH_DAYS}
    assert client.get("/api/trash/settings").json() == want

    dry = client.put("/api/trash/settings", json={"days": 14, "dry_run": True}).json()
    assert dry == {"days": config.TRASH_DAYS, "would_delete": 1}
    assert len(client.get("/api/trash").json()) == 1, "a dry run changes nothing"

    out = client.put("/api/trash/settings", json={"days": 14}).json()
    assert out == {"days": 14, "deleted": 1}
    assert client.get("/api/trash").json() == []
    assert client.get("/api/status").json()["trash_days"] == 14
    assert client.put("/api/trash/settings", json={"days": -3}).status_code == 422


def test_the_trash_can_be_emptied_or_one_entry_deleted(tmp_path):
    proj, _base = _project(tmp_path)
    client = _client(proj)
    a = trash.delete_highlight(proj, "kipf2017", "h_0001")["entry"]
    trash.delete_highlight(proj, "kipf2017", "h_0002")
    trash.delete(proj, "kipf2017", pdf_only=True)
    one = client.delete(f"/api/trash/{a}").json()
    assert one["entries"] == 1
    assert a not in [m["entry"] for m in client.get("/api/trash").json()]
    assert client.delete("/api/trash/no-such-entry").status_code == 404
    out = client.delete("/api/trash").json()
    assert out["entries"] == 2 and out["bytes"] > 0
    assert client.get("/api/trash").json() == []
    assert client.delete("/api/trash").json() == {"entries": 0, "bytes": 0}
