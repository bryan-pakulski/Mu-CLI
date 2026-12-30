"""``/api/notes``: the operator's notes and mind maps (mu/notes)."""
from __future__ import annotations

from typing import Any, Callable, Dict

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from mu import notes
from mu.gui import csrf
from mu.notes import comments, history, media

from mu.notes import archive

router = APIRouter()


def _run(action: Callable[[], Any]) -> Any:
    try:
        return action()
    except notes.NoteError as exc:
        raise HTTPException(status_code=exc.status, detail=str(exc)) from exc


@router.get("")
def list_notes(q: str = ""):
    return {"notes": notes.list_notes(q), "folders": notes.list_folders()}


@router.get("/drafts")
def list_drafts():
    return {"drafts": notes.list_drafts()}


@router.get("/draft")
def read_draft(id: str):
    return _run(lambda: notes.read_draft(id))


# Applying or discarding a draft is the operator's decision: there is no tool for it.
@router.post("/draft/approve")
def approve_draft(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    note_id = str(payload.get("id") or "")
    return {"id": note_id, "version": _run(lambda: notes.approve_draft(note_id))}


@router.delete("/draft")
def discard_draft(request: Request, id: str):
    csrf.check_request(request)
    _run(lambda: notes.discard_draft(id))
    return {"ok": True}


@router.get("/doc")
def read_note(id: str):
    # A [[link]] may name a note by its file name alone.
    return _run(lambda: notes.read(notes.resolve(id) or id))


@router.put("/doc")
def save_note(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    note_id = str(payload.get("id") or "")
    version = payload.get("version")
    saved = _run(lambda: notes.write(
        note_id, str(payload.get("content") or ""),
        version=None if version is None else str(version)))
    return {"id": note_id, "version": saved}


@router.post("/rename")
def rename_note(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    return {"id": _run(lambda: notes.rename(str(payload.get("id") or ""), str(payload.get("to") or "")))}


@router.delete("/doc")
def delete_note(request: Request, id: str):
    csrf.check_request(request)
    _run(lambda: notes.delete(id))
    return {"ok": True}


@router.get("/history")
def list_versions(id: str):
    return {"versions": _run(lambda: history.versions(id))}


@router.get("/version")
def read_version(id: str, version: str):
    return _run(lambda: history.read(id, version))


@router.post("/restore")
def restore_version(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    note_id = str(payload.get("id") or "")
    return {"id": note_id, "version": _run(lambda: notes.restore(note_id, str(payload.get("version") or "")))}


@router.get("/comments")
def list_comments(id: str):
    return {"comments": _run(lambda: comments.listing(id))}


@router.post("/comments")
def add_comment(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    return _run(lambda: comments.add(
        str(payload.get("id") or ""), str(payload.get("text") or ""),
        quote=str(payload.get("quote") or ""), reply_to=str(payload.get("reply_to") or "")))


@router.post("/comments/resolve")
def resolve_comment(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    _run(lambda: comments.resolve(str(payload.get("id") or ""), str(payload.get("comment") or ""),
                                  bool(payload.get("resolved"))))
    return {"ok": True}


@router.delete("/comments")
def delete_comment(request: Request, id: str, comment: str):
    csrf.check_request(request)
    _run(lambda: comments.delete(id, comment))
    return {"ok": True}


# Deleting files is the operator's decision: there is no tool for it.
@router.get("/files/unused")
def unused_files():
    return {"files": _run(media.unused)}


@router.post("/files/cleanup")
def cleanup_files(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    return {"removed": _run(lambda: media.cleanup([str(n) for n in payload.get("names") or []]))}


# The body is the file itself: a multipart form would be spooled to a temp folder first.
@router.put("/media")
async def upload_media(request: Request, name: str = "file"):
    csrf.check_request(request)
    upload = None
    try:
        upload = media.Upload(name)
        async for chunk in request.stream():
            await run_in_threadpool(upload.write, chunk)
        saved = upload.finish()
    except notes.NoteError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=507, detail=f"could not store the file: {exc.strerror}") from exc
    finally:
        if upload:
            upload.close()
    return {"name": saved, "url": media.URL_PREFIX + saved}


@router.post("/folder")
def create_folder(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    return {"id": _run(lambda: notes.create_folder(str(payload.get("id") or "")))}


@router.post("/folder/rename")
def rename_folder(request: Request, payload: Dict[str, Any]):
    csrf.check_request(request)
    return {"id": _run(lambda: notes.rename_folder(str(payload.get("id") or ""), str(payload.get("to") or "")))}


@router.get("/archive")
def list_archived():
    return {"notes": _run(archive.listing)}


@router.get("/archive/doc")
def read_archived(id: str):
    return _run(lambda: archive.read(id))


@router.post("/archive")
def archive_note(request: Request, payload: dict):
    csrf.check_request(request)
    target = str(payload.get("id") or "")
    if payload.get("folder"):
        return {"count": _run(lambda: archive.add_folder(target))}
    return {"id": _run(lambda: archive.add(target))}


@router.post("/archive/restore")
def restore_note(request: Request, payload: dict):
    csrf.check_request(request)
    return {"id": _run(lambda: archive.restore(str(payload.get("id") or "")))}


@router.delete("/archive")
def delete_archived(request: Request, id: str):
    csrf.check_request(request)
    _run(lambda: archive.delete(id))
    return {"ok": True}


@router.delete("/folder")
def delete_folder(request: Request, id: str):
    csrf.check_request(request)
    _run(lambda: notes.delete_folder(id))
    return {"ok": True}


@router.get("/media/{name}")
def read_media(name: str):
    found = _run(lambda: media.path(name))
    mime = media.INLINE_TYPES.get(found.suffix.lower())
    headers = {"X-Content-Type-Options": "nosniff"}
    # An SVG opened directly is a document: keep its scripts from running on this origin.
    if mime != "application/pdf":
        headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'"
    if mime is None:
        return FileResponse(found, media_type="application/octet-stream", filename=name, headers=headers)
    return FileResponse(found, media_type=mime, headers=headers)
