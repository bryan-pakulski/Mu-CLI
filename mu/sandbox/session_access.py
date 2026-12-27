"""Per-session sandbox settings, set by the operator only (web, Android, terminal).

Stored beside the workspace opt-ins in Mu's control folder, which no tool or
sandbox can reach. Keyed by session name; deleting a session's settings returns
it to the defaults.

Defaults for every session are stored under ``DEFAULTS_KEY`` (Settings → Sandbox);
a session stores only the fields where it differs, so changing a default reaches
every session that hasn't overridden it.

- ``folders``: attached folder → ``"ro"`` (read-only) or ``"off"`` (hidden from the
  shell and the file tools). Folders not listed are read-write. Per session only.
- ``toolchains``: ``False`` hides the read-only toolchains (``~/.pyenv``, ``~/.cargo`` …).
- ``bash``: ``False`` refuses this session's shell commands.
- ``network``: ``False`` keeps this session's shell offline even when the host
  supports sandbox networking.
- ``ssh``: ``False`` refuses SSH access grants (and drops any that are active).
- ``docker``: ``False`` refuses Docker access grants (and drops any that are active).
- ``window``: ``True`` lets this session ask to see a window the operator picks. Off by
  default: images go to the model provider and can't be scrubbed for secrets.
- ``env`` / ``ro_paths``: extra opt-ins for this session only, validated exactly
  like workspace opt-ins (no provider keys, secrets, ``/``, ``$HOME`` or Mu state).
- ``pci_devices``: GPUs and accelerators (PCI addresses) this session's shell may use.
- ``limits``: ``False`` lifts the CPU-time and file-size limits for long builds or
  training runs. Open-file limits, seccomp and secret masking always stay on.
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


DEFAULTS_KEY = "*defaults*"
FOLDER_MODES = ("ro", "off")
# Fields a default can set; folders are per session only (each session has its own).
DEFAULT_FIELDS = ("toolchains", "bash", "network", "ssh", "docker", "window", "limits", "grant_minutes")


@dataclass
class SessionAccess:
    folders: Dict[str, str] = field(default_factory=dict)
    toolchains: bool = True
    bash: bool = True
    network: bool = True
    ssh: bool = True
    docker: bool = True
    window: bool = False
    env: List[str] = field(default_factory=list)
    ro_paths: List[str] = field(default_factory=list)
    pci_devices: List[str] = field(default_factory=list)
    grant_minutes: int = 15
    limits: bool = True
    unconfined: bool = False

    def to_dict(self) -> dict:
        return asdict(self)

    def folder_mode(self, folder: str) -> str:
        return self.folders.get(os.path.realpath(os.path.expanduser(folder)), "rw")


class SessionAccessError(ValueError):
    pass


def _store_path() -> str:
    return os.path.join(optins.control_dir(), "session_access.json")


def validate(access: SessionAccess) -> SessionAccess:
    try:
        clean = optins.validate(optins.WorkspaceOptIns(env=list(access.env), ro_paths=list(access.ro_paths),
                                                       pci_devices=list(access.pci_devices)))
    except optins.OptInError as exc:
        raise SessionAccessError(str(exc)) from exc
    minutes = int(access.grant_minutes)
    if not 1 <= minutes <= MAX_GRANT_MINUTES:
        raise SessionAccessError(f"grant length must be 1–{MAX_GRANT_MINUTES} minutes")
    folders: Dict[str, str] = {}
    for raw, mode in dict(access.folders or {}).items():
        if mode == "rw":
            continue
        if mode not in FOLDER_MODES:
            raise SessionAccessError(f"folder access must be rw, ro or off: {mode!r}")
        folders[os.path.realpath(os.path.expanduser(str(raw)))] = mode
    return SessionAccess(folders=folders, toolchains=bool(access.toolchains), bash=bool(access.bash),
                         network=bool(access.network), ssh=bool(access.ssh), docker=bool(access.docker),
                         window=bool(access.window),
                         env=clean.env, ro_paths=clean.ro_paths, pci_devices=clean.pci_devices,
                         grant_minutes=minutes, limits=bool(access.limits),
                         unconfined=bool(access.unconfined))


def _load_raw() -> Dict[str, dict]:
    try:
        with open(_store_path(), encoding="utf-8") as handle:
            data = json.load(handle)
    except (FileNotFoundError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _build(*layers: dict) -> SessionAccess:
    merged: dict = {}
    for layer in layers:
        if isinstance(layer, dict):
            merged.update({k: layer[k] for k in asdict(SessionAccess()) if k in layer})
    return validate(SessionAccess(**merged))


def defaults() -> SessionAccess:
    """The defaults every session starts from; bad stored values fall back to built-ins."""
    raw = _load_raw().get(DEFAULTS_KEY)
    try:
        return _build({k: v for k, v in (raw or {}).items() if k in DEFAULT_FIELDS})
    except (SessionAccessError, TypeError, ValueError):
        return SessionAccess()


def get(session: str) -> SessionAccess:
    """The session's settings: its own values over the defaults, re-validated."""
    base = defaults()
    raw = _load_raw().get(session or "")
    if not isinstance(raw, dict) or not session:
        return base
    try:
        return _build(base.to_dict(), raw)
    except (SessionAccessError, TypeError, ValueError):
        return base


def _write(key: str, values: dict) -> None:
    with _LOCK:
        data = _load_raw()
        if values:
            data[key] = values
        else:
            data.pop(key, None)
        os.makedirs(optins.control_dir(), mode=0o700, exist_ok=True)
        tmp = _store_path() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(data, handle, indent=2, sort_keys=True)
        os.replace(tmp, _store_path())


def set_for(session: str, access: SessionAccess, *, actor: str) -> SessionAccess:
    """Store ``session``'s settings (only what differs from the defaults). Operator only."""
    from mu.sandbox.grants import _require_operator

    _require_operator(actor)
    if not session or session == DEFAULTS_KEY:
        raise SessionAccessError("session name is required")
    clean = validate(access)
    base = defaults().to_dict()
    _write(session, {k: v for k, v in clean.to_dict().items() if v != base[k]})
    return clean


def set_defaults(access: SessionAccess, *, actor: str) -> SessionAccess:
    """Store the defaults for every session (``DEFAULT_FIELDS`` only). Operator only."""
    from mu.sandbox.grants import _require_operator

    _require_operator(actor)
    clean = validate(access)
    builtin = SessionAccess().to_dict()
    _write(DEFAULTS_KEY, {k: getattr(clean, k) for k in DEFAULT_FIELDS if getattr(clean, k) != builtin[k]})
    return defaults()


def scope_of(folder_context) -> Optional[str]:
    return getattr(folder_context, "grant_scope", None) or None
