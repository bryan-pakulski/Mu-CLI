"""Notes the operator keeps but no longer works with, under ``<notes>/.archive``.

Being in a hidden folder keeps them out of the list, search, links and agents' tools. Their
history, comments and embedded files stay with them.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any, Dict, List

from mu import notes
from mu.notes import comments, history, outline


def _root() -> Path:
    return notes.root() / ".archive"


def _path(note_id: str) -> Path:
    return _root() / notes._file(note_id).relative_to(notes.root())


def _id(path: Path) -> str:
    name = path.relative_to(_root()).as_posix()
    return name[:-3] if name.endswith(".md") else name


def _slot(note_id: str) -> str:
    """Where history and comments live meanwhile; no live note id can start with a dot."""
    return f".archive/{note_id}"


def paths() -> List[Path]:
    return sorted((p for p in _root().rglob("*") if p.is_file() and p.suffix in (".md", ".canvas")),
                  key=lambda p: _id(p).lower())


def listing() -> List[Dict[str, Any]]:
    return [{"id": _id(p), "kind": "canvas" if p.suffix == ".canvas" else "note",
             "archived_at": p.stat().st_ctime} for p in paths()]


def _existing(note_id: str) -> Path:
    path = _path(note_id)
    if not path.is_file():
        raise notes.NoteMissing(f"archived note not found: {note_id}")
    return path


def _move_extras(source: str, target: str) -> None:
    history.forget(target)
    comments.forget(target)
    history.move(source, target)
    comments.move(source, target)


def add(note_id: str) -> str:
    """Archive a note; returns its id in the archive."""
    source = notes._file(note_id)
    if not source.is_file():
        raise notes.NoteMissing(f"note not found: {note_id}")
    saved_as = notes._id(source)
    stem, suffix = (saved_as[:-7], ".canvas") if saved_as.endswith(".canvas") else (saved_as, "")
    archived, number = saved_as, 2
    while _path(archived).exists():
        archived, number = f"{stem} ({number}){suffix}", number + 1
    target = _path(archived)
    target.parent.mkdir(parents=True, exist_ok=True)
    source.rename(target)
    _move_extras(saved_as, _slot(archived))
    return archived


def add_folder(folder_id: str) -> int:
    """Archive every note in a folder, then remove the folder."""
    inside = notes.folder_notes(folder_id)
    for note_id in inside:
        add(note_id)
    notes.prune_folder(folder_id)
    return len(inside)


def read(note_id: str) -> Dict[str, Any]:
    path = _existing(note_id)
    content = path.read_text(encoding="utf-8", errors="replace")
    preview = outline.to_outline(content) if path.suffix == ".canvas" else content
    return {"id": _id(path), "preview": preview, "archived_at": path.stat().st_ctime}


def restore(note_id: str) -> str:
    source = _existing(note_id)
    restored = _id(source)
    target = notes._file(restored)
    if target.exists():
        raise notes.NoteConflict(f"a note named {restored} already exists; rename it first")
    target.parent.mkdir(parents=True, exist_ok=True)
    source.rename(target)
    _move_extras(_slot(restored), restored)
    return restored


def delete(note_id: str) -> None:
    path = _existing(note_id)
    slot = _slot(_id(path))
    path.unlink()
    history.forget(slot)
    comments.forget(slot)
