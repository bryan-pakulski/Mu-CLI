"""Window shares: the operator's browser tab captures one window for one session.

A ``window`` grant (mu/sandbox/grants.py) only allows a share. The operator then picks a
window in the browser and confirms a preview, which calls ``start``. From then on the tab
holding the share answers commands: the tools queue one with ``ask``, the GUI pushes it
over the event bus, and the tab uploads the result with ``resolve``.

The tab proves itself with the secret ``start`` returned, so another tab can't answer or
stop a share it doesn't hold. A share ends with its grant, when the operator stops it, or
when the tab stops sending heartbeats. Shares live only in this process.
"""

from __future__ import annotations

import secrets
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

from mu.sandbox import grants

ACTIONS = ("snapshot", "record_start", "record_stop")
HEARTBEAT_TIMEOUT = 90.0  # hidden tabs may run timers only once a minute
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_VIDEO_BYTES = 200 * 1024 * 1024
MAX_RECORD_SECONDS = 300
IMAGE_TYPES = ("image/png", "image/jpeg")
VIDEO_TYPES = ("video/webm", "video/mp4")


class ShareError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass
class Command:
    id: str
    action: str
    params: Dict[str, Any]
    done: threading.Event = field(default_factory=threading.Event)
    data: bytes = b""
    mime_type: str = ""
    meta: Dict[str, Any] = field(default_factory=dict)
    error: str = ""


@dataclass
class Share:
    grant_id: str
    scope: str
    secret: str
    surface: str
    seen_at: float
    commands: Dict[str, Command] = field(default_factory=dict)


Listener = Callable[[Dict[str, Any]], None]


class ShareBroker:
    def __init__(self, store: Optional[grants.GrantStore] = None) -> None:
        self._store = store or grants.STORE
        self._lock = threading.RLock()
        self._shares: Dict[str, Share] = {}
        self._listeners: List[Listener] = []

    def subscribe(self, listener: Listener) -> None:
        with self._lock:
            self._listeners.append(listener)

    # -- operator's browser tab ----------------------------------------------

    def start(self, grant_id: str, *, surface: str = "") -> str:
        """The operator confirmed the preview. Returns the tab's secret."""
        grant = self._store.get(grant_id)
        if grant is None or grant.kind != "window" or grant.remaining() <= 0:
            raise ShareError("no_grant", "this window request isn't approved or has ended")
        if surface == "monitor":
            raise ShareError("whole_screen", "that is a whole screen; pick a single window")
        share = Share(grant_id, grant.scope, secrets.token_urlsafe(24), surface, time.monotonic())
        with self._lock:
            if self._live(self._shares.get(grant_id)):
                raise ShareError("already_shared", "this request already has a shared window")
            self._shares[grant_id] = share
        self._emit({"event": "started", "grant_id": grant_id, "session": grant.scope})
        # Fires at once if the grant ended while the operator was picking.
        self._store.on_end([grant_id], lambda: self._end(grant_id, "access to the window ended"))
        return share.secret

    def heartbeat(self, grant_id: str, secret: str) -> None:
        with self._lock:
            self._held(grant_id, secret).seen_at = time.monotonic()

    def resolve(self, grant_id: str, secret: str, command_id: str, *, data: bytes = b"",
                mime_type: str = "", meta: Optional[dict] = None, error: str = "") -> None:
        with self._lock:
            share = self._held(grant_id, secret)
            share.seen_at = time.monotonic()
            command = share.commands.get(command_id)
            if command is None:
                raise ShareError("unknown_command", "nothing is waiting for this result")
            if not error and command.action != "record_start":
                video = command.action == "record_stop"
                mime_type = mime_type.split(";")[0].strip().lower()
                if mime_type not in (VIDEO_TYPES if video else IMAGE_TYPES):
                    raise ShareError("bad_type", f"unexpected capture type {mime_type or 'none'}")
                if not data or len(data) > (MAX_VIDEO_BYTES if video else MAX_IMAGE_BYTES):
                    raise ShareError("bad_size", "the capture is empty or too large")
            del share.commands[command_id]
            command.data, command.mime_type = data, mime_type
            command.meta, command.error = dict(meta or {}), str(error)[:300]
            command.done.set()

    def stop(self, grant_id: str, secret: str) -> None:
        with self._lock:
            self._held(grant_id, secret)
        self._end(grant_id, "the user stopped sharing the window")

    # -- tools ----------------------------------------------------------------

    def ask(self, scope: str, action: str, params: Optional[dict] = None, *,
            grant_id: str = "", timeout: float = 20.0) -> Command:
        if action not in ACTIONS:
            raise ValueError(action)
        command = Command("wc-" + secrets.token_hex(8), action, dict(params or {}))
        with self._lock:
            share = self._for_scope(scope, grant_id)
            share.commands[command.id] = command
        self._emit({"event": "command", "grant_id": share.grant_id, "session": scope,
                    "command_id": command.id, "action": action, "params": command.params})
        if not command.done.wait(timeout):
            with self._lock:
                share.commands.pop(command.id, None)
            raise ShareError("no_answer", "the Mu tab sharing the window didn't answer; it may be closed or asleep")
        if command.error:
            raise ShareError("capture_failed", command.error)
        # The grant may have ended while the result was in flight.
        grant = self._store.get(share.grant_id)
        if grant is None or grant.remaining() <= 0:
            raise ShareError("share_ended", "access to the window ended")
        return command

    def live(self, scope: str) -> List[str]:
        with self._lock:
            return [s.grant_id for s in self._shares.values() if s.scope == scope and self._live(s)]

    # -- internals --------------------------------------------------------------

    def _live(self, share: Optional[Share]) -> bool:
        if share is None or time.monotonic() - share.seen_at > HEARTBEAT_TIMEOUT:
            return False
        grant = self._store.get(share.grant_id)
        return grant is not None and grant.remaining() > 0

    def _held(self, grant_id: str, secret: str) -> Share:
        share = self._shares.get(grant_id)
        if share is None or not secrets.compare_digest(share.secret.encode(), str(secret).encode()):
            raise ShareError("not_sharing", "this tab isn't sharing that window")
        return share

    def _for_scope(self, scope: str, grant_id: str) -> Share:
        approved = {g.id: g for g in self._store.active(scope, "window")}
        if not approved:
            raise ShareError("no_grant", "no window access; ask with request_access(kind=window) first")
        if grant_id and grant_id not in approved:
            raise ShareError("no_grant", f"{grant_id} isn't an active window grant for this session")
        live = [s for gid, s in self._shares.items()
                if gid in approved and self._live(s) and (not grant_id or gid == grant_id)]
        if not live:
            raise ShareError("not_sharing", "approved, but no window is shared right now; "
                                            "the user must choose one in the Mu browser tab")
        if len(live) > 1:
            names = ", ".join(f"{s.grant_id} ({approved[s.grant_id].target})" for s in live)
            raise ShareError("which_window", f"several windows are shared; pass grant_id: {names}")
        return live[0]

    def _end(self, grant_id: str, why: str) -> None:
        with self._lock:
            share = self._shares.pop(grant_id, None)
            if share is None:
                return
            waiting = list(share.commands.values())
            share.commands.clear()
        for command in waiting:
            command.error = why
            command.done.set()
        self._emit({"event": "ended", "grant_id": grant_id, "session": share.scope})

    def _emit(self, event: Dict[str, Any]) -> None:
        with self._lock:
            listeners = list(self._listeners)
        for listener in listeners:
            try:
                listener(event)
            except Exception:  # noqa: BLE001 - a broken client feed must not break the share
                pass


BROKER = ShareBroker()
