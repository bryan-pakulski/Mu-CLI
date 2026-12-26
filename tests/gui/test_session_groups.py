"""Session groups: nested folders in the session list; sessions move between them."""

from __future__ import annotations

import json
import threading
import types

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import utils.config as config
from mu.gui import csrf
from mu.gui.prompts import PromptStore
import mu.gui.routers  # noqa: F401  (registers the visibility-filtered list)
from mu.gui.routers import session_groups, sessions


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "HISTORY_DIR", str(tmp_path))
    for name in ("rsq-cloud", "rsq-api", "fishfinder"):
        folder = tmp_path / "sessions" / name
        folder.mkdir(parents=True)
        (folder / "session.json").write_text(json.dumps({"revision": 1, "variables": {}, "history": []}))
    app = FastAPI()
    app.include_router(sessions.router, prefix="/api/sessions")
    app.include_router(session_groups.router)
    app.state.current_session_name = None
    app.state.sessions = {}
    app.state.session_busy = {}
    app.state.session_locks = {}
    app.state.bus = types.SimpleNamespace(outcomes={})
    app.state.prompts = PromptStore()
    app.state.container_supervisor = types.SimpleNamespace(detach=lambda *a, **k: None)
    app.state.session_busy_for = lambda n: app.state.session_busy.setdefault(n, threading.Event())
    app.state.session_lock_for = lambda n: app.state.session_locks.setdefault(n, threading.Lock())
    test_client = TestClient(app)
    test_client.headers.update({csrf.HEADER: csrf.issue()})
    return test_client


def _group_of(client):
    return {s["name"]: s["group"] for s in client.get("/api/sessions").json()["sessions"]}


def test_groups_nest_and_sessions_move_between_them(client):
    rsq = client.post("/api/session-groups", json={"name": "rsq"}).json()["group"]
    cloud = client.post("/api/session-groups", json={"name": "  rsq   cloud ", "parent": rsq["id"],
                                                     "sessions": ["rsq-cloud"]}).json()["group"]
    assert cloud["name"] == "rsq cloud" and cloud["parent"] == rsq["id"]
    assert _group_of(client) == {"rsq-cloud": cloud["id"], "rsq-api": None, "fishfinder": None}

    client.put("/api/session-groups/members", json={"sessions": ["rsq-api"], "group": rsq["id"]})
    client.put("/api/session-groups/members", json={"sessions": ["rsq-cloud"], "group": None})
    assert _group_of(client) == {"rsq-cloud": None, "rsq-api": rsq["id"], "fishfinder": None}


def test_a_group_can_be_renamed_and_moved_but_never_into_itself(client):
    outer = client.post("/api/session-groups", json={"name": "outer"}).json()["group"]
    inner = client.post("/api/session-groups", json={"name": "inner", "parent": outer["id"]}).json()["group"]

    assert client.patch(f"/api/session-groups/{outer['id']}", json={"parent": inner["id"]}).status_code == 400
    assert client.patch(f"/api/session-groups/{outer['id']}", json={"parent": outer["id"]}).status_code == 400

    body = client.patch(f"/api/session-groups/{inner['id']}", json={"name": "moved", "parent": None}).json()
    moved = next(g for g in body["groups"] if g["id"] == inner["id"])
    assert moved["name"] == "moved" and moved["parent"] is None
    assert client.post("/api/session-groups", json={"name": " "}).status_code == 400


def test_deleting_a_group_keeps_its_sessions_and_lifts_its_contents_a_level(client):
    outer = client.post("/api/session-groups", json={"name": "outer"}).json()["group"]
    inner = client.post("/api/session-groups", json={"name": "inner", "parent": outer["id"],
                                                     "sessions": ["rsq-api"]}).json()["group"]
    client.put("/api/session-groups/members", json={"sessions": ["rsq-cloud"], "group": outer["id"]})

    body = client.delete(f"/api/session-groups/{inner['id']}").json()
    assert [g["id"] for g in body["groups"]] == [outer["id"]]
    assert _group_of(client)["rsq-api"] == outer["id"]

    client.delete(f"/api/session-groups/{outer['id']}")
    assert _group_of(client) == {"rsq-cloud": None, "rsq-api": None, "fishfinder": None}
    assert len(client.get("/api/sessions").json()["sessions"]) == 3


def test_a_deleted_session_leaves_its_group(client, tmp_path):
    group = client.post("/api/session-groups", json={"name": "g", "sessions": ["fishfinder"]}).json()["group"]
    assert client.delete("/api/sessions/fishfinder").status_code == 200
    assert "fishfinder" not in client.get("/api/session-groups").json()["members"]
    assert client.get("/api/session-groups").json()["groups"][0]["id"] == group["id"]


def test_changes_need_csrf(client):
    client.headers.pop(csrf.HEADER)
    assert client.post("/api/session-groups", json={"name": "x"}).status_code == 403
    assert client.put("/api/session-groups/members", json={"sessions": ["rsq-api"], "group": None}).status_code == 403
    assert client.get("/api/session-groups").json()["groups"] == []


def test_the_dragged_order_is_saved_and_a_deleted_session_leaves_it(client):
    assert client.put("/api/session-groups/order", json={"sessions": ["rsq-api", "fishfinder", "rsq-cloud"]}).status_code == 200
    assert client.get("/api/session-groups").json()["order"] == ["rsq-api", "fishfinder", "rsq-cloud"]
    assert client.delete("/api/sessions/fishfinder").status_code == 200
    assert client.get("/api/session-groups").json()["order"] == ["rsq-api", "rsq-cloud"]
