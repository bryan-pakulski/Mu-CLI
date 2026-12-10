"""Standing per-workspace sandbox opt-ins, set by the operator in Settings.

A workspace folder may name environment variables to pass into its sandbox
(values are read from the host at command time) and extra host paths to bind
read-only (for example an orchestration config directory). The AI cannot change
these: there is no tool for them, and the store lives under Mu's control
directory, which ``check_bounds`` refuses to every non-container session.

Refused always: provider keys, secret-denylist paths, ``/``, ``$HOME`` and Mu's
own state directory.
"""

from __future__ import annotations

import json
import os
import re
import threading
from dataclasses import dataclass, field
from typing import Dict, Iterable, List

from mu.sandbox.profile import PROVIDER_KEY_NAMES
from mu.security.secret_paths import CREDENTIAL_DIR_NAMES, is_denied_path

_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_LOCK = threading.Lock()


class OptInError(ValueError):
    """An opt-in that is never allowed."""


@dataclass
class WorkspaceOptIns:
    env: List[str] = field(default_factory=list)
    ro_paths: List[str] = field(default_factory=list)
    # PCI addresses (mu/sandbox/devices.py): GPUs and accelerators the sandbox may use.
    pci_devices: List[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {"env": list(self.env), "ro_paths": list(self.ro_paths), "pci_devices": list(self.pci_devices)}


def control_dir() -> str:
    """Mu's sandbox control state; never reachable by tools or sandboxes."""
    from utils import config

    return os.path.realpath(os.path.join(config.HISTORY_DIR, "sandbox"))


def _store_path() -> str:
    return os.path.join(control_dir(), "workspace_optins.json")


def _mu_home() -> str:
    from utils import config

    return os.path.realpath(config.HISTORY_DIR)


def _key(folder: str) -> str:
    return os.path.realpath(os.path.expanduser(folder))


def validate(optins: WorkspaceOptIns) -> WorkspaceOptIns:
    env: List[str] = []
    for name in optins.env:
        name = str(name).strip()
        if not _ENV_NAME.match(name):
            raise OptInError(f"not an environment variable name: {name!r}")
        if name in PROVIDER_KEY_NAMES:
            raise OptInError(f"provider credentials are never passed into a sandbox: {name}")
        if name not in env:
            env.append(name)
    home = os.path.realpath(os.path.expanduser("~"))
    paths: List[str] = []
    for raw in optins.ro_paths:
        path = os.path.realpath(os.path.expanduser(str(raw).strip()))
        if not os.path.isabs(path) or path in ("/", home):
            raise OptInError(f"refusing to expose {path} to a sandbox")
        mu_home = _mu_home()
        if path == mu_home or path.startswith(mu_home + os.sep) or mu_home.startswith(path + os.sep):
            raise OptInError(f"refusing to expose Mu's state directory: {path}")
        denied, reason = is_denied_path(path)
        if denied or any(part in CREDENTIAL_DIR_NAMES for part in path.split(os.sep)):
            raise OptInError(f"refusing to expose a secret location: {path} ({reason or 'credential directory'})")
        if path not in paths:
            paths.append(path)
    from mu.sandbox.devices import DeviceError, normalize

    pci: List[str] = []
    for raw in optins.pci_devices:
        try:
            address = normalize(raw)
        except DeviceError as exc:
            raise OptInError(str(exc)) from exc
        if address not in pci:
            pci.append(address)
    return WorkspaceOptIns(env=env, ro_paths=paths, pci_devices=pci)


# Set by the sandbox itself, so offering them as opt-ins would only confuse.
_SANDBOX_OWNED_ENV = frozenset({"PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "OLDPWD", "SHLVL", "_", "TMPDIR"})


def env_name_choices() -> List[str]:
    """Names (never values) of this machine's variables that could be opted in."""
    return sorted(
        name for name in os.environ
        if _ENV_NAME.match(name) and name not in PROVIDER_KEY_NAMES and name not in _SANDBOX_OWNED_ENV
    )


def session_folders(sessions_root: str) -> List[str]:
    """Workspace folders attached to saved sessions, most common first.

    ``folder_context`` is saved before the history (manager.py), so only the head of
    each ``session.json`` is read.
    """
    counts: Dict[str, int] = {}
    decoder = json.JSONDecoder()
    try:
        names = os.listdir(sessions_root)
    except OSError:
        return []
    for name in names:
        try:
            with open(os.path.join(sessions_root, name, "session.json"), encoding="utf-8") as handle:
                head = handle.read(2 * 1024 * 1024)
            colon = head.index(":", head.index('"folder_context"'))
            start = colon + 1
            while head[start:start + 1].isspace():
                start += 1
            value, _ = decoder.raw_decode(head, start)
        except (OSError, ValueError):
            continue
        folders = value.get("folders") if isinstance(value, dict) else None
        for folder in folders or []:
            if isinstance(folder, str) and os.path.isabs(folder):
                counts[folder] = counts.get(folder, 0) + 1
    return sorted(counts, key=lambda f: (-counts[f], f))


def load_all() -> Dict[str, WorkspaceOptIns]:
    try:
        with open(_store_path(), encoding="utf-8") as handle:
            raw = json.load(handle)
    except FileNotFoundError:
        return {}
    return {
        folder: WorkspaceOptIns(env=list(v.get("env", [])), ro_paths=list(v.get("ro_paths", [])),
                                pci_devices=list(v.get("pci_devices", [])))
        for folder, v in (raw or {}).items()
    }


def set_for(folder: str, optins: WorkspaceOptIns) -> WorkspaceOptIns:
    """Validate and store ``folder``'s opt-ins (empty opt-ins remove the entry)."""
    clean = validate(optins)
    with _LOCK:
        data = {k: v.to_dict() for k, v in load_all().items()}
        if clean.env or clean.ro_paths or clean.pci_devices:
            data[_key(folder)] = clean.to_dict()
        else:
            data.pop(_key(folder), None)
        os.makedirs(control_dir(), mode=0o700, exist_ok=True)
        tmp = _store_path() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(data, handle, indent=2, sort_keys=True)
        os.replace(tmp, _store_path())
    return clean


def for_folders(folders: Iterable[str]) -> WorkspaceOptIns:
    """Merged opt-ins for a session's attached folders, re-validated on use."""
    stored = load_all()
    merged = WorkspaceOptIns()
    for folder in folders:
        entry = stored.get(_key(folder))
        if entry:
            merged.env += [n for n in entry.env if n not in merged.env]
            merged.ro_paths += [p for p in entry.ro_paths if p not in merged.ro_paths]
            merged.pci_devices += [d for d in entry.pci_devices if d not in merged.pci_devices]
    return validate(merged)


__all__ = ["OptInError", "WorkspaceOptIns", "control_dir", "for_folders", "load_all", "set_for", "validate"]
