"""Expiring access grants: operator-approved, applied to the next command, always ending."""

import os
import socket
import threading
import time
from types import SimpleNamespace

import pytest

from mu.sandbox import grants, runner
from mu.sandbox.workspace import shell_profile
from mu.tools.file.handlers import write_file
from mu.tools.sandbox.handlers import request_access
from mu.tools.shell.background import BackgroundTaskRegistry
from mu.tools.shell.handlers import bash_command
from mu.tools.workspace.handlers import read_file

OPERATOR = "operator:web"


class _FolderContext:
    def __init__(self, folders, sandbox_home, scope):
        self.folders = folders
        self.sandbox_home = sandbox_home
        self.scratch_root = None
        self.grant_scope = scope

    def is_ignored(self, _path):
        return False


@pytest.fixture()
def ws(tmp_path, monkeypatch):
    if runner.unavailable_reason():
        pytest.fail(f"sandbox unavailable: {runner.unavailable_reason()}")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    work = tmp_path / "project"
    work.mkdir()
    outside = tmp_path / "downloads"
    outside.mkdir()
    (outside / "report.txt").write_text("DOWNLOADED")
    fc = _FolderContext([str(work)], str(tmp_path / "sandbox-home"), "sess-a")
    grants.STORE.clear()
    yield fc, work, outside, home
    grants.STORE.clear()


def _ask(fc, **args):
    context = SimpleNamespace(folder_context=fc, variables={"session_type": "workspace"}, session=None)
    return request_access({"wait_seconds": 0, **args}, context)


def test_path_grant_applies_to_the_next_command_and_respects_read_only(ws):
    fc, work, outside, _ = ws
    target = str(outside / "report.txt")
    assert "DOWNLOADED" not in bash_command(f"cat {target} 2>&1", fc, cwd=str(work))
    assert "DOWNLOADED" not in read_file(target, fc, session_type="workspace")

    asked = _ask(fc, kind="path", target=str(outside), mode="ro", reason="read the report")
    assert asked["ok"] and asked["data"]["status"] == grants.PENDING
    grants.STORE.approve(asked["data"]["id"], actor=OPERATOR)

    assert "DOWNLOADED" in bash_command(f"cat {target}", fc, cwd=str(work))
    assert "DOWNLOADED" in read_file(target, fc, session_type="workspace")
    bash_command(f"echo x > {outside}/new.txt 2>&1", fc, cwd=str(work))
    write_file(str(outside / "new2.txt"), "x", fc, session_type="workspace")
    assert not (outside / "new.txt").exists() and not (outside / "new2.txt").exists()


def test_operator_can_narrow_the_scope_but_never_widen_it(ws):
    fc, _, outside, _ = ws
    (outside / "sub").mkdir()
    asked = _ask(fc, kind="path", target=str(outside), mode="rw", duration_minutes=30, reason="tidy")
    gid = asked["data"]["id"]
    with pytest.raises(grants.GrantError):
        grants.STORE.approve(gid, actor=OPERATOR, mode="rw", target=str(outside.parent))
    grant = grants.STORE.approve(gid, actor=OPERATOR, mode="ro", seconds=600, target=str(outside / "sub"))
    assert (grant.mode, grant.seconds, grant.target) == ("ro", 600, str(outside / "sub"))


def test_grants_expire_on_time(ws, monkeypatch):
    fc, work, outside, _ = ws
    monkeypatch.setattr(grants, "MIN_SECONDS", 1)
    gid = grants.STORE.request("sess-a", "path", str(outside), seconds=1, reason="brief").id
    grants.STORE.approve(gid, actor=OPERATOR)
    assert "DOWNLOADED" in bash_command(f"cat {outside}/report.txt", fc, cwd=str(work))
    deadline = time.time() + 5
    while grants.STORE.get(gid).status == grants.ACTIVE and time.time() < deadline:
        time.sleep(0.05)
    assert grants.STORE.get(gid).status == grants.EXPIRED
    assert "DOWNLOADED" not in bash_command(f"cat {outside}/report.txt 2>&1", fc, cwd=str(work))


def test_revoke_is_immediate_and_kills_dependent_background_tasks(ws):
    fc, work, outside, _ = ws
    registry = BackgroundTaskRegistry()
    # Started before the grant exists, so it does not depend on it.
    plain = registry.start("sleep 30", cwd=str(work), sandbox=shell_profile(fc, "workspace", str(work)))
    gid = grants.STORE.request("sess-a", "path", str(outside), reason="watch").id
    grants.STORE.approve(gid, actor=OPERATOR)
    try:
        assert grants.STORE.get(gid).status == grants.ACTIVE
        profile = shell_profile(fc, "workspace", str(work))
        assert profile.grant_ids == [gid]
        dependent = registry.start(f"tail -f {outside}/report.txt", cwd=str(work), sandbox=profile)
        grants.STORE.revoke(gid, actor=OPERATOR)
        deadline = time.time() + 6
        while dependent.process.poll() is None and time.time() < deadline:
            time.sleep(0.05)
        assert dependent.process.poll() is not None and dependent.killed
        assert plain.process.poll() is None  # tasks that did not use the grant keep running
        assert "DOWNLOADED" not in bash_command(f"cat {outside}/report.txt 2>&1", fc, cwd=str(work))
    finally:
        registry.shutdown()


