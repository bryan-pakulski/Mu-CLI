"""Sandbox health: one snapshot of every component the session sandbox needs.

Each check reports ``ok``, ``warn`` or ``fail`` with a detail line and a fix
hint. Capability flags are derived from the checks, so a session that is
missing a component fails closed and can say exactly why. The snapshot is
cached; ``refresh()`` re-probes the host (and clears the runner's cached probe,
so installing bwrap takes effect without a restart).
"""

from __future__ import annotations

import ctypes
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from dataclasses import asdict, dataclass, field
from typing import Callable, Dict, List, Optional

from mu.sandbox import runner
from mu.sandbox.profile import SandboxProfile
from mu.sandbox.safe_fs import SafeRoot, openat2_available
from mu.sandbox.seccomp import seccomp_available

OK, WARN, FAIL = "ok", "warn", "fail"
# Not run because an earlier check failed; the earlier check is the problem to fix.
BLOCKED = "blocked"

CAPABILITY_LABELS = {
    "file_tools": ("File tools work", "File tools off"),
    "bash": ("Shell works", "Shell off"),
    "network": ("Internet works; your computer and local network stay blocked", "Network off"),
    "ssh": ("SSH works through your agent", "SSH off"),
    "docker": ("Docker works through an access grant", "Docker off"),
    "display": ("Virtual screen works", "Virtual screen off"),
}


@dataclass(frozen=True)
class Check:
    id: str
    title: str
    status: str
    detail: str
    fix: str = ""


@dataclass(frozen=True)
class Capability:
    available: bool
    reason: str = ""
    cause: str = ""  # id of the check to fix


@dataclass
class Snapshot:
    checked_at: float
    checks: List[Check]
    capabilities: Dict[str, Capability] = field(default_factory=dict)

    @property
    def status(self) -> str:
        states = {c.status for c in self.checks}
        return FAIL if FAIL in states else WARN if WARN in states else OK

    def problems(self) -> List[Dict]:
        """One entry per root cause, with what it turns off and how to fix it.

        Checks that are only blocked by an earlier failure are not listed; their cause is.
        Warnings that turn nothing off (e.g. hidden toolchains) are listed after failures.
        """
        by_id = {c.id: c for c in self.checks}
        affects: Dict[str, List[str]] = {}
        for name, cap in self.capabilities.items():
            if not cap.available and cap.cause:
                affects.setdefault(cap.cause, []).append(name)
        out = []
        for c in self.checks:
            if c.status in (OK, BLOCKED) or (c.status == FAIL and c.id not in affects and not c.fix):
                continue
            turned_off = affects.get(c.id, [])
            out.append({
                "check": c.id,
                "title": c.title,
                "detail": c.detail,
                "fix": c.fix,
                "command": _command_in(c.fix),
                "affects": turned_off,
                "severity": FAIL if turned_off else WARN,
            })
        for cause, names in affects.items():  # a cause not among the checks (defensive)
            if cause not in by_id:
                out.append({"check": cause, "title": cause, "detail": "", "fix": "", "command": "",
                            "affects": names, "severity": FAIL})
        return sorted(out, key=lambda p: p["severity"] != FAIL)

    def headline(self) -> str:
        off = [CAPABILITY_LABELS[k][1].replace(" off", "").lower()
               for k, c in self.capabilities.items() if not c.available]
        if not off:
            return "Everything works."
        return f"{_join(off).capitalize()} {'is' if len(off) == 1 else 'are'} off. Fix below, then check again."

    def to_dict(self) -> Dict:
        return {
            "checked_at": self.checked_at,
            "status": self.status,
            "headline": self.headline(),
            "problems": self.problems(),
            "checks": [asdict(c) for c in self.checks],
            "capabilities": {
                k: dict(asdict(v), label=CAPABILITY_LABELS[k][0 if v.available else 1])
                for k, v in self.capabilities.items()
            },
        }


def _join(items: List[str]) -> str:
    return items[0] if len(items) == 1 else ", ".join(items[:-1]) + " and " + items[-1]


def _command_in(fix: str) -> str:
    """The first `command` quoted in a fix hint, for a copy button."""
    match = re.search(r"`([^`]+)`", fix or "")
    return match.group(1) if match else ""


def _which(name: str) -> Optional[str]:
    return shutil.which(name)


def _check_bwrap() -> Check:
    path = runner._bwrap()
    if not path:
        return Check("bwrap", "Bubblewrap", FAIL, "bwrap is not installed",
                     "Install bubblewrap (e.g. `pacman -S bubblewrap` or `apt install bubblewrap`).")
    return Check("bwrap", "Bubblewrap", OK, path)


