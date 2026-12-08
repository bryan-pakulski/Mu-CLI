"""Seccomp deny-list for sandboxed commands, compiled with libseccomp via ctypes.

The filter allows everything except kernel interfaces a confined command never
needs and that widen the attack surface or escape the namespace setup:
tracing other processes, mounting, kernel keyrings, BPF, userfaultfd,
namespace changes, module loading and io_uring. Calls on a foreign syscall ABI
(e.g. 32-bit ``int 0x80`` on x86_64) kill the process, so the list cannot be
bypassed through a second syscall table.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import errno
import os
from typing import Optional

_ACT_ALLOW = 0x7FFF0000
_ACT_ERRNO_BASE = 0x00050000

# EPERM: the caller is told "not allowed". ENOSYS: callers fall back cleanly
# (glibc and runtimes probe io_uring / clone3-style features this way).
DENIED_EPERM = (
    "ptrace", "process_vm_readv", "process_vm_writev",
    "mount", "umount2", "pivot_root", "move_mount", "open_tree", "fsopen", "fsmount", "fsconfig",
    "keyctl", "add_key", "request_key",
    "bpf", "userfaultfd", "perf_event_open",
    "unshare", "setns",
    "kexec_load", "kexec_file_load", "init_module", "finit_module", "delete_module",
    "open_by_handle_at", "name_to_handle_at",
    "swapon", "swapoff", "reboot", "acct", "quotactl",
)
DENIED_ENOSYS = ("io_uring_setup", "io_uring_enter", "io_uring_register")


class SeccompUnavailable(RuntimeError):
    """libseccomp cannot be loaded, so no filter can be built."""


def _lib() -> ctypes.CDLL:
    name = ctypes.util.find_library("seccomp")
    if not name:
        raise SeccompUnavailable("libseccomp is not installed")
    lib = ctypes.CDLL(name, use_errno=True)
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_syscall_resolve_name.restype = ctypes.c_int
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_rule_add.restype = ctypes.c_int
    lib.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    lib.seccomp_export_bpf.restype = ctypes.c_int
    lib.seccomp_export_bpf.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    return lib


def compile_filter() -> int:
    """Return a readable fd (positioned at 0) holding the BPF program for bwrap."""

    lib = _lib()
    ctx = lib.seccomp_init(_ACT_ALLOW)
    if not ctx:
        raise SeccompUnavailable("seccomp_init failed")
    try:
        for names, err in ((DENIED_EPERM, errno.EPERM), (DENIED_ENOSYS, errno.ENOSYS)):
            for name in names:
                nr = lib.seccomp_syscall_resolve_name(name.encode())
                if nr < 0:  # not present on this architecture
                    continue
                rc = lib.seccomp_rule_add(ctx, _ACT_ERRNO_BASE | err, nr, 0)
                if rc < 0:
                    raise SeccompUnavailable(f"seccomp_rule_add({name}) failed: {-rc}")
        fd = os.memfd_create("mu-seccomp", 0)
        rc = lib.seccomp_export_bpf(ctx, fd)
        if rc < 0:
            os.close(fd)
            raise SeccompUnavailable(f"seccomp_export_bpf failed: {-rc}")
        os.lseek(fd, 0, os.SEEK_SET)
        return fd
    finally:
        lib.seccomp_release(ctx)


def seccomp_available() -> Optional[str]:
    """Return ``None`` when a filter can be built, otherwise the reason."""

    try:
        os.close(compile_filter())
        return None
    except (SeccompUnavailable, OSError) as exc:
        return str(exc)


__all__ = ["DENIED_ENOSYS", "DENIED_EPERM", "SeccompUnavailable", "compile_filter", "seccomp_available"]
