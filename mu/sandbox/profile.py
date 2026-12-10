"""Declarative description of what a sandboxed command may see and do."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

# Mu's own provider credentials never enter a sandbox, even when named.
PROVIDER_KEY_NAMES = frozenset(
    {"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"}
)

# Read-only system view. Everything else under / is an empty tmpfs.
SYSTEM_RO_PATHS = ("/usr", "/opt")
# Top-level system paths mirrored from the host (symlink or read-only bind; see runner).
SYSTEM_SYMLINKS = (("usr/bin", "/bin"), ("usr/sbin", "/sbin"), ("usr/lib", "/lib"),
                   ("usr/lib64", "/lib64"), ("usr/lib32", "/lib32"), ("usr/libx32", "/libx32"))
ETC_RO_PATHS = (
    "/etc/resolv.conf", "/etc/hosts", "/etc/host.conf", "/etc/gai.conf", "/etc/nsswitch.conf",
    "/etc/passwd", "/etc/group", "/etc/localtime", "/etc/os-release",
    "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d",
    "/etc/ssl", "/etc/ca-certificates", "/etc/pki",
)


NETWORK_MODES = ("none", "egress")


class ProfileError(ValueError):
    """The profile asks for something the sandbox never grants."""


@dataclass(frozen=True)
class Limits:
    cpu_seconds: Optional[int] = 600  # None: wall-clock timeout only
    file_size_mb: Optional[int] = 2048  # None: no per-file size limit
    open_files: int = 4096
    address_space_mb: Optional[int] = None  # off: JITs reserve large virtual ranges


@dataclass
class SandboxProfile:
    """Host paths are bound at their real locations so paths match outside and in."""

    cwd: str
    home_dir: str  # private host directory mounted over the real $HOME path
    rw_binds: List[str] = field(default_factory=list)
    ro_binds: List[str] = field(default_factory=list)
    env: Dict[str, str] = field(default_factory=dict)
    network: str = "none"  # "none" or "egress" (pasta: internet only, no host/LAN)
    # Read-only toolchains: secret locations from the denylist are masked, but the
    # trees are not walked (they are large and never hold workspace secrets).
    toolchain_binds: List[str] = field(default_factory=list)
    limits: Limits = field(default_factory=Limits)
    host_home: str = field(default_factory=lambda: os.path.expanduser("~"))
    # Access grants this profile applies; work started under it ends when any of them ends.
    grant_ids: List[str] = field(default_factory=list)
    # Port grants: (port inside the sandbox, host loopback port). Egress only.
    forward_ports: List[Tuple[int, int]] = field(default_factory=list)
    # Host grants: names the sandbox's /etc/hosts points at its own loopback, where the
    # granted port is forwarded to that grant's relay.
    host_aliases: List[str] = field(default_factory=list)
    # PCI devices (GPUs, accelerators) the operator opted in: addresses like 0000:04:00.0.
    pci_devices: List[str] = field(default_factory=list)

    def validate(self) -> None:
        blocked = sorted(PROVIDER_KEY_NAMES & set(self.env))
        if blocked:
            raise ProfileError(f"provider credentials are never passed into a sandbox: {', '.join(blocked)}")
        if self.network not in NETWORK_MODES:
            raise ProfileError(f"unsupported sandbox network mode: {self.network}")
        roots = [*self.rw_binds, *self.ro_binds, *self.toolchain_binds]
        for path in roots:
            real = os.path.realpath(path)
            if real in ("/", os.path.realpath(self.host_home)):
                raise ProfileError(f"refusing to expose {real} to a sandbox")
        if not any(_within(self.cwd, r) for r in [*roots, self.home_dir]):
            raise ProfileError(f"working directory {self.cwd} is not inside the sandbox")


def _within(child: str, parent: str) -> bool:
    child, parent = os.path.realpath(child), os.path.realpath(parent)
    return child == parent or child.startswith(parent.rstrip("/") + "/")


__all__ = ["ETC_RO_PATHS", "Limits", "NETWORK_MODES", "PROVIDER_KEY_NAMES", "ProfileError", "SandboxProfile",
           "SYSTEM_RO_PATHS", "SYSTEM_SYMLINKS"]