def _check_userns(bwrap_ok: bool) -> Check:
    title = "User namespaces"
    if not bwrap_ok:
        return Check("userns", title, BLOCKED, "waiting on Bubblewrap")
    reason = runner.unavailable_reason()
    if reason and reason.startswith("seccomp"):
        return Check("userns", title, BLOCKED, "waiting on the seccomp filter")
    if reason and "user namespaces" in reason:
        return Check("userns", title, FAIL, reason,
                     "Enable unprivileged user namespaces (sysctl kernel.unprivileged_userns_clone=1).")
    if reason and "probe failed" in reason:
        return Check("userns", title, FAIL, reason)
    return Check("userns", title, OK, "unprivileged user namespaces work")


def _check_seccomp() -> Check:
    reason = seccomp_available()
    if reason:
        return Check("seccomp", "Seccomp filter", FAIL, reason, "Install libseccomp.")
    return Check("seccomp", "Seccomp filter", OK, "deny-list filter compiles")


def _check_openat2() -> Check:
    if not openat2_available():
        return Check("openat2", "Confined file access", FAIL,
                     "openat2(RESOLVE_BENEATH) is unavailable", "Linux 5.6 or newer is required.")
    return Check("openat2", "Confined file access", OK, "openat2 RESOLVE_BENEATH works")


def _check_smoke(ready: bool) -> Check:
    title = "Sandbox smoke run"
    if not ready:
        return Check("smoke", title, BLOCKED, "waiting on the checks above")
    with tempfile.TemporaryDirectory(prefix="mu-health-") as base:
        work = os.path.join(base, "work")
        os.makedirs(work)
        # A host file beside the bind (not inside it) must stay invisible.
        canary = os.path.join(base, "canary")
        with open(canary, "w", encoding="utf-8") as handle:
            handle.write("host-canary")
        profile = SandboxProfile(cwd=work, home_dir=os.path.join(base, "home"), rw_binds=[work])
        probe = f"echo sandbox-ok; cat {canary} ../canary 2>/dev/null | grep -q host-canary && echo leak-etc"
        try:
            result = runner.run(profile, probe, timeout=15)
        except (runner.SandboxUnavailable, subprocess.TimeoutExpired, OSError) as exc:
            return Check("smoke", title, FAIL, f"sandbox did not run: {exc}")
    out = result.stdout or ""
    if "sandbox-ok" not in out:
        return Check("smoke", title, FAIL, f"command failed (exit {result.returncode})")
    if "leak-etc" in out:
        return Check("smoke", title, FAIL, "escape probe reached host files outside the binds")
    return Check("smoke", title, OK, "command ran; escape probe refused")


def _check_pasta() -> Check:
    path = _which("pasta")
    if not path:
        return Check("pasta", "Network (pasta)", WARN, "passt/pasta is not installed; sandboxes have no network",
                     "Install passt (e.g. `pacman -S passt` or `apt install passt`).")
    return Check("pasta", "Network (pasta)", OK, path)


def _primary_ipv4() -> Optional[str]:
    """The host's outward IPv4 address (no packet is sent)."""
    import socket

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))
            return s.getsockname()[0]
    except OSError:
        return None


def _check_egress(ready: bool) -> Check:
    """Run a real egress sandbox: host and private addresses must be unreachable.

    A listener on every host interface stands in for Mu or any local service. Reaching
    it through loopback or the host's LAN address fails the check. No internet is only
    a warning, since the host may simply be offline.
    """
    import socket

    title = "Network lockdown"
    if not ready:
        return Check("egress", title, BLOCKED, "waiting on the sandbox and pasta")
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("0.0.0.0", 0))
    listener.listen(4)
    port = listener.getsockname()[1]
    targets = {"loopback": "127.0.0.1"}
    lan = _primary_ipv4()
    if lan and not lan.startswith("127."):
        targets["lan"] = lan
    probe = "; ".join(
        f"timeout 3 bash -c '</dev/tcp/{addr}/{port}' 2>/dev/null && echo reach-{name}"
        for name, addr in targets.items()
    )
    probe += "; timeout 8 bash -c '</dev/tcp/example.com/443' 2>/dev/null && echo internet-ok"
    try:
        with tempfile.TemporaryDirectory(prefix="mu-health-") as base:
            work = os.path.join(base, "work")
            os.makedirs(work)
            profile = SandboxProfile(cwd=work, home_dir=os.path.join(base, "home"),
                                     rw_binds=[work], network="egress")
            result = runner.run(profile, probe, timeout=30)
    except (runner.SandboxUnavailable, subprocess.TimeoutExpired, OSError) as exc:
        return Check("egress", title, FAIL, f"sandbox network did not start: {exc}",
                     "Check that pasta works for your user (`pasta --version`).")
    finally:
        listener.close()
    out = result.stdout or ""
    if result.returncode == runner.NETNS_SETUP_FAILED:
        return Check("egress", title, FAIL, "could not block private networks in the sandbox",
                     "Update passt/pasta; Mu needs to add routes inside its network namespace.")
    leaked = [name for name in targets if f"reach-{name}" in out]
    if leaked:
        return Check("egress", title, FAIL, f"sandbox reached the host via {', '.join(leaked)}",
                     "Report this: the network lockdown is not working on this host.")
    if "internet-ok" not in out:
        return Check("egress", title, WARN, "host and private networks blocked; no internet from the sandbox",
                     "Check this computer's internet connection and DNS.")
    return Check("egress", title, OK, "internet reachable; host and private networks blocked")


