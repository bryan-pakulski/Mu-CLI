"""Window sharing: off by default, only what the operator shares, and it ends with the grant."""

from __future__ import annotations

import shutil
import subprocess
from types import SimpleNamespace

import pytest

from mu.artifact.registry import ArtifactRegistry
from mu.sandbox import grants, session_access, window_share
from mu.tools.sandbox.handlers import request_access
from mu.tools.sandbox.window import window_record, window_snapshot

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32


@pytest.fixture()
def place(tmp_path, monkeypatch):
    monkeypatch.setenv("MUCLI_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(session_access, "_store_path", lambda: str(tmp_path / "access.json"))
    grants.STORE.clear()
    broker = window_share.ShareBroker()
    monkeypatch.setattr(window_share, "BROKER", broker)
    session = SimpleNamespace(artifact_registry=ArtifactRegistry(str(tmp_path / "session")),
                              variables={"session_type": "workspace"})
    context = SimpleNamespace(folder_context=SimpleNamespace(grant_scope="s1", folders=[]), session=session,
                              variables=session.variables, ui=None)
    yield SimpleNamespace(context=context, broker=broker, registry=session.artifact_registry)
    grants.STORE.clear()


def _allow():
    session_access.set_for("s1", session_access.SessionAccess(window=True), actor="operator:test")


def _share(place, answer):
    """An approved, shared window whose tab replies to each command with ``answer(event)``."""
    _allow()
    grant = grants.STORE.request("s1", "window", "the game", reason="look")
    grants.STORE.approve(grant.id, actor="operator:test")
    secret = place.broker.start(grant.id, surface="window")

    def tab(event):
        if event["event"] == "command":
            place.broker.resolve(grant.id, secret, event["command_id"], **answer(event))

    place.broker.subscribe(tab)
    return grant, secret


def _ask(place, **args):
    return request_access({"kind": "window", "reason": "look", "wait_seconds": 0, **args}, place.context)


def test_requests_are_refused_until_the_operator_allows_them(place):
    assert _ask(place, target="the game")["error_code"] == "grant_refused"
    _allow()
    assert _ask(place)["error_code"] == "grant_refused"  # must say which window
    asked = _ask(place, target="the game\n window")
    assert asked["data"]["status"] == grants.PENDING
    assert asked["data"]["target"] == "the game window"


def test_approval_alone_shares_nothing(place):
    _allow()
    grant = grants.STORE.request("s1", "window", "the game", reason="look")
    with pytest.raises(window_share.ShareError):
        place.broker.start(grant.id)
    grants.STORE.approve(grant.id, actor="operator:test")
    assert window_snapshot({}, place.context)["error_code"] == "not_sharing"


def test_a_whole_screen_is_refused(place):
    _allow()
    grant = grants.STORE.request("s1", "window", "the game", reason="look")
    grants.STORE.approve(grant.id, actor="operator:test")
    with pytest.raises(window_share.ShareError) as error:
        place.broker.start(grant.id, surface="monitor")
    assert error.value.code == "whole_screen"


def test_snapshot_is_saved_for_the_chat_and_stops_with_the_grant(place):
    grant, _ = _share(place, lambda _e: {"data": PNG, "mime_type": "image/png", "meta": {"blank": True}})
    result = window_snapshot({"name": "level 1"}, place.context)
    assert result["ok"], result
    assert "blank" in result["message"]
    saved = place.registry.get(result["data"]["artifact_id"])
    assert (saved["mime_type"], saved["display"]) == ("image/png", "inline")

    grants.STORE.revoke(grant.id, actor="operator:test")
    assert window_snapshot({}, place.context)["error_code"] == "no_grant"


def test_turning_the_switch_off_blocks_a_live_share(place):
    _share(place, lambda _e: {"data": PNG, "mime_type": "image/png"})
    session_access.set_for("s1", session_access.SessionAccess(window=False), actor="operator:test")
    assert not window_snapshot({}, place.context)["ok"]


def test_another_session_or_tab_cannot_use_the_share(place):
    grant, _ = _share(place, lambda _e: {"data": PNG, "mime_type": "image/png"})
    with pytest.raises(window_share.ShareError):
        place.broker.ask("s2", "snapshot", grant_id=grant.id, timeout=0.1)
    with pytest.raises(window_share.ShareError):
        place.broker.heartbeat(grant.id, "wrong")


def test_a_silent_tab_is_reported(place):
    _allow()
    grant = grants.STORE.request("s1", "window", "the game", reason="look")
    grants.STORE.approve(grant.id, actor="operator:test")
    place.broker.start(grant.id)
    with pytest.raises(window_share.ShareError) as error:
        place.broker.ask("s1", "snapshot", timeout=0.05)
    assert error.value.code == "no_answer"


@pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="needs ffmpeg")
def test_recording_keeps_only_the_end_as_a_playable_clip(place, tmp_path):
    raw = tmp_path / "raw.webm"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=321x241:r=10:d=6",
                    "-c:v", "libvpx", str(raw)], check=True)

    def answer(event):
        if event["action"] == "record_start":
            return {}
        return {"data": raw.read_bytes(), "mime_type": "video/webm;codecs=vp8"}

    _share(place, answer)
    assert window_record({"action": "start"}, place.context)["ok"]
    result = window_record({"action": "stop", "keep_last_seconds": 2}, place.context)
    assert result["ok"], result
    clip = tmp_path / "clip.mp4"
    descriptor = place.registry.get(result["data"]["artifact_id"])
    assert descriptor["mime_type"] == "video/mp4"
    clip.write_bytes(next((tmp_path / "session" / "artifacts").rglob("*.mp4")).read_bytes())
    seconds = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of",
                                    "csv=p=0", str(clip)], check=True, capture_output=True, text=True).stdout)
    assert 1.5 <= seconds <= 3
