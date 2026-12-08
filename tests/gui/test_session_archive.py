"""Archiving moves a session (with its threads) out of the active list without deleting it."""

from __future__ import annotations

import json
import threading
import types

from fastapi import FastAPI
from fastapi.testclient import TestClient

import utils.config as config
from mu.gui.prompts import PromptStore
import mu.gui.routers  # noqa: F401  (registers the visibility-filtered list and archive routes)
from mu.gui.routers import sessions


def _app(tmp_path, monkeypatch, layout, loaded=()):
    """layout: {name: thread_meta or None}."""
    monkeypatch.setattr(config, "HISTORY_DIR", str(tmp_path))
    for name, meta in layout.items():
        folder = tmp_path / "sessions" / name
        folder.mkdir(parents=True)
        doc = {"revision": 1, "variables": {}, "history": []}
        if meta:
            doc["thread_meta"] = meta
        (folder / "session.json").write_text(json.dumps(doc))
    app = FastAPI()
    app.include_router(sessions.router, prefix="/api/sessions")
    app.state.current_session_name = None
    app.state.sessions = {n: object() for n in loaded}
    app.state.session_busy = {n: threading.Event() for n in layout}
    app.state.session_locks = {}
    app.state.bus = types.SimpleNamespace(outcomes={})
    app.state.prompts = PromptStore()
    app.state.session_busy_for = lambda n: app.state.session_busy.setdefault(n, threading.Event())
    app.state.session_lock_for = lambda n: app.state.session_locks.setdefault(n, threading.Lock())
    app.state.unload_session = lambda name: app.state.sessions.pop(name, None)
    return app


def _thread(group, thread_id, title, parent="", created=1.0):
    return {
        "thread_id": thread_id, "group_id": group, "title": title,
        "parent_thread_id": parent, "created_at": created,
    }


FAMILY = {
    "fishfinder": _thread("tg-1", "th-root", "fishfinder", created=1.0),
    "monitor": _thread("tg-1", "th-a", "monitor", parent="th-root", created=2.0),
    "images": _thread("tg-1", "th-b", "images", parent="th-root", created=3.0),
    "rsq-cloud": None,
}


def _archived(client):
    return {s["name"]: s["archived_at"] for s in client.get("/api/sessions").json()["sessions"]}


def test_archiving_a_session_archives_its_threads_and_restoring_brings_them_back(tmp_path, monkeypatch):
    client = TestClient(_app(tmp_path, monkeypatch, FAMILY))
    assert not any(_archived(client).values())

    body = client.post("/api/sessions/fishfinder/archive").json()
    assert sorted(body["sessions"]) == ["fishfinder", "images", "monitor"]
    state = _archived(client)
    assert all(state[n] for n in ("fishfinder", "monitor", "images"))
    assert state["rsq-cloud"] is None
    # Kept on disk, with its hierarchy intact.
    rows = {s["name"]: s for s in client.get("/api/sessions").json()["sessions"]}
    assert rows["monitor"]["thread_parent"] == "fishfinder"
    assert (tmp_path / "sessions" / "fishfinder" / "session.json").exists()

    client.post("/api/sessions/fishfinder/unarchive")
    assert not any(_archived(client).values())


def test_a_thread_can_be_archived_on_its_own(tmp_path, monkeypatch):
    client = TestClient(_app(tmp_path, monkeypatch, FAMILY))
    client.post("/api/sessions/monitor/archive")
    state = _archived(client)
    assert state["monitor"] and not state["fishfinder"] and not state["images"]


def test_archive_survives_the_session_saving_again(tmp_path, monkeypatch):
    client = TestClient(_app(tmp_path, monkeypatch, FAMILY))
    client.post("/api/sessions/rsq-cloud/archive")
    path = tmp_path / "sessions" / "rsq-cloud" / "session.json"
    path.write_text(json.dumps({"revision": 2, "variables": {}, "history": []}))
    assert _archived(client)["rsq-cloud"]


def test_archiving_unloads_and_refuses_a_running_turn(tmp_path, monkeypatch):
    app = _app(tmp_path, monkeypatch, FAMILY, loaded=("fishfinder", "monitor"))
    client = TestClient(app)
    app.state.session_busy["images"].set()
    r = client.post("/api/sessions/fishfinder/archive")
    assert r.status_code == 409
    assert not any(_archived(client).values())

    app.state.session_busy["images"].clear()
    assert client.post("/api/sessions/fishfinder/archive").status_code == 200
    assert "fishfinder" not in app.state.sessions and "monitor" not in app.state.sessions


def test_archiving_an_unknown_session_is_404(tmp_path, monkeypatch):
    client = TestClient(_app(tmp_path, monkeypatch, FAMILY))
    assert client.post("/api/sessions/nope/archive").status_code == 404
