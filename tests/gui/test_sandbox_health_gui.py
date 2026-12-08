"""Sandbox health over REST and SSE: one snapshot, re-runnable, pushed to every client."""

from __future__ import annotations

import os
from types import SimpleNamespace

import pytest

from mu.gui import csrf
from mu.sandbox import health


def _snap(status: str) -> health.Snapshot:
    checks = [
        health.Check("bwrap", "Bubblewrap", "ok", "/usr/bin/bwrap"),
        health.Check("pasta", "Network (pasta)", status, "pasta not found", "Install passt."),
    ]
    caps = {
        "bash": health.Capability(True),
        "network": health.Capability(status == "ok", "" if status == "ok" else "Network (pasta): pasta not found"),
    }
    return health.Snapshot(checked_at=1.0, checks=checks, capabilities=caps)


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from mu.gui.app import create_app

    monkeypatch.setenv("MUCLI_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(health, "_listeners", [])
    results = iter([_snap("fail"), _snap("ok")])
    monkeypatch.setattr(health, "collect", lambda sessions_dir=None: next(results))
    monkeypatch.setattr(health, "_snapshot", None)
    app = create_app(args=SimpleNamespace(provider=None, model=None), build_session_fn=lambda *a, **k: None)
    published = []
    monkeypatch.setattr(app.state.bus, "publish_threadsafe", published.append)
    test_client = TestClient(app)
    test_client.published = published
    return test_client


def test_get_returns_the_cached_snapshot_with_capability_reasons(client):
    body = client.get("/api/sandbox/health").json()
    assert body["status"] == "fail"
    assert [c["id"] for c in body["checks"]] == ["bwrap", "pasta"]
    assert body["checks"][1]["fix"] == "Install passt."
    assert body["capabilities"]["network"] == {"available": False, "reason": "Network (pasta): pasta not found"}
    assert client.get("/api/sandbox/health").json() == body  # cached, not re-probed


def test_rerun_needs_csrf_reprobes_and_pushes_an_event(client):
    client.get("/api/sandbox/health")
    assert client.post("/api/sandbox/health/run").status_code == 403
    body = client.post("/api/sandbox/health/run", headers={csrf.HEADER: csrf.issue()}).json()
    assert body["status"] == "ok" and body["capabilities"]["network"]["available"]
    assert client.get("/api/sandbox/health").json()["status"] == "ok"
    events = [e for e in client.published if e.get("kind") == "sandbox_health"]
    assert len(events) == 1 and events[0]["status"] == "ok"


def test_optins_are_set_in_settings_and_refuse_secrets(client, tmp_path, monkeypatch):
    from mu.sandbox import optins

    monkeypatch.setattr(optins, "control_dir", lambda: str(tmp_path / "control"))
    ws = tmp_path / "ws"
    ws.mkdir()
    conf = tmp_path / "orch"
    conf.mkdir()
    headers = {csrf.HEADER: csrf.issue()}

    assert client.put("/api/sandbox/optins", json={"folder": str(ws), "env": ["MU_ORCH"]}).status_code == 403
    ok = client.put("/api/sandbox/optins", headers=headers,
                    json={"folder": str(ws), "env": ["MU_ORCH"], "ro_paths": [str(conf)]})
    assert ok.status_code == 200 and ok.json()["env"] == ["MU_ORCH"]
    listed = client.get("/api/sandbox/optins").json()["workspaces"]
    assert listed[os.path.realpath(ws)]["ro_paths"] == [os.path.realpath(conf)]

    bad = client.put("/api/sandbox/optins", headers=headers,
                     json={"folder": str(ws), "env": ["OPENAI_API_KEY"]})
    assert bad.status_code == 422 and "provider" in bad.json()["detail"]
