"""Comments on notes, kept beside them under ``<notes>/.comments``.

A comment never changes the note, so agents may add one without approval. Resolving and
deleting are the operator's.
"""
from __future__ import annotations

import json
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List

from mu import notes

MAX_TEXT = 4_000
MAX_COMMENTS = 500
_LOCK = threading.Lock()


def _path(note_id: str) -> Path:
    return notes.root() / ".comments" / (notes.slot(note_id) + ".json")


def listing(note_id: str) -> List[Dict[str, Any]]:
    path = _path(note_id)
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else []


def _store(note_id: str, items: List[Dict[str, Any]]) -> None:
    path = _path(note_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(items), encoding="utf-8")


def add(note_id: str, text: str, *, author: str = "you", quote: str = "",
        reply_to: str = "") -> Dict[str, Any]:
    text = text.strip()
    if not text or len(text) > MAX_TEXT:
        raise notes.NoteError(f"a comment needs 1 to {MAX_TEXT} characters")
    notes.as_text(note_id)  # the note must exist
    with _LOCK:
        items = listing(note_id)
        if len(items) >= MAX_COMMENTS:
            raise notes.NoteError("this note has too many comments")
        if reply_to:
            parent = next((c for c in items if c["id"] == reply_to), None)
            if parent is None:
                raise notes.NoteMissing("the comment being replied to is gone")
            reply_to = parent["reply_to"] or parent["id"]  # one level of replies
        item = {"id": uuid.uuid4().hex[:8], "author": author, "text": text,
                "quote": quote.strip()[:500], "reply_to": reply_to, "resolved": False,
                "at": time.time()}
        _store(note_id, items + [item])
    return item


def resolve(note_id: str, comment_id: str, resolved: bool) -> None:
    with _LOCK:
        items = listing(note_id)
        found = next((c for c in items if c["id"] == comment_id), None)
        if found is None:
            raise notes.NoteMissing("no such comment")
        found["resolved"] = bool(resolved)
        _store(note_id, items)


def delete(note_id: str, comment_id: str) -> None:
    with _LOCK:
        _store(note_id, [c for c in listing(note_id)
                         if comment_id not in (c["id"], c["reply_to"])])


def move(note_id: str, new_id: str) -> None:
    if _path(note_id).is_file():
        _path(note_id).replace(_path(new_id))


def forget(note_id: str) -> None:
    _path(note_id).unlink(missing_ok=True)
