"""Agent tools over the operator's notes: search, read, fetch embedded files, read history,
comment, and draft a change for approval.

They work only where the notes folder exists, so never inside a job or session container.
"""
from __future__ import annotations

from typing import Any, Callable, Dict

from mu import notes
from mu.notes import comments, history, media
from mu.tools import tool

PAGE_CHARS = 20_000
MAX_SHOWN_BYTES = 50 * 1024 * 1024
# The model is shown at most this many files from one tool result.
FILES_PER_CALL = 8
TEXT_TYPES = {".txt", ".md", ".csv", ".tsv", ".json", ".yaml", ".yml", ".toml", ".log", ".xml",
              ".html", ".py", ".js", ".ts", ".sh", ".sql", ".ini", ".cfg"}


def _run(action: Callable[[], Dict[str, Any]]) -> Dict[str, Any]:
    if not notes.root().is_dir():
        return {"ok": False, "error_code": "no_notes", "data": {},
                "message": "There are no notes available in this session."}
    try:
        return {"ok": True, **action()}
    except notes.NoteError as exc:
        return {"ok": False, "error_code": "note_error", "message": str(exc), "data": {}}


@tool(name="notes_search", group="notes", phase="notes", requires_approval=False,
      execution_kind="read", preview_policy="none",
      description="Search the user's notes and mind maps (their own documentation) by name and content. "
                  "An empty query lists all. Check it when a task may be covered by their documented "
                  "conventions, procedures or architecture.",
      parameters={"type": "object", "properties": {"query": {"type": "string"}}})
def notes_search(args: Dict[str, Any], _context) -> Dict[str, Any]:
    def action():
        rows = notes.list_notes(str(args.get("query") or ""))
        return {"message": f"{len(rows)} note(s)",
                "data": {"notes": [{"name": r["id"], "kind": r["kind"]} for r in rows[:100]],
                         "total": len(rows)}}
    return _run(action)


@tool(name="notes_read", group="notes", phase="notes", requires_approval=False,
      execution_kind="read", preview_policy="none",
      description="Read one of the user's notes by name (as given by notes_search or a [[link]]). "
                  "A mind map is returned as an indented outline. Also lists the files it embeds "
                  "(fetch them with notes_files) and its open comments.",
      parameters={"type": "object", "properties": {
          "name": {"type": "string"},
          "offset": {"type": "integer", "description": "Character offset for a long note"}},
          "required": ["name"]})
def notes_read(args: Dict[str, Any], _context) -> Dict[str, Any]:
    def action():
        name = str(args.get("name") or "")
        note_id = notes.resolve(name) or name
        text = notes.as_text(note_id)
        start = max(0, int(args.get("offset") or 0))
        end = start + PAGE_CHARS
        return {"message": note_id, "data": {
            "name": note_id, "content": text[start:end],
            "next_offset": end if end < len(text) else None,
            "files": _embedded(note_id),
            "comments": [_comment(c) for c in comments.listing(note_id) if not c["resolved"]]}}
    return _run(action)


def _embedded(note_id: str) -> list:
    raw = notes.read(note_id)["content"]
    return [n for n in media.names_in(raw) if (notes.root() / ".media" / n).is_file()]


def _comment(item: Dict[str, Any]) -> Dict[str, Any]:
    return {key: item[key] for key in ("id", "author", "text", "quote", "reply_to", "resolved")}


def _attach(context, args: Dict[str, Any], name: str) -> Dict[str, Any]:
    """Publish a stored file to the session, which is how the model gets to see it."""
    from mu.artifact.history import timeline_anchor
    from mu.tools.agent.browser import _registry

    found = media.path(name)
    if found.stat().st_size > MAX_SHOWN_BYTES:
        raise ValueError("too large to show to the model")
    turn_id, history_index, part_index = timeline_anchor(context, args)
    return _registry(context).add(
        name=name, source_path=str(found), title=name[:160], display="inline",
        mime_type=media.INLINE_TYPES.get(found.suffix.lower(), "application/octet-stream"),
        timeline_turn_id=turn_id, timeline_history_index=history_index, timeline_part_index=part_index)


@tool(name="notes_files", group="notes", phase="notes", requires_approval=False,
      execution_kind="read", preview_policy="none",
      description="Fetch files embedded in the user's notes and mind maps. Images and PDFs are shown "
                  "to you; text files are returned as text. Give a note name for the files in that note, "
                  f"or none for every file in Notes. Returns {FILES_PER_CALL} per call: repeat with "
                  "next_offset to retrieve all.",
      parameters={"type": "object", "properties": {
          "name": {"type": "string", "description": "Note name; omit for all notes"},
          "files": {"type": "array", "items": {"type": "string"},
                    "description": "Only these file names (from notes_read)"},
          "offset": {"type": "integer"}}})
