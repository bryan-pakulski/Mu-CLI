"""Per-session access settings and the plain-language health summary.

These tests need no sandbox: they cover what a session is allowed, who may change it,
and how health problems are reported.
"""

import os

import pytest

from mu.commands import dispatch
from mu.sandbox import grants, health, session_access, workspace
from mu.sandbox.profile import SandboxProfile

OPERATOR = "operator:test"


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    from mu.sandbox import optins

    monkeypatch.setattr(optins, "control_dir", lambda: str(tmp_path / "control"))
    yield


def _snapshot(**status):
    """A snapshot where every check is OK unless overridden by id."""
    ids = ["bwrap", "userns", "seccomp", "openat2", "smoke", "display", "pasta", "egress",
           "toolchains", "ssh_agent", "docker", "scratch"]
    checks = []
    for cid in ids:
        state, detail, fix = status.get(cid, (health.OK, "fine", ""))
        checks.append(health.Check(cid, cid.title(), state, detail, fix))
    by_id = {c.id: c for c in checks}
    return health.Snapshot(checked_at=0.0, checks=checks, capabilities=health._capabilities(by_id))


def test_one_root_cause_is_listed_once_with_everything_it_turns_off():
    snap = _snapshot(
        bwrap=(health.FAIL, "bubblewrap is not installed", "Install it: `pacman -S bubblewrap`."),
        userns=(health.BLOCKED, "waiting on Bubblewrap", ""),
        smoke=(health.BLOCKED, "waiting on the checks above", ""),
    )
    problems = snap.problems()
    assert [p["check"] for p in problems] == ["bwrap"]
    assert set(problems[0]["affects"]) == {"bash", "network", "ssh", "docker", "display"}
    assert problems[0]["command"] == "pacman -S bubblewrap"
    assert snap.headline().startswith("Shell, network, ssh, docker and virtual screen are off")


def test_warnings_that_turn_nothing_off_come_after_failures():
    snap = _snapshot(
        pasta=(health.FAIL, "pasta not found", "Install passt."),
        toolchains=(health.WARN, "not visible: ~/bin", "Add opt-ins."),
    )
    problems = snap.problems()
    assert [p["check"] for p in problems] == ["pasta", "toolchains"]
    assert problems[0]["affects"] == ["network"] and problems[1]["affects"] == []
    assert snap.headline() == "Network is off. Fix below, then check again."


def test_healthy_host_says_so_in_one_line():
    snap = _snapshot()
    assert snap.problems() == [] and snap.headline() == "Everything works."


def test_only_the_operator_can_change_a_session():
    with pytest.raises(grants.GrantError):
        session_access.set_for("dev", session_access.SessionAccess(unconfined=True), actor="ai:agent")
    with pytest.raises(grants.GrantError):
        session_access.set_for("dev", session_access.SessionAccess(unconfined=True), actor="")
    assert not session_access.get("dev").unconfined
    session_access.set_for("dev", session_access.SessionAccess(unconfined=True), actor=OPERATOR)
    assert session_access.get("dev").unconfined
    assert not session_access.get("other").unconfined  # one session only


def test_session_settings_are_validated_like_opt_ins(tmp_path):
    for bad in (session_access.SessionAccess(env=["OPENAI_API_KEY"]),
                session_access.SessionAccess(ro_paths=[os.path.expanduser("~")]),
                session_access.SessionAccess(grant_minutes=0),
                session_access.SessionAccess(grant_minutes=9 * 60)):
        with pytest.raises(session_access.SessionAccessError):
            session_access.set_for("dev", bad, actor=OPERATOR)
    # Back to defaults removes the entry.
    session_access.set_for("dev", session_access.SessionAccess(grant_minutes=30), actor=OPERATOR)
    session_access.set_for("dev", session_access.SessionAccess(), actor=OPERATOR)
    assert session_access._load_raw() == {}


def test_session_settings_shape_the_shell_profile(tmp_path, monkeypatch):
    shared = tmp_path / "shared"
    shared.mkdir()
    monkeypatch.setenv("MU_SESSION_ONLY", "yes")
    access = session_access.SessionAccess(network=False, env=["MU_SESSION_ONLY"], ro_paths=[str(shared)])
    profile = SandboxProfile(cwd=str(tmp_path), home_dir=str(tmp_path / "h"), rw_binds=[str(tmp_path)],
                             network="egress", env={"PATH": "/usr/bin"})
    out = workspace.apply_session_access(profile, session_access.validate(access))
    assert out.network == "none"
    assert os.path.realpath(shared) in out.ro_binds
    assert out.env["MU_SESSION_ONLY"] == "yes" and out.env["PATH"] == "/usr/bin"


