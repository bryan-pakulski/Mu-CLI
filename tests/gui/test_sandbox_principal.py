"""Requests tagged by a sandbox port grant are read-only and never reach operator surfaces."""

from __future__ import annotations

import pytest

from mu.sandbox import grants, mu_proxy

OPERATOR = "operator:web"


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from mu.gui.app import create_app

    monkeypatch.setenv("MUCLI_HOME", str(tmp_path / "home"))
    grants.STORE.clear()
    app = create_app(args=None, build_session_fn=lambda *a, **k: None)
    with TestClient(app) as test_client:
        yield test_client
    grants.STORE.clear()


def _port_grant(status="active"):
    gid = grants.STORE.request("sess-a", "port", str(mu_proxy.gui_port()), reason="debug").id
    if status == "active":
        grants.STORE.approve(gid, actor=OPERATOR)
    return gid


def _tag(gid):
    return {mu_proxy.GRANT_HEADER: gid}


def test_untagged_requests_are_unaffected(client):
    assert client.get("/healthz").status_code == 200
    assert client.get("/api/sandbox/grants").status_code == 200


def test_tagged_request_needs_a_live_port_grant(client):
    assert client.get("/healthz", headers=_tag("g-unknown")).status_code == 403
    pending = _port_grant(status="pending")
    assert client.get("/healthz", headers=_tag(pending)).status_code == 403
    live = _port_grant()
    assert client.get("/healthz", headers=_tag(live)).status_code == 200
    grants.STORE.revoke(live, actor=OPERATOR)
    assert client.get("/healthz", headers=_tag(live)).status_code == 403


def test_tagged_request_is_read_only_and_kept_off_operator_surfaces(client):
    gid = _port_grant()
    assert client.post("/api/sandbox/health/run", headers=_tag(gid)).status_code == 403
    for path in ("/api/sandbox/grants", "/api/devices", "/api/csrf", "/api/providers/models", "/settings"):
        assert client.get(path, headers=_tag(gid)).status_code == 403, path
    # The approval plane itself: a sandbox can never approve its own grant.
    other = grants.STORE.request("sess-a", "path", str(mu_proxy.__file__).rsplit("/", 1)[0], reason="x").id
    assert client.post(f"/api/sandbox/grants/{other}/approve", headers=_tag(gid), json={}).status_code == 403
    assert grants.STORE.get(other).status == grants.PENDING
