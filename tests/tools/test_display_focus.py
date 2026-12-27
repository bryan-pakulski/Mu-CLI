"""Virtual display focus: with no window manager the driver itself focuses app windows, so apps
that drop keys while unfocused still get them, and a click moves focus like a desktop would."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import textwrap
import time

import pytest

from mu.sandbox import display

pytestmark = pytest.mark.skipif(not (shutil.which("Xvfb") and shutil.which("ffmpeg")),
                                reason="host has no Xvfb/ffmpeg")

# Two windows, A (left) and B (right, mapped last so on top). Like minifb, SDL and GTK apps, each
# ignores keys unless it holds focus, and prints what it accepted.
APP = textwrap.dedent('''
    import ctypes as C, sys
    x = C.CDLL("libX11.so.6")
    x.XOpenDisplay.restype = C.c_void_p
    x.XDefaultRootWindow.restype = C.c_ulong
    x.XDefaultRootWindow.argtypes = [C.c_void_p]
    x.XCreateSimpleWindow.restype = C.c_ulong
    x.XCreateSimpleWindow.argtypes = [C.c_void_p, C.c_ulong] + [C.c_int] * 2 + [C.c_uint] * 3 + [C.c_ulong] * 2
    x.XSelectInput.argtypes = [C.c_void_p, C.c_ulong, C.c_long]
    x.XStoreName.argtypes = [C.c_void_p, C.c_ulong, C.c_char_p]
    x.XMapWindow.argtypes = [C.c_void_p, C.c_ulong]
    x.XLookupKeysym.restype = C.c_ulong
    x.XKeysymToString.restype = C.c_char_p
    d = C.c_void_p(x.XOpenDisplay(None))
    root = x.XDefaultRootWindow(d)
    names = {}
    for name, left in (("A", 0), ("B", 320)):
        w = x.XCreateSimpleWindow(d, root, left, 0, 300, 300, 0, 0, 0xFFFFFF)
        x.XSelectInput(d, w, 1 | (1 << 21))  # KeyPress, FocusChange
        x.XStoreName(d, w, name.encode())
        x.XMapWindow(d, w)
        names[w] = name
    x.XFlush(d)
    print("ready", flush=True)
    focused, event = None, (C.c_long * 24)()
    while True:
        x.XNextEvent(d, event)
        kind, window, detail = C.c_int.from_buffer(event).value, event[4], C.c_int.from_buffer(event, 44).value
        if kind in (9, 10) and detail != 5:  # FocusIn/FocusOut; NotifyPointer is not real focus
            focused = window if kind == 9 else (None if focused == window else focused)
        elif kind == 2 and window == focused:
            key = x.XKeysymToString(x.XLookupKeysym(event, 0)).decode()
            print(f"{names[window]} got {key}", flush=True)
''')


class Driver:
    def __init__(self, tmp_path):
        script = tmp_path / "app.py"
        script.write_text(APP)
        self.process = subprocess.Popen([sys.executable, display._DRIVER], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, text=True)
        self.state = self.send({"command": f"exec {sys.executable} {script}", "width": 640, "height": 480})
        deadline = time.time() + 15
        while "ready" not in self.state["log"] and time.time() < deadline:
            time.sleep(0.2)
            self.state = self.send({"op": "status"})
        assert "ready" in self.state["log"], self.state

    def send(self, request):
        self.process.stdin.write(json.dumps(request) + "\n")
        self.process.stdin.flush()
        reply = json.loads(self.process.stdout.readline())
        assert reply["ok"], reply
        return reply

    def act(self, *actions):
        return self.send({"op": "input", "actions": list(actions)})

    def close(self):
        self.process.stdin.close()
        self.process.wait(timeout=20)


@pytest.fixture
def driver(tmp_path):
    current = Driver(tmp_path)
    yield current
    current.close()


def _accepted(state):
    return [line for line in state["log"] if " got " in line]


def test_keys_reach_the_top_window_and_a_click_moves_focus(driver):
    state = driver.act({"do": "press", "keys": ["a"]})
    assert state["focus"] == "B"
    state = driver.act({"do": "click", "x": 100, "y": 100}, {"do": "type", "text": "b"})
    assert state["focus"] == "A"
    time.sleep(0.3)
    assert _accepted(driver.send({"op": "status"})) == ["B got a", "A got b"]


def test_the_newest_window_is_focused_before_any_input(tmp_path):
    # Like a desktop focusing a new window: the result names it, so a missing focus can't pass
    # for success.
    current = Driver(tmp_path)
    try:
        assert current.state["focus"] == "B" and current.state["windows"] == 2
    finally:
        current.close()
