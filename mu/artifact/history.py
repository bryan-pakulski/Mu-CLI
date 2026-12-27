"""Visualization extraction helpers for durable conversation history.

MUCLI_VISUALIZATION_TIMELINE_V2
"""
from __future__ import annotations

import json
from typing import Any, Iterable


_ALLOWED_FIELDS = {
    "artifact_id",
    "name",
    "title",
    "size",
    "mime_type",
    "created_at",
    "kind",
    "display",
    "height",
    "view_url",
    "download_url",
    "timeline_turn_id",
    "timeline_history_index",
    "timeline_part_index",
}


def _decode_json_layers(value: Any, limit: int = 4) -> Any:
    current = value
    for _ in range(limit):
        if not isinstance(current, str):
            break
        stripped = current.strip()
        if not stripped or stripped[:1] not in {"{", "[", '"'}:
            break
        try:
            current = json.loads(stripped)
        except (TypeError, ValueError):
            break
    return current


# Captures (window_snapshot, window_record...) that the chat shows in place.
INLINE_MEDIA_TYPES = frozenset({"image/png", "image/jpeg", "video/mp4", "video/webm"})


# Tools whose calls can put a card in the chat; replay anchors cards to these calls.
VISUALIZATION_TOOLS = frozenset({"publish_visualization", "create_visualization", "render_visualization"})
INLINE_ARTIFACT_TOOLS = VISUALIZATION_TOOLS | {
    "upload_artifact", "browser_snapshot", "window_snapshot", "window_record",
    "display_input", "display_snapshot", "display_record",
}


def timeline_anchor(
    context, args: dict[str, Any]
) -> tuple[str, int, int]:
    """Locate this publish call in durable history without trusting indexes alone.

    The stable user-turn id survives session reload and completed-turn
    compaction. Numeric indexes are stored only to retain the exact live tool
    boundary while that boundary still exists; replay validates them against
    the stable turn before using them.
    """
    session = getattr(context, "session", None)
    manager = getattr(session, "session_manager", None)
    history = list(getattr(manager, "history", []) or [])
    if not history:
        return "", -1, -1

    try:
        turn_index = int(getattr(manager, "_active_turn_start_index", -1))
    except (TypeError, ValueError):
        turn_index = -1
    if not (0 <= turn_index < len(history)):
        turn_index = -1
    if turn_index < 0 or history[turn_index].get("role") != "user":
        turn_index = next(
            (
                index
                for index in range(len(history) - 1, -1, -1)
                if history[index].get("role") == "user"
                and history[index].get("timeline_id")
            ),
            -1,
        )
    turn_id = (
        str(history[turn_index].get("timeline_id") or "")
        if turn_index >= 0
        else ""
    )
    if not turn_id:
        return "", -1, -1

    wanted_name = str(args.get("name") or "")
    history_index = -1
    part_index = -1
    for candidate_index in range(len(history) - 1, turn_index, -1):
        parts = history[candidate_index].get("parts", []) or []
        for candidate_part_index in range(len(parts) - 1, -1, -1):
            part = parts[candidate_part_index]
            if part.get("type") != "tool_call":
                continue
            if str(part.get("tool_name") or "").strip().lower() not in INLINE_ARTIFACT_TOOLS:
                continue
            tool_args = (
                part.get("tool_args")
                if isinstance(part.get("tool_args"), dict)
                else {}
            )
            if wanted_name and str(tool_args.get("name") or "") != wanted_name:
                continue
            history_index = candidate_index
            part_index = candidate_part_index
            break
        if history_index >= 0:
            break
    return turn_id, history_index, part_index


def is_inline_media(value: dict[str, Any]) -> bool:
    mime_type = str(value.get("mime_type") or "").split(";", 1)[0].strip().lower()
    return value.get("kind") == "file" and value.get("display") == "inline" and mime_type in INLINE_MEDIA_TYPES


def _normalized_visualization(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    if value.get("kind") != "visualization" and not is_inline_media(value):
        return None
    artifact_id = str(value.get("artifact_id") or "").strip()
    if not artifact_id:
        return None
    out = {key: value[key] for key in _ALLOWED_FIELDS if key in value}
    out["artifact_id"] = artifact_id
    out["kind"] = value["kind"]
    return out


def extract_visualization(value: Any) -> dict[str, Any] | None:
    """Recursively recover one visualization descriptor from tool output.

    Tool transports may wrap results in JSON strings, ``data``, ``result``,
    ``content`` or list envelopes. The old extractor only handled three fixed
    dictionary paths, which caused valid visualizations to fall back to the end
    of conversation history.
    """
    root = _decode_json_layers(value)
    stack: list[tuple[Any, int]] = [(root, 0)]
    visited = 0

    while stack and visited < 1000:
        current, depth = stack.pop()
        visited += 1
        current = _decode_json_layers(current)

        direct = _normalized_visualization(current)
        if direct is not None:
            return direct
        if depth >= 8:
            continue

        if isinstance(current, dict):
            # Visit common result wrappers first while still supporting arbitrary
            # nested tool response shapes.
            priority = (
                "artifact",
                "artifacts",
                "data",
                "result",
                "output",
                "content",
                "value",
                "payload",
            )
            seen_keys = set()
            for key in reversed(priority):
                if key in current:
                    stack.append((current[key], depth + 1))
                    seen_keys.add(key)
            for key, child in reversed(list(current.items())):
                if key not in seen_keys:
                    stack.append((child, depth + 1))
        elif isinstance(current, (list, tuple)):
            for child in reversed(current):
                stack.append((child, depth + 1))

    return None


def match_visualization_reference(
    value: Any,
    candidates: Iterable[dict[str, Any]],
    seen_ids: set[str] | None = None,
) -> dict[str, Any] | None:
    """Match a registry descriptor when raw tool output references its ID."""
    seen = seen_ids or set()
    if isinstance(value, str):
        text = value
    else:
        try:
            text = json.dumps(value, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = str(value)

    for candidate in candidates:
        artifact_id = str(candidate.get("artifact_id") or "")
        if artifact_id and artifact_id not in seen and artifact_id in text:
            return dict(candidate)
    return None


def merge_registry_descriptor(
    extracted: dict[str, Any] | None,
    registry_by_id: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    if extracted is None:
        return None
    artifact_id = str(extracted.get("artifact_id") or "")
    registered = registry_by_id.get(artifact_id)
    if not registered:
        return extracted
    merged = dict(extracted)
    merged.update(registered)
    return merged
