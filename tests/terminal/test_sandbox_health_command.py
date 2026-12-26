"""/sandbox health shows the same snapshot as the web and app, and re-runs it."""

import os

from mu.commands import dispatch
from mu.sandbox import health, runner


def _isolate(tmp_path, monkeypatch):
    monkeypatch.setattr(health, "_sessions_dir", lambda: str(tmp_path / "sessions"))


def test_sandbox_health_lists_every_check_and_capability(tmp_path, monkeypatch):
    _isolate(tmp_path, monkeypatch)
    result = dispatch(None, "/sandbox health", allow_prompt=False)
    assert result.ok
    snap = health.snapshot()
    assert result.data == snap.to_dict()
    assert {c["id"] for c in result.data["checks"]} == {c.id for c in snap.checks}


def test_sandbox_health_run_reprobes_and_reports_what_is_off(tmp_path, monkeypatch):
    _isolate(tmp_path, monkeypatch)
    monkeypatch.setattr(runner, "_bwrap", lambda: None)
    result = dispatch(None, "/sandbox health run", allow_prompt=False)
    assert result.ok
    assert not result.data["capabilities"]["bash"]["available"]
    assert "shell" in result.message and "bwrap" in result.message
    monkeypatch.undo()
    _isolate(tmp_path, monkeypatch)
    health.refresh()


def test_sandbox_optins_lists_each_workspace_read_only(tmp_path, monkeypatch):
    from mu.sandbox import optins

    monkeypatch.setattr(optins, "_store_path", lambda: str(tmp_path / "optins.json"))
    empty = dispatch(None, "/sandbox optins", allow_prompt=False)
    assert empty.ok and empty.data == {"workspaces": {}}

    ws = tmp_path / "ws"
    ws.mkdir()
    shared = tmp_path / "orch-config"
    shared.mkdir()
    optins.set_for(str(ws), optins.WorkspaceOptIns(env=["MU_ORCH_URL"], ro_paths=[str(shared)]))
    result = dispatch(None, "/sandbox optins", allow_prompt=False)
    assert result.ok
    entry = result.data["workspaces"][os.path.realpath(ws)]
    assert entry == {"env": ["MU_ORCH_URL"], "ro_paths": [os.path.realpath(shared)], "pci_devices": []}
    # Listing only: the terminal has no way to change opt-ins.
    refused = dispatch(None, f"/sandbox optins set {ws}", allow_prompt=False)
    assert not refused.ok and "usage" in refused.message


def test_unknown_subcommand_shows_usage():
    result = dispatch(None, "/sandbox nope", allow_prompt=False)
    assert not result.ok and "usage" in result.message


def test_startup_notice_names_what_a_session_loses(tmp_path, monkeypatch):
    from mu.commands.sandbox import startup_notice

    _isolate(tmp_path, monkeypatch)
    health.refresh()
    assert startup_notice("container") is None
    monkeypatch.setattr(runner, "_bwrap", lambda: None)
    health.refresh()
    for kind in ("chat", "workspace"):
        notice = startup_notice(kind)
        assert notice and "shell" in notice and "/sandbox health" in notice
    assert startup_notice("container") is None
    monkeypatch.undo()
    _isolate(tmp_path, monkeypatch)
    health.refresh()
