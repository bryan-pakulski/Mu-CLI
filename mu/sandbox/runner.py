"""Run a shell command inside bubblewrap according to a :class:`SandboxProfile`.

The sandbox starts from an empty root. It sees a read-only system (``/usr``,
``/opt``, a minimal ``/etc``), its own ``/proc``, ``/dev`` and ``/tmp``, a
private home directory mounted over the real ``$HOME`` path, and only the
profile's binds at their real paths. Secret-denylist files and directories
under a bind are masked. The environment is cleared, every namespace is
unshared (network is off, or internet-only egress through pasta), capabilities are
dropped, a seccomp deny-list is loaded and resource limits are applied.
When bwrap, user namespaces or seccomp are unavailable, :func:`run` raises
:class:`SandboxUnavailable`: callers fail closed instead of running unconfined.
"""

from __future__ import annotations

import json
import os
import resource
import shutil
import base64
import hashlib
import subprocess
import threading
from dataclasses import dataclass
from functools import lru_cache
from typing import Dict, Iterable, List, Optional, Tuple

from mu.sandbox.profile import ETC_RO_PATHS, SYSTEM_RO_PATHS, SYSTEM_SYMLINKS, SandboxProfile
from mu.sandbox.seccomp import compile_filter, seccomp_available
from mu.security.secret_paths import CREDENTIAL_DIR_NAMES
from mu.tools.shell.process import NONINTERACTIVE_DEFAULTS, terminate_process_group

DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/bin"
_MASK_SCAN_SKIP = {".git", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".tox"}
_MASK_SCAN_LIMIT = 200_000


class SandboxUnavailable(RuntimeError):
    """The host cannot confine commands; sandboxed execution is disabled."""


def _bwrap() -> Optional[str]:
    return shutil.which("bwrap")


