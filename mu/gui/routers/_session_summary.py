"""Round-44 F10: bounded summary reads for session listing cards.

A saved session.json embeds the full conversation history; a 200k-message
session is many MB. The listing needs only a handful of metadata fields
(``revision``, ``variables.session_type``, ``container_config``) which the
writer emits near the top of the file — decoding the whole document per
card is the dominant cost of GET /api/sessions once histories grow.
"""

from __future__ import annotations

import json
import os
import re
import threading
from typing import Callable


_MAX_BYTES = 262_144
# Fields the six-field session card needs. Everything else is skipped, so a
# multi-MB `history` value in the head window costs one scan, not one decode.
_CARD_KEYS = ("revision", "variables", "container_config", "thread_meta", "last_active_at")


_DECODER = json.JSONDecoder()
_WS = re.compile(r"[ \t\n\r]*")


def read_session_summary(path: str, *, max_bytes: int = _MAX_BYTES, keys: tuple = ()) -> dict:
    """Read the card-relevant top-level fields from session.json cheaply.

    Reads at most ``max_bytes`` from the head of the file and decodes the root
    object's top-level ``"key": value`` pairs one at a time with the C JSON
    scanner, keeping only the card keys (``revision`` / ``variables`` /
    ``container_config`` / ``thread_meta``, plus ``keys``) whose value lies
    completely inside the window. It stops at the first value the window cuts
    off (normally the giant ``history``), so the cost is bounded by the window,
    never by the document. Returns {} when nothing usable parses; callers fall
    back to a full decode only for legacy layouts that hide the card fields
    beyond the cap.
    """
    try:
        with open(path, "rb") as fh:
            blob = fh.read(max_bytes)
    except OSError:
        return {}
    truncated = len(blob) >= max_bytes
    text = blob.decode("utf-8", errors="replace")
    n = len(text)
    index = _WS.match(text, 0).end()
    if index >= n or text[index] != "{":
        return {}
    index += 1
    out: dict = {}
    while True:
        index = _WS.match(text, index).end()
        if index >= n or text[index] != '"':
            break  # root closed, window exhausted, or not an object member
        try:
            key, index = _DECODER.raw_decode(text, index)
            index = _WS.match(text, index).end()
            if index >= n or text[index] != ":":
                break
            index = _WS.match(text, index + 1).end()
            value, index = _DECODER.raw_decode(text, index)
        except (ValueError, RecursionError):
            # Value cut off by the window — nothing after it can be located.
            break
        if truncated and index >= n:
            # A scalar touching the end of a cut window may itself be cut
            # (``12`` read as ``1``); never trust it.
            break
        # Match json.loads semantics: duplicate keys overwrite (last wins),
        # so keep scanning to the root close instead of stopping early.
        if key in _CARD_KEYS or key in keys:
            out[key] = value
        index = _WS.match(text, index).end()
        if index < n and text[index] == ",":
            index += 1
            continue
        break
    return out


# ── stat-keyed cache ──────────────────────────────────────────────────────
#
# Session lists and thread rosters are polled every few seconds by every open
# client, while a session document only changes when it is saved. Everything
# derived from a document is therefore cached against the file's identity
# (mtime, ctime, size, inode): an atomic save replaces the inode, a chmod/chown
# moves ctime, so a stale entry can never be served. An unchanged session costs
# one ``stat`` per poll instead of a read and a parse.

_CACHE_LOCK = threading.Lock()
_CACHE: dict[tuple, tuple[tuple, object]] = {}
_CACHE_MAX = 4096


def _stamp(path: str) -> tuple | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_ctime_ns, st.st_size, st.st_ino)


def cached_by_stat(kind: str, path: str, compute: Callable[[], object]):
    """Return ``compute()`` for ``path``, reusing the last result while the file is unchanged.

    The result is shared between callers: treat it as read-only.
    """
    stamp = _stamp(path)
    if stamp is None:
        with _CACHE_LOCK:
            _CACHE.pop((kind, path), None)
        return compute()
    key = (kind, path)
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
    if hit is not None and hit[0] == stamp:
        return hit[1]
    value = compute()
    # Only keep the result when the file did not change while it was read.
    if _stamp(path) == stamp:
        with _CACHE_LOCK:
            if len(_CACHE) >= _CACHE_MAX:
                _CACHE.clear()
            _CACHE[key] = (stamp, value)
    return value


def _read_card(path: str) -> dict:
    data = read_session_summary(path)
    try:
        size = os.path.getsize(path)
    except OSError:
        size = 0
    if size > _MAX_BYTES and any(k not in data for k in ("revision", "variables", "container_config")):
        # Legacy layout: the card keys were serialized after a huge history,
        # beyond the head window. One full decode keeps the card correct; the
        # result is cached until the file changes, and the next save rewrites
        # the document with the cards first.
        try:
            with open(path, "r", encoding="utf-8") as fh:
                full = json.load(fh)
        except (OSError, ValueError):
            full = None
        if isinstance(full, dict):
            data = {k: full[k] for k in _CARD_KEYS if k in full}
    return data


def read_session_card(path: str) -> dict:
    """The card fields of a saved session (``_CARD_KEYS``), cached until the file changes.

    Read-only: the returned mapping is shared between callers.
    """
    return cached_by_stat("card", path, lambda: _read_card(path))
