"""Virtual displays: an app the agent can see and control, away from the user's desktop.

The X server, the app and the input all run inside the session's shell sandbox
(``mu/sandbox/display_driver.py``), so keys and clicks can only reach that app. One display
per session; it ends with the session, or when an access grant it relies on ends.
"""

from __future__ import annotations

import base64
import binascii
import collections
import json
import os
import queue
import shlex
import signal
import subprocess
import threading
from typing import Any, Dict, Optional

from mu.sandbox.profile import SandboxProfile

START_TIMEOUT = 30.0
_DRIVER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "display_driver.py")
_SIGNATURES = {"image/png": (0, b"\x89PNG\r\n\x1a\n"), "video/mp4": (4, b"ftyp")}


class DisplayError(RuntimeError):
    """The display could not start, or a request to it failed."""


class Display:
    def __init__(self, command: str, *, width: int, height: int, cwd: str,
                 profile: Optional[SandboxProfile]) -> None:
        self.width, self.height = width, height
        self._lock = threading.Lock()
        self._replies: "queue.Queue[str]" = queue.Queue()
        self._errors: "collections.deque[str]" = collections.deque(maxlen=20)
        with open(_DRIVER, encoding="utf-8") as handle:
            launch = f"exec python3 -c {shlex.quote(handle.read())}"
        pipes: Dict[str, Any] = {"stdin": subprocess.PIPE, "stdout": subprocess.PIPE,
                                 "stderr": subprocess.PIPE, "text": True}
        if profile is None:
            self._process = subprocess.Popen(["/bin/bash", "-c", launch], cwd=cwd, start_new_session=True, **pipes)
        else:
            from mu.sandbox import runner

            self._process = runner.spawn(profile, launch, **pipes)
        threading.Thread(target=self._pump, args=(self._process.stdout, self._replies.put), daemon=True).start()
        threading.Thread(target=self._pump, args=(self._process.stderr, self._errors.append), daemon=True).start()
        try:
            self.started = self._exchange({"command": command, "width": width, "height": height}, START_TIMEOUT)
        except DisplayError:
            self.close()
            raise

    def _pump(self, stream, put) -> None:
        for line in stream:
            put(line)
        if stream is self._process.stdout:
            put("")

    def _exchange(self, message: dict, timeout: float) -> dict:
        with self._lock:
            try:
                self._process.stdin.write(json.dumps(message) + "\n")
                self._process.stdin.flush()
                line = self._replies.get(timeout=timeout)
            except (OSError, ValueError):
                line = ""
            except queue.Empty:
                self.close()  # a late reply would answer the wrong request
                raise DisplayError("the display stopped responding and was closed") from None
        if not line:
            detail = " ".join(list(self._errors)[-3:]).strip()[-300:]
            raise DisplayError("the display has stopped" + (f": {detail}" if detail else ""))
        try:
            reply = json.loads(line)
        except ValueError:
            raise DisplayError("the display sent an unreadable reply") from None
        if not reply.pop("ok", False):
            raise DisplayError(str(reply.get("error") or "the request failed"))
        return reply

    def ask(self, op: str, timeout: float = 30.0, **args) -> dict:
        return self._exchange({"op": op, **args}, timeout)

    def capture(self, op: str, mime_type: str, timeout: float, **args) -> tuple[bytes, dict]:
        reply = self.ask(op, timeout, **args)
        try:
            data = base64.b64decode(reply.pop("data", ""), validate=True)
        except (binascii.Error, TypeError, ValueError):
            data = b""
        offset, magic = _SIGNATURES[mime_type]
        if data[offset:offset + len(magic)] != magic:
            raise DisplayError("the display returned an unusable capture")
        return data, reply

    @property
    def alive(self) -> bool:
        return self._process.poll() is None

    def close(self) -> None:
        try:
            self._process.stdin.close()  # the driver stops the app and exits
        except OSError:
            pass
        try:
            self._process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(self._process.pid, signal.SIGKILL)
            except OSError:
                pass
            self._process.wait(timeout=5)


_displays: Dict[str, Display] = {}
_guard = threading.Lock()


def start(owner: str, command: str, **options) -> Display:
    current = get(owner)
    if current is not None:
        raise DisplayError("a display is already running; stop it first")
    display = Display(command, **options)
    with _guard:
        raced = _displays.get(owner)
        if raced is None or not raced.alive:
            _displays[owner] = display
            raced = None
    if raced is not None:
        display.close()
        raise DisplayError("a display is already running; stop it first")
    grant_ids = list(getattr(options.get("profile"), "grant_ids", None) or [])
    if grant_ids:
        from mu.sandbox import grants

        grants.STORE.on_end(grant_ids, display.close)
    return display


def get(owner: str) -> Optional[Display]:
    with _guard:
        display = _displays.get(owner)
        if display is not None and not display.alive:
            _displays.pop(owner, None)
            return None
        return display


def stop(owner: str) -> bool:
    with _guard:
        display = _displays.pop(owner, None)
    if display is None:
        return False
    display.close()
    return True


__all__ = ["Display", "DisplayError", "get", "start", "stop"]
