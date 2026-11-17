"""Session lists and thread rosters are polled by every open client, so what they show of a saved
session comes from the head of its document and is reused until the document changes."""

from __future__ import annotations

import json
import os
import threading
import types

from fastapi import FastAPI
from fastapi.testclient import TestClient

import utils.config as config
from mu.gui.prompts import PromptStore
import mu.gui.routers  # noqa: F401  (registers the visibility-filtered list route)
from mu.gui.routers import sessions, threads
from mu.gui.routers._session_summary import read_session_card, read_session_summary
from mu.threads.model import ensure_thread_meta


def _save(tmp_path, name, **fields):
    folder = tmp_path / "sessions" / name
    folder.mkdir(parents=True, exist_ok=True)
    document = {"revision": 1, "variables": {}, "container_config": {}, **fields}
    document.setdefault("history", [])
    staged = folder / "session.json.tmp"
    staged.write_text(json.dumps(document, indent=2))
    os.replace(staged, folder / "session.json")       # how the session manager saves
    return folder / "session.json"


def _app(tmp_path, monkeypatch, loaded=()):
    monkeypatch.setattr(config, "HISTORY_DIR", str(tmp_path))
    app = FastAPI()
    app.include_router(sessions.router, prefix="/api/sessions")
    app.include_router(threads.router, prefix="/api/threads")
    app.state.current_session_name = None
    app.state.sessions = {n: object() for n in loaded}
    app.state.session_busy = {n: threading.Event() for n in loaded}
    app.state.bus = types.SimpleNamespace(outcomes={})
    app.state.prompts = PromptStore()
    return app


def _cards(client):
    return {s["name"]: s for s in client.get("/api/sessions").json()["sessions"]}


def test_the_list_shows_a_session_as_it_was_last_saved(tmp_path, monkeypatch):
    client = TestClient(_app(tmp_path, monkeypatch))
    _save(tmp_path, "alpha", revision=3, variables={"session_type": "workspace"})
    first = _cards(client)["alpha"]
    assert (first["revision"], first["session_type"], first["container_name"]) == (3, "workspace", None)

    _save(tmp_path, "alpha", revision=4, variables={"session_type": "container"},
          container_config={"container_name": "mucli-alpha"})
    second = _cards(client)["alpha"]
    assert (second["revision"], second["session_type"], second["container_name"]) == (4, "container", "mucli-alpha")


def test_a_session_saved_as_a_job_session_leaves_the_list(tmp_path, monkeypatch):
    client = TestClient(_app(tmp_path, monkeypatch))
    _save(tmp_path, "alpha")
    assert "alpha" in _cards(client)
    _save(tmp_path, "alpha", variables={"internal_session_kind": "durable_job"})
    assert "alpha" not in _cards(client)


def test_a_card_is_read_from_the_head_of_a_document_of_any_size(tmp_path):
    turn = {"role": "user", "parts": [{"type": "text", "text": "x" * 2000}]}
    path = _save(tmp_path, "big", revision=12, variables={"session_type": "container"},
                 container_config={"container_name": "mucli-big"},
                 thread_meta={"thread_id": "th-1", "group_id": "tg-1", "title": "Big"},
                 history=[turn] * 2000)
    assert os.path.getsize(path) > 2_000_000
    card = read_session_card(str(path))
    assert card["revision"] == 12
    assert card["variables"] == {"session_type": "container"}
    assert card["container_config"] == {"container_name": "mucli-big"}
    assert card["thread_meta"]["group_id"] == "tg-1"


def test_a_value_cut_off_by_the_read_window_is_not_trusted(tmp_path):
    path = tmp_path / "session.json"
    text = json.dumps({"variables": {"a": 1}, "revision": 123456})
    path.write_text(text)
    cut = text.index("123456") + 2                     # the window ends inside the number
    assert read_session_summary(str(path), max_bytes=cut) == {"variables": {"a": 1}}
    assert read_session_summary(str(path))["revision"] == 123456


def test_a_card_whose_fields_follow_a_large_history_is_still_complete(tmp_path):
    folder = tmp_path / "sessions" / "legacy"
    folder.mkdir(parents=True)
    path = folder / "session.json"
    path.write_text(json.dumps({"history": ["y" * 1000] * 400, "revision": 9,
                                "variables": {"session_type": "container"},
                                "container_config": {"container_name": "mucli-legacy"}}))
    card = read_session_card(str(path))
    assert card["revision"] == 9
    assert card["container_config"] == {"container_name": "mucli-legacy"}


def test_the_thread_roster_follows_saved_group_membership(tmp_path, monkeypatch):
    client = TestClient(_app(tmp_path, monkeypatch))
    root = ensure_thread_meta("root", {"thread_id": "th-root", "group_id": "tg-family", "title": "Root",
                                       "created_at": 1.0})
    child = {"thread_id": "th-child", "group_id": "tg-family", "title": "Child", "created_at": 2.0,
             "parent_thread_id": "th-root"}
    history = [{"role": "user", "parts": [{"type": "text", "text": "z" * 4000}]}] * 200
    _save(tmp_path, "root", thread_meta=root.to_dict(), history=history)
    _save(tmp_path, "other", history=history)

    def roster():
        body = client.get("/api/threads", params={"session_name": "root"}).json()
        return sorted(t["session_name"] for t in body["threads"])

    assert roster() == ["root"]
    _save(tmp_path, "child", thread_meta=child, history=history)
    assert roster() == ["child", "root"]
    assert roster() == ["child", "root"]              # and again, with nothing changed
