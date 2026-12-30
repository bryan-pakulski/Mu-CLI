"""The operator's notes: Markdown files and JSON Canvas mind maps under ``$MUCLI_HOME/notes``.

A note id is its path below the root without ``.md`` (``infra/Deploy``); canvases keep their
suffix (``infra/Map.canvas``). ``[[id]]`` links notes. ``@[[id]]`` in a chat or job message
attaches the note's content to that message (:func:`expand_references`).

Agents propose changes as drafts under ``.drafts``; only the operator applies one
(:func:`approve_draft`).
"""
from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

from mu.notes import outline
from utils import config

MAX_NOTE_BYTES = 1_000_000
MAX_REF_CHARS = 20_000
MAX_REFS_CHARS = 60_000
ATTACHED_OPEN = "<attached-notes>"

_REF = re.compile(r"@\[\[([^\[\]\n|#]+)\]\]")
_LINK = re.compile(r"\[\[([^\[\]\n|#]+)((?:#[^\[\]\n|]*)?(?:\|[^\[\]\n]*)?)\]\]")
_BAD_CHARS = re.compile(r'[\x00-\x1f\\:*?"<>|\[\]#]')


class NoteError(ValueError):
    status = 400


class NoteMissing(NoteError):
    status = 404


class NoteConflict(NoteError):
    status = 409


def root() -> Path:
    return Path(config.HISTORY_DIR).expanduser() / "notes"


def _file(note_id: str) -> Path:
    parts = str(note_id or "").strip().split("/")
    if any(not p.strip() or p.startswith(".") or _BAD_CHARS.search(p) for p in parts):
        raise NoteError(f"invalid note name: {note_id!r}")
    name = "/".join(parts)
    path = root() / (name if name.endswith(".canvas") else name + ".md")
    if not path.resolve().is_relative_to(root().resolve()):
        raise NoteError("note path leaves the notes folder")
    return path


def _id(path: Path) -> str:
    rel = path.relative_to(root()).as_posix()
    return rel[:-3] if rel.endswith(".md") else rel


def _paths() -> List[Path]:
    base = root()
    if not base.is_dir():
        return []
    found = []
    for folder, dirs, files in os.walk(base):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        found += [Path(folder) / f for f in files
                  if f.endswith((".md", ".canvas")) and not f.startswith(".")]
    return sorted(found, key=lambda p: _id(p).lower())


def _text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def list_notes(query: str = "") -> List[Dict[str, Any]]:
    """All notes; with ``query``, those matching it in name (first) or content."""
    needle = query.strip().lower()
    by_name, by_content = [], []
    for path in _paths():
        note_id = _id(path)
        row = {"id": note_id, "kind": "canvas" if path.suffix == ".canvas" else "note",
               "updated_at": path.stat().st_mtime}
        if not needle or needle in note_id.lower():
            by_name.append(row)
        elif needle in _text(path).lower():
            by_content.append(row)
    return by_name + by_content


def resolve(link: str) -> Optional[str]:
    """The note a ``[[link]]`` names: its exact id, else the first note with that file name."""
    want = link.strip().lower()
    ids = [_id(p) for p in _paths()]
    for match in (lambda i: i.lower() == want, lambda i: i.lower().rsplit("/", 1)[-1] == want):
        found = next((i for i in ids if match(i)), None)
        if found:
            return found
    return None


def read(note_id: str) -> Dict[str, Any]:
    path = _file(note_id)
    if not path.is_file():
        raise NoteMissing(f"note not found: {note_id}")
    note_id = _id(path)
    backlinks = [
        _id(other) for other in _paths()
        if other != path and any(resolve(m[1]) == note_id for m in _LINK.finditer(_text(other)))
    ]
    return {"id": note_id, "content": _text(path), "backlinks": backlinks,
            "version": str(path.stat().st_mtime_ns)}


def write(note_id: str, content: str, *, version: Optional[str] = None,
          author: str = "you", summary: str = "") -> str:
    """Save a note and return its new version. ``version=None`` creates it; otherwise it
    must be the version the caller last read, so two tabs cannot overwrite each other."""
    path = _file(note_id)
    if len(content.encode("utf-8")) > MAX_NOTE_BYTES:
        raise NoteError("note is larger than 1 MB")
    if version is None and path.exists():
        raise NoteConflict(f"a note named {note_id} already exists")
    if version is not None and (not path.is_file() or str(path.stat().st_mtime_ns) != version):
        raise NoteConflict("the note changed since you opened it; reload it")
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".save-")
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(content)
    previous = _text(path) if path.is_file() else None
    os.replace(tmp, path)
    history.record(_id(path), content, author=author, summary=summary, previous=previous)
    return str(path.stat().st_mtime_ns)


