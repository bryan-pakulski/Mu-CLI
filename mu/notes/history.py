"""Past versions of each note, kept under ``<notes>/.history``.

The operator's autosaves within a few minutes share one version; every approved agent draft
and every restore gets its own.
"""
from __future__ import annotations

import difflib
import json
import shutil
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from mu import notes
from mu.notes import outline

COALESCE_S = 300
MAX_VERSIONS = 100


def folder(note_id: str) -> Path:
    return notes.root() / ".history" / notes.slot(note_id)


def _versions(note_id: str) -> List[Path]:
    return sorted(folder(note_id).glob("*.json"), key=lambda p: int(p.stem))


def _load(path: Path) -> Dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _put(path: Path, content: str, author: str, summary: str, started: float) -> None:
    path.write_text(json.dumps({"content": content, "author": author, "summary": summary,
                                "started": started, "at": time.time()}), encoding="utf-8")


def record(note_id: str, content: str, *, author: str = "you", summary: str = "",
           previous: Optional[str] = None) -> None:
    """Keep ``content`` as the newest version. ``previous`` seeds a note that has no history."""
    folder(note_id).mkdir(parents=True, exist_ok=True)
    versions = _versions(note_id)
    if not versions and previous is not None:
        versions = [folder(note_id) / f"{time.time_ns()}.json"]
        _put(versions[0], previous, "you", "Before history", time.time())
    last = _load(versions[-1]) if versions else None
    if last and last["content"] == content:
        return
    if (last and author == last["author"] == "you" and not summary and not last["summary"]
            and time.time() - last["started"] < COALESCE_S):
        _put(versions[-1], content, author, summary, last["started"])
        return
    _put(folder(note_id) / f"{time.time_ns()}.json", content, author, summary, time.time())
    for stale in _versions(note_id)[:-MAX_VERSIONS]:
        stale.unlink()


def versions(note_id: str) -> List[Dict[str, Any]]:
    """Newest first, without content."""
    found = []
    for path in reversed(_versions(note_id)):
        data = _load(path)
        found.append({"version": path.stem, "author": data["author"],
                      "summary": data["summary"], "at": data["at"]})
    return found


def read(note_id: str, version: str) -> Dict[str, Any]:
    """One version, with what it changed from the one before."""
    paths = _versions(note_id)
    index = next((i for i, p in enumerate(paths) if p.stem == version), None)
    if index is None:
        raise notes.NoteMissing(f"no such version of {note_id}")
    data = _load(paths[index])
    before = _load(paths[index - 1])["content"] if index else ""
    after = data["content"]
    if note_id.endswith(".canvas"):
        before, after = (outline.to_outline(t) if t else "" for t in (before, after))
    diff = "\n".join(difflib.unified_diff(
        before.splitlines(), after.splitlines(), f"a/{note_id}", f"b/{note_id}", lineterm=""))
    return {"version": version, "content": data["content"], "author": data["author"],
            "summary": data["summary"], "at": data["at"], "diff": diff}


def move(note_id: str, new_id: str) -> None:
    if folder(note_id).is_dir():
        shutil.rmtree(folder(new_id), ignore_errors=True)
        folder(note_id).rename(folder(new_id))


def forget(note_id: str) -> None:
    shutil.rmtree(folder(note_id), ignore_errors=True)
