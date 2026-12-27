"""Expiring access grants: the operator lets one session reach one more thing for a while.

An agent asks with the ``request_access`` tool. The request waits as *pending* until the
operator decides on a Mu surface (web, Android, terminal), never through a tool, so YOLO
cannot approve it. The operator may approve as asked, narrow it (read-only, shorter, a
subfolder) or deny it. Every grant expires; the operator can revoke it sooner.

Kinds:

* ``path``  a host folder bound into the session's sandbox (``ro`` or ``rw``); secrets
  beneath it stay masked. ``/``, ``$HOME``, Mu's state directory and secret locations are
  refused.
* ``ssh``   the ssh-agent socket plus read-only ``config`` and ``known_hosts``. Private key
  files are never bound.
* ``port``  a host TCP port reachable from the sandbox (applied by the network layer).
* ``docker`` the Docker engine socket, with ``DOCKER_HOST`` pointing at it. This is
  root-equivalent on the host, so it is only ever shared through an expiring grant.
* ``host``  one ``host:port`` on the local network (a git server, a NAS), relayed into the
  sandbox under its own name (``mu/sandbox/host_relay.py``). The rest of the LAN stays
  blocked. Names that resolve to this computer are refused; use a port grant.
* ``window`` one window the operator picks in their browser, to look at and record. The
  target is the agent's description of the window it wants; it never sees a window list.
  Approval alone shares nothing: the operator still picks and confirms the window.

Grants live only in this process: a restart drops them all. The audit trail (request,
approve, deny, expire, revoke) is appended to ``<Mu home>/sandbox/grants_audit.jsonl``.
"""

from __future__ import annotations

import json
import os
import secrets
import threading
import time
from dataclasses import asdict, dataclass, field, replace
from typing import Callable, Dict, List, Optional

from mu.sandbox.optins import OptInError, WorkspaceOptIns, control_dir, validate as validate_optins

KINDS = ("path", "ssh", "port", "host", "docker", "window")
MODES = ("ro", "rw")
DEFAULT_SECONDS = 15 * 60
MAX_SECONDS = 8 * 60 * 60
MIN_SECONDS = 60
MAX_WINDOW_CHARS = 120
SSH_FILES = ("config", "known_hosts")

PENDING, ACTIVE, DENIED, EXPIRED, REVOKED = "pending", "active", "denied", "expired", "revoked"
_ENDED = (DENIED, EXPIRED, REVOKED)


class GrantError(ValueError):
    """A request or decision that breaks the grant rules."""


class GrantNotFound(GrantError):
    """No grant has this id."""


class GrantConflict(GrantError):
    """The grant is not in a state that allows this decision (already decided or ended)."""


@dataclass(frozen=True)
class Grant:
    id: str
    scope: str  # the session the grant belongs to
    kind: str
    target: str  # folder path, "agent" for ssh, or port number as text
    mode: str
    seconds: int
    reason: str
    status: str = PENDING
    requested_at: float = field(default_factory=time.time)
    decided_at: Optional[float] = None
    expires_at: Optional[float] = None
    decided_by: str = ""

    def remaining(self, now: Optional[float] = None) -> int:
        if self.status != ACTIVE or self.expires_at is None:
            return 0
        return max(0, int(self.expires_at - (now or time.time())))

    def to_dict(self) -> dict:
        data = asdict(self)
        data["remaining_seconds"] = self.remaining()
        return data


# ---------------------------------------------------------------- validation


def _validate_target(kind: str, target: str) -> str:
    if kind == "path":
        try:
            folder = validate_optins(WorkspaceOptIns(ro_paths=[target])).ro_paths[0]
        except (OptInError, IndexError) as exc:
            raise GrantError(str(exc) or f"refusing to grant {target}") from None
        if not os.path.isdir(folder):
            raise GrantError(f"not a folder: {folder}")
        return folder
    if kind == "ssh":
        return "agent"
    if kind == "docker":
        return "engine"
    if kind == "window":
        wanted = " ".join("".join(c if c.isprintable() else " " for c in target).split())
        if not wanted:
            raise GrantError("say which window you need, e.g. 'the game window'")
        return wanted[:MAX_WINDOW_CHARS]
    if kind == "port":
        try:
            port = int(str(target).strip())
        except ValueError:
            raise GrantError(f"not a port number: {target!r}") from None
        if not 1 <= port <= 65535:
            raise GrantError(f"port out of range: {port}")
        from mu.sandbox import mu_proxy

        if port == mu_proxy.orchestration_port():
            # TLS to the node endpoint can't be inspected by the read-only listener.
            raise GrantError(f"port {port} is Mu's orchestration endpoint and can't be granted")
        return str(port)
    if kind == "host":
        from mu.sandbox import host_relay

        try:
            host, port = host_relay.split_target(target)
            host_relay.resolve(host, port)
        except (ValueError, OSError) as exc:
            raise GrantError(str(exc) or f"can't reach {target}") from None
        return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
    raise GrantError(f"unknown access kind {kind!r}; use one of {', '.join(KINDS)}")


