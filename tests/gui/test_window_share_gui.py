"""The browser tab's side of a window share over REST, and clips that play inline."""

from __future__ import annotations

import threading
from types import SimpleNamespace

import pytest

from mu.gui import csrf
from mu.sandbox import grants, window_share

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32


@pytest.fixture
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from mu.gui.app import create_app

    monkeypatch.setenv("MUCLI_HOME", str(tmp_path / "home"))
    grants.STORE.clear()
    monkeypatch.setattr(grants.STORE, "_listeners", [])
    monkeypatch.setattr(window_share, "BROKER", window_share.ShareBroker())
    app = create_app(args=SimpleNamespace(provider=None, model=None), build_session_fn=lambda *a, **k: None)
    published = []
    monkeypatch.setattr(app.state.bus, "publish_threadsafe", published.append)
    test_client = TestClient(app)
    test_client.published = published
    test_client.headers.update({csrf.HEADER: csrf.issue()})
    yield test_client
    grants.STORE.clear()


def _approved():
    grant = grants.STORE.request("dev", "window", "the game", reason="look")
    grants.STORE.approve(grant.id, actor="operator:test")
    return f"/api/sandbox/windows/{grant.id}"


def test_a_tab_shares_answers_a_capture_and_stops(client):
    base = _approved()
    secret = {"x-mu-share-secret": client.post(f"{base}/start", json={"surface": "window"}).json()["secret"]}
    assert client.post(f"{base}/heartbeat", headers=secret).status_code == 200
    assert client.post(f"{base}/heartbeat", headers={"x-mu-share-secret": "no"}).status_code == 409

    got = []
    asking = threading.Thread(target=lambda: got.append(window_share.BROKER.ask("dev", "snapshot", timeout=10)))
    waiting = threading.Event()
    window_share.BROKER.subscribe(lambda event: event["event"] == "command" and waiting.set())
    asking.start()
    assert waiting.wait(5)
    command = next(e for e in client.published if e.get("event") == "command")
    assert command["kind"] == "window_share"
    url = f"{base}/results/{command['command_id']}"
    assert client.post(url, content=b"x", headers={**secret, "content-type": "text/html"}).status_code == 415
    assert client.post(url, content=PNG, headers={**secret, "content-type": "image/png"}).status_code == 200
    asking.join(5)
    assert got[0].data == PNG

    assert client.post(f"{base}/stop", headers=secret).status_code == 200
    assert window_share.BROKER.live("dev") == []


def test_sharing_needs_csrf_approval_and_a_window(client):
    base = _approved()
    assert client.post(f"{base}/start", json={}, headers={csrf.HEADER: ""}).status_code == 403
    assert client.post(f"{base}/start", json={"surface": "monitor"}).status_code == 422
    pending = grants.STORE.request("dev", "window", "other", reason="look")
    assert client.post(f"/api/sandbox/windows/{pending.id}/start", json={}).status_code == 409


def test_a_clip_streams_in_ranges_for_seeking(client, tmp_path, monkeypatch):
    from mu.artifact.registry import ArtifactRegistry
    from mu.gui.routers import artifacts

    registry = ArtifactRegistry(str(tmp_path / "session"))
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(bytes(range(100)))
    item = registry.add(name="clip.mp4", source_path=str(clip), mime_type="video/mp4", kind="file",
                        display="inline", title="clip")
    monkeypatch.setattr(artifacts, "_registry", lambda *_a, **_k: registry)
    response = client.get(f"/api/sessions/dev/artifacts/{item['artifact_id']}/view", headers={"range": "bytes=10-19"})
    assert response.status_code == 206
    assert response.content == bytes(range(10, 20))
    assert response.headers["content-type"] == "video/mp4"