@lru_cache(maxsize=1)
def unavailable_reason() -> Optional[str]:
    """``None`` when sandboxed execution works on this host, else why not."""

    bwrap = _bwrap()
    if not bwrap:
        return "bubblewrap (bwrap) is not installed"
    reason = seccomp_available()
    if reason:
        return f"seccomp filter unavailable: {reason}"
    probe = [bwrap, "--unshare-all", "--unshare-user", "--die-with-parent",
             "--ro-bind", "/usr", "/usr", *_symlink_args(), "--", "/usr/bin/true"]
    try:
        result = subprocess.run(probe, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return f"bwrap probe failed: {exc}"
    if result.returncode != 0:
        detail = ((result.stderr or "").strip().splitlines()[-1:] or [f"exit {result.returncode}"])[0]
        if "execvp" in detail or "No such file" in detail:
            # The namespace was created; the program inside couldn't start.
            return f"sandbox started but could not run a program: {detail}"
        return f"unprivileged user namespaces unavailable: {detail}"
    return None


def _symlink_args() -> List[str]:
    """Recreate the host's top-level layout for /bin, /sbin, /lib, /lib64 ….

    Distros differ: Arch points /lib64 at usr/lib, Fedora and Debian at usr/lib64,
    and some keep real directories. Copy what the host has instead of assuming,
    or the dynamic loader isn't found and nothing can run in the sandbox.
    """
    args: List[str] = []
    for _, link in SYSTEM_SYMLINKS:
        if os.path.islink(link):
            args += ["--symlink", os.readlink(link), link]
        elif os.path.isdir(link):
            args += ["--ro-bind", link, link]
    return args


def _is_secret(path: str, name: str) -> bool:
    from mu.security import secret_paths as sp

    return sp.is_denied_basename(name) or sp.is_denied_path(path)[0]


@dataclass(frozen=True)
class _DirScan:
    """One directory's classified entries, valid while its mtime is unchanged."""

    mtime_ns: int
    secret_files: Tuple[str, ...]
    secret_dirs: Tuple[str, ...]
    subdirs: Tuple[str, ...]
    entries: int


# Keyed by real directory path. A directory's mtime changes whenever an entry is
# added, removed or renamed in it, so an unchanged mtime means its names (and so
# their secret classification) are unchanged. Re-scans stat every directory but
# only re-list and re-classify the ones that changed.
_scan_cache: Dict[str, _DirScan] = {}
_scan_lock = threading.Lock()


def _scan_dir(path: str, mtime_ns: int) -> _DirScan:
    secret_files: List[str] = []
    secret_dirs: List[str] = []
    subdirs: List[str] = []
    count = 0
    try:
        entries = list(os.scandir(path))
    except OSError:
        entries = []
    for entry in entries:
        count += 1
        if entry.is_symlink():
            continue  # links resolve inside the sandbox view, never to the host
        if entry.is_dir(follow_symlinks=False):
            if entry.name in CREDENTIAL_DIR_NAMES or _is_secret(entry.path, entry.name):
                secret_dirs.append(entry.path)
            elif entry.name not in _MASK_SCAN_SKIP:
                subdirs.append(entry.path)
        elif _is_secret(entry.path, entry.name):
            secret_files.append(entry.path)
    return _DirScan(mtime_ns, tuple(secret_files), tuple(secret_dirs), tuple(subdirs), count)


_warming: set = set()
_warm_lock = threading.Lock()


def warm_secret_masks(roots: Iterable[str]) -> Optional[threading.Thread]:
    """Fill the mask-scan cache for ``roots`` in the background.

    Called when a session's folders are attached, so the first sandboxed command
    doesn't pay for a cold scan of a large workspace. Roots already being warmed
    are skipped; later scans only re-list directories whose mtime changed.
    """
    from utils.threads import NamedThread

    pending = []
    with _warm_lock:
        for root in roots:
            real = os.path.realpath(root)
            if os.path.isdir(real) and real not in _warming:
                _warming.add(real)
                pending.append(real)
    if not pending:
        return None

    def _warm() -> None:
        try:
            secret_masks(pending)
        except Exception:  # noqa: BLE001 — warming is best effort; commands rescan
            pass
        finally:
            with _warm_lock:
                _warming.difference_update(pending)

    thread = NamedThread(target=_warm, name="mu-mask-warm", daemon=True)
    thread.start()
    return thread


def secret_masks(roots: Iterable[str]) -> Tuple[List[str], List[str]]:
    """Return ``(files, dirs)`` under ``roots`` that must be hidden in the sandbox."""

    files: List[str] = []
    dirs: List[str] = []
    seen = 0
    with _scan_lock:
        for root in roots:
            stack = [os.path.realpath(root)]
            while stack and seen < _MASK_SCAN_LIMIT:
                current = stack.pop()
                try:
                    mtime_ns = os.stat(current, follow_symlinks=False).st_mtime_ns
                except OSError:
                    _scan_cache.pop(current, None)
                    continue
                scan = _scan_cache.get(current)
                if scan is None or scan.mtime_ns != mtime_ns:
                    scan = _scan_dir(current, mtime_ns)
                    _scan_cache[current] = scan
                seen += scan.entries
                files.extend(scan.secret_files)
                dirs.extend(scan.secret_dirs)
                stack.extend(scan.subdirs)
    return files, dirs


def build_argv(profile: SandboxProfile, command: str, *, seccomp_fd: int) -> List[str]:
    bwrap = _bwrap()
    if not bwrap:
        raise SandboxUnavailable("bubblewrap (bwrap) is not installed")
    argv = [bwrap, "--unshare-all", *(["--share-net"] if profile.network == "egress" else []),
            "--unshare-user", "--disable-userns",
            "--die-with-parent", "--new-session", "--cap-drop", "ALL",
            "--hostname", "mu-sandbox", "--clearenv"]
    for path in SYSTEM_RO_PATHS:
        argv += ["--ro-bind-try", path, path]
    argv += _symlink_args()
    for path in ETC_RO_PATHS:
        argv += ["--ro-bind-try", path, path]
    argv += ["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
    if profile.pci_devices:
        from mu.sandbox.devices import access_for

        devices = access_for(profile.pci_devices)
        for node in devices.dev_nodes:
            argv += ["--dev-bind", node, node]
        for path in devices.sys_ro:
            argv += ["--ro-bind", path, path]
    argv += ["--bind", profile.home_dir, profile.host_home]
    for path in profile.rw_binds:
        argv += ["--bind", path, path]
    for path in profile.ro_binds:
        argv += ["--ro-bind", path, path]
    for path in profile.toolchain_binds:
        argv += ["--ro-bind", path, path]
    files, dirs = secret_masks([*profile.rw_binds, *profile.ro_binds])
    tc_files, tc_dirs = denylisted_beneath(profile.toolchain_binds)
    files, dirs = files + tc_files, dirs + tc_dirs
    for path in dirs:
        argv += ["--tmpfs", path, "--remount-ro", path]
    for path in files:
        argv += ["--ro-bind", "/dev/null", path]
    env = {"PATH": DEFAULT_PATH, "HOME": profile.host_home, "LANG": "C.UTF-8", "TERM": "dumb",
           **NONINTERACTIVE_DEFAULTS, **profile.env}
    for key, value in env.items():
        argv += ["--setenv", key, value]
    argv += ["--seccomp", str(seccomp_fd), "--chdir", profile.cwd, "--", "/bin/bash", "-c", command]
    return argv


# pasta closes every inherited descriptor, so the compiled filter travels as a
# base64 argument and is reopened on fd 9 just before bwrap starts.
_SECCOMP_REOPEN_FD = 9
# Runs as the pasta namespace's root: harden routes (fail closed), reopen the seccomp
# filter on fd 9 (pasta closes inherited fds), then exec bwrap, which drops every capability.
# Exit status when the namespace could not be hardened (matches netns_setup.main).
NETNS_SETUP_FAILED = 97
_EGRESS_SHIM = (
    f'/usr/bin/python3 -I "$1" || exit {NETNS_SETUP_FAILED}; shift; '
    f'exec {_SECCOMP_REOPEN_FD}< <(printf %s "$1" | /usr/bin/base64 -d); shift; exec "$@"'
)
_NETNS_SETUP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "netns_setup.py")


def pasta_binary() -> Optional[str]:
    return shutil.which("pasta")


def _egress_argv(profile: SandboxProfile, command: str, seccomp_fd: int):
    """bwrap inside a pasta network namespace: internet egress only.

    ``--no-map-gw`` and ``-T none``/``-U none`` keep the host's loopback and the
    gateway address out of reach; nothing is forwarded into the namespace.
    """
    pasta = pasta_binary()
    if not pasta:
        raise SandboxUnavailable("network egress needs passt/pasta, which is not installed")
    os.lseek(seccomp_fd, 0, os.SEEK_SET)
    bpf = b""
    while chunk := os.read(seccomp_fd, 65536):
        bpf += chunk
    from mu.sandbox.netns_setup import DNS_ADDRESS

    inner = build_argv(profile, command, seccomp_fd=_SECCOMP_REOPEN_FD)
    # Sandbox DNS goes to pasta's forwarder, not the host resolver (which may be private).
    bwrap_end = inner.index("--proc")
    inner[bwrap_end:bwrap_end] = ["--ro-bind", _sandbox_resolv_conf(DNS_ADDRESS), "/etc/resolv.conf"]
    if profile.host_aliases:
        # Granted LAN hosts resolve to the sandbox's loopback, where pasta forwards the port.
        bwrap_end = inner.index("--proc")
        inner[bwrap_end:bwrap_end] = ["--ro-bind", _sandbox_hosts(profile.host_aliases), "/etc/hosts"]
    forwards = [f"{ns}:{host}" for ns, host in profile.forward_ports] or ["none"]
    tcp_ns = [arg for spec in forwards for arg in ("-T", spec)]
    argv = [pasta, "--config-net", "--quiet", "--no-map-gw", "-4",
            "--dns-forward", DNS_ADDRESS,
            "-t", "none", "-u", "none", *tcp_ns, "-U", "none", "-f", "--",
            "/bin/bash", "-c", _EGRESS_SHIM, "mu-sandbox", _NETNS_SETUP,
            base64.b64encode(bpf).decode(), *inner]
    return argv, ()


def _sandbox_hosts(aliases: List[str]) -> str:
    """An /etc/hosts mapping granted host names to the sandbox's own loopback."""
    lines = ["127.0.0.1 localhost", "::1 localhost", *(f"127.0.0.1 {name}" for name in sorted(set(aliases)))]
    return _control_file("sandbox-hosts-" + hashlib.sha256("\n".join(lines).encode()).hexdigest()[:12],
                         "\n".join(lines) + "\n")


def _control_file(name: str, content: str) -> str:
    """A small world-readable file in Mu's control state, rewritten only when it changes."""
    from mu.sandbox.optins import control_dir

    path = os.path.join(control_dir(), name)
    try:
        with open(path, encoding="utf-8") as handle:
            if handle.read() == content:
                return path
    except OSError:
        pass
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = f"{path}.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(content)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    return path


def _sandbox_resolv_conf(dns_address: str) -> str:
    """A resolv.conf naming only pasta's DNS forwarder, kept in Mu's control state."""
    from mu.sandbox.optins import control_dir

    path = os.path.join(control_dir(), "sandbox-resolv.conf")
    content = f"nameserver {dns_address}\noptions edns0\n"
    try:
        with open(path, encoding="utf-8") as handle:
            if handle.read() == content:
                return path
    except OSError:
        pass
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = f"{path}.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(content)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    return path


def denylisted_beneath(roots: Iterable[str]) -> Tuple[List[str], List[str]]:
    """Denylisted secret locations inside ``roots``, without walking them.

    Toolchain trees are large; they are bound read-only and only the explicit
    denylist entries that sit inside them (e.g. ``~/.cargo/credentials``) are masked.
    """
    from mu.security.secret_paths import denylisted_locations

    files: List[str] = []
    dirs: List[str] = []
    exact, roots_denied = denylisted_locations()
    for root in roots:
        real = os.path.realpath(root)
        for path in exact:
            if path.startswith(real.rstrip("/") + "/") and os.path.isfile(path):
                files.append(path)
        for path in roots_denied:
            if path.startswith(real.rstrip("/") + "/") and os.path.isdir(path):
                dirs.append(path)
    return files, dirs


# Resource limits are set by a fresh interpreter that then execs the sandbox, never in a
# preexec_fn: the GUI is heavily threaded (CUDA, jemalloc, tokenizer pools), and Python code
# run between fork and exec can deadlock on a lock another thread held at fork time.
_LIMITS_LAUNCHER = (
    "import json, os, resource, sys\n"
    "for name, value in json.loads(sys.argv[1]).items():\n"
    "    resource.setrlimit(getattr(resource, name), (value, value))\n"
    "os.execv(sys.argv[2], sys.argv[2:])\n"
)


def _limits_prefix(profile: SandboxProfile) -> List[str]:
    limits = profile.limits
    values = {"RLIMIT_NOFILE": limits.open_files, "RLIMIT_CORE": 0}
    if limits.cpu_seconds:
        values["RLIMIT_CPU"] = limits.cpu_seconds
    if limits.file_size_mb:
        values["RLIMIT_FSIZE"] = limits.file_size_mb * 1024 * 1024
    if limits.address_space_mb:
        values["RLIMIT_AS"] = limits.address_space_mb * 1024 * 1024
    return ["/usr/bin/python3", "-I", "-c", _LIMITS_LAUNCHER, json.dumps(values)]


def spawn(profile: SandboxProfile, command: str, **popen_kwargs) -> subprocess.Popen:
    """Start ``command`` in the sandbox; the caller owns the process."""

    reason = unavailable_reason()
    if reason:
        raise SandboxUnavailable(reason)
    profile.validate()
    os.makedirs(profile.home_dir, mode=0o700, exist_ok=True)
    seccomp_fd = compile_filter()
    try:
        if profile.network == "egress":
            argv, pass_fds = _egress_argv(profile, command, seccomp_fd)
        else:
            argv, pass_fds = build_argv(profile, command, seccomp_fd=seccomp_fd), (seccomp_fd,)
        return subprocess.Popen(
            [*_limits_prefix(profile), *argv],
            stdin=popen_kwargs.pop("stdin", subprocess.DEVNULL),
            start_new_session=True,
            pass_fds=pass_fds,
            env={"PATH": DEFAULT_PATH},
            **popen_kwargs,
        )
    finally:
        os.close(seccomp_fd)


def run(profile: SandboxProfile, command: str, *, timeout: float) -> subprocess.CompletedProcess:
    """Run ``command`` to completion; on timeout the whole sandbox is stopped."""

    process = spawn(profile, command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        terminate_process_group(process)
        stdout, stderr = process.communicate()
        raise subprocess.TimeoutExpired(process.args, timeout, output=stdout, stderr=stderr) from None
    except BaseException:
        terminate_process_group(process)
        process.communicate()
        raise
    return subprocess.CompletedProcess(process.args, process.returncode, stdout, stderr)


__all__ = ["SandboxUnavailable", "build_argv", "denylisted_beneath", "pasta_binary", "run",
           "secret_masks", "spawn", "unavailable_reason"]
