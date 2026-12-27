"""``display_*``: run an app on a private virtual screen, control it, watch it and record it.

Everything runs in the session's sandbox (mu/sandbox/display.py); the user's desktop, mouse
and keyboard are never involved. Starting the app needs approval, like a shell command, and
that approval covers the input sent to it.
"""

from __future__ import annotations

import os
from typing import Any

from mu.sandbox import display
from mu.sandbox.runner import SandboxUnavailable
from mu.sandbox.workspace import shell_profile
from mu.tools import tool
from mu.tools._bounds import check_bounds
from mu.tools.capabilities import normalize_session_type, session_type_from_context
from mu.tools.sandbox.window import _error, save_media

MAX_ACTIONS = 100
MAX_INPUT_MS = 60_000
MAX_RECORD_SECONDS = 300
_POINTER = ("move", "click", "mouse_down", "mouse_up", "scroll")
_KINDS = (*_POINTER, "move_by", "press", "key_down", "key_up", "type", "wait")
_COMMON = {"execution_kind": "io", "preview_policy": "none", "server_policy": "session_only",
           "result_mode": "json", "group": "sandbox"}


def owner_of(session, folder_context) -> str:
    from mu.sandbox import grants

    return grants.scope_of(folder_context) or f"session-{id(session)}"


def _owner(context) -> str:
    return owner_of(getattr(context, "session", None), getattr(context, "folder_context", None))


def _current(context) -> display.Display:
    current = display.get(_owner(context))
    if current is None:
        raise display.DisplayError("no display is running; use display_start first")
    return current


def _result(message: str, data: dict, artifacts: list | None = None) -> dict[str, Any]:
    if data.get("running") is False:
        message += f" The app has exited (code {data.get('exit_code')})."
    elif "windows" in data:
        if not data["windows"]:
            message += " No app window is showing yet, so keys have nowhere to go."
        elif data.get("focus"):
            message += f" Keyboard focus: {data['focus']}."
    return {"ok": True, "error_code": None, "message": message, "data": data, "artifacts": artifacts or []}


def _whole(step: dict, name: str, low: int, high: int) -> int:
    value = step[name]
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
        raise ValueError(f"{name} must be a number from {low} to {high}")
    return int(value)


def clean_actions(raw: Any, width: int, height: int) -> tuple[list[dict], int]:
    """Validated steps and the longest they can take, in milliseconds."""
    if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_ACTIONS:
        raise ValueError(f"actions must be a list of 1 to {MAX_ACTIONS} steps")
    limits = {"button": (1, 3), "count": (1, 10), "hold_ms": (0, 10_000), "amount": (-50, 50),
              "dx": (-4000, 4000), "dy": (-4000, 4000), "ms": (0, 10_000)}
    steps, total = [], 0
    for index, step in enumerate(raw):
        try:
            kind = step.get("do") if isinstance(step, dict) else None
            if kind not in _KINDS:
                raise ValueError(f"do must be one of {', '.join(_KINDS)}")
            clean: dict[str, Any] = {"do": kind}
            for name, (low, high) in limits.items():
                if name in step:
                    clean[name] = _whole(step, name, low, high)
            if kind in _POINTER and ("x" in step or "y" in step or kind == "move"):
                if "x" not in step or "y" not in step:
                    raise ValueError("x and y are both needed")
                clean.update(x=_whole(step, "x", 0, width - 1), y=_whole(step, "y", 0, height - 1))
            if kind in ("press", "key_down", "key_up"):
                keys = step.get("keys")
                keys = [keys] if isinstance(keys, str) else keys
                if not isinstance(keys, list) or not 1 <= len(keys) <= 6 or not all(
                        isinstance(k, str) and 0 < len(k) <= 40 for k in keys):
                    raise ValueError("keys must be 1 to 6 key names")
                clean["keys"] = keys
            if kind == "type":
                text = step.get("text")
                if not isinstance(text, str) or not 0 < len(text) <= 1000:
                    raise ValueError("text must be 1 to 1000 characters")
                clean["text"] = text
                total += 15 * len(text)
            if kind == "wait" and "ms" not in clean:
                raise ValueError("ms is needed")
        except ValueError as exc:
            raise ValueError(f"actions[{index}]: {exc}") from None
        total += clean.get("ms", 0) + clean.get("count", 1) * (clean.get("hold_ms", 60) + 40)
        steps.append(clean)
    if total > MAX_INPUT_MS:
        raise ValueError(f"these actions take over {MAX_INPUT_MS // 1000} s; split them up")
    return steps, total


@tool(
    name="display_start",
    description=(
        "Start a graphical app or game on a private virtual screen that you can see and control. It runs in "
        "the session's sandbox with software rendering and no sound, and never touches the user's desktop. "
        "Then use display_input, display_snapshot and display_record. One display per session."
    ),
    parameters={"type": "object", "properties": {
        "command": {"type": "string", "description": "Shell command that starts the app in the foreground."},
        "cwd": {"type": "string", "description": "Working directory (default: the session's folder)."},
        "width": {"type": "integer", "minimum": 320, "maximum": 1920, "description": "Default 1280."},
        "height": {"type": "integer", "minimum": 240, "maximum": 1200, "description": "Default 720."}},
        "required": ["command"]},
    requires_approval=True,
    **{**_COMMON, "execution_kind": "mutate", "preview_policy": "optional"},
)
def display_start(args, context):
    from mu.tools.shell.handlers import _default_working_directory

    command = str(args.get("command") or "").strip()
    if not command:
        return _error("invalid_args", "command is required")
    session_type = normalize_session_type(session_type_from_context(context))
    folder_context = getattr(context, "folder_context", None)
    cwd = os.path.expanduser(str(args.get("cwd") or "") or _default_working_directory(folder_context, session_type))
    if not os.path.isdir(cwd) or not check_bounds(cwd, folder_context, session_type=session_type):
        return _error("invalid_args", f"not a folder this session can use: {cwd}")
    try:
        # Even sizes only: the video encoder needs them.
        width = max(320, min(1920, int(args.get("width") or 1280))) // 2 * 2
        height = max(240, min(1200, int(args.get("height") or 720))) // 2 * 2
        profile = shell_profile(folder_context, session_type, cwd)
        if profile is None and session_type != "container":
            return _error("not_isolated", "virtual displays need the sandbox, which is off for this session")
        started = display.start(_owner(context), command, width=width, height=height, cwd=cwd, profile=profile)
    except (display.DisplayError, SandboxUnavailable, OSError, ValueError) as exc:
        message = str(exc)
        if "not installed: " in message:
            message += ". The user can install it, for example: sudo apt install xvfb ffmpeg"
        return _error("display_failed", message)
    return _result("The display is running.", {**started.started, "width": width, "height": height})


