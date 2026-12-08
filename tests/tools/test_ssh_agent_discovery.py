"""SSH agent discovery: found without SSH_AUTH_SOCK, verified by protocol, explained when missing."""

import os
import socket
import struct
import tempfile
import threading

import pytest

from mu.sandbox import health, ssh_agent


def _serve_agent(path, keys):
    """A minimal ssh-agent: answers 'request identities' with ``keys`` (no key blobs needed)."""
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    server.listen(4)

    def loop():
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            with conn:
                try:
                    conn.recv(5)
                    conn.sendall(struct.pack(">IBI", 5, 12, keys))
                except OSError:
                    pass

    threading.Thread(target=loop, daemon=True).start()
    return server


@pytest.fixture
def runtime(monkeypatch):
    # AF_UNIX paths are limited to ~108 bytes, so keep the runtime dir short.
    path = tempfile.mkdtemp(prefix="mu-rt-", dir="/tmp")
    monkeypatch.setenv("XDG_RUNTIME_DIR", path)
    monkeypatch.delenv("SSH_AUTH_SOCK", raising=False)
    servers = []
    yield path, servers
    for s in servers:
        s.close()


def test_agent_is_found_at_the_standard_socket_without_ssh_auth_sock(runtime):
    path, servers = runtime
    servers.append(_serve_agent(os.path.join(path, "ssh-agent.socket"), keys=2))
    probe = ssh_agent.find()
    assert probe.agent is not None
    assert probe.agent.keys == 2
    assert probe.agent.source == "$XDG_RUNTIME_DIR/ssh-agent.socket"


def test_stale_variable_is_reported_and_the_real_agent_still_found(runtime, monkeypatch):
    path, servers = runtime
    monkeypatch.setenv("SSH_AUTH_SOCK", os.path.join(path, "gone.sock"))
    os.makedirs(os.path.join(path, "gcr"))
    servers.append(_serve_agent(os.path.join(path, "gcr", "ssh"), keys=1))
    probe = ssh_agent.find()
    assert probe.agent.socket == os.path.join(path, "gcr", "ssh")
    assert any("SSH_AUTH_SOCK points to a missing socket" in p for p in probe.problems)


def test_a_socket_that_is_not_an_agent_is_rejected(runtime):
    path, servers = runtime
    silent = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    silent.bind(os.path.join(path, "ssh-agent.socket"))
    silent.listen(1)
    servers.append(silent)

    def close_on_accept():
        try:
            conn, _ = silent.accept()
            conn.close()
        except OSError:
            pass

    threading.Thread(target=close_on_accept, daemon=True).start()
    probe = ssh_agent.find()
    assert probe.agent is None
    assert any("does not answer as an ssh-agent" in p for p in probe.problems)


def test_health_explains_each_failure_and_turns_ssh_on_only_with_keys(runtime):
    path, servers = runtime
    missing = health._check_ssh_agent()
    assert missing.status == health.WARN
    assert "systemctl --user enable --now ssh-agent.socket" in missing.fix
    assert "ssh-add" in missing.fix

    servers.append(_serve_agent(os.path.join(path, "ssh-agent.socket"), keys=0))
    empty = health._check_ssh_agent()
    assert empty.status == health.WARN and "holds no keys" in empty.detail
    assert "ssh-add" in empty.fix
    servers.pop().close()
    os.unlink(os.path.join(path, "ssh-agent.socket"))

    servers.append(_serve_agent(os.path.join(path, "ssh-agent.socket"), keys=3))
    ready = health._check_ssh_agent()
    assert ready.status == health.OK and "3 key(s)" in ready.detail
    snap = health.refresh()
    assert snap.capabilities["ssh"].available