def _check_toolchains(path_env: Optional[str] = None, home: Optional[str] = None) -> Check:
    """Which of the user's PATH tools workspace shells can see (read-only).

    Only dot-dirs under ``$HOME`` (``~/.pyenv``, ``~/.cargo`` …) are shared; a PATH entry
    elsewhere in the home folder (``~/bin``, a project folder) is left out on purpose,
    so it is reported as a warning with the way to share it.
    """
    from mu.sandbox.workspace import toolchain_paths

    title = "Toolchains"
    home = os.path.realpath(home or os.path.expanduser("~"))
    roots = toolchain_paths(path_env, home)
    missing = []
    for entry in (path_env if path_env is not None else os.environ.get("PATH", "")).split(os.pathsep):
        real = os.path.realpath(os.path.expanduser(entry)) if entry else ""
        if not real.startswith(home + os.sep) or not os.path.isdir(real):
            continue
        if not any(real == r or real.startswith(r + os.sep) for r in roots) and real not in missing:
            missing.append(real)
    shared = ", ".join("~/" + os.path.relpath(r, home) for r in roots) or "none from your home folder"
    if missing:
        hidden = ", ".join("~/" + os.path.relpath(m, home) for m in missing)
        return Check("toolchains", title, WARN, f"shared read-only: {shared}; not visible: {hidden}",
                     "Add those folders as read-only workspace opt-ins in Settings → Sandbox.")
    return Check("toolchains", title, OK, f"shared read-only: {shared}")


def _check_docker() -> Check:
    """A Docker engine socket a docker grant can share."""
    from mu.sandbox import docker_socket

    probe = docker_socket.find()
    if probe.socket is None:
        return Check("docker", "Docker engine", WARN, f"{probe.problem}. Docker grants are unavailable",
                     "Start Docker and make sure your user can reach its socket (the docker group), "
                     "then re-run the checks.")
    return Check("docker", "Docker engine", OK, f"engine answers at {probe.socket}")


def _display_missing() -> Dict[str, str]:
    """What the virtual screen needs and this computer lacks: name -> apt package."""
    missing = {name: package for name, package in (("Xvfb", "xvfb"), ("ffmpeg", "ffmpeg")) if not _which(name)}
    for library, package in (("libX11.so.6", "libx11-6"), ("libXtst.so.6", "libxtst6")):
        try:
            ctypes.CDLL(library)
        except OSError:
            missing[library] = package
    return missing


def _check_display(ready: bool) -> Check:
    """Start a real virtual screen in the sandbox, as ``display_start`` does.

    Optional, so a problem is a warning; it still turns the virtual screen off.
    """
    from mu.sandbox import display

    title = "Virtual screen"
    missing = _display_missing()
    if missing:
        return Check("display", title, WARN, f"not installed: {', '.join(missing)}",
                     f"Run `sudo apt install {' '.join(missing.values())}`, then re-run the checks.")
    if not ready:
        return Check("display", title, BLOCKED, "waiting on the sandbox")
    try:
        with tempfile.TemporaryDirectory(prefix="mu-health-") as base:
            work = os.path.join(base, "work")
            os.makedirs(work)
            profile = SandboxProfile(cwd=work, home_dir=os.path.join(base, "home"), rw_binds=[work])
            screen = display.Display("sleep 30", width=320, height=240, cwd=work, profile=profile)
            try:
                screen.capture("snapshot", "image/png", 15)
            finally:
                screen.close()
    except (display.DisplayError, runner.SandboxUnavailable, subprocess.TimeoutExpired, OSError) as exc:
        return Check("display", title, WARN, f"did not start in the sandbox: {exc}")
    return Check("display", title, OK, "started in the sandbox and took a screenshot")


def _check_ssh_agent() -> Check:
    """An agent SSH grants can share: found, owned by this user, answering, holding keys."""
    from mu.sandbox import ssh_agent

    title = "SSH agent"
    probe = ssh_agent.find()
    if probe.agent is None:
        why = "; ".join(probe.problems) or "no agent socket found"
        return Check("ssh_agent", title, WARN, f"no ssh-agent: {why}. SSH grants are unavailable",
                     ssh_agent.SETUP_STEPS)
    agent = probe.agent
    where = f"{agent.socket} (via {agent.source})"
    if agent.keys == 0:
        return Check("ssh_agent", title, WARN, f"agent at {where} holds no keys",
                     "Run `ssh-add` (or set `AddKeysToAgent yes` in your ssh config), then re-run the checks.")
    return Check("ssh_agent", title, OK, f"{agent.keys} key(s) loaded in {where}")


