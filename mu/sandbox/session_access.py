"""Per-session sandbox settings, set by the operator only (web, Android, terminal).

Stored beside the workspace opt-ins in Mu's control folder, which no tool or
sandbox can reach. Keyed by session name; deleting a session's settings returns
it to the defaults.

- ``network``: ``False`` keeps this session's shell offline even when the host
  supports sandbox networking.
- ``env`` / ``ro_paths``: extra opt-ins for this session only, validated exactly
  like workspace opt-ins (no provider keys, secrets, ``/``, ``$HOME`` or Mu state).
- ``grant_minutes``: default length for access grants this session asks for.
- ``unconfined``: run this session's shell without the sandbox. For working on Mu
  itself. Never set by a tool; shown in the session's Access panel while on.
"""

from __future__ import annotations

import json
import os
import threading
from dataclasses import asdict, dataclass, field
from typing import Dict, List, Optional

from mu.sandbox import optins

_LOCK = threading.Lock()
MAX_GRANT_MINUTES = 8 * 60


@dataclass
class SessionAccess:
    network: bool = True
    env: List[str] = field(default_factory=list)
    ro_paths: List[str] = field(default_factory=list)
    grant_minutes: int = 15
    unconfined: bool = False

    def to_dict(self) -> dict:
        return asdict(self)

    def is_default(self) -> bool:
        return self == SessionAccess()


class SessionAccessError(ValueError):
    pass


def _store_path() -> str:
    return os.path.join(optins.control_dir(), "session_access.json")


def validate(access: SessionAccess) -> SessionAccess:
    try:
        clean = optins.validate(optins.WorkspaceOptIns(env=list(access.env), ro_paths=list(access.ro_paths)))
    except optins.OptInError as exc:
        raise SessionAccessError(str(exc)) from exc
    minutes = int(access.grant_minutes)
    if not 1 <= minutes <= MAX_GRANT_MINUTES:
        raise SessionAccessError(f"grant length must be 1–{MAX_GRANT_MINUTES} minutes")
    return SessionAccess(network=bool(access.network), env=clean.env, ro_paths=clean.ro_paths,
                         grant_minutes=minutes, unconfined=bool(access.unconfined))


def _load_raw() -> Dict[str, dict]:
    try:
        with open(_store_path(), encoding="utf-8") as handle:
            data = json.load(handle)
    except (FileNotFoundError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def get(session: str) -> SessionAccess:
    """The session's settings, re-validated; bad stored values fall back to defaults."""
    raw = _load_raw().get(session or "")
    if not isinstance(raw, dict):
        return SessionAccess()
    try:
        return validate(SessionAccess(**{k: raw[k] for k in asdict(SessionAccess()) if k in raw}))
    except (SessionAccessError, TypeError, ValueError):
        return SessionAccess()


def set_for(session: str, access: SessionAccess, *, actor: str) -> SessionAccess:
    """Store ``session``'s settings. Operator actors only, like grant decisions."""
    from mu.sandbox.grants import _require_operator

    _require_operator(actor)
    if not session:
        raise SessionAccessError("session name is required")
    clean = validate(access)
    with _LOCK:
        data = _load_raw()
        if clean.is_default():
            data.pop(session, None)
        else:
            data[session] = clean.to_dict()
        os.makedirs(optins.control_dir(), mode=0o700, exist_ok=True)
        tmp = _store_path() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(data, handle, indent=2, sort_keys=True)
        os.replace(tmp, _store_path())
    return clean


def scope_of(folder_context) -> Optional[str]:
    return getattr(folder_context, "grant_scope", None) or None
