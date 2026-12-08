"""The sandbox health snapshot reports each component and gates capabilities on it."""

import functools

import pytest

from mu.sandbox import health, runner
from mu.tools.capabilities import allowed_tools

pytestmark = pytest.mark.skipif(runner.unavailable_reason() is not None,
                                reason="host has no working bwrap sandbox")


@pytest.fixture(autouse=True)
def fresh_snapshot(tmp_path, monkeypatch):
    monkeypatch.setattr(health, "_sessions_dir", lambda: str(tmp_path / "sessions"))
    yield
    health._snapshot = None
    runner.unavailable_reason.cache_clear()


def _by_id(snap):
    return {c.id: c for c in snap.checks}


def test_healthy_host_reports_ok_and_enables_capabilities():
    snap = health.refresh()
    checks = _by_id(snap)
    for cid in ("bwrap", "userns", "seccomp", "openat2", "smoke", "pasta", "scratch"):
        assert checks[cid].status == health.OK, checks[cid]
    for cap in ("file_tools", "bash", "network"):
        assert snap.capabilities[cap].available
    assert {"read_file", "write_file", "bash", "bash_background"} <= allowed_tools("chat")


def test_missing_bwrap_fails_and_turns_off_the_shell(monkeypatch):
    monkeypatch.setattr(runner, "_bwrap", lambda: None)
    snap = health.refresh()
    checks = _by_id(snap)
    assert checks["bwrap"].status == health.FAIL and "bubblewrap" in checks["bwrap"].fix
    # Checks that need Bubblewrap wait on it instead of adding their own errors.
    assert checks["userns"].status == health.BLOCKED and checks["smoke"].status == health.BLOCKED
    problems = snap.problems()
    assert [p["check"] for p in problems if "bash" in p["affects"]] == ["bwrap"]
    assert "egress" not in [p["check"] for p in problems]  # waits on its cause, no extra row
    assert not snap.capabilities["bash"].available
    assert "Bubblewrap" in snap.capabilities["bash"].reason
    assert not snap.capabilities["network"].available
    assert snap.capabilities["file_tools"].available
    tools = allowed_tools("chat")
    assert "read_file" in tools and "bash" not in tools and "bash_background" not in tools


def test_missing_passt_only_turns_off_the_network(monkeypatch):
    real_which = health._which
    monkeypatch.setattr(health, "_which", lambda name: None if name == "pasta" else real_which(name))
    snap = health.refresh()
    pasta = _by_id(snap)["pasta"]
    assert pasta.status == health.WARN and "passt" in pasta.fix
    assert snap.capabilities["bash"].available
    assert not snap.capabilities["network"].available
    assert "pasta" in snap.capabilities["network"].reason


def test_disabled_user_namespaces_fail_closed(monkeypatch):
    broken = functools.lru_cache(maxsize=1)(
        lambda: "unprivileged user namespaces unavailable: setting up uid map: Permission denied")
    monkeypatch.setattr(runner, "unavailable_reason", broken)
    snap = health.refresh()
    checks = _by_id(snap)
    assert checks["userns"].status == health.FAIL and "sysctl" in checks["userns"].fix
    assert checks["smoke"].status == health.BLOCKED
    assert not snap.capabilities["bash"].available
    assert "bash" not in allowed_tools("chat")


def test_refresh_notifies_listeners_and_snapshot_is_cached(monkeypatch):
    seen = []
    health.subscribe(seen.append)
    try:
        first = health.refresh()
        assert seen == [first]
        assert health.snapshot() is first
    finally:
        health._listeners.remove(seen.append)


def test_network_lockdown_holds_on_a_healthy_host():
    snap = health.refresh()
    egress = _by_id(snap)["egress"]
    # Offline hosts only warn; a lockdown that leaks or fails would be FAIL.
    assert egress.status in (health.OK, health.WARN), egress
    assert "blocked" in egress.detail
    assert snap.capabilities["network"].available


def test_failed_lockdown_turns_the_network_off(tmp_path, monkeypatch):
    broken = tmp_path / "netns_setup.py"
    broken.write_text("import sys\nsys.exit(1)\n")
    monkeypatch.setattr(runner, "_NETNS_SETUP", str(broken))
    snap = health.refresh()
    egress = _by_id(snap)["egress"]
    assert egress.status == health.FAIL and "private networks" in egress.detail
    assert not snap.capabilities["network"].available
    assert snap.capabilities["bash"].available  # the shell itself still works, offline


def test_toolchain_check_names_shared_and_hidden_path_entries(tmp_path):
    home = tmp_path / "home"
    for d in (".pyenv/shims", "bin", ".mytool/bin"):
        (home / d).mkdir(parents=True)
    path = f"{home}/.pyenv/shims:{home}/bin:/usr/bin"
    check = health._check_toolchains(path, str(home))
    assert check.status == health.WARN
    assert "~/.pyenv" in check.detail and "~/bin" in check.detail and "opt-ins" in check.fix
    ok = health._check_toolchains(f"{home}/.mytool/bin:/usr/bin", str(home))
    assert ok.status == health.OK and "~/.mytool" in ok.detail


def test_toolchain_warning_never_turns_capabilities_off():
    snap = health.refresh()
    assert "toolchains" in {c.id for c in snap.checks}
    assert snap.capabilities["bash"].available


def test_rerunning_checks_restores_chat_tools_without_a_restart(monkeypatch):
    real_bwrap = runner._bwrap
    monkeypatch.setattr(runner, "_bwrap", lambda: None)
    health.refresh()
    assert "bash" not in allowed_tools("chat")
    # bubblewrap gets installed: a re-run (Settings, /sandbox health run) is enough.
    monkeypatch.setattr(runner, "_bwrap", real_bwrap)
    health.refresh()
    assert {"bash", "bash_background"} <= allowed_tools("chat")
