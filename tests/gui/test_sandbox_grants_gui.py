"""Access grants over REST and SSE: the operator approves, narrows, denies and revokes."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from mu.gui import csrf
from mu.sandbox import grants


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from mu.gui.app import create_app

    monkeypatch.setenv("MUCLI_HOME", str(tmp_path / "home"))
    grants.STORE.clear()
    monkeypatch.setattr(grants.STORE, "_listeners", [])
    app = create_app(args=SimpleNamespace(provider=None, model=None), build_session_fn=lambda *a, **k: None)
    published = []
    monkeypatch.setattr(app.state.bus, "publish_threadsafe", published.append)
    test_client = TestClient(app)
    test_client.published = published
    test_client.headers.update({csrf.HEADER: csrf.issue()})
    yield test_client
    grants.STORE.clear()


@pytest.fixture
def folder(tmp_path):
    target = tmp_path / "Downloads" / "reports"
    target.mkdir(parents=True)
    return target


def _request(folder, **kw):
    return grants.STORE.request("sess-a", "path", str(folder), mode=kw.get("mode", "rw"),
                                seconds=kw.get("seconds", 3600), reason="read the report")


def test_list_shows_pending_requests_and_pushes_events(client, folder):
    grant = _request(folder)
    body = client.get("/api/sandbox/grants").json()
    assert [g["id"] for g in body["grants"]] == [grant.id]
    assert body["grants"][0]["status"] == "pending"
    events = [e for e in client.published if e.get("kind") == "sandbox_grant"]
    assert events and events[-1]["event"] == "request" and events[-1]["grant"]["id"] == grant.id


def test_approve_can_only_narrow(client, folder):
    grant = _request(folder)
    resp = client.post(f"/api/sandbox/grants/{grant.id}/approve",
                       json={"mode": "ro", "duration_minutes": 5, "target": str(folder)})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["status"] == "active" and data["mode"] == "ro"
    assert data["seconds"] == 300 and data["decided_by"].startswith("operator:")
    # Widening is refused: a second grant asked ro cannot be approved rw.
    narrow = _request(folder, mode="ro")
    assert client.post(f"/api/sandbox/grants/{narrow.id}/approve", json={"mode": "rw"}).status_code == 422


def test_deny_and_revoke(client, folder):
    denied = _request(folder)
    assert client.post(f"/api/sandbox/grants/{denied.id}/deny").json()["status"] == "denied"
    active = _request(folder)
    client.post(f"/api/sandbox/grants/{active.id}/approve", json={})
    assert client.post(f"/api/sandbox/grants/{active.id}/revoke").json()["status"] == "revoked"
    assert grants.STORE.active("sess-a") == []
    # Ended grants appear only on request.
    assert client.get("/api/sandbox/grants").json()["grants"] == []
    assert len(client.get("/api/sandbox/grants?include_ended=true").json()["grants"]) == 2


def test_decisions_need_csrf_and_known_grants(client, folder):
    grant = _request(folder)
    client.headers.pop(csrf.HEADER)
    assert client.post(f"/api/sandbox/grants/{grant.id}/approve", json={}).status_code == 403
    client.headers.update({csrf.HEADER: csrf.issue()})
    assert client.post("/api/sandbox/grants/nope/approve", json={}).status_code == 404
    assert grants.STORE.get(grant.id).status == "pending"
