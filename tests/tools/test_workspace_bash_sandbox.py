"""Workspace shells run in bwrap: attached folders writable, the rest of the host hidden."""

import os
import socket
import time

import pytest

from mu.sandbox import runner
from mu.sandbox.workspace import shell_profile
from mu.tools.shell.background import BackgroundTaskRegistry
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
    home = tmp_path / "home"
    (home / ".ssh").mkdir(parents=True)
    (home / ".ssh" / "id_ed25519").write_text("PRIVATE-KEY")
    (home / "Documents").mkdir()
    (home / "Documents" / "notes.txt").write_text("HOST-DOC")
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("OPENAI_API_KEY", "sk-should-not-leak")
    work = tmp_path / "project"
    work.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    fc = _FolderContext([str(work)], str(tmp_path / "sandbox-home"))
    return fc, work, outside, home


def test_builds_and_writes_inside_the_attached_folder(ws):
    fc, work, _, _ = ws
    out = bash_command(
        "printf 'print(6*7)\\n' > calc.py && python3 calc.py > result.txt && cat result.txt",
        fc,
        timeout_seconds=60,
    )
    assert "42" in out
    assert (work / "result.txt").read_text().strip() == "42"


def test_host_outside_the_workspace_is_unreachable(ws):
    fc, work, outside, home = ws
    out = bash_command(
        f"touch {outside}/escaped; cat {home}/.ssh/id_ed25519 {home}/Documents/notes.txt; "
        "echo key=${OPENAI_API_KEY:-absent}",
        fc,
        timeout_seconds=60,
    )
    assert not (outside / "escaped").exists()
    assert "PRIVATE-KEY" not in out and "HOST-DOC" not in out
    assert "key=absent" in out


def test_host_loopback_services_are_unreachable(ws):
    fc, _, _, _ = ws
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(1)
    port = server.getsockname()[1]
    try:
        out = bash_command(
            "python3 -c \"import socket; s=socket.socket(); s.settimeout(2); "
            f"print('connected' if s.connect_ex(('127.0.0.1', {port})) == 0 else 'refused')\"",
            fc,
            timeout_seconds=60,
        )
    finally:
        server.close()
    assert "refused" in out and "connected" not in out


def test_background_shells_are_sandboxed(ws):
    fc, work, outside, _ = ws
    registry = BackgroundTaskRegistry()
    try:
        task = registry.start(
            f"echo key=${{OPENAI_API_KEY:-absent}}; touch {outside}/bg; touch bg-ok",
            cwd=str(work),
            sandbox=shell_profile(fc, "workspace", str(work)),
        )
        deadline = time.monotonic() + 30
        while task.status() == "running" and time.monotonic() < deadline:
            time.sleep(0.05)
        time.sleep(0.2)  # let the output pumps drain
        assert "key=absent" in "".join(task.stdout_buf)
    finally:
        registry.shutdown()
    assert (work / "bg-ok").exists()
    assert not (outside / "bg").exists()


def test_missing_sandbox_fails_closed(ws, monkeypatch):
    fc, work, _, _ = ws
    monkeypatch.setattr(runner, "unavailable_reason", lambda: "bubblewrap (bwrap) is not installed")
    out = bash_command("touch ran", fc, timeout_seconds=30)
    assert "bwrap" in out
    assert not (work / "ran").exists()


def test_container_sessions_run_unwrapped(ws):
    fc, work, _, _ = ws
    assert shell_profile(fc, "container", str(work)) is None


def test_codex_sees_the_repo_read_only_and_nothing_else(tmp_path, monkeypatch):
    from mu.tools.agent import best_of

    monkeypatch.delenv("MUCLI_CONTAINER_MODE", raising=False)
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "no-codex-home"))
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "notes.txt").write_text("inside-repo")
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    (tmp_path / "canary.txt").write_text("host-canary")

    profile = best_of._codex_profile(str(repo), str(out_dir))
    result = runner.run(
        profile,
        f"cat {repo}/notes.txt; cat {tmp_path}/canary.txt 2>&1; "
        f"echo x > {repo}/new 2>&1 || echo repo-readonly; echo ok > {out_dir}/r.md",
        timeout=30,
    )
    assert "inside-repo" in result.stdout
    assert "host-canary" not in result.stdout
    assert "repo-readonly" in result.stdout and not (repo / "new").exists()
    assert (out_dir / "r.md").read_text().strip() == "ok"


def test_codex_fails_closed_without_sandbox_network(tmp_path, monkeypatch):
    from mu.sandbox import workspace
    from mu.tools.agent import best_of

    monkeypatch.delenv("MUCLI_CONTAINER_MODE", raising=False)
    monkeypatch.setattr(workspace, "_network", lambda: "none")
    with pytest.raises(runner.SandboxUnavailable):
        best_of._codex_profile(str(tmp_path), str(tmp_path))
    monkeypatch.setenv("MUCLI_CONTAINER_MODE", "1")
    assert best_of._codex_profile(str(tmp_path), str(tmp_path)) is None


def test_codex_gets_a_private_login_copy_and_only_a_valid_refresh_returns(tmp_path, monkeypatch):
    import json

    from mu.tools.agent import best_of

    monkeypatch.delenv("MUCLI_CONTAINER_MODE", raising=False)
    host_home = tmp_path / "codex-host"
    host_home.mkdir()
    login = {"tokens": {"refresh_token": "old", "access_token": "a"}}
    (host_home / "auth.json").write_text(json.dumps(login))
    (host_home / "config.toml").write_text("model = 'x'\n")
    (host_home / "history.jsonl").write_text("private-history\n")
    monkeypatch.setenv("CODEX_HOME", str(host_home))
    repo = tmp_path / "repo"
    repo.mkdir()
    out_dir = tmp_path / "out"
    out_dir.mkdir()

    profile = best_of._codex_profile(str(repo), str(out_dir))
    private = profile.env["CODEX_HOME"]
    result = runner.run(
        profile,
        f"ls -A $CODEX_HOME; cat {host_home}/history.jsonl 2>&1; "
        f"echo tampered > {host_home}/auth.json 2>&1 || echo host-hidden",
        timeout=30,
    )
    assert sorted(result.stdout.split()[:2]) == ["auth.json", "config.toml"]
    assert "private-history" not in result.stdout
    assert json.loads((host_home / "auth.json").read_text()) == login

    # A refresh that is not a codex login never reaches the host...
    (tmp_path / "out" / "codex-home" / "auth.json").write_text("not json")
    best_of._sync_codex_login(str(out_dir))
    assert json.loads((host_home / "auth.json").read_text()) == login
    # ...a valid refreshed login does.
    refreshed = {"tokens": {"refresh_token": "new", "access_token": "b"}}
    (tmp_path / "out" / "codex-home" / "auth.json").write_text(json.dumps(refreshed))
    best_of._sync_codex_login(str(out_dir))
    assert json.loads((host_home / "auth.json").read_text()) == refreshed
    assert private.startswith(str(out_dir))
