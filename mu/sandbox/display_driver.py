"""Runs inside the session's sandbox: one private X display, one app, simulated input.

Standard library only: ``mu/sandbox/display.py`` passes this source to ``python3 -c`` and
talks to it over stdin/stdout, one JSON object per line. When stdin closes, the app and the
display are stopped.
"""

import base64
import collections
import ctypes as C
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

MESA_EGL = "/usr/share/glvnd/egl_vendor.d/50_mesa.json"
ALIASES = {"enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape", "space": "space",
           "tab": "Tab", "backspace": "BackSpace", "delete": "Delete", "up": "Up", "down": "Down",
           "left": "Left", "right": "Right", "shift": "Shift_L", "ctrl": "Control_L",
           "control": "Control_L", "alt": "Alt_L"}


class Failure(Exception):
    pass


def display_env(number):
    env = dict(os.environ, DISPLAY=f":{number}", LIBGL_ALWAYS_SOFTWARE="1", SDL_VIDEODRIVER="x11",
               SDL_AUDIODRIVER="dummy", GDK_BACKEND="x11", QT_QPA_PLATFORM="xcb")
    env.pop("WAYLAND_DISPLAY", None)
    if os.path.exists(MESA_EGL):
        # Software rendering: the vendor GPU library can't start without its device.
        env.update(__EGL_VENDOR_LIBRARY_FILENAMES=MESA_EGL, __GLX_VENDOR_LIBRARY_NAME="mesa")
    return env


class Keyboard:
    """Input through the XTEST extension."""

    def __init__(self, number):
        self.x, self.t = C.CDLL("libX11.so.6"), C.CDLL("libXtst.so.6")
        self.x.XOpenDisplay.restype = C.c_void_p
        self.x.XStringToKeysym.restype = C.c_ulong
        self.x.XkbKeycodeToKeysym.restype = C.c_ulong
        self.conn = C.c_void_p(self.x.XOpenDisplay(f":{number}".encode()))
        if not self.conn.value:
            raise Failure("could not connect to the virtual display")
        self.held = set()
        self.buttons = set()

    def sync(self):
        self.x.XSync(self.conn, 0)

    def lookup(self, name):
        """(keycode, needs_shift) for a key name or a single character."""
        name = str(name)
        if len(name) == 1:
            point = ord(name)
            symbol = point if point < 0x100 else 0x1000000 + point
        else:
            symbol = self.x.XStringToKeysym(ALIASES.get(name.lower(), name).encode())
        code = self.x.XKeysymToKeycode(self.conn, C.c_ulong(symbol)) if symbol else 0
        if not code:
            raise Failure(f"unknown key: {name!r}")
        return code, self.x.XkbKeycodeToKeysym(self.conn, C.c_ubyte(code), 0, 0) != symbol

    def set_code(self, code, down):
        self.t.XTestFakeKeyEvent(self.conn, C.c_uint(code), int(down), C.c_ulong(0))
        (self.held.add if down else self.held.discard)(code)
        self.sync()

    def press(self, names, hold):
        codes = []
        for name in names:
            code, shifted = self.lookup(name)
            if shifted:
                codes.append(self.lookup("shift")[0])
            codes.append(code)
        codes = list(dict.fromkeys(codes))
        for code in codes:
            self.set_code(code, True)
        time.sleep(hold)
        for code in reversed(codes):
            self.set_code(code, False)

    def button(self, number, down):
        self.t.XTestFakeButtonEvent(self.conn, C.c_uint(number), int(down), C.c_ulong(0))
        (self.buttons.add if down else self.buttons.discard)(number)
        self.sync()

    def move(self, x, y):
        self.t.XTestFakeMotionEvent(self.conn, -1, int(x), int(y), C.c_ulong(0))
        self.sync()

    def move_by(self, dx, dy):
        self.t.XTestFakeRelativeMotionEvent(self.conn, int(dx), int(dy), C.c_ulong(0))
        self.sync()

    def release_all(self):
        for code in list(self.held):
            self.set_code(code, False)
        for number in list(self.buttons):
            self.button(number, False)