def test_only_the_operator_decides_never_the_agent(ws):
    fc, _, outside, _ = ws
    asked = _ask(fc, kind="path", target=str(outside), reason="please")
    gid = asked["data"]["id"]
    for actor in ("", "ai:assistant", "agent", "tool:request_access"):
        with pytest.raises(grants.GrantError):
            grants.STORE.approve(gid, actor=actor)
    # Asking again (even with YOLO on, request_access needs no approval) never approves.
    again = _ask(fc, kind="path", target=str(outside), reason="please, really")
    assert again["data"]["status"] == grants.PENDING
    assert grants.STORE.active("sess-a") == []
    # Grants are per session.
    gid_b = grants.STORE.request("sess-b", "path", str(outside), reason="other").id
    grants.STORE.approve(gid_b, actor=OPERATOR)
    assert grants.STORE.active("sess-a") == []


def test_secret_locations_cannot_be_requested(ws):
    fc, _, _, home = ws
    creds = home / ("." + "ssh")
    creds.mkdir()
    for target in (str(creds), str(home), "/"):
        refused = _ask(fc, kind="path", target=target, reason="x")
        assert not refused["ok"] and refused["error_code"] == "grant_refused"


def test_ssh_grant_shares_agent_and_config_never_private_keys(ws, monkeypatch):
    fc, work, _, home = ws
    ssh_dir = home / ("." + "ssh")
    ssh_dir.mkdir()
    (ssh_dir / "config").write_text("Host build\n  HostName build.example\n")
    (ssh_dir / "known_hosts").write_text("build.example ssh-ed25519 AAAA\n")
    (ssh_dir / "id_ed25519").write_text("PRIVATE-KEY-MATERIAL")
    import struct
    import threading

    sock_path = str(home.parent / "agent.sock")
    agent = socket.socket(socket.AF_UNIX)
    agent.bind(sock_path)
    agent.listen(4)

    def answer():  # a minimal ssh-agent: one key, so discovery accepts the socket
        while True:
            try:
                conn, _ = agent.accept()
            except OSError:
                return
            with conn:
                try:
                    conn.recv(5)
                    conn.sendall(struct.pack(">IBI", 5, 12, 1))
                except OSError:
                    pass

    threading.Thread(target=answer, daemon=True).start()
    monkeypatch.setenv("SSH_AUTH_SOCK", sock_path)
    try:
        probe = (f"cat {ssh_dir}/config {ssh_dir}/id_ed25519 2>&1; ls {ssh_dir}; "
                 "echo sock=${SSH_AUTH_SOCK:-none}; test -S \"$SSH_AUTH_SOCK\" && echo agent-ok")
        before = bash_command(probe, fc, cwd=str(work))
        assert "build.example" not in before and "agent-ok" not in before

        gid = _ask(fc, kind="ssh", reason="deploy over ssh")["data"]["id"]
        grants.STORE.approve(gid, actor=OPERATOR)
        after = bash_command(probe, fc, cwd=str(work))
        assert "build.example" in after and "agent-ok" in after
        assert "PRIVATE-KEY-MATERIAL" not in after
        bash_command(f"echo x >> {ssh_dir}/config 2>&1", fc, cwd=str(work))
        assert "x" not in (ssh_dir / "config").read_text().splitlines()
    finally:
        agent.close()


def test_every_decision_is_audited(ws):
    fc, _, outside, _ = ws
    seen = []
    grants.STORE.subscribe(lambda event, grant: seen.append((event, grant.id)))
    gid = _ask(fc, kind="path", target=str(outside), reason="audit")["data"]["id"]
    grants.STORE.approve(gid, actor=OPERATOR)
    grants.STORE.revoke(gid, actor=OPERATOR)
    denied = _ask(fc, kind="path", target=str(outside), reason="again")["data"]["id"]
    grants.STORE.deny(denied, actor=OPERATOR)
    events = [e for e, g in seen if g in (gid, denied)]
    assert events == ["request", "approve", "revoke", "request", "deny"]


def test_orchestration_endpoint_port_cannot_be_requested(tmp_path, monkeypatch):
    import json
    import sqlite3

    monkeypatch.setenv("MUCLI_HOME", str(tmp_path))
    with pytest.raises(grants.GrantError, match="orchestration"):
        grants.STORE.request("sess-a", "port", "30312", reason="debug nodes")
    assert not (tmp_path / "orchestration").exists()  # asking created nothing

    orch = tmp_path / "orchestration"
    orch.mkdir()
    conn = sqlite3.connect(orch / "orch.sqlite3")
    conn.execute("CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT, updated_at REAL)")
    conn.execute("INSERT INTO settings VALUES('network', ?, 0)", (json.dumps({"port": 40999}),))
    conn.commit()
    conn.close()
    with pytest.raises(grants.GrantError, match="orchestration"):
        grants.STORE.request("sess-a", "port", "40999", reason="debug nodes")
    assert grants.STORE.request("sess-a", "port", "30312", reason="now free").status == "pending"