def _check_scratch(sessions_dir: Optional[str]) -> Check:
    title = "Session storage"
    if not sessions_dir:
        return Check("scratch", title, WARN, "sessions folder unknown")
    try:
        os.makedirs(sessions_dir, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=sessions_dir, prefix=".health-") as probe:
            with SafeRoot(probe) as root:
                root.write_bytes("probe", b"ok")
                if root.read_bytes("probe") != b"ok":
                    raise OSError("read-back mismatch")
    except Exception as exc:  # any failure here means scratch is unusable
        return Check("scratch", title, FAIL, f"cannot write session scratch: {exc}")
    free = shutil.disk_usage(sessions_dir).free
    if free < 1 << 30:
        return Check("scratch", title, WARN, f"only {free >> 20} MiB free", "Free disk space.")
    return Check("scratch", title, OK, f"writable; {free >> 30} GiB free")


def _capabilities(checks: Dict[str, Check]) -> Dict[str, Capability]:
    def need(*ids: str) -> Capability:
        for cid in ids:
            c = checks[cid]
            if c.status == FAIL:
                return Capability(False, f"{c.title}: {c.detail}", cause=cid)
        return Capability(True)

    def off(cid: str) -> Capability:
        c = checks[cid]
        return Capability(False, f"{c.title}: {c.detail}", cause=cid)

    caps = {"file_tools": need("openat2", "scratch"), "bash": need("openat2", "bwrap", "userns", "seccomp", "smoke")}
    pasta = checks["pasta"]
    if not caps["bash"].available:
        caps["network"] = caps["bash"]  # same root cause as the shell
    elif pasta.status != OK:
        caps["network"] = off("pasta")
    elif checks["egress"].status == FAIL:
        # A lockdown that doesn't hold turns network off rather than running open.
        caps["network"] = off("egress")
    else:
        caps["network"] = Capability(True)
    agent = checks["ssh_agent"]
    caps["ssh"] = caps["bash"] if not caps["bash"].available else (
        Capability(True) if agent.status == OK else off("ssh_agent"))
    caps["docker"] = caps["bash"] if not caps["bash"].available else (
        Capability(True) if checks["docker"].status == OK else off("docker"))
    caps["display"] = caps["bash"] if not caps["bash"].available else (
        Capability(True) if checks["display"].status == OK else off("display"))
    return caps


def _sessions_dir() -> str:
    from mu.session.manager import _history_dir

    return os.path.join(_history_dir(), "sessions")


def collect(sessions_dir: Optional[str] = None) -> Snapshot:
    """Probe the host now. Clears the runner's cached probe first."""
    runner.unavailable_reason.cache_clear()
    bwrap = _check_bwrap()
    checks = [bwrap, _check_userns(bwrap.status == OK), _check_seccomp(), _check_openat2()]
    ready = all(c.status == OK for c in checks)
    smoke = _check_smoke(ready)
    pasta = _check_pasta()
    checks += [smoke, pasta, _check_egress(smoke.status == OK and pasta.status == OK), _check_toolchains(),
               _check_ssh_agent(), _check_docker(), _check_display(smoke.status == OK),
               _check_scratch(sessions_dir if sessions_dir is not None else _sessions_dir())]
    by_id = {c.id: c for c in checks}
    return Snapshot(checked_at=time.time(), checks=checks, capabilities=_capabilities(by_id))


_lock = threading.Lock()
_snapshot: Optional[Snapshot] = None
_listeners: List[Callable[[Snapshot], None]] = []


def snapshot() -> Snapshot:
    """The cached snapshot, probing on first use."""
    global _snapshot
    with _lock:
        if _snapshot is None:
            _snapshot = collect()
        return _snapshot


def refresh() -> Snapshot:
    """Re-probe and notify listeners (GUI SSE, terminal)."""
    global _snapshot
    fresh = collect()
    with _lock:
        _snapshot = fresh
        listeners = list(_listeners)
    for listener in listeners:
        listener(fresh)
    return fresh


def subscribe(listener: Callable[[Snapshot], None]) -> None:
    with _lock:
        _listeners.append(listener)


def capability(name: str) -> Capability:
    return snapshot().capabilities.get(name, Capability(False, f"unknown capability {name}"))


__all__ = ["Capability", "Check", "Snapshot", "capability", "collect", "refresh", "snapshot", "subscribe"]
