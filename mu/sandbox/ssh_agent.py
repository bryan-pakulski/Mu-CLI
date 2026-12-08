"""Find the user's ssh-agent without trusting how Mu was launched.

``SSH_AUTH_SOCK`` is often missing when Mu starts from a desktop launcher, a
systemd unit or a detached GUI, even though an agent is running. So besides that
variable we look at the standard per-user sockets. A candidate counts only when
it is a socket owned by this user and answers the agent protocol.

Mu never starts an agent and never loads keys: the operator does that once. The
sandbox gets only the socket (and read-only ssh config), never key files.
"""

from __future__ import annotations

import os
import socket
import stat
import struct
from dataclasses import dataclass
from typing import List, Optional

# ssh-agent protocol (draft-miller-ssh-agent): request identities / answer.
_REQUEST_IDENTITIES = 11
_IDENTITIES_ANSWER = 12

SETUP_STEPS = (
    "Run `systemctl --user enable --now ssh-agent.socket`, then `ssh-add` to load your keys "
    "(or set `AddKeysToAgent yes` in your ssh config). Mu finds "
    "$XDG_RUNTIME_DIR/ssh-agent.socket on its own; re-run the checks afterwards."
)


@dataclass(frozen=True)
class Agent:
    socket: str
    source: str  # "SSH_AUTH_SOCK" or the standard location it was found at
    keys: int


@dataclass(frozen=True)
class Probe:
    agent: Optional[Agent]
    problems: List[str]  # why candidates were rejected (stale variable, foreign owner …)


def candidates() -> List[tuple]:
    """``(path, source)`` in the order they are tried."""
    found = []
    env = os.environ.get("SSH_AUTH_SOCK", "").strip()
    if env:
        found.append((env, "SSH_AUTH_SOCK"))
    runtime = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    for rel in ("ssh-agent.socket", "gcr/ssh", "keyring/ssh", "openssh_agent"):
        path = os.path.join(runtime, rel)
        if path != env:
            found.append((path, f"$XDG_RUNTIME_DIR/{rel}"))
    return found


def count_keys(path: str, timeout: float = 2.0) -> int:
    """Ask the agent how many keys it holds; raises OSError if it doesn't answer."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(timeout)
        conn.connect(path)
        conn.sendall(struct.pack(">IB", 1, _REQUEST_IDENTITIES))
        header = _read(conn, 5)
        length, kind = struct.unpack(">IB", header)
        if kind != _IDENTITIES_ANSWER or length < 5:
            raise OSError(f"unexpected agent reply (type {kind})")
        (keys,) = struct.unpack(">I", _read(conn, 4))
        return keys


def _read(conn: socket.socket, size: int) -> bytes:
    data = b""
    while len(data) < size:
        chunk = conn.recv(size - len(data))
        if not chunk:
            raise OSError("agent closed the connection")
        data += chunk
    return data


def find() -> Probe:
    problems: List[str] = []
    for path, source in candidates():
        try:
            info = os.stat(path)
        except OSError:
            if source == "SSH_AUTH_SOCK":
                problems.append(f"SSH_AUTH_SOCK points to a missing socket ({path})")
            continue
        if not stat.S_ISSOCK(info.st_mode):
            problems.append(f"{path} is not a socket")
            continue
        if info.st_uid != os.getuid():
            problems.append(f"{path} belongs to another user")
            continue
        try:
            keys = count_keys(path)
        except OSError as exc:
            problems.append(f"{path} does not answer as an ssh-agent ({exc})")
            continue
        return Probe(Agent(path, source, keys), problems)
    return Probe(None, problems)


__all__ = ["Agent", "Probe", "SETUP_STEPS", "candidates", "count_keys", "find"]