IS_VIEWABLE, REVERT_TO_POINTER_ROOT = 2, 1
ERROR_HANDLER = C.CFUNCTYPE(C.c_int, C.c_void_p, C.c_void_p)
WINDOW_P = C.POINTER(C.c_ulong)


class Attributes(C.Structure):
    _fields_ = [("x", C.c_int), ("y", C.c_int), ("width", C.c_int), ("height", C.c_int),
                ("border_width", C.c_int), ("depth", C.c_int), ("visual", C.c_void_p), ("root", C.c_ulong),
                ("class_", C.c_int), ("bit_gravity", C.c_int), ("win_gravity", C.c_int),
                ("backing_store", C.c_int), ("backing_planes", C.c_ulong), ("backing_pixel", C.c_ulong),
                ("save_under", C.c_int), ("colormap", C.c_ulong), ("map_installed", C.c_int),
                ("map_state", C.c_int), ("all_event_masks", C.c_long), ("your_event_mask", C.c_long),
                ("do_not_propagate_mask", C.c_long), ("override_redirect", C.c_int), ("screen", C.c_void_p)]


class Focus:
    """Keyboard focus. The display has no window manager, so nothing would ever focus an app's
    window, and apps that drop keys while unfocused (minifb, many SDL/GLFW games) would ignore
    all input. The driver does that part of a window manager's job: focus stays on a showing
    top-level window, the topmost one when none has it, and a click focuses the window under it."""

    def __init__(self, x, conn):
        self.x, self.conn = x, conn
        x.XDefaultRootWindow.restype = C.c_ulong
        x.XDefaultRootWindow.argtypes = [C.c_void_p]
        x.XQueryTree.argtypes = [C.c_void_p, C.c_ulong, WINDOW_P, WINDOW_P, C.POINTER(WINDOW_P),
                                 C.POINTER(C.c_uint)]
        x.XQueryPointer.argtypes = [C.c_void_p, C.c_ulong, WINDOW_P, WINDOW_P] + [C.POINTER(C.c_int)] * 4 + [
            C.POINTER(C.c_uint)]
        x.XGetWindowAttributes.argtypes = [C.c_void_p, C.c_ulong, C.POINTER(Attributes)]
        x.XGetInputFocus.argtypes = [C.c_void_p, WINDOW_P, C.POINTER(C.c_int)]
        x.XSetInputFocus.argtypes = [C.c_void_p, C.c_ulong, C.c_int, C.c_ulong]
        x.XRaiseWindow.argtypes = [C.c_void_p, C.c_ulong]
        x.XFetchName.argtypes = [C.c_void_p, C.c_ulong, C.POINTER(C.c_void_p)]
        x.XFree.argtypes = [C.c_void_p]
        x.XSetErrorHandler.restype = C.c_void_p
        x.XSetErrorHandler.argtypes = [ERROR_HANDLER]
        # A window can vanish between looking at it and focusing it. Xlib's default handler would
        # end the driver over that BadWindow/BadMatch; the failed call just returns instead.
        self._ignore = ERROR_HANDLER(lambda _display, _event: 0)
        x.XSetErrorHandler(self._ignore)
        self.root = x.XDefaultRootWindow(conn)

    def _tree(self, window):
        """(parent, children bottom to top) of window; parent is None when it's gone."""
        root, parent, kids, count = C.c_ulong(), C.c_ulong(), WINDOW_P(), C.c_uint()
        if not self.x.XQueryTree(self.conn, window, C.byref(root), C.byref(parent), C.byref(kids),
                                 C.byref(count)):
            return None, []
        found = [kids[i] for i in range(count.value)]
        if kids:
            self.x.XFree(kids)
        return parent.value, found

    def windows(self):
        """Showing top-level app windows, bottom to top (menus and tooltips excluded)."""
        shown = []
        for window in self._tree(self.root)[1]:
            attributes = Attributes()
            if (self.x.XGetWindowAttributes(self.conn, window, C.byref(attributes))
                    and attributes.map_state == IS_VIEWABLE and not attributes.override_redirect):
                shown.append(window)
        return shown

    def focused(self):
        """The top-level window holding focus, or 0."""
        window, revert = C.c_ulong(), C.c_int()
        self.x.XGetInputFocus(self.conn, C.byref(window), C.byref(revert))
        current = window.value if window.value > 1 else 0  # 0 is None, 1 is PointerRoot
        while current and current != self.root:
            parent, _ = self._tree(current)
            if parent == self.root:
                return current
            current = parent or 0
        return 0

    def give(self, window):
        self.x.XRaiseWindow(self.conn, window)
        self.x.XSetInputFocus(self.conn, window, REVERT_TO_POINTER_ROOT, 0)
        self.x.XSync(self.conn, 0)

    def ensure(self):
        """Keep focus on a showing window; returns the showing windows."""
        shown = self.windows()
        if shown and self.focused() not in shown:
            self.give(shown[-1])
        return shown

    def click(self):
        """Focus the top-level window under the pointer, as a click-to-focus desktop would."""
        root, child, mask = C.c_ulong(), C.c_ulong(), C.c_uint()
        spots = [C.c_int() for _ in range(4)]
        self.x.XQueryPointer(self.conn, self.root, C.byref(root), C.byref(child),
                             *[C.byref(spot) for spot in spots], C.byref(mask))
        if child.value in self.windows() and child.value != self.focused():
            self.give(child.value)

    def name(self, window):
        raw = C.c_void_p()
        if self.x.XFetchName(self.conn, window, C.byref(raw)) and raw.value:
            text = C.string_at(raw.value).decode("utf-8", "replace")
            self.x.XFree(raw)
            if text:
                return text[:120]
        return f"window 0x{window:x}"

    def describe(self):
        shown = self.ensure()
        current = self.focused()
        return {"windows": len(shown), "focus": self.name(current) if current else None}


