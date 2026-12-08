"""Guidance for a container session joins the worker's running turn.

The host queues the message and forwards it to the worker; the worker delivers it at the
turn's next step and reports delivery so the host drops its copy. Anything the worker never
reached stays on the host and runs as the continuation turn.
"""

import asyncio
import threading
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

import mu.container.worker as worker
from mu.gui.routers import chat as chat_router
from mu.gui.routers import containers as containers_router
from mu.gui.routers import workspace_code
from mu.session.interim import deliver_pending, drop_delivered, inbox_for

from mode_helpers import agent_session

TOKEN = {"X-MuCLI-Worker-Token": "t"}


class _Bus:
    def __init__(self):
        self.events = []

    async def publish(self, event):
        self.events.append(event)


def _worker(monkeypatch, *, busy):
    monkeypatch.setenv("MUCLI_WORKER_TOKEN", "t")
    session = SimpleNamespace()
    event = threading.Event()
    if busy:
        event.set()
    monkeypatch.setitem(worker._sessions, "alpha", session)
    monkeypatch.setitem(worker._busy, "alpha", event)
    return TestClient(worker.app), session


def _item(item_id, text):
    return {"id": item_id, "text": text, "source": "user", "at": 1.0}


def test_worker_takes_guidance_only_while_a_turn_runs(monkeypatch):
    client, session = _worker(monkeypatch, busy=True)
    body = {"session_name": "alpha", "items": [_item("im-1", "also check the README")]}

    assert client.post("/interim", json=body).status_code == 401
    reply = client.post("/interim", json=body, headers=TOKEN).json()
    assert reply == {"ok": True, "accepted": ["im-1"]}
    assert client.post("/interim", json=body, headers=TOKEN).json()["accepted"] == []  # no duplicates
    assert [i["id"] for i in inbox_for(session).pending()] == ["im-1"]

    worker._end_turn(session, "alpha")
    assert inbox_for(session).pending() == []
    assert client.post("/interim", json=body, headers=TOKEN).json()["accepted"] == []


def test_worker_delivery_keeps_the_host_id_and_the_host_drops_its_copy(tmp_path):
    host = agent_session(tmp_path / "host")
    item = inbox_for(host).queue("also check the README")
    running = agent_session(tmp_path / "worker")
    running.session_manager.history.append({"role": "user", "parts": [{"type": "text", "text": "tidy the repo"}]})

    assert inbox_for(running).adopt(item)
    deliver_pending(running)

    delivered = running.session_manager.history[-1]
    assert delivered["interim_id"] == item["id"] and delivered["steers"] == "tidy the repo"
    host.session_manager.history = list(running.session_manager.history)  # host reloads the worker's save
    assert drop_delivered(host) == [item["id"]]
    assert inbox_for(host).pending() == []


def _host(monkeypatch, session):
    sent = []
    supervisor = SimpleNamespace(
        validate_token=lambda name, token: token == "t",
        send_interim=lambda name, items: sent.append((name, [i["text"] for i in items])) or [i["id"] for i in items],
    )
    monkeypatch.setattr(workspace_code, "expand_commit_refs", lambda s, text: text)
    app = FastAPI()
    app.state.bus = _Bus()
    busy = threading.Event()
    busy.set()
    app.state.container_supervisor = supervisor
    app.state.session_busy_for = lambda name=None: busy
    app.state.session_lock_for = lambda name=None: threading.Lock()
    app.state.session_by_name = lambda name=None: session
    app.include_router(chat_router.router, prefix="/api/chat")
    app.include_router(containers_router.router)
    return TestClient(app), app, sent


def test_host_forwards_guidance_and_drops_what_the_worker_delivered(monkeypatch):
    session = SimpleNamespace(
        session_manager=SimpleNamespace(current_session_name="alpha", history=[]),
        variables={"session_type": "container"},
    )
    client, app, sent = _host(monkeypatch, session)

    queued = client.post("/api/chat/send", json={"text": "also check the README", "session_name": "alpha"}).json()
    assert queued["queued"] and sent == [("alpha", ["also check the README"])]
    item_id = queued["interim"]["id"]
    assert [i["id"] for i in inbox_for(session).pending()] == [item_id]

    event = {"kind": "interim_delivered", "items": [{"id": item_id}], "session_name": "alpha", "container_name": "c"}
    assert client.post("/api/container-worker/events", json=event, headers=TOKEN).json() == {"ok": True}
    assert inbox_for(session).pending() == []
    assert app.state.bus.events[-1]["kind"] == "interim_delivered"


def test_guidance_the_worker_never_reached_runs_as_the_continuation(monkeypatch):
    session = SimpleNamespace(
        session_manager=SimpleNamespace(current_session_name="alpha", history=[
            {"role": "user", "parts": [{"type": "text", "text": "one"}], "interim": True, "interim_id": "im-a"},
        ]),
        variables={"session_type": "container"},
    )
    inbox = inbox_for(session)
    inbox.adopt(_item("im-a", "one"))  # delivered in the worker; host copy still waiting
    late = inbox.queue("two")
    turns = []

    async def _launch(app, s, text, attachments=None, interim_ids=None, origin="user"):
        turns.append((text, interim_ids, origin))

    monkeypatch.setattr(chat_router, "launch_turn", _launch)
    app = SimpleNamespace(state=SimpleNamespace(bus=_Bus()))
    asyncio.run(chat_router._follow_up_interim(app, session))
    assert turns == [("two", [late["id"]], "interim")]


def test_terminal_container_turn_forwards_lines_and_runs_only_the_rest(monkeypatch):
    from mucli import run_tui_turn
    import mu.container.tui as tui

    forwarded = threading.Event()
    session = SimpleNamespace(
        variables={"session_type": "container"},
        session_manager=SimpleNamespace(current_session_name="alpha", history=[]),
    )
    session._container_supervisor = SimpleNamespace(
        send_interim=lambda name, items: forwarded.set() or [i["id"] for i in items],
    )
    ui = SimpleNamespace(
        begin_turn_input=lambda sink: setattr(ui, "sink", sink), end_turn_input=lambda: None,
        interim_delivered=lambda items: None, show_info=lambda text: None,
    )
    calls = []

    def _send(s, text, *, origin="user"):
        calls.append((text, origin))
        if len(calls) == 1:
            delivered = ui.sink("use sqlite")
            assert forwarded.wait(5)
            s.session_manager.history.append(
                {"role": "user", "parts": [{"type": "text", "text": "use sqlite"}],
                 "interim": True, "interim_id": delivered["id"]})
            ui.sink("and update the docs")  # typed after the worker's last step
        return {"status": "done"}

    monkeypatch.setattr(tui, "send_tui_container_message", _send)
    run_tui_turn(session, ui, "build the feature", threading.RLock())
    assert calls == [("build the feature", "user"), ("and update the docs", "interim")]