@tool(
    name="display_input",
    description=(
        "Send mouse and keyboard input to the app on the virtual display, in order. Each action has do: "
        "move/click/mouse_down/mouse_up/scroll (x, y; button 1 left, 2 middle, 3 right; count; amount, "
        "positive scrolls down), move_by (dx, dy; for mouse-look), press (keys pressed together, hold_ms), "
        "key_down/key_up (keys), type (text), wait (ms). Keys are characters or names such as Return, Escape, "
        "space, Up, Shift_L, F1. Keys go to the focused window: the newest window is focused for you and a "
        "click focuses the window under it, so no focus helper is needed. The result names the focused "
        "window. snapshot=true returns an image afterwards."
    ),
    parameters={"type": "object", "properties": {
        "actions": {"type": "array", "items": {"type": "object"}, "description": f"1 to {MAX_ACTIONS} steps."},
        "snapshot": {"type": "boolean", "description": "Also take a still image after the last step."}},
        "required": ["actions"]},
    requires_approval=False,
    **_COMMON,
)
def display_input(args, context):
    try:
        current = _current(context)
        steps, total = clean_actions(args.get("actions"), current.width, current.height)
        state = current.ask("input", timeout=30 + 2 * total / 1000, actions=steps)
    except ValueError as exc:
        return _error("invalid_args", str(exc))
    except display.DisplayError as exc:
        return _error("display_failed", str(exc))
    if args.get("snapshot"):
        return display_snapshot({}, context)
    return _result(f"Sent {len(steps)} action(s).", state)


@tool(
    name="display_snapshot",
    description="Take one still image of the virtual display started with display_start.",
    parameters={"type": "object", "properties": {
        "name": {"type": "string", "description": "Short name for the image."}}},
    requires_approval=False,
    **_COMMON,
)
def display_snapshot(args, context):
    try:
        data, state = _current(context).capture("snapshot", "image/png", 30)
        name = str(args.get("name") or "display-snapshot")
        descriptor = save_media(context, args, data, "image/png", name, name)
    except (display.DisplayError, OSError, RuntimeError, ValueError) as exc:
        return _error("display_failed", str(exc))
    return _result("Captured the display.", {**state, "artifact_id": descriptor["artifact_id"]}, [descriptor])


@tool(
    name="display_record",
    description=(
        "Record video (no sound) of the virtual display. action=start begins; action=stop ends and saves the "
        "clip, which plays in the chat. You can send input while recording. keep_last_seconds on stop keeps "
        "only the end, so you can record continuously and save just the interesting event."
    ),
    parameters={"type": "object", "properties": {
        "action": {"type": "string", "enum": ["start", "stop"]},
        "max_seconds": {"type": "integer", "minimum": 1, "maximum": MAX_RECORD_SECONDS,
                        "description": "start: recording ends after this long (default 60)."},
        "fps": {"type": "integer", "minimum": 5, "maximum": 60, "description": "start: default 30."},
        "keep_last_seconds": {"type": "integer", "minimum": 1, "maximum": MAX_RECORD_SECONDS,
                              "description": "stop: keep only the last N seconds."},
        "name": {"type": "string", "description": "stop: short name for the clip."}},
        "required": ["action"]},
    requires_approval=False,
    **_COMMON,
)
def display_record(args, context):
    action = str(args.get("action") or "")
    if action not in ("start", "stop"):
        return _error("invalid_args", "action must be start or stop")
    try:
        current = _current(context)
        if action == "start":
            seconds = max(1, min(MAX_RECORD_SECONDS, int(args.get("max_seconds") or 60)))
            state = current.ask("record_start", fps=max(5, min(60, int(args.get("fps") or 30))), max_seconds=seconds)
            return _result(f"Recording, for up to {seconds} s.", state)
        keep = max(0, min(MAX_RECORD_SECONDS, int(args.get("keep_last_seconds") or 0)))
        data, state = current.capture("record_stop", "video/mp4", 240, keep_last=keep)
        name = str(args.get("name") or "display-recording")
        descriptor = save_media(context, args, data, "video/mp4", name, name)
    except (display.DisplayError, OSError, RuntimeError, ValueError) as exc:
        return _error("display_failed", str(exc))
    return _result("Saved the recording; it plays in the chat.",
                   {**state, "artifact_id": descriptor["artifact_id"]}, [descriptor])


@tool(
    name="display_stop",
    description="Stop the app and close the virtual display.",
    parameters={"type": "object", "properties": {}},
    requires_approval=False,
    **_COMMON,
)
def display_stop(_args, context):
    stopped = display.stop(_owner(context))
    return _result("The display is closed." if stopped else "No display was running.", {})