class Driver:
    def __init__(self, config):
        self.width, self.height = config["width"], config["height"]
        self.tmp = tempfile.mkdtemp(prefix="mu-display-")
        self.recording = None
        self.app = None
        self.log = collections.deque(maxlen=60)
        self.server = self.start_server()
        self.env = display_env(self.number)
        self.keys = Keyboard(self.number)
        self.focus = Focus(self.keys.x, self.keys.conn)
        self.app = subprocess.Popen(["/bin/bash", "-c", config["command"]], stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=self.env,
                                    start_new_session=True)
        threading.Thread(target=self.pump, daemon=True).start()

    def start_server(self):
        os.makedirs("/tmp/.X11-unix", mode=0o1777, exist_ok=True)
        read_end, write_end = os.pipe()
        server_log = os.path.join(self.tmp, "server.log")
        with open(server_log, "wb") as out:
            server = subprocess.Popen(
                ["Xvfb", "-displayfd", str(write_end), "-screen", "0", f"{self.width}x{self.height}x24",
                 "-nolisten", "tcp", "-noreset"],
                stdin=subprocess.DEVNULL, stdout=out, stderr=out, env=display_env(0), pass_fds=(write_end,))
        os.close(write_end)
        with os.fdopen(read_end) as handle:
            number = handle.readline().strip()  # empty when the server dies first
        if not number:
            with open(server_log, errors="replace") as handle:
                raise Failure("the virtual display did not start: " + handle.read()[-400:].strip())
        self.number = int(number)
        return server

    def pump(self):
        for line in self.app.stdout:
            self.log.append(line.decode("utf-8", "replace").rstrip()[:300])

    def status(self):
        code = self.app.poll()
        return {"running": code is None, "exit_code": code, "recording": self.recording is not None,
                **self.focus.describe(), "log": list(self.log)[-15:]}

    def grab(self):
        return ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "x11grab",
                "-video_size", f"{self.width}x{self.height}"]

    def ffmpeg(self, args, timeout=120):
        done = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, env=self.env, timeout=timeout)
        if done.returncode:
            raise Failure("ffmpeg failed: " + done.stderr.decode("utf-8", "replace")[-300:].strip())

    def take(self, path):
        with open(path, "rb") as handle:
            data = base64.b64encode(handle.read()).decode()
        os.unlink(path)
        return data

    def snapshot(self, _args):
        path = os.path.join(self.tmp, "shot.png")
        self.ffmpeg([*self.grab(), "-i", f":{self.number}", "-frames:v", "1", path], 20)
        return {**self.status(), "data": self.take(path)}

    def record_start(self, args):
        if self.recording is not None:
            raise Failure("already recording")
        path = os.path.join(self.tmp, "recording.mp4")
        process = subprocess.Popen(
            [*self.grab(), "-framerate", str(args["fps"]), "-i", f":{self.number}", "-t", str(args["max_seconds"]),
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
             "-movflags", "+faststart", path],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=self.env)
        time.sleep(0.4)
        if process.poll() not in (None, 0):
            raise Failure("ffmpeg could not start recording")
        self.recording = (process, path)
        return self.status()

    def record_stop(self, args):
        if self.recording is None:
            raise Failure("nothing is being recorded")
        (process, path), self.recording = self.recording, None
        if process.poll() is None:
            process.send_signal(signal.SIGINT)  # ffmpeg finishes the file
        process.wait(timeout=60)
        if not os.path.exists(path) or not os.path.getsize(path):
            raise Failure("the recording is empty")
        if args.get("keep_last"):
            clip = os.path.join(self.tmp, "clip.mp4")
            self.ffmpeg(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-sseof", f"-{args['keep_last']}",
                         "-i", path, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
                         "-movflags", "+faststart", clip])
            os.unlink(path)
            path = clip
        return {**self.status(), "data": self.take(path)}

    def input(self, args):
        for step in args["actions"]:
            self.act(step)
        return self.status()

    def act(self, step):
        kind, keys = step["do"], self.keys
        hold = step.get("hold_ms", 60) / 1000
        if "x" in step:
            keys.move(step["x"], step["y"])
        if kind in ("click", "mouse_down"):
            self.focus.click()
        elif kind in ("press", "key_down", "type"):
            self.focus.ensure()
        if kind == "click":
            for _ in range(step.get("count", 1)):
                keys.button(step.get("button", 1), True)
                time.sleep(hold)
                keys.button(step.get("button", 1), False)
                time.sleep(0.04)
        elif kind == "mouse_down":
            keys.button(step.get("button", 1), True)
        elif kind == "mouse_up":
            keys.button(step.get("button", 1), False)
        elif kind == "move_by":
            keys.move_by(step.get("dx", 0), step.get("dy", 0))
        elif kind == "scroll":
            amount = step.get("amount", 1)
            for _ in range(abs(amount)):
                keys.button(4 if amount < 0 else 5, True)
                keys.button(4 if amount < 0 else 5, False)
        elif kind == "press":
            keys.press(step["keys"], hold)
        elif kind in ("key_down", "key_up"):
            for name in step["keys"]:
                keys.set_code(keys.lookup(name)[0], kind == "key_down")
        elif kind == "type":
            for char in step["text"]:
                keys.press(["enter" if char == "\n" else "tab" if char == "\t" else char], 0.01)
        elif kind == "wait":
            time.sleep(step["ms"] / 1000)

    def close(self):
        if self.recording is not None:
            self.recording[0].kill()
        if self.app is not None:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(self.app.pid, sig)
                except OSError:
                    break
                time.sleep(0.3)
        self.server.terminate()
        shutil.rmtree(self.tmp, ignore_errors=True)


def main():
    out = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)  # nothing but replies may reach the real stdout

    def reply(value):
        out.write(json.dumps(value) + "\n")
        out.flush()

    driver = None
    try:
        missing = [name for name in ("Xvfb", "ffmpeg") if not shutil.which(name)]
        if missing:
            raise Failure("not installed: " + ", ".join(missing))
        driver = Driver(json.loads(sys.stdin.readline()))
        time.sleep(1.0)
        reply({"ok": True, **driver.status()})
        handlers = {"status": lambda _args: driver.status(), "snapshot": driver.snapshot, "input": driver.input,
                    "record_start": driver.record_start, "record_stop": driver.record_stop}
        for line in sys.stdin:
            request = json.loads(line)
            try:
                reply({"ok": True, **handlers[request["op"]](request)})
            except Exception as exc:  # noqa: BLE001 - report it; the display keeps running
                driver.keys.release_all()
                reply({"ok": False, "error": str(exc)[:500]})
    except Exception as exc:  # noqa: BLE001
        reply({"ok": False, "error": str(exc)[:500]})
    finally:
        if driver is not None:
            driver.close()


if __name__ == "__main__":
    main()