def delete(note_id: str) -> None:
    path = _file(note_id)
    if not path.is_file():
        raise NoteMissing(f"note not found: {note_id}")
    saved_as = _id(path)
    path.unlink()
    history.forget(saved_as)
    comments.forget(saved_as)


def rename(note_id: str, new_id: str) -> str:
    """Move a note and repoint the ``[[links]]`` to it."""
    source, target = _file(note_id), _file(new_id)
    if not source.is_file():
        raise NoteMissing(f"note not found: {note_id}")
    if (source.suffix == ".canvas") != (target.suffix == ".canvas"):
        raise NoteError("a rename cannot turn a note into a canvas")
    if target.exists():
        raise NoteConflict(f"a note named {new_id} already exists")
    old, new = _id(source), _id(target)
    # Resolve links before the move, while they still find the old file.
    rewrites = {}
    for path in _paths():
        text = _text(path)
        changed = _LINK.sub(
            lambda m: f"[[{new}{m[2]}]]" if resolve(m[1]) == old else m[0], text)
        if path.suffix == ".canvas":  # note cards point at the file
            changed = changed.replace(f'"file": {json.dumps(source.relative_to(root()).as_posix())}',
                                      f'"file": {json.dumps(target.relative_to(root()).as_posix())}')
        if changed != text:
            rewrites[path] = changed
    target.parent.mkdir(parents=True, exist_ok=True)
    source.rename(target)
    history.move(old, new)
    comments.move(old, new)
    for path, text in rewrites.items():
        (target if path == source else path).write_text(text, encoding="utf-8")
    return new


def _folder(folder_id: str) -> Path:
    _file(folder_id)  # the same naming rules as a note
    return root() / "/".join(folder_id.strip().split("/"))


def list_folders() -> List[str]:
    """Every folder, empty ones included, as ids."""
    base = root()
    found = []
    for folder, dirs, _files in os.walk(base):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        found += [(Path(folder) / d).relative_to(base).as_posix() for d in dirs]
    return sorted(found, key=str.lower)


def create_folder(folder_id: str) -> str:
    target = _folder(folder_id)
    if target.exists():
        raise NoteConflict(f"{folder_id} already exists")
    try:
        target.mkdir(parents=True)
    except OSError as exc:
        raise NoteError(f"cannot create the folder {folder_id}") from exc
    return target.relative_to(root()).as_posix()


def rename_folder(folder_id: str, new_id: str) -> str:
    """Rename or move a folder with everything in it, repointing links note by note."""
    source, target = _folder(folder_id), _folder(new_id)
    if not source.is_dir():
        raise NoteMissing(f"folder not found: {folder_id}")
    if target.exists():
        raise NoteConflict(f"{new_id} already exists")
    if target.is_relative_to(source):
        raise NoteError("a folder cannot be moved into itself")
    old, new = source.relative_to(root()).as_posix(), target.relative_to(root()).as_posix()
    inside = [f for f in list_folders() if f.startswith(old + "/")]
    for folder in [old, *inside]:
        (root() / (new + folder[len(old):])).mkdir(parents=True, exist_ok=True)
    for path in _paths():
        if path.is_relative_to(source):
            note = _id(path)
            rename(note, new + note[len(old):])
    for folder in [*sorted(inside, key=len, reverse=True), old]:
        (root() / folder).rmdir()
    return new


def folder_notes(folder_id: str) -> List[str]:
    """The ids of every note in a folder and its subfolders."""
    target = _folder(folder_id)
    if not target.is_dir():
        raise NoteMissing(f"folder not found: {folder_id}")
    return [_id(p) for p in _paths() if p.is_relative_to(target)]


def prune_folder(folder_id: str) -> None:
    """Remove a folder's empty directories; anything that is not a note stays."""
    target = _folder(folder_id)
    for directory, _dirs, _files in os.walk(target, topdown=False):
        if not os.listdir(directory):
            os.rmdir(directory)


def delete_folder(folder_id: str) -> None:
    for note_id in folder_notes(folder_id):
        delete(note_id)
    prune_folder(folder_id)


def expand_references(text: str) -> str:
    """``text`` with the content of every ``@[[note]]`` it mentions attached below it."""
    if ATTACHED_OPEN in text:
        return text
    blocks, seen, budget = [], set(), MAX_REFS_CHARS
    for match in _REF.finditer(text):
        note_id = resolve(match[1])
        key = note_id or match[1].strip()
        if key in seen:
            continue
        seen.add(key)
        if note_id is None:
            blocks.append(f'<note name="{key}">(no note has this name)</note>')
            continue
        body = _text(_file(note_id))
        if note_id.endswith(".canvas"):
            body = outline.to_outline(body)
        limit = min(MAX_REF_CHARS, budget)
        if len(body) > limit:
            body = body[:limit] + "\n[truncated]"
        budget -= min(len(body), budget)
        blocks.append(f'<note name="{note_id}">\n{body}\n</note>')
    if not blocks:
        return text
    return "\n\n".join([text, ATTACHED_OPEN + "\n" + "\n".join(blocks) + "\n</attached-notes>"])