def _lan_ip():
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.connect(("192.0.2.1", 9))  # no packet is sent; this picks the LAN-facing address
        return probe.getsockname()[0]
    finally:
        probe.close()


@pytest.fixture()
def lan_server(monkeypatch):
    """A TCP server on this machine's LAN address, named ``lan-git.test`` for the relay."""
    lan = _lan_ip()
    server = socket.create_server((lan, 0))
    port = server.getsockname()[1]

    def serve():
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            conn.sendall(b"HELLO-LAN\n")
            conn.close()

    threading.Thread(target=serve, daemon=True).start()
    real = socket.getaddrinfo
    monkeypatch.setattr(socket, "getaddrinfo",
                        lambda host, *a, **k: real(lan if host == "lan-git.test" else host, *a, **k))
    yield port
    server.close()


def test_host_grant_opens_one_lan_host_by_name_until_it_ends(ws, lan_server):
    fc, work, _, _ = ws
    probe = f"exec 3<>/dev/tcp/lan-git.test/{lan_server} && head -1 <&3 || echo BLOCKED"
    assert "HELLO-LAN" not in bash_command(probe, fc, cwd=str(work))

    asked = _ask(fc, kind="host", target=f"lan-git.test:{lan_server}", reason="push to the LAN git server")
    assert asked["ok"] and asked["data"]["status"] == grants.PENDING
    assert "HELLO-LAN" not in bash_command(probe, fc, cwd=str(work))  # asking opens nothing

    grants.STORE.approve(asked["data"]["id"], actor=OPERATOR)
    assert "HELLO-LAN" in bash_command(probe, fc, cwd=str(work))

    grants.STORE.revoke(asked["data"]["id"], actor=OPERATOR)
    assert "HELLO-LAN" not in bash_command(probe, fc, cwd=str(work))


def test_host_grant_refuses_this_computer_and_bad_targets(ws):
    for target in ("localhost:22", "127.0.0.1:22", "git.example.com", "git.example.com:99999"):
        with pytest.raises(grants.GrantError):
            grants.STORE.request("sess-a", "host", target, reason="no")


def test_the_approval_card_sets_how_long_the_grant_lasts(ws):
    fc, _, outside, _ = ws
    shown = {}

    class _Person:
        asks_operator = True

        def request_tool_approval(self, **kwargs):
            shown.update(kwargs)
            return {"approved": True, "remember": False, "minutes": 42}

    context = SimpleNamespace(folder_context=fc, variables={"session_type": "workspace"}, session=None, ui=_Person())
    out = request_access({"kind": "path", "target": str(outside), "reason": "read the report",
                          "duration_minutes": 5, "wait_seconds": 0}, context)
    assert out["data"]["status"] == grants.ACTIVE
    assert shown["grant_minutes"]["value"] == 5  # the card opens on the requested length
    assert out["data"]["seconds"] == 42 * 60  # the person's edit is what applies


DOCKER_PROBE = "docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 && echo ENGINE-OK || echo NO-ENGINE"


def test_docker_grant_shares_the_engine_only_while_it_is_active(ws):
    fc, work, _, _ = ws
    assert "ENGINE-OK" not in bash_command(DOCKER_PROBE, fc, cwd=str(work))

    asked = _ask(fc, kind="docker", reason="build and run the test image")
    assert asked["ok"] and asked["data"]["status"] == grants.PENDING
    assert "ENGINE-OK" not in bash_command(DOCKER_PROBE, fc, cwd=str(work))  # asking opens nothing

    grants.STORE.approve(asked["data"]["id"], actor=OPERATOR)
    assert "ENGINE-OK" in bash_command(DOCKER_PROBE, fc, cwd=str(work))

    grants.STORE.revoke(asked["data"]["id"], actor=OPERATOR)
    assert "ENGINE-OK" not in bash_command(DOCKER_PROBE, fc, cwd=str(work))


def test_docker_switch_off_refuses_requests_and_drops_active_grants(ws):
    from mu.sandbox import session_access

    fc, work, _, _ = ws
    asked = _ask(fc, kind="docker", reason="run a container")
    grants.STORE.approve(asked["data"]["id"], actor=OPERATOR)
    assert "ENGINE-OK" in bash_command(DOCKER_PROBE, fc, cwd=str(work))

    scope = grants.scope_of(fc)
    session_access.set_for(scope, session_access.SessionAccess(docker=False), actor=OPERATOR)
    assert "ENGINE-OK" not in bash_command(DOCKER_PROBE, fc, cwd=str(work))
    refused = _ask(fc, kind="docker", reason="again")
    assert not refused["ok"] and refused["error_code"] == "grant_refused"
