"""A session's Access panel over REST: what it reaches, and settings only the operator changes."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from mu.gui import csrf
from mu.sandbox import grants, session_access


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from mu.gui.app import create_app

    monkeypatch.setenv("MUCLI_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(session_access, "_store_path", lambda: str(tmp_path / "session_access.json"))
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


def test_access_view_shows_settings_health_and_grants(client):
    view = client.get("/api/sessions/dev/access").json()
    assert view["session"] == "dev"
    assert view["settings"] == session_access.SessionAccess().to_dict()
    assert {"headline", "problems", "capabilities"} <= set(view["health"])
    assert view["grants"] == []


def test_operator_turns_on_unconfined_and_clients_hear_about_it(client):
    response = client.put("/api/sessions/dev/access", json={"unconfined": True, "grant_minutes": 30})
    assert response.status_code == 200
    assert response.json()["settings"]["unconfined"] is True
    assert session_access.get("dev").grant_minutes == 30
    assert session_access.get("other").unconfined is False  # one session only
    assert {"kind": "session_access", "session": "dev"} in client.published


def test_changes_need_csrf_and_valid_values(client):
    no_token = client.put("/api/sessions/dev/access", json={"unconfined": True},
                          headers={csrf.HEADER: ""})
    assert no_token.status_code == 403
    assert client.put("/api/sessions/dev/access", json={"grant_minutes": 0}).status_code == 422
    assert client.put("/api/sessions/dev/access", json={"ro_paths": ["/"]}).status_code == 422
    assert session_access.get("dev") == session_access.defaults()
