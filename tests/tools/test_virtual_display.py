"""Virtual display: input is bounded, approval is needed to start, and it never runs unsandboxed."""

from __future__ import annotations

import shutil
from types import SimpleNamespace

import pytest

from mu.agent import plan_mode, secret_guard
from mu.artifact.registry import ArtifactRegistry
import mu.tools  # noqa: F401 - loads the tool packages
from mu.tools.sandbox import display as tools
from mu.workspace.folder_context import FolderContext


def _context(tmp_path, session_type):
    folders = FolderContext()
    folders.folders = [str(tmp_path)]
    folders.grant_scope = f"display-{tmp_path.name}"
    session = SimpleNamespace(artifact_registry=ArtifactRegistry(str(tmp_path / "session")),
                              variables={"session_type": session_type})
    return SimpleNamespace(folder_context=folders, session=session, variables=session.variables, ui=None)


@pytest.mark.parametrize("actions", [
    [], [{"do": "explode"}], [{"do": "click", "x": 5}], [{"do": "click", "x": 640, "y": 5}],
    [{"do": "press", "keys": []}], [{"do": "type", "text": ""}], [{"do": "wait"}],
    [{"do": "wait", "ms": 10_000}] * 7,
])
def test_bad_or_overlong_input_is_refused(actions):
    with pytest.raises(ValueError):
        tools.clean_actions(actions, 640, 480)


def test_an_unconfined_session_gets_no_display(tmp_path, monkeypatch):
    monkeypatch.setattr(tools, "shell_profile", lambda *_a, **_k: None)
    result = tools.display_start({"command": "true"}, _context(tmp_path, "workspace"))
    assert result["error_code"] == "not_isolated"


def test_starting_an_app_is_gated_like_a_shell_command():
    assert "display_start" in secret_guard.GUARDED_TOOLS
    assert mu.tools.get("display_start").definition.requires_approval is True


@pytest.mark.skipif(not (shutil.which("Xvfb") and shutil.which("ffmpeg")), reason="needs Xvfb and ffmpeg")
def test_an_app_can_be_controlled_and_recorded(tmp_path):
    pytest.importorskip("tkinter")
    heard = tmp_path / "heard.txt"
    app = tmp_path / "app.py"
    app.write_text(
        "import tkinter as tk\n"
        "r = tk.Tk(); r.geometry('640x480+0+0')\n"
        f"log = lambda m: open({str(heard)!r}, 'a').write(m + '\\n')\n"
        "r.bind('<Button-1>', lambda e: (r.focus_force(), log(f'click {e.x},{e.y}')))\n"
        "r.bind('<Key>', lambda e: log(f'typed {e.char}'))\n"
        "r.mainloop()\n")
    context = _context(tmp_path, "container")  # the container is the sandbox: no nested one
    try:
        started = tools.display_start({"command": f"python3 {app}", "width": 640, "height": 480}, context)
        assert started["ok"], started
        assert tools.display_record({"action": "start"}, context)["ok"]
        result = tools.display_input({"snapshot": True, "actions": [
            {"do": "wait", "ms": 1500}, {"do": "click", "x": 300, "y": 100}, {"do": "wait", "ms": 300},
            {"do": "type", "text": "H!"}, {"do": "wait", "ms": 300}]}, context)
        assert result["ok"], result
        clip = tools.display_record({"action": "stop"}, context)
        assert clip["artifacts"][0]["mime_type"] == "video/mp4"
    finally:
        tools.display_stop({}, context)
    lines = heard.read_text().splitlines()
    assert "click 300,100" in lines and "typed H" in lines and "typed !" in lines
    assert not tools.display_snapshot({}, context)["ok"]


def test_health_names_the_missing_package_and_turns_only_the_screen_off(tmp_path, monkeypatch):
    from mu.sandbox import health

    real = health._which
    monkeypatch.setattr(health, "_which", lambda name: None if name == "Xvfb" else real(name) or f"/usr/bin/{name}")
    load = health.ctypes.CDLL
    monkeypatch.setattr(health.ctypes, "CDLL", lambda name, *args, **options: (
        None if str(name).startswith("libX") else load(name, *args, **options)))
    snap = health.collect(str(tmp_path))
    check = next(c for c in snap.checks if c.id == "display")
    assert check.status == health.WARN and "Xvfb" in check.detail
    assert not snap.capabilities["display"].available
    if snap.capabilities["bash"].available:
        problem = next(p for p in snap.problems() if p["check"] == "display")
        assert problem["command"] == "sudo apt install xvfb" and problem["affects"] == ["display"]


@pytest.mark.parametrize("fails", [False, True])
def test_health_starts_a_real_screen_before_calling_it_working(monkeypatch, fails):
    from mu.sandbox import display, health

    closed = []

    class Screen:
        def __init__(self, *_args, profile, **_options):
            assert profile is not None

        def capture(self, *_args):
            if fails:
                raise display.DisplayError("no screen")
            return b"", {}

        def close(self):
            closed.append(True)

    monkeypatch.setattr(health, "_display_missing", dict)
    monkeypatch.setattr(display, "Display", Screen)
    check = health._check_display(True)
    assert check.status == (health.WARN if fails else health.OK) and closed == [True]
    assert health._check_display(False).status == health.BLOCKED
