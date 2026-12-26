"""Context routes walk the whole history, so they must not run on the server's event loop."""

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mu.gui.deps import require_session
from mu.gui.routers import memory


@pytest.mark.parametrize("path, builder", [
    ("/state", "build_memory_snapshot"),
    ("/cell", "build_memory_snapshot"),
    ("/timeline", "get_context_timeline"),
])
def test_context_routes_run_off_the_event_loop(monkeypatch, path, builder):
    on_loop = []

    def probe(*_args, **_kwargs):
        try:
            asyncio.get_running_loop()
            on_loop.append(True)
        except RuntimeError:
            on_loop.append(False)
        return {}

    monkeypatch.setattr(memory, builder, probe)
    app = FastAPI()
    app.include_router(memory.router)
    app.dependency_overrides[require_session] = lambda: object()
    assert TestClient(app).get(path).status_code == 200
    assert on_loop == [False]
