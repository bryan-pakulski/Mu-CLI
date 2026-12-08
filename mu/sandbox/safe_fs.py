"""Kernel-enforced file access beneath a root directory.

Every path is resolved by ``openat2(2)`` relative to an open handle on the
root with ``RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS``. The kernel refuses
``..`` escapes, absolute paths, symlinks that leave the root and ``/proc``
magic links at open time, so a symlink swapped in after any userspace check
cannot redirect the operation. Without ``openat2`` (Linux < 5.6, other
platforms) :class:`SafeRoot` refuses to construct: callers fail closed.
"""

from __future__ import annotations

import ctypes
import errno
import os
import stat
from dataclasses import dataclass
from typing import Iterator, List, Optional, Tuple

_SYS_OPENAT2 = 437  # identical on every Linux architecture (unified syscall table)
_RESOLVE_NO_MAGICLINKS = 0x02
_RESOLVE_BENEATH = 0x08
_RESOLVE = _RESOLVE_BENEATH | _RESOLVE_NO_MAGICLINKS


class SafeFsUnavailable(RuntimeError):
    """The kernel cannot enforce confinement (no openat2)."""


class EscapeRefused(PermissionError):
    """The path resolves outside the root or through a forbidden link."""


class _OpenHow(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]


_libc = ctypes.CDLL(None, use_errno=True) if os.name == "posix" else None


def _openat2(dir_fd: int, path: str, flags: int, mode: int = 0) -> int:
    if _libc is None:
        raise SafeFsUnavailable("openat2 requires Linux")
    how = _OpenHow(flags | os.O_CLOEXEC, mode if flags & os.O_CREAT else 0, _RESOLVE)
    fd = _libc.syscall(_SYS_OPENAT2, dir_fd, os.fsencode(path), ctypes.byref(how), ctypes.sizeof(how))
    if fd >= 0:
        return fd
    err = ctypes.get_errno()
    if err == errno.ENOSYS:
        raise SafeFsUnavailable("kernel does not support openat2")
    if err in (errno.EXDEV, errno.ELOOP):
        raise EscapeRefused(err, f"path escapes the sandbox root: {path}")
    raise OSError(err, os.strerror(err), path)


def openat2_available() -> bool:
    """Probe once whether the kernel enforces RESOLVE_BENEATH."""

    try:
        fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return False
    try:
        os.close(_openat2(fd, ".", os.O_RDONLY | os.O_DIRECTORY))
        return True
    except (SafeFsUnavailable, OSError):
        return False
    finally:
        os.close(fd)


def _relative(path: str) -> str:
    """Normalise a caller path; absolute paths are refused, not reinterpreted."""

    text = os.fspath(path)
    if not text or text.startswith("/"):
        if not text:
            return "."
        raise EscapeRefused(errno.EXDEV, f"absolute path outside the sandbox root: {text}")
    return text


@dataclass(frozen=True)
class WalkEntry:
    path: str  # relative to the root
    is_dir: bool
    size: int


class QuotaExceeded(OSError):
    """A write would exceed the root's size or file-count quota."""


@dataclass(frozen=True)
class Quota:
    """Limits for a root. ``None`` disables a limit."""

    max_total_bytes: Optional[int] = None
    max_files: Optional[int] = None
    max_file_bytes: Optional[int] = None


