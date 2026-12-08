"""Sandbox profiles for session shells (chat and workspace).

Workspace shells see the attached folders read-write, user toolchains read-only
(``~/.pyenv``, ``~/.cargo`` …, taken from the host ``PATH``), ``~/.gitconfig``
read-only, and a private home under the session directory. Chat shells see only
their scratch folder. Both get internet-only egress when the health snapshot
reports the network capability, otherwise no network.

A process that already runs inside an outer boundary (a job container) calls
:func:`declare_outer_boundary`; its shells then run unwrapped, like container
sessions, instead of nesting bwrap.
"""

from __future__ import annotations

import os
from typing import Any, List, Optional

from mu.sandbox.optins import for_folders
from mu.sandbox.profile import Limits, SandboxProfile

_outer_boundary = False

# Read-only extras from the real home that builds commonly need. Secrets are never here.
HOME_RO_FILES = (".gitconfig", ".config/git")
# Toolchain roots whose sibling trees the tools also need.
_TOOLCHAIN_COMPANIONS = {".cargo": (".rustup",)}
# Under ~/.local only these are toolchain content; ~/.local/share holds app state.
_LOCAL_PARTS = ("bin", "lib")


def declare_outer_boundary() -> None:
    """This process is already confined (e.g. a job container): don't nest bwrap."""
    global _outer_boundary
    _outer_boundary = True


def outer_boundary() -> bool:
    return _outer_boundary


def toolchain_paths(path_env: Optional[str] = None, home: Optional[str] = None) -> List[str]:
    """Read-only toolchain roots under ``$HOME`` derived from ``PATH`` entries."""
    home = os.path.realpath(home or os.path.expanduser("~"))
    mucli = os.path.realpath(os.path.expanduser(os.environ.get("MUCLI_HOME", "~/.mucli")))
    roots: List[str] = []
    for entry in (path_env if path_env is not None else os.environ.get("PATH", "")).split(os.pathsep):
        if not entry:
            continue
        real = os.path.realpath(os.path.expanduser(entry))
        if not real.startswith(home + os.sep):
            continue  # system paths are already visible read-only
        top = os.path.relpath(real, home).split(os.sep)[0]
        if top in ("", ".", "..") or not top.startswith("."):
            continue  # only dot-dirs: never project or document folders in $HOME
        candidates = (
            [os.path.join(home, top, part) for part in _LOCAL_PARTS]
            if top == ".local"
            else [os.path.join(home, top)]
            + [os.path.join(home, c) for c in _TOOLCHAIN_COMPANIONS.get(top, ())]
        )
        for candidate in candidates:
            if os.path.isdir(candidate) and candidate not in roots and candidate != mucli:
                roots.append(candidate)
    return roots


def _sandbox_path(toolchains: List[str], path_env: Optional[str] = None) -> str:
    """Host ``PATH`` entries that exist inside the sandbox, in host order."""
    visible = [*toolchains, "/usr", "/opt"]
    kept: List[str] = []
    for entry in (path_env if path_env is not None else os.environ.get("PATH", "")).split(os.pathsep):
        real = os.path.realpath(os.path.expanduser(entry)) if entry else ""
        if real and any(real == v or real.startswith(v + os.sep) for v in visible) and entry not in kept:
            kept.append(entry)
    for default in ("/usr/local/bin", "/usr/bin"):
        if default not in kept:
            kept.append(default)
    return os.pathsep.join(kept)


def _network() -> str:
    from mu.sandbox import health

    return "egress" if health.capability("network").available else "none"


def _locale_env() -> dict:
    return {k: os.environ[k] for k in ("LANG", "LC_ALL", "TZ") if os.environ.get(k)}


def workspace_profile(folders: List[str], cwd: str, home_dir: str) -> SandboxProfile:
    home = os.path.expanduser("~")
    toolchains = toolchain_paths()
    ro_files = [os.path.join(home, p) for p in HOME_RO_FILES if os.path.exists(os.path.join(home, p))]
    # Operator opt-ins from Settings (mu/sandbox/optins.py), re-validated on every command.
    optins = for_folders(folders)
    passed_env = {name: os.environ[name] for name in optins.env if name in os.environ}
    return SandboxProfile(
        cwd=cwd,
        home_dir=home_dir,
        rw_binds=[os.path.realpath(f) for f in folders],
        ro_binds=[p for p in optins.ro_paths if os.path.exists(p)],
        toolchain_binds=[*toolchains, *ro_files],
        env={**passed_env, "PATH": _sandbox_path(toolchains), **_locale_env()},
        network=_network(),
        # Builds and test suites run long; the wall-clock timeout bounds them.
        limits=Limits(cpu_seconds=None, file_size_mb=None),
    )


