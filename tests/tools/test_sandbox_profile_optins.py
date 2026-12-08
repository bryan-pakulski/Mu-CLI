"""Standing per-workspace opt-ins: operator-set env names and read-only paths."""

import os

import pytest

from mu.sandbox import optins
from mu.sandbox.optins import OptInError, WorkspaceOptIns
from mu.tools import list_tools
from mu.tools._bounds import check_bounds
from mu.tools.shell.handlers import bash_command


class _FolderContext:
    def __init__(self, folders, sandbox_home):
        self.folders = folders
        self.sandbox_home = sandbox_home
        self.scratch_root = None

    def is_ignored(self, _path):
        return False


@pytest.fixture()
def ws(tmp_path, monkeypatch):
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(tmp_path / "mu-home"))
    work = tmp_path / "project"
    work.mkdir()
    orch = tmp_path / "orch-config"
    orch.mkdir()
    (orch / "commands.yaml").write_text("deploy: run")
    return _FolderContext([str(work)], str(tmp_path / "sandbox-home")), work, orch


def test_opted_in_env_and_read_only_paths_reach_the_sandbox(ws, monkeypatch):
    fc, work, orch = ws
    monkeypatch.setenv("ORCH_ENDPOINT", "https://orch.example")
    monkeypatch.setenv("NOT_OPTED_IN", "hidden")
    optins.set_for(str(work), WorkspaceOptIns(env=["ORCH_ENDPOINT"], ro_paths=[str(orch)]))

    out = bash_command(
        f"echo env=$ORCH_ENDPOINT other=${{NOT_OPTED_IN:-absent}}; cat {orch}/commands.yaml; "
        f"echo x > {orch}/new 2>&1 || echo ro-refused",
        fc,
        timeout_seconds=60,
    )
    assert "env=https://orch.example" in out
    assert "other=absent" in out
    assert "deploy: run" in out
    assert "ro-refused" in out and not (orch / "new").exists()


def test_other_workspaces_do_not_inherit_opt_ins(ws, tmp_path, monkeypatch):
    fc, work, orch = ws
    monkeypatch.setenv("ORCH_ENDPOINT", "https://orch.example")
    optins.set_for(str(work), WorkspaceOptIns(env=["ORCH_ENDPOINT"], ro_paths=[str(orch)]))
    other = tmp_path / "other"
    other.mkdir()
    out = bash_command(
        f"echo env=${{ORCH_ENDPOINT:-absent}}; cat {orch}/commands.yaml 2>&1",
        _FolderContext([str(other)], str(tmp_path / "home2")),
        timeout_seconds=60,
    )
    assert "env=absent" in out and "deploy: run" not in out


@pytest.mark.parametrize(
    "bad",
    [
        WorkspaceOptIns(env=["OPENAI_API_KEY"]),
        WorkspaceOptIns(env=["not a name"]),
        WorkspaceOptIns(ro_paths=["/"]),
        WorkspaceOptIns(ro_paths=["~"]),
        WorkspaceOptIns(ro_paths=["~/.ssh"]),
    ],
)
def test_provider_keys_and_secret_paths_are_refused(ws, bad):
    _, work, _ = ws
    with pytest.raises(OptInError):
        optins.set_for(str(work), bad)
    assert optins.load_all() == {}


def test_mu_state_directory_is_refused(ws):
    _, work, _ = ws
    with pytest.raises(OptInError):
        optins.set_for(str(work), WorkspaceOptIns(ro_paths=[optins.control_dir()]))


def test_no_tool_can_reach_or_change_the_opt_ins(ws):
    fc, work, orch = ws
    optins.set_for(str(work), WorkspaceOptIns(ro_paths=[str(orch)]))
    store = os.path.join(optins.control_dir(), "workspace_optins.json")
    assert os.path.exists(store)
    # No tool edits opt-ins, file tools cannot reach the store, and neither can the shell.
    assert not [t.name for t in list_tools() if "optin" in t.name or "sandbox_profile" in t.name]
    assert not check_bounds(store, fc, session_type="workspace")
    out = bash_command(f"cat {store} 2>&1 || echo unreachable", fc, timeout_seconds=60)
    assert str(orch) not in out.replace(f"cat {store}", "")
