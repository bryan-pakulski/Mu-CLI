"""Interim messages over the web API: a message sent while a turn runs is queued, not refused;
it can be cancelled until delivered; anything still waiting when the turn ends starts the next turn."""

import asyncio
import threading
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mu.gui.routers import chat as chat_router
from mu.gui.routers import workspace_code
from mu.session.interim import inbox_for


class _Bus:
    def __init__(self):
        self.events = []

    async def publish(self, event):
        self.events.append(event)


def _client(monkeypatch):
    session = SimpleNamespace(
        session_manager=SimpleNamespace(current_session_name="alpha"),
        variables={"session_type": "workspace"},
        stage_attachment_ids=lambda ids: None,
    )
    turns = []

    async def _launch(app, s, text, attachments=None, interim_ids=None, origin="user"):
        turns.append((text, interim_ids, origin))
        return {"accepted": True, "kind": "chat"}

    monkeypatch.setattr(chat_router, "launch_turn", _launch)
    monkeypatch.setattr(workspace_code, "expand_commit_refs", lambda s, text: text)
    app = FastAPI()
    app.state.bus = _Bus()
    busy = threading.Event()
    app.state.session_busy_for = lambda name=None: busy
    app.state.session_lock_for = lambda name=None: threading.Lock()
    app.state.session_by_name = lambda name=None: session
    app.include_router(chat_router.router, prefix="/api/chat")
    return TestClient(app), app, session, turns, busy


def test_a_message_sent_while_the_model_works_is_queued_not_refused(monkeypatch):
    client, app, session, turns, busy = _client(monkeypatch)
    busy.set()
    resp = client.post("/api/chat/send", json={"text": "also check the tests", "session_name": "alpha"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["queued"] is True and body["interim"]["text"] == "also check the tests"
    assert turns == []  # the running turn is not interrupted and no second turn starts
    assert [e["kind"] for e in app.state.bus.events] == ["interim_queued"]
    pending = client.get("/api/chat/interim", params={"session_name": "alpha"}).json()["items"]
    assert [i["text"] for i in pending] == ["also check the tests"]


def test_attachments_cannot_join_a_running_turn(monkeypatch):
    client, app, session, turns, busy = _client(monkeypatch)
    monkeypatch.setattr(chat_router, "_resolve_attachments",
                        lambda s, ids: [{"attachment_id": "a1"}] if ids else [])
    busy.set()
    resp = client.post("/api/chat/send", json={"text": "see this", "session_name": "alpha", "attachment_ids": ["a1"]})
    assert resp.status_code == 409
    assert inbox_for(session).pending() == []


def test_a_queued_message_can_be_cancelled_until_it_is_delivered(monkeypatch):
    client, app, session, turns, busy = _client(monkeypatch)
    busy.set()
    item = client.post("/api/chat/send", json={"text": "never mind", "session_name": "alpha"}).json()["interim"]
    resp = client.delete(f"/api/chat/interim/{item['id']}", params={"session_name": "alpha"})
    assert resp.status_code == 200
    assert inbox_for(session).pending() == []
    assert app.state.bus.events[-1] == {"kind": "interim_cancelled", "id": item["id"], "session_name": "alpha"}
    assert client.delete(f"/api/chat/interim/{item['id']}", params={"session_name": "alpha"}).status_code == 404


def test_messages_still_waiting_when_the_turn_ends_continue_the_task(monkeypatch):
    client, app, session, turns, busy = _client(monkeypatch)
    first = inbox_for(session).queue("one")
    second = inbox_for(session).queue("two")
    asyncio.run(chat_router._follow_up_interim(app, session))
    assert turns == [("one\n\ntwo", [first["id"], second["id"]], "interim")]
    assert app.state.bus.events[-1]["kind"] == "interim_delivered"
    assert inbox_for(session).pending() == []
    asyncio.run(chat_router._follow_up_interim(app, session))  # nothing waiting: no turn
    assert len(turns) == 1