def _clamp_seconds(seconds: Optional[int]) -> int:
    value = DEFAULT_SECONDS if seconds in (None, "", 0) else int(seconds)
    if value < MIN_SECONDS:
        raise GrantError(f"grants last at least {MIN_SECONDS} seconds")
    return min(value, MAX_SECONDS)


def _within(child: str, parent: str) -> bool:
    return child == parent or child.startswith(parent.rstrip(os.sep) + os.sep)


# ---------------------------------------------------------------- store


Listener = Callable[[str, Grant], None]


class GrantStore:
    """All grants of this process. Thread-safe; expiry runs on timers."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._grants: Dict[str, Grant] = {}
        self._timers: Dict[str, threading.Timer] = {}
        self._on_end: Dict[str, List[Callable[[], None]]] = {}
        self._listeners: List[Listener] = []
        self._changed = threading.Condition(self._lock)

    # -- agent side --------------------------------------------------------

    def request(self, scope: str, kind: str, target: str, *, mode: str = "ro",
                seconds: Optional[int] = None, reason: str = "") -> Grant:
        if not scope:
            raise GrantError("access grants need a named session")
        kind = str(kind or "").strip().lower()
        mode = str(mode or "ro").strip().lower()
        if mode not in MODES:
            raise GrantError(f"mode must be one of {', '.join(MODES)}")
        if kind != "path":
            mode = "ro"
        reason = str(reason or "").strip()
        if not reason:
            raise GrantError("say why the access is needed")
        grant = Grant(
            id="g-" + secrets.token_hex(6), scope=scope, kind=kind,
            target=_validate_target(kind, str(target or "")), mode=mode,
            seconds=_clamp_seconds(seconds), reason=reason[:500],
        )
        with self._lock:
            self._grants[grant.id] = grant
        self._emit("request", grant)
        return grant

    def wait(self, grant_id: str, timeout: float) -> Grant:
        """Block until the operator decides or ``timeout`` passes; return the grant."""
        deadline = time.time() + max(0.0, timeout)
        with self._changed:
            while True:
                grant = self._grants.get(grant_id)
                if grant is None:
                    raise GrantError(f"unknown grant {grant_id}")
                remaining = deadline - time.time()
                if grant.status != PENDING or remaining <= 0:
                    return grant
                self._changed.wait(remaining)

    # -- operator side (Mu surfaces only; never a tool) ---------------------

    def approve(self, grant_id: str, *, actor: str, mode: Optional[str] = None,
                seconds: Optional[int] = None, target: Optional[str] = None) -> Grant:
        _require_operator(actor)
        with self._lock:
            grant = self._pending(grant_id)
            new_mode = (mode or grant.mode).lower()
            if new_mode not in MODES or (grant.mode == "ro" and new_mode == "rw"):
                raise GrantError("an approval may narrow the request, never widen it")
            # The length is the operator's call (shorter or longer, within the bounds).
            new_seconds = grant.seconds if seconds in (None, "", 0) else _clamp_seconds(seconds)
            new_target = grant.target
            if target and grant.kind == "path":
                new_target = _validate_target("path", target)
                if not _within(new_target, grant.target):
                    raise GrantError("a narrowed folder must sit inside the requested one")
            now = time.time()
            grant = replace(grant, status=ACTIVE, mode=new_mode, seconds=new_seconds,
                            target=new_target, decided_at=now, expires_at=now + new_seconds,
                            decided_by=actor)
            self._grants[grant.id] = grant
            timer = threading.Timer(new_seconds, self._expire, args=(grant.id,))
            timer.daemon = True
            self._timers[grant.id] = timer
            timer.start()
            self._changed.notify_all()
        self._emit("approve", grant)
        return grant

    def deny(self, grant_id: str, *, actor: str) -> Grant:
        _require_operator(actor)
        with self._lock:
            grant = replace(self._pending(grant_id), status=DENIED, decided_at=time.time(),
                            decided_by=actor)
            self._grants[grant.id] = grant
            self._changed.notify_all()
        self._emit("deny", grant)
        return grant

    def revoke(self, grant_id: str, *, actor: str) -> Grant:
        _require_operator(actor)
        return self._end(grant_id, REVOKED, actor)

    # -- queries -------------------------------------------------------------

    def get(self, grant_id: str) -> Optional[Grant]:
        with self._lock:
            return self._grants.get(grant_id)

    def list(self, scope: Optional[str] = None, *, include_ended: bool = False) -> List[Grant]:
        with self._lock:
            grants = list(self._grants.values())
        return sorted(
            (g for g in grants
             if (scope is None or g.scope == scope) and (include_ended or g.status not in _ENDED)),
            key=lambda g: g.requested_at,
        )

    def active(self, scope: Optional[str], kind: Optional[str] = None) -> List[Grant]:
        if not scope:
            return []
        now = time.time()
        return [g for g in self.list(scope)
                if g.status == ACTIVE and (g.expires_at or 0) > now and (kind is None or g.kind == kind)]

    # -- lifecycle hooks -------------------------------------------------------

    def on_end(self, grant_ids: List[str], callback: Callable[[], None]) -> None:
        """Run ``callback`` when any of ``grant_ids`` expires or is revoked."""
        with self._lock:
            for gid in grant_ids:
                grant = self._grants.get(gid)
                if grant is None or grant.status in _ENDED:
                    fire = True
                    break
                self._on_end.setdefault(gid, []).append(callback)
            else:
                fire = False
        if fire:
            callback()

    def subscribe(self, listener: Listener) -> None:
        with self._lock:
            self._listeners.append(listener)

    def clear(self) -> None:
        """Drop every grant (tests and shutdown)."""
        with self._lock:
            for timer in self._timers.values():
                timer.cancel()
            self._grants.clear()
            self._timers.clear()
            self._on_end.clear()

    # -- internals -------------------------------------------------------------

    def _pending(self, grant_id: str) -> Grant:
        grant = self._grants.get(grant_id)
        if grant is None:
            raise GrantNotFound(f"unknown grant {grant_id}")
        if grant.status != PENDING:
            raise GrantConflict(f"grant {grant_id} is already {grant.status}")
        return grant

    def _expire(self, grant_id: str) -> None:
        try:
            self._end(grant_id, EXPIRED, "timer")
        except GrantError:
            pass

    def _end(self, grant_id: str, status: str, actor: str) -> Grant:
        with self._lock:
            grant = self._grants.get(grant_id)
            if grant is None:
                raise GrantNotFound(f"unknown grant {grant_id}")
            if grant.status != ACTIVE:
                raise GrantConflict(f"grant {grant_id} is {grant.status}, not active")
            grant = replace(grant, status=status, expires_at=time.time(), decided_by=actor)
            self._grants[grant.id] = grant
            timer = self._timers.pop(grant.id, None)
            callbacks = self._on_end.pop(grant.id, [])
            self._changed.notify_all()
        if timer is not None:
            timer.cancel()
        for callback in callbacks:
            try:
                callback()
            except Exception:  # noqa: BLE001 - one failing hook must not keep a grant alive
                pass
        self._emit("expire" if status == EXPIRED else "revoke", grant)
        return grant

    def _emit(self, event: str, grant: Grant) -> None:
        _audit(event, grant)
        with self._lock:
            listeners = list(self._listeners)
        for listener in listeners:
            try:
                listener(event, grant)
            except Exception:  # noqa: BLE001
                pass


def _require_operator(actor: str) -> None:
    # Decisions come from Mu surfaces acting for the operator. Agent actors (tools,
    # subagents, orchestration AI) are refused even if one reaches this module.
    if not actor or actor.startswith(("ai:", "agent", "tool")):
        raise GrantError("only the operator can decide on access grants")


def _audit(event: str, grant: Grant) -> None:
    try:
        path = os.path.join(control_dir(), "grants_audit.jsonl")
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"at": time.time(), "event": event, **asdict(grant)}) + "\n")
    except OSError:
        pass
    from utils.logger import logger

    logger.info("sandbox grant %s: %s %s %s (%s)", event, grant.id, grant.kind, grant.target, grant.status)


STORE = GrantStore()


# ---------------------------------------------------------------- sandbox application


def scope_of(folder_context) -> str:
    return str(getattr(folder_context, "grant_scope", "") or "")


def path_roots(folder_context) -> List[Grant]:
    return STORE.active(scope_of(folder_context), "path")


def ssh_binds() -> Dict[str, object]:
    """Socket, read-only files and env for an ssh grant. Private keys are never included."""
    from mu.sandbox import ssh_agent

    probe = ssh_agent.find()
    if probe.agent is None:
        raise GrantError("no ssh-agent found; see Settings → Sandbox for setup steps")
    sock = probe.agent.socket
    ssh_dir = os.path.join(os.path.expanduser("~"), ".ssh")
    files = [os.path.join(ssh_dir, name) for name in SSH_FILES if os.path.isfile(os.path.join(ssh_dir, name))]
    return {"socket": sock, "files": files, "env": {"SSH_AUTH_SOCK": sock}}



def docker_binds() -> Dict[str, object]:
    """Socket and env for a docker grant."""
    from mu.sandbox import docker_socket

    probe = docker_socket.find()
    if probe.socket is None:
        raise GrantError(f"Docker is not available: {probe.problem}")
    return {"socket": probe.socket, "env": {"DOCKER_HOST": f"unix://{probe.socket}"}}


__all__ = [
    "ACTIVE", "DEFAULT_SECONDS", "DENIED", "EXPIRED", "Grant", "GrantError", "GrantStore",
    "KINDS", "MAX_SECONDS", "PENDING", "REVOKED", "STORE", "docker_binds", "path_roots", "scope_of", "ssh_binds",
]
