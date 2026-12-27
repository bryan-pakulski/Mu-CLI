"""``window_snapshot`` and ``window_record``: look at a window the operator shared.

Both need an active ``window`` grant and a browser tab sharing the window
(mu/sandbox/window_share.py). Captures are saved as inline session artifacts, so they show
in the chat, and capable models see the pixels.
"""

from __future__ import annotations

import re
from typing import Any

from mu.sandbox import grants, session_access, window_share
from mu.tools import tool
from utils.logger import logger

_EXTENSIONS = {"image/png": ".png", "image/jpeg": ".jpg", "video/webm": ".webm", "video/mp4": ".mp4"}
_GRANT_ID = {"type": "string", "description": "Which shared window, when several are shared (id from request_access)."}


def _error(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "error_code": code, "message": message, "data": {}, "artifacts": []}


def save_media(context, args: dict, data: bytes, mime_type: str, name: str, title: str) -> dict[str, Any]:
    """Register a capture as an inline artifact and show it in the chat."""
    from mu.artifact.history import timeline_anchor
    from mu.tools.agent.browser import _registry

    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-.")[:80] or "capture"
    extension = _EXTENSIONS[mime_type]
    turn_id, history_index, part_index = timeline_anchor(context, args)
    descriptor = _registry(context).add(
        name=stem if stem.endswith(extension) else stem + extension,
        content=data, mime_type=mime_type, display="inline", title=title[:160],
        timeline_turn_id=turn_id, timeline_history_index=history_index, timeline_part_index=part_index,
    )
    ui = getattr(context, "ui", None)
    publish = getattr(ui, "publish", None) or getattr(ui, "_publish", None)
    if publish is not None:
        try:
            publish({"kind": "artifact_created", "artifact": descriptor})
        except Exception:  # noqa: BLE001 - the registry is authoritative; clients refetch it
            logger.debug("artifact_created event failed", exc_info=True)
    return descriptor


def _capture(context, action: str, args: dict, params: dict, timeout: float):
    scope = grants.scope_of(getattr(context, "folder_context", None))
    if not session_access.get(scope).window:
        raise window_share.ShareError("no_grant", "window sharing is off for this session")
    command = window_share.BROKER.ask(scope, action, params, grant_id=str(args.get("grant_id") or ""),
                                      timeout=timeout)
    logger.info("window share: %s for session %s (%d bytes)", action, scope, len(command.data))
    return command


def _details(command) -> dict[str, Any]:
    allowed = ("width", "height", "seconds", "blank", "unchanged")
    return {k: v for k, v in command.meta.items() if k in allowed and isinstance(v, (int, float, bool))}


@tool(
    name="window_snapshot",
    description=(
        "Take one still image of a window the user is sharing. First get access with "
        "request_access(kind=window, target=<which window you need>). The result says when the image is "
        "blank or unchanged since the last one, which can mean the window is minimised."
    ),
    parameters={"type": "object", "properties": {
        "name": {"type": "string", "description": "Short name for the image."}, "grant_id": _GRANT_ID}},
    requires_approval=False,
    execution_kind="io",
    preview_policy="none",
    server_policy="session_only",
    result_mode="json",
    group="sandbox",
)
def window_snapshot(args, context):
    try:
        command = _capture(context, "snapshot", args, {}, 20.0)
        name = str(args.get("name") or "window-snapshot")
        descriptor = save_media(context, args, command.data, command.mime_type, name, name)
    except window_share.ShareError as exc:
        return _error(exc.code, str(exc))
    except (OSError, RuntimeError, ValueError) as exc:
        return _error("artifact_failed", f"could not save the image: {exc}")
    details = _details(command)
    note = " It is blank; the window may be minimised." if details.get("blank") else (
        " It is identical to the last one; the window may be idle or minimised." if details.get("unchanged") else "")
    return {"ok": True, "error_code": None, "message": "Captured the shared window." + note,
            "data": {"artifact_id": descriptor["artifact_id"], **details}, "artifacts": [descriptor]}


@tool(
    name="window_record",
    description=(
        "Record video (no sound) of a window the user is sharing. action=start begins; action=stop ends and "
        "saves the clip, which plays in the chat. While recording, use window_snapshot to watch for the moment "
        "you want. keep_last_seconds on stop keeps only the end of the recording, so you can record "
        "continuously and save just the interesting event. Needs request_access(kind=window) first."
    ),
    parameters={"type": "object", "properties": {
        "action": {"type": "string", "enum": ["start", "stop"]},
        "max_seconds": {"type": "integer", "minimum": 1, "maximum": window_share.MAX_RECORD_SECONDS,
                        "description": "start: recording stops growing after this long (default 60)."},
        "keep_last_seconds": {"type": "integer", "minimum": 1, "maximum": window_share.MAX_RECORD_SECONDS,
                              "description": "stop: keep only the last N seconds (default: everything)."},
        "name": {"type": "string", "description": "stop: short name for the clip."}, "grant_id": _GRANT_ID},
        "required": ["action"]},
    requires_approval=False,
    execution_kind="io",
    preview_policy="none",
    server_policy="session_only",
    result_mode="json",
    group="sandbox",
)
def window_record(args, context):
    from mu.media import clips

    action = str(args.get("action") or "")
    if action not in ("start", "stop"):
        return _error("invalid_args", "action must be start or stop")
    try:
        if action == "start":
            seconds = max(1, min(window_share.MAX_RECORD_SECONDS, int(args.get("max_seconds") or 60)))
            _capture(context, "record_start", args, {"max_seconds": seconds}, 20.0)
            return {"ok": True, "error_code": None, "message": f"Recording, for up to {seconds} s.",
                    "data": {"max_seconds": seconds}, "artifacts": []}
        keep = int(args.get("keep_last_seconds") or 0)
        command = _capture(context, "record_stop", args, {}, 120.0)
        data, mime_type = clips.finish(command.data, command.mime_type, keep_last=keep)
        name = str(args.get("name") or "window-recording")
        descriptor = save_media(context, args, data, mime_type, name, name)
    except window_share.ShareError as exc:
        return _error(exc.code, str(exc))
    except clips.ClipError as exc:
        return _error("clip_failed", str(exc))
    except (OSError, RuntimeError, ValueError) as exc:
        return _error("artifact_failed", f"could not save the recording: {exc}")
    return {"ok": True, "error_code": None, "message": "Saved the recording; it plays in the chat.",
            "data": {"artifact_id": descriptor["artifact_id"], **_details(command)}, "artifacts": [descriptor]}