def notes_files(args: Dict[str, Any], context) -> Dict[str, Any]:
    def action():
        if args.get("name"):
            note_id = notes.resolve(str(args["name"])) or str(args["name"])
            names = _embedded(note_id)
        else:
            names = [f["name"] for f in media.files() if f["notes"]]
        wanted = args.get("files")
        if wanted:
            names = [n for n in names if n in wanted]
        start = max(0, int(args.get("offset") or 0))
        end = start + FILES_PER_CALL
        listed, artifacts, budget = [], [], PAGE_CHARS
        for name in names[start:end]:
            found = media.path(name)
            entry = {"file": name, "bytes": found.stat().st_size}
            if found.suffix.lower() in TEXT_TYPES:
                with found.open(encoding="utf-8", errors="replace") as handle:
                    entry["text"] = handle.read(budget)
                    entry["truncated"] = bool(handle.read(1))
                budget -= len(entry["text"])
            else:
                try:
                    descriptor = _attach(context, args, name)
                    artifacts.append(descriptor)
                    entry["artifact_id"] = descriptor["artifact_id"]
                except (ValueError, OSError) as exc:
                    entry["error"] = str(exc)
            listed.append(entry)
        return {"message": f"{len(listed)} of {len(names)} file(s)", "artifacts": artifacts,
                "data": {"files": listed, "total": len(names),
                         "next_offset": end if end < len(names) else None}}
    return _run(action)


@tool(name="notes_history", group="notes", phase="notes", requires_approval=False,
      execution_kind="read", preview_policy="none",
      description="Past versions of a note, newest first: who changed it (the user or an agent) and why. "
                  "Pass a version to see what it changed.",
      parameters={"type": "object", "properties": {
          "name": {"type": "string"}, "version": {"type": "string"}},
          "required": ["name"]})
def notes_history(args: Dict[str, Any], _context) -> Dict[str, Any]:
    def action():
        name = str(args.get("name") or "")
        note_id = notes.resolve(name) or name
        if args.get("version"):
            found = history.read(note_id, str(args["version"]))
            data = {key: found[key] for key in ("version", "author", "summary", "at")}
            data["diff"] = found["diff"][:PAGE_CHARS]
        else:
            data = {"versions": history.versions(note_id)}
        return {"message": note_id, "data": data}
    return _run(action)


@tool(name="notes_comment", group="notes", phase="notes", requires_approval=False,
      execution_kind="write", preview_policy="none",
      description="Leave a comment on a note, or reply to one. It does not change the note and needs no "
                  "approval. Use it to flag something outdated or ask a question; use notes_draft to "
                  "propose an edit.",
      parameters={"type": "object", "properties": {
          "name": {"type": "string"}, "text": {"type": "string"},
          "quote": {"type": "string", "description": "The passage the comment is about"},
          "reply_to": {"type": "string", "description": "Comment id to reply to"}},
          "required": ["name", "text"]})
def notes_comment(args: Dict[str, Any], _context) -> Dict[str, Any]:
    def action():
        name = str(args.get("name") or "")
        note_id = notes.resolve(name) or name
        item = comments.add(note_id, str(args.get("text") or ""), author="agent",
                            quote=str(args.get("quote") or ""), reply_to=str(args.get("reply_to") or ""))
        return {"message": f"Comment added to '{note_id}'.", "data": {"id": item["id"]}}
    return _run(action)


@tool(name="notes_draft", group="notes", phase="notes", requires_approval=False,
      execution_kind="write", preview_policy="none",
      description="Propose a new note or mind map, or a new version of one, for the user to approve in Notes. "
                  "Nothing changes until they do. Send the whole note, not a patch. For a mind map, end the "
                  "name in .canvas and write the content as '- ' items nested by indentation, one card each. "
                  "Draft only what the "
                  "user asked you to record or agreed is worth keeping.",
      parameters={"type": "object", "properties": {
          "name": {"type": "string", "description": "Folders allowed: infra/Deploy, or infra/Map.canvas for a mind map"},
          "content": {"type": "string", "description": "The full Markdown, or the mind map outline"},
          "summary": {"type": "string", "description": "One line: what changes and why"}},
          "required": ["name", "content", "summary"]})
def notes_draft(args: Dict[str, Any], _context) -> Dict[str, Any]:
    def action():
        note_id = notes.save_draft(str(args.get("name") or ""), str(args.get("content") or ""),
                                   summary=str(args.get("summary") or ""))
        return {"message": f"Draft of '{note_id}' is waiting for the user's approval in Notes. "
                           "It is not saved yet.", "data": {"name": note_id}}
    return _run(action)