def test_limits_switch_lifts_cpu_and_file_size_but_keeps_open_files(tmp_path):
    profile = SandboxProfile(cwd=str(tmp_path), home_dir=str(tmp_path / "h"), rw_binds=[str(tmp_path)])
    kept = workspace.apply_session_access(profile, session_access.SessionAccess())
    assert kept.limits.cpu_seconds and kept.limits.file_size_mb
    lifted = workspace.apply_session_access(
        SandboxProfile(cwd=str(tmp_path), home_dir=str(tmp_path / "h"), rw_binds=[str(tmp_path)]),
        session_access.SessionAccess(limits=False))
    assert lifted.limits.cpu_seconds is None and lifted.limits.file_size_mb is None
    assert lifted.limits.open_files == kept.limits.open_files


def test_unconfined_switch_applies_to_its_workspace_session_only(tmp_path):
    class FC:
        folders = [str(tmp_path)]
        sandbox_home = str(tmp_path / "home")
        scratch_root = None
        grant_scope = "dev"

    session_access.set_for("dev", session_access.SessionAccess(unconfined=True), actor=OPERATOR)
    assert workspace.shell_profile(FC(), "workspace", str(tmp_path)) is None
    FC.grant_scope = "someone-else"
    from mu.sandbox import runner

    if runner.unavailable_reason():
        with pytest.raises(runner.SandboxUnavailable):  # fails closed, never unconfined
            workspace.shell_profile(FC(), "workspace", str(tmp_path))
    else:
        assert workspace.shell_profile(FC(), "workspace", str(tmp_path)) is not None


def test_access_command_changes_settings_as_the_terminal_operator(monkeypatch):
    from types import SimpleNamespace

    monkeypatch.setattr(health, "snapshot", lambda: _snapshot())
    monkeypatch.setattr(health, "refresh", lambda: _snapshot())
    session = SimpleNamespace(session_manager=SimpleNamespace(current_session_name="dev"))
    shown = dispatch(session, "/access", allow_prompt=False)
    assert shown.ok and shown.data["settings"]["network"] is True
    assert dispatch(session, "/access network off", allow_prompt=False).ok
    assert dispatch(session, "/access grant-minutes 45", allow_prompt=False).ok
    after = session_access.get("dev")
    assert after.network is False and after.grant_minutes == 45
    assert not dispatch(session, "/access grant-minutes 0", allow_prompt=False).ok
    assert not dispatch(session, "/access nonsense", allow_prompt=False).ok


def test_folder_modes_and_toolchains_switch_shape_the_sandbox(tmp_path):
    rw, ro, off = (tmp_path / n for n in ("rw", "ro", "off"))
    for d in (rw, ro, off):
        d.mkdir()
    profile = SandboxProfile(cwd=str(rw), home_dir=str(tmp_path / "h"),
                             rw_binds=[str(rw), str(ro), str(off)], toolchain_binds=["/opt/tc"])
    access = session_access.SessionAccess(folders={str(ro): "ro", str(off): "off"}, toolchains=False)
    out = workspace.apply_session_access(profile, access)
    assert out.rw_binds == [os.path.realpath(rw)] or out.rw_binds == [str(rw)]
    assert os.path.realpath(ro) in out.ro_binds
    assert os.path.realpath(off) not in out.ro_binds and str(off) not in out.rw_binds


def test_defaults_apply_to_every_session_and_a_session_can_override_them():
    session_access.set_defaults(session_access.SessionAccess(network=False, ssh=False), actor=OPERATOR)
    assert session_access.get("fresh").network is False and session_access.get("fresh").ssh is False
    session_access.set_for("dev", session_access.SessionAccess(network=True, ssh=False), actor=OPERATOR)
    assert session_access.get("dev").network is True
    with pytest.raises(grants.GrantError):
        session_access.set_defaults(session_access.SessionAccess(), actor="ai:agent")


def test_shell_off_refuses_to_run_and_ssh_off_refuses_grants(tmp_path):
    from types import SimpleNamespace

    from mu.sandbox import runner
    from mu.tools.sandbox.handlers import request_access

    session_access.set_for("dev", session_access.SessionAccess(bash=False, ssh=False), actor=OPERATOR)

    class FC:
        folders = [str(tmp_path)]
        grant_scope = "dev"

    with pytest.raises(runner.SandboxUnavailable):
        workspace.shell_profile(FC(), "workspace", str(tmp_path))
    context = SimpleNamespace(folder_context=FC(), session_type="workspace")
    refused = request_access({"kind": "ssh", "reason": "push", "wait_seconds": 0}, context)
    assert refused["ok"] is False and refused["error_code"] == "grant_refused"
