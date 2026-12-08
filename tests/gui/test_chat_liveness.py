import asyncio
import json
import threading
from types import SimpleNamespace

import httpx
from fastapi import FastAPI

from mu.gui.bus import EventBus
from mu.gui.routers import chat, sessions


def test_saved_session_load_and_send_complete_without_cross_thread_wakeups(tmp_path, monkeypatch):
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(tmp_path))
    saved = tmp_path / "sessions" / "alpha" / "session.json"
    saved.parent.mkdir(parents=True)
    saved.write_text(json.dumps({"provider_config": {"provider": "local", "model": "test"}}))

    async def interact():
        loop = asyncio.get_running_loop()
        bus = EventBus()
        bus.bind_loop(loop)
        updates = bus.subscribe(session_name="alpha")
        busy = threading.Event()
        lock = threading.Lock()

        def send(text, *, origin):
            bus.publish_threadsafe({"kind": "assistant_delta", "session_name": "alpha", "text": "reply"})
            return {"ok": True, "status": "completed"}

        manager = SimpleNamespace(
            current_session_name="alpha",
            save_history=lambda *_: None,
            save_history_if_current=lambda *_: None,
        )
        session = SimpleNamespace(
            session_manager=manager, variables={}, folder_context=None,
            sync_runtime_state=lambda: None, send_message=send,
        )
        app = FastAPI()
        app.state.sessions = {}
        app.state.load_session = lambda name, **_: app.state.sessions.update({name: session})
        app.state.session_by_name = app.state.sessions.get
        app.state.session_busy_for = lambda _: busy
        app.state.session_lock_for = lambda _: lock
        app.state.bus = bus
        app.include_router(sessions.router, prefix="/api/sessions")
        app.include_router(chat.router, prefix="/api/chat")

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            load = await asyncio.wait_for(client.post("/api/sessions/alpha/load"), 2)
            assert load.status_code == 200
            sent = await asyncio.wait_for(client.post("/api/chat/send", json={
                "session_name": "alpha", "text": "hello",
            }), 2)
            assert sent.status_code == 200 and sent.json()["accepted"]
            events = [await asyncio.wait_for(updates.get(), 2) for _ in range(4)]
            assert [event["kind"] for event in events] == [
                "user_message", "turn_started", "assistant_delta", "turn_complete",
            ]
            assert events[-1]["result"]["status"] == "completed"
            assert not busy.is_set()

    async def exercise():
        with monkeypatch.context() as patch:
            # Simulate a missed selector notification while the connection is idle.
            patch.setattr(asyncio.get_running_loop(), "_write_to_self", lambda: None)
            await interact()

    asyncio.run(exercise())