class SafeRoot:
    """An open handle on a directory; all access stays beneath it."""

    def __init__(self, root: str, quota: Optional[Quota] = None) -> None:
        if not openat2_available():
            raise SafeFsUnavailable("kernel-enforced confinement (openat2) is unavailable")
        self.root = os.path.realpath(root)
        self.quota = quota
        self._fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)

    def usage(self) -> Tuple[int, int]:
        """Return ``(total_bytes, file_count)`` of regular files beneath the root."""
        total = count = 0
        for entry in self.walk():
            if not entry.is_dir:
                total += entry.size
                count += 1
        return total, count

    def _check_quota(self, path: str, size: int) -> None:
        quota = self.quota
        if quota is None:
            return
        if quota.max_file_bytes is not None and size > quota.max_file_bytes:
            raise QuotaExceeded(errno.EFBIG, f"file exceeds {quota.max_file_bytes} bytes: {path}")
        if quota.max_total_bytes is None and quota.max_files is None:
            return
        try:
            existing = self.stat(path)
            replaced = existing.st_size if stat.S_ISREG(existing.st_mode) else 0
            is_new = False
        except FileNotFoundError:
            replaced, is_new = 0, True
        total, count = self.usage()
        if quota.max_total_bytes is not None and total - replaced + size > quota.max_total_bytes:
            raise QuotaExceeded(errno.EDQUOT, f"root quota of {quota.max_total_bytes} bytes exceeded")
        if quota.max_files is not None and is_new and count + 1 > quota.max_files:
            raise QuotaExceeded(errno.EDQUOT, f"root quota of {quota.max_files} files exceeded")

    def close(self) -> None:
        if self._fd >= 0:
            os.close(self._fd)
            self._fd = -1

    def __enter__(self) -> "SafeRoot":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # ------------------------------------------------------------ primitives

    def open(self, path: str, flags: int = os.O_RDONLY, mode: int = 0o644) -> int:
        return _openat2(self._fd, _relative(path), flags, mode)

    def _open_parent(self, path: str) -> Tuple[int, str]:
        rel = _relative(path).rstrip("/")
        head, name = os.path.split(rel)
        if name in ("", ".", ".."):
            raise EscapeRefused(errno.EXDEV, f"invalid target name: {path}")
        return self.open(head or ".", os.O_RDONLY | os.O_DIRECTORY), name

    # ------------------------------------------------------------- file I/O

    def read_bytes(self, path: str, limit: Optional[int] = None) -> bytes:
        # Symlinks that stay beneath the root are fine; RESOLVE_BENEATH refuses the rest.
        fd = self.open(path, os.O_RDONLY)
        with os.fdopen(fd, "rb") as handle:
            return handle.read() if limit is None else handle.read(limit)

    def read_text(self, path: str, encoding: str = "utf-8") -> str:
        return self.read_bytes(path).decode(encoding, errors="replace")

    def write_bytes(self, path: str, data: bytes, *, make_parents: bool = True) -> int:
        """Write atomically: a temp file in the same directory, then rename."""

        self._check_quota(path, len(data))
        if make_parents:
            parent = os.path.dirname(_relative(path).rstrip("/"))
            if parent:
                self.mkdirs(parent)
        parent_fd, name = self._open_parent(path)
        tmp = f".{name}.mu-tmp-{os.getpid()}"
        try:
            # Keep an existing regular file's permission bits (e.g. +x on scripts).
            try:
                existing = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
                mode = stat.S_IMODE(existing.st_mode) if stat.S_ISREG(existing.st_mode) else None
            except FileNotFoundError:
                mode = None
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644, dir_fd=parent_fd)
            try:
                if mode is not None:
                    os.fchmod(fd, mode)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
                os.replace(tmp, name, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
            except BaseException:
                try:
                    os.unlink(tmp, dir_fd=parent_fd)
                except OSError:
                    pass
                raise
        finally:
            os.close(parent_fd)
        return len(data)

    def write_text(self, path: str, text: str, encoding: str = "utf-8") -> int:
        return self.write_bytes(path, text.encode(encoding))

    # ----------------------------------------------------------- directories

    def mkdirs(self, path: str) -> None:
        parts = [p for p in _relative(path).split("/") if p not in ("", ".")]
        fd = os.dup(self._fd)
        try:
            for part in parts:
                if part == "..":
                    raise EscapeRefused(errno.EXDEV, f"path escapes the sandbox root: {path}")
                try:
                    os.mkdir(part, 0o755, dir_fd=fd)
                except FileExistsError:
                    pass
                # Follow links that stay beneath the root; RESOLVE_BENEATH refuses the rest.
                nxt = _openat2(fd, part, os.O_RDONLY | os.O_DIRECTORY)
                os.close(fd)
                fd = nxt
        finally:
            os.close(fd)

    def stat(self, path: str) -> os.stat_result:
        fd = self.open(path, os.O_PATH | os.O_NOFOLLOW)
        try:
            return os.fstat(fd)
        finally:
            os.close(fd)

    def exists(self, path: str) -> bool:
        try:
            self.stat(path)
            return True
        except FileNotFoundError:
            return False

    def listdir(self, path: str = ".") -> List[str]:
        fd = self.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            return sorted(os.listdir(fd))
        finally:
            os.close(fd)

    def walk(self, path: str = ".") -> Iterator[WalkEntry]:
        """Depth-first walk that never follows symlinks."""

        start = _relative(path)
        stack = [start]
        while stack:
            rel = stack.pop()
            fd = self.open(rel, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                names = sorted(os.listdir(fd))
                for name in names:
                    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    child = name if rel == "." else f"{rel}/{name}"
                    if stat.S_ISDIR(st.st_mode):
                        yield WalkEntry(child, True, 0)
                        stack.append(child)
                    elif stat.S_ISREG(st.st_mode):
                        yield WalkEntry(child, False, st.st_size)
            finally:
                os.close(fd)

    def remove(self, path: str) -> None:
        parent_fd, name = self._open_parent(path)
        try:
            os.unlink(name, dir_fd=parent_fd)
        finally:
            os.close(parent_fd)

    def rmdir(self, path: str) -> None:
        """Remove an empty directory beneath the root (never the root itself)."""
        parent_fd, name = self._open_parent(path)
        try:
            os.rmdir(name, dir_fd=parent_fd)
        finally:
            os.close(parent_fd)

    def rename(self, src: str, dst: str) -> None:
        """Rename within the root. The entry itself is moved, never a link target."""
        src_fd, src_name = self._open_parent(src)
        try:
            dst_fd, dst_name = self._open_parent(dst)
            try:
                os.rename(src_name, dst_name, src_dir_fd=src_fd, dst_dir_fd=dst_fd)
            finally:
                os.close(dst_fd)
        finally:
            os.close(src_fd)


__all__ = [
    "EscapeRefused",
    "Quota",
    "QuotaExceeded",
    "SafeFsUnavailable",
    "SafeRoot",
    "WalkEntry",
    "openat2_available",
]
