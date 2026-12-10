"""The Docker engine socket a ``docker`` grant shares with a sandbox.

Docker access is root-equivalent on the host: anything that can talk to the engine can
start a privileged container or mount ``/``. It is therefore only ever shared through an
expiring grant the operator approves, never by default.
"""

from __future__ import annotations

import os
import socket
from dataclasses import dataclass
from typing import Optional

# Rootful default first, then rootless (per-user) engines.
_CANDIDATES = ("/run/docker.sock", "/var/run/docker.sock")


@dataclass(frozen=True)
class Probe:
    socket: Optional[str]
    problem: str = ""


def _candidates() -> list[str]:
    found: list[str] = []
    host = os.environ.get("DOCKER_HOST", "")
    if host.startswith("unix://"):
        found.append(host[len("unix://"):])
    found.extend(_CANDIDATES)
    runtime = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    found.append(os.path.join(runtime, "docker.sock"))
    return found


def _ping(path: str) -> bool:
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(2)
            conn.connect(path)
            conn.sendall(b"GET /_ping HTTP/1.0\r\nHost: docker\r\n\r\n")
            return b" 200 " in conn.recv(64)
    except OSError:
        return False


def find() -> Probe:
    """The first engine socket this user can reach, or why there is none."""
    seen = set()
    denied = ""
    for path in _candidates():
        real = os.path.realpath(path)
        if real in seen or not os.path.exists(real):
            continue
        seen.add(real)
        if not os.access(real, os.R_OK | os.W_OK):
            denied = f"{real} is not accessible to this user (add it to the docker group)"
            continue
        if _ping(real):
            return Probe(real)
        denied = denied or f"{real} does not answer"
    return Probe(None, denied or "no Docker engine socket found")


__all__ = ["Probe", "find"]
