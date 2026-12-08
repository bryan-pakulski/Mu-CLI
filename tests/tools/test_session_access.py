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
    ids = ["bwrap", "userns", "seccomp", "openat2", "smoke", "pasta", "egress",
           "toolchains", "ssh_agent", "scratch"]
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
    assert set(problems[0]["affects"]) == {"bash", "network", "ssh"}
    assert problems[0]["command"] == "pacman -S bubblewrap"
    assert snap.headline().startswith("Shell, network and ssh are off")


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