def as_text(note_id: str) -> str:
    """A note as a model reads it: Markdown as written, a mind map as an outline."""
    path = _file(note_id)
    if not path.is_file():
        raise NoteMissing(f"note not found: {note_id}")
    return outline.to_outline(_text(path)) if path.suffix == ".canvas" else _text(path)


def _draft_file(note_id: str) -> Path:
    _file(note_id)  # same name rules as a note
    return root() / ".drafts" / (note_id + ".json")


def save_draft(note_id: str, content: str, *, summary: str = "") -> str:
    """Propose a new note or a full replacement; returns the note id it targets.
    One draft per note: a newer proposal replaces the pending one."""
    note_id = resolve(note_id) or note_id.strip().removesuffix(".md")
    path = _file(note_id)
    if note_id.endswith(".canvas"):
        try:
            content = outline.from_outline(content, _text(path) if path.is_file() else "")
        except ValueError as exc:
            raise NoteError(str(exc)) from exc
    if len(content.encode("utf-8")) > MAX_NOTE_BYTES:
        raise NoteError("note is larger than 1 MB")
    draft = _draft_file(note_id)
    draft.parent.mkdir(parents=True, exist_ok=True)
    draft.write_text(json.dumps({
        "content": content, "summary": summary.strip()[:300],
        "base": str(path.stat().st_mtime_ns) if path.is_file() else None,
    }), encoding="utf-8")
    return note_id


def list_drafts() -> List[Dict[str, Any]]:
    folder = root() / ".drafts"
    drafts = []
    for path in sorted(folder.rglob("*.json")):
        note_id = path.relative_to(folder).as_posix()[:-len(".json")]
        data = json.loads(_text(path))
        drafts.append({"id": note_id, "summary": data["summary"], "new": data["base"] is None,
                       "updated_at": path.stat().st_mtime})
    return drafts


def read_draft(note_id: str) -> Dict[str, Any]:
    path = _draft_file(note_id)
    if not path.is_file():
        raise NoteMissing(f"no draft for: {note_id}")
    data = json.loads(_text(path))
    note = _file(note_id)
    current = _text(note) if note.is_file() else ""
    before, after = current, data["content"]
    if note_id.endswith(".canvas"):  # compare outlines, not JSON
        before, after = (outline.to_outline(current) if current else ""), outline.to_outline(after)
    diff = "\n".join(difflib.unified_diff(
        before.splitlines(), after.splitlines(),
        f"a/{note_id}", f"b/{note_id}", lineterm=""))
    now = str(note.stat().st_mtime_ns) if note.is_file() else None
    return {"id": note_id, "content": data["content"], "preview": after, "summary": data["summary"],
            "new": data["base"] is None, "diff": diff, "stale": now != data["base"]}


def discard_draft(note_id: str) -> None:
    path = _draft_file(note_id)
    if not path.is_file():
        raise NoteMissing(f"no draft for: {note_id}")
    path.unlink()
    folder = path.parent
    while folder != root() and not any(folder.iterdir()):
        folder.rmdir()
        folder = folder.parent


def approve_draft(note_id: str) -> str:
    """Apply a draft. Refused if the note changed after the draft was made."""
    draft = read_draft(note_id)
    if draft["stale"]:
        raise NoteConflict("the note changed after this draft was written; discard it and ask again")
    path = _file(note_id)
    version = write(note_id, draft["content"],
                    version=str(path.stat().st_mtime_ns) if path.is_file() else None,
                    author="agent", summary=draft["summary"] or "Agent change")
    discard_draft(note_id)
    return version


def slot(note_id: str) -> str:
    """A flat file name for what is kept about a note."""
    return hashlib.sha256(note_id.encode("utf-8")).hexdigest()[:24]


def note_paths() -> List[Path]:
    return _paths()


def note_id(path: Path) -> str:
    return _id(path)


def restore(note_id: str, version: str) -> str:
    """Make an earlier version current, as a new version."""
    path = _file(note_id)
    old = history.read(note_id, version)
    return write(note_id, old["content"], version=str(path.stat().st_mtime_ns),
                 summary="Restored an earlier version")


# Imported last: both keep their files through the functions above.
from mu.notes import comments, history  # noqa: E402
