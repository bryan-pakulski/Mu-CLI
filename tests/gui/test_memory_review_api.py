"""The Memory Center review endpoints list the model's clutter and archive it on request."""

from __future__ import annotations

import time
import types

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mu.gui import csrf
from mu.gui.deps import require_session
from mu.gui.routers import memories
from mu.memory.ledger import SQLiteMemoryLedger
from mu.memory.service import DurableMemoryService
from mu.memory.stores import TaskMemoryStore


class _Bus:
    def __init__(self):
        self.events = []

    async def publish(self, event):
        self.events.append(event)


def test_review_lists_flagged_memories_and_archives_by_reason(tmp_path):
    service = DurableMemoryService(SQLiteMemoryLedger(tmp_path / "memory.db"))
    session = types.SimpleNamespace(
        folder_context=types.SimpleNamespace(folders=[]),
        session_manager=types.SimpleNamespace(current_session_name="s", active_feature_id=""),
        active_feature_id="",
        provider=types.SimpleNamespace(name="openai"),
        variables={"durable_memory_enabled": True},
        task_memory=TaskMemoryStore(),
    )
    session.get_durable_memory_service = lambda: service
    log, _ = service.remember(session, "round-3 SHIPPED the sync work. NEXT: wire retries.",
                              actor="user", trust_origin="model")
    fact, _ = service.remember(session, "The API listens on port 8080.", kind="finding")
    mine, _ = service.remember(session, "round-4 SHIPPED, my own note.", actor="user",
                               trust_origin="user")

    app = FastAPI()
    app.include_router(memories.router, prefix="/api/v1")
    app.dependency_overrides[require_session] = lambda: session
    app.state.bus = _Bus()
    client = TestClient(app)
    client.headers.update({csrf.HEADER: csrf.issue()})

    review = client.get("/api/v1/memory-review").json()
    flagged = {row["memory"]["id"]: row["reasons"] for row in review["items"]}
    assert flagged == {log.id: ["progress_log"]}
    assert review["counts"] == {"progress_log": 1}

    bad = client.post("/api/v1/memory-review/archive", json={"reason": "nonsense"})
    assert bad.status_code == 400

    done = client.post("/api/v1/memory-review/archive", json={"reason": "progress_log"}).json()
    assert done["archived"] == [log.id]
    assert service.ledger.get(log.id).lifecycle == "archived"
    assert service.ledger.get(fact.id).lifecycle == "active"
    assert service.ledger.get(mine.id).lifecycle == "active"
    assert [e["memory_id"] for e in app.state.bus.events] == [log.id]