def chat_profile(scratch: str, cwd: str) -> SandboxProfile:
    return SandboxProfile(
        cwd=cwd,
        home_dir=os.path.join(os.path.dirname(scratch), "sandbox-home"),
        rw_binds=[scratch],
        env=_locale_env(),
        network=_network(),
        limits=Limits(file_size_mb=None),
    )


def shell_profile(folder_context: Any, session_type: str, workdir: str) -> Optional[SandboxProfile]:
    """The profile a session shell runs under; ``None`` means run unwrapped.

    Raises ``SandboxUnavailable`` when the session needs a sandbox the host
    cannot provide: shells never fall back to running unconfined.
    """
    from mu.sandbox import runner
    from mu.sandbox.scratch import ensure_scratch, scratch_root
    from mu.tools.capabilities import normalize_session_type

    from mu.sandbox import session_access

    kind = normalize_session_type(session_type)
    if kind in ("container", "orchestration") or _outer_boundary:
        return None
    access = session_access.get(session_access.scope_of(folder_context) or "")
    if access.unconfined and kind == "workspace":
        # Operator-only switch for working on Mu itself; shown in the Access panel.
        return None
    reason = runner.unavailable_reason()
    if reason:
        raise runner.SandboxUnavailable(reason)
    cwd = os.path.realpath(workdir)
    if kind == "chat":
        scratch = scratch_root(folder_context)
        if not scratch:
            raise runner.SandboxUnavailable("chat session has no scratch folder")
        profile = chat_profile(ensure_scratch(scratch), cwd)
    else:
        folders = list(getattr(folder_context, "folders", None) or [])
        home_dir = getattr(folder_context, "sandbox_home", None) or os.path.join(
            os.path.expanduser(os.environ.get("MUCLI_HOME", "~/.mucli")), "sandbox-home", "_unnamed"
        )
        profile = workspace_profile(folders, cwd, home_dir)
    return apply_grants(apply_session_access(profile, access), folder_context)


def apply_session_access(profile: SandboxProfile, access) -> SandboxProfile:
    """Add this session's own settings (mu/sandbox/session_access.py) to ``profile``."""
    if not access.network:
        profile.network = "none"
    profile.ro_binds = [*profile.ro_binds, *(p for p in access.ro_paths if os.path.exists(p))]
    passed = {name: os.environ[name] for name in access.env if name in os.environ}
    profile.env = {**passed, **profile.env}
    return profile


def apply_grants(profile: SandboxProfile, folder_context: Any) -> SandboxProfile:
    """Add the session's active access grants (mu/sandbox/grants.py) to ``profile``.

    Grants are read on every command, so an expired or revoked grant is gone from the
    next one. ``ssh`` binds the agent socket and read-only ``config``/``known_hosts``
    only; private keys never enter the sandbox.
    """
    from mu.sandbox import grants

    for grant in grants.STORE.active(grants.scope_of(folder_context)):
        if grant.kind == "path":
            (profile.rw_binds if grant.mode == "rw" else profile.ro_binds).append(grant.target)
        elif grant.kind == "ssh":
            try:
                ssh = grants.ssh_binds()
            except grants.GrantError:
                continue  # no agent right now: the grant applies once one is running
            profile.rw_binds.append(ssh["socket"])
            profile.ro_binds.extend(ssh["files"])
            profile.env.update(ssh["env"])
        elif grant.kind == "port":
            if profile.network != "egress":
                continue  # no sandbox network on this host: nothing to forward into
            from mu.sandbox import mu_proxy

            port = int(grant.target)
            if mu_proxy.is_mu_port(port):
                # Never Mu itself: a read-only listener that tags requests with the grant.
                profile.forward_ports.append((port, mu_proxy.proxy_for(grant).port))
            else:
                profile.forward_ports.append((port, port))
        else:
            continue
        profile.grant_ids.append(grant.id)
    return profile


__all__ = [
    "HOME_RO_FILES",
    "apply_grants",
    "chat_profile",
    "declare_outer_boundary",
    "outer_boundary",
    "shell_profile",
    "toolchain_paths",
    "workspace_profile",
]
