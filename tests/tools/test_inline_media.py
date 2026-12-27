"""Images and video the agent publishes show in the chat; other files stay downloads."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from mu.artifact.history import extract_visualization
from mu.artifact.registry import ArtifactRegistry
from mu.tools.artifact.handlers import upload_artifact_tool


@pytest.fixture
def publish(tmp_path):
    folder = tmp_path / "work"
    folder.mkdir()
    events = []
    session = SimpleNamespace(artifact_registry=ArtifactRegistry(str(tmp_path / "session")),
                              variables={"session_type": "workspace"})
    context = SimpleNamespace(session=session, variables=session.variables,
                              folder_context=SimpleNamespace(folders=[str(folder)]),
                              ui=SimpleNamespace(publish=events.append))

    def run(filename, **args):
        (folder / filename).write_bytes(b"data")
        raw = upload_artifact_tool({"name": filename, "file_path": str(folder / filename), **args}, context)
        return raw, json.loads(raw), events

    return run


@pytest.mark.parametrize("filename,mime", [
    ("shot.png", "image/png"), ("photo.jpg", "image/jpeg"), ("clip.mp4", "video/mp4"), ("clip.webm", "video/webm")])
def test_media_shows_in_the_chat_live_and_after_a_reload(publish, filename, mime):
    raw, result, events = publish(filename)
    assert result["ok"], result
    assert (result["artifact"]["mime_type"], result["artifact"]["display"]) == (mime, "inline")
    assert events[0]["artifact"]["display"] == "inline"
    assert extract_visualization(raw)["artifact_id"] == result["artifact"]["artifact_id"]


@pytest.mark.parametrize("filename", ["notes.txt", "logo.svg", "page.html", "data.unknownext"])
def test_other_files_stay_downloads(publish, filename):
    raw, result, _events = publish(filename)
    assert result["ok"], result
    assert result["artifact"]["display"] == "download"
    assert extract_visualization(raw) is None


def test_a_chat_that_can_request_a_window_can_also_look_at_it(monkeypatch):
    from mu.sandbox import scratch
    from mu.tools.capabilities import allowed_tools

    monkeypatch.setattr(scratch, "shell_available", lambda: False)
    monkeypatch.setattr(scratch, "file_tools_available", lambda: True)
    assert {"request_access", "window_snapshot", "window_record"} <= allowed_tools("chat")
    monkeypatch.setattr(scratch, "file_tools_available", lambda: False)
    assert not {"request_access", "window_snapshot", "window_record"} & allowed_tools("chat")


@pytest.mark.parametrize("compacted", [False, True])
def test_media_stays_in_the_chat_after_the_turn_is_folded(tmp_path, compacted):
    """Folding replaces the tool result, so replay must place the clip from its saved anchor."""
    from mu.gui.routers.sessions import _visualization_registry_anchors

    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"data")
    args = {"name": "clip.mp4", "file_path": str(clip)}
    history = [
        {"role": "user", "timeline_id": "turn-0", "parts": [{"type": "text", "text": "Show me"}]},
        {"role": "assistant", "parts": [{"type": "tool_call", "tool_name": "upload_artifact", "tool_args": args}]},
    ]
    registry = ArtifactRegistry(str(tmp_path / "session"))
    session = SimpleNamespace(artifact_registry=registry, variables={"session_type": "workspace"},
                              session_manager=SimpleNamespace(history=history, _active_turn_start_index=0))
    context = SimpleNamespace(session=session, variables=session.variables, ui=None,
                              folder_context=SimpleNamespace(folders=[str(tmp_path)]))
    assert json.loads(upload_artifact_tool(args, context))["ok"]

    replayed = history[:1] if compacted else history
    saved = [extract_visualization({"artifact": item}) for item in registry.list()]
    exact, fallback = _visualization_registry_anchors(replayed, saved)
    placed = fallback[0] if compacted else exact[(1, 0)]
    assert [item["name"] for item in placed] == ["clip.mp4"]
