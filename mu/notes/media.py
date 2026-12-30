"""Files embedded in notes and whiteboards, stored under ``<notes>/.media``.

A file keeps a readable name plus a content hash, so the same upload is stored once. Only
types a browser renders harmlessly are served inline; everything else downloads.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import time
from pathlib import Path
from typing import BinaryIO

from mu import notes
from mu.notes import archive

MAX_MEDIA_BYTES = 4 * 1024 ** 3
URL_PREFIX = "/api/notes/media/"
INLINE_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".webp": "image/webp", ".avif": "image/avif", ".svg": "image/svg+xml",
    ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
    ".pdf": "application/pdf",
}


def _folder() -> Path:
    return notes.root() / ".media"


class Upload:
    """A file arriving in chunks. It is written inside the media folder, so finishing is a
    rename and a large upload is only ever on disk once."""

    def __init__(self, filename: str) -> None:
        stem, suffix = os.path.splitext(os.path.basename(filename or "file"))
        self.stem = re.sub(r"[^A-Za-z0-9_-]+", "-", stem).strip("-.")[:60] or "file"
        self.suffix = re.sub(r"[^a-z0-9.]", "", suffix.lower())[:12]
        _folder().mkdir(parents=True, exist_ok=True)
        for leftover in _folder().glob(".upload-*"):  # from a process that died mid-upload
            if leftover.stat().st_mtime < time.time() - 86_400:
                leftover.unlink(missing_ok=True)
        fd, self.tmp = tempfile.mkstemp(dir=_folder(), prefix=".upload-")
        self.handle = os.fdopen(fd, "wb")
        self.digest, self.size = hashlib.sha256(), 0

    def write(self, chunk: bytes) -> None:
        self.size += len(chunk)
        if self.size > MAX_MEDIA_BYTES:
            raise notes.NoteError("file is larger than 4 GB")
        self.digest.update(chunk)
        self.handle.write(chunk)

    def finish(self) -> str:
        self.handle.close()
        name = f"{self.stem}-{self.digest.hexdigest()[:10]}{self.suffix}"
        os.replace(self.tmp, _folder() / name)
        return name

    def close(self) -> None:
        """Drop whatever was not finished."""
        self.handle.close()
        if os.path.exists(self.tmp):
            os.unlink(self.tmp)


def save(filename: str, stream: BinaryIO) -> str:
    """Store a file and return the name it is kept under."""
    upload = Upload(filename)
    try:
        while chunk := stream.read(1 << 20):
            upload.write(chunk)
        return upload.finish()
    finally:
        upload.close()


def path(name: str) -> Path:
    if not name or name.startswith(".") or "/" in name or "\\" in name:
        raise notes.NoteError("invalid media name")
    found = _folder() / name
    if not found.is_file() or found.is_symlink():
        raise notes.NoteMissing(f"file not found: {name}")
    return found


_USED = re.compile(r"""(?:/api/notes/media/|(?<![\w/])\.media/)([^\s)"'\]#?<>|\\]+)""")
# A file uploaded moments ago may not be in a saved note yet.
CLEANUP_MIN_AGE_S = 600


def names_in(text: str) -> list:
    """Stored file names that ``text`` (a note or a canvas) embeds, in order."""
    return list(dict.fromkeys(m.rstrip(".") for m in _USED.findall(text)))


def files() -> list:
    """Every stored file with the notes that embed it and whether older versions do."""
    used: dict = {}
    for note_path in [*notes.note_paths(), *archive.paths()]:
        for name in names_in(note_path.read_text(encoding="utf-8", errors="replace")):
            used.setdefault(name, []).append(notes.note_id(note_path))
    held = {"drafts": set(), "history": set()}
    for kind, found in held.items():
        for saved in (notes.root() / f".{kind}").rglob("*.json"):
            found.update(names_in(json.loads(saved.read_text(encoding="utf-8"))["content"]))
    listed = []
    for found in sorted(_folder().glob("*")) if _folder().is_dir() else []:
        if found.name.startswith(".") or found.is_symlink() or not found.is_file():
            continue
        stat = found.stat()
        listed.append({
            "name": found.name, "size": stat.st_size, "modified": stat.st_mtime,
            "type": INLINE_TYPES.get(found.suffix.lower(), "application/octet-stream"),
            "notes": used.get(found.name, []), "draft": found.name in held["drafts"],
            "history": found.name in held["history"],
        })
    return listed


def unused(*, min_age_s: float = CLEANUP_MIN_AGE_S) -> list:
    """Files no note or pending draft embeds. ``history`` marks those an old version needs."""
    cutoff = time.time() - min_age_s
    return [f for f in files() if not f["notes"] and not f["draft"] and f["modified"] <= cutoff]


def cleanup(names: list, *, min_age_s: float = CLEANUP_MIN_AGE_S) -> int:
    """Delete the named files that are still unused; returns how many went."""
    wanted = set(names)
    gone = [f for f in unused(min_age_s=min_age_s) if f["name"] in wanted]
    for item in gone:
        path(item["name"]).unlink()
    return len(gone)
