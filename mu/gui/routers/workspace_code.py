"""Workspace panel — git changes, commit history, notes and the feature board.

Backs the GUI "Workspace" view (it replaced the old Files view; file browsing
and editing still use ``/api/files``). Every endpoint is read-only towards
git: nothing here stages, commits or checks out.

* Git runs without a shell, with a timeout, against the first attached
  workspace folder that is inside a git work tree.
* Commit refs are validated as hex SHAs so they can never become options.
* Paths refused by ``is_denied_path`` are dropped from status and diffs, and
  diff text goes through ``redact_secrets``.
* Notes are one Markdown file per session (``<session dir>/workspace_notes.md``).
"""

from __future__ import annotations

import os
import re
import subprocess
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from mu.security.secret_paths import is_denied_path, redact_secrets

from ..deps import require_session

router = APIRouter()

_GIT_TIMEOUT = 15
_DIFF_CAP = 400_000
_NOTES_CAP = 200_000
_SHA_RE = re.compile(r"^[0-9a-fA-F]{4,40}$")
_LOG_SEP = "\x1f"
_REC_SEP = "\x1e"

# Feature task status -> board column.
_BOARD_COLUMNS = (
    ("todo", "To do", ("not_started", "blocked")),
    ("in_progress", "In progress", ("in_progress",)),
    ("done", "Done", ("completed", "archived")),
)


def _git(cwd: str, *args: str, check: bool = True) -> str:
    try:
        proc = subprocess.run(
            ["git", "-c", "core.quotepath=off", "--no-pager", *args],
            cwd=cwd,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=_GIT_TIMEOUT,
        )
    except FileNotFoundError:
        raise HTTPException(status_code=501, detail="git is not installed.")
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="git timed out.")
    if check and proc.returncode != 0:
        raise HTTPException(status_code=400, detail=(proc.stderr or "git failed").strip()[:500])
    return proc.stdout


def _repo_root(session) -> str:
    fc = getattr(session, "folder_context", None)
    folders = list(getattr(fc, "folders", []) or [])
    if not folders:
        raise HTTPException(status_code=409, detail="No workspace attached.")
    for folder in folders:
        try:
            proc = subprocess.run(
                ["git", "rev-parse", "--show-toplevel"],
                cwd=folder, capture_output=True, text=True, timeout=_GIT_TIMEOUT,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if proc.returncode == 0 and proc.stdout.strip():
            return os.path.realpath(proc.stdout.strip())
    raise HTTPException(status_code=404, detail="The workspace is not a git repository.")


def _allowed(root: str, rel: str) -> bool:
    denied, _ = is_denied_path(os.path.join(root, rel))
    return not denied


def _cap(text: str) -> Dict[str, Any]:
    text, _ = redact_secrets(text)
    truncated = len(text) > _DIFF_CAP
    return {"diff": text[:_DIFF_CAP], "truncated": truncated}


def _has_head(root: str) -> bool:
    return bool(_git(root, "rev-parse", "--verify", "-q", "HEAD", check=False).strip())


def _status_files(root: str) -> List[Dict[str, str]]:
    out = _git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all")
    files: List[Dict[str, str]] = []
    entries = out.split("\0")
    i = 0
    while i < len(entries):
        entry = entries[i]
        i += 1
        if len(entry) < 4:
            continue
        code, path = entry[:2], entry[3:]
        if code[0] in "RC":
            i += 1  # the rename source follows as its own entry
        if not _allowed(root, path):
            continue
        if code == "??":
            status = "untracked"
        elif "D" in code:
            status = "deleted"
        elif "A" in code:
            status = "added"
        elif "R" in code:
            status = "renamed"
        else:
            status = "modified"
        files.append({"path": path, "code": code, "status": status})
    return files


@router.get("/status")
async def get_status(session=Depends(require_session)) -> Dict[str, Any]:
    """Uncommitted changes: changed files plus the diff against HEAD."""
    root = _repo_root(session)
    branch = _git(root, "rev-parse", "--abbrev-ref", "HEAD", check=False).strip() or None
    files = _status_files(root)
    tracked = [f["path"] for f in files if f["status"] != "untracked"]
    diff = ""
    if tracked:
        base = ["diff", "HEAD"] if _has_head(root) else ["diff", "--cached"]
        diff = _git(root, *base, "--", *tracked, check=False)
    return {"root": root, "branch": branch, "files": files, **_cap(diff)}


@router.get("/diff")
async def get_file_diff(path: str = Query(..., min_length=1), session=Depends(require_session)) -> Dict[str, Any]:
    """One changed file's diff against HEAD (an untracked file shows as all added).

    Only paths ``/status`` lists are served, so denied paths stay out and nothing
    outside the work tree can be named."""
    root = _repo_root(session)
    match = next((f for f in _status_files(root) if f["path"] == path), None)
    if match is None:
        raise HTTPException(status_code=404, detail="That file has no uncommitted changes.")
    if match["status"] == "untracked":
        diff = _git(root, "diff", "--no-index", "--", os.devnull, path, check=False)
    else:
        base = ["diff", "HEAD"] if _has_head(root) else ["diff", "--cached"]
        diff = _git(root, *base, "--", path, check=False)
    return {"path": path, "status": match["status"], **_cap(diff)}


_REF_SKIP = ("refs/stash",)


def _parse_refs(decoration: str, remotes: set) -> List[Dict[str, str]]:
    """``%D`` decorations as typed refs: head, branch, remote, tag."""
    refs: List[Dict[str, str]] = []
    for raw in (decoration or "").split(","):
        name = raw.strip()
        if not name or name.startswith(_REF_SKIP):
            continue
        if name.startswith("HEAD -> "):
            refs.append({"name": "HEAD", "kind": "head"})
            name = name[len("HEAD -> "):]
        if name == "HEAD":
            refs.append({"name": "HEAD", "kind": "head"})
        elif name.startswith("tag: "):
            refs.append({"name": name[5:], "kind": "tag"})
        elif "/" in name and not name.startswith("refs/"):
            refs.append({"name": name, "kind": "remote" if name.split("/", 1)[0] in remotes else "branch"})
        else:
            refs.append({"name": name, "kind": "branch"})
    return refs


@router.get("/log")
async def get_log(
    limit: int = Query(default=200, ge=1, le=1000),
    skip: int = Query(default=0, ge=0),
    all_refs: bool = Query(default=True, alias="all"),
    path: str = Query(default=""),
    session=Depends(require_session),
) -> Dict[str, Any]:
    """Commits newest first in topological order, with parents and refs for the flow graph.

    ``path`` (relative to the repo) limits the log to commits touching that file or folder.
    """
    root = _repo_root(session)
    rel = path.strip().strip("/")
    if rel:
        full = os.path.realpath(os.path.join(root, rel))
        if not full.startswith(os.path.realpath(root) + os.sep) or not _allowed(root, rel):
            raise HTTPException(status_code=400, detail="Path is outside the workspace or not allowed.")
    if not _has_head(root):
        return {"root": root, "commits": []}
    remotes = set(_git(root, "remote", check=False).split())
    fmt = _LOG_SEP.join(("%H", "%h", "%P", "%an", "%aI", "%D", "%s")) + _REC_SEP
    args = ["log", "--topo-order", f"--max-count={limit}", f"--skip={skip}", f"--format={fmt}"]
    if all_refs:
        args += ["--branches", "--tags", "--remotes", "HEAD"]
    if rel:
        args += ["--", rel]
    out = _git(root, *args)
    commits = []
    for record in out.split(_REC_SEP):
        parts = record.strip("\n").split(_LOG_SEP)
        if len(parts) != 7:
            continue
        sha, short, parents, author, date, deco, subject = parts
        commits.append({
            "sha": sha, "short": short, "parents": parents.split(), "author": author,
            "date": date, "subject": subject, "refs": _parse_refs(deco, remotes),
        })
    return {"root": root, "commits": commits}


@router.get("/churn")
async def get_churn(
    days: int = Query(default=90, ge=1, le=3650),
    session=Depends(require_session),
) -> Dict[str, Any]:
    """Per-file churn over the window: commits touching it, lines added/deleted, authors, last change.

    Renames are followed to the current path; deleted files and denied paths are dropped.
    """
    root = _repo_root(session)
    if not _has_head(root):
        return {"root": root, "days": days, "files": [], "commits": 0}
    out = _git(
        root, "log", f"--since={days}.days", "--no-merges", "--numstat", "-M",
        f"--format={_REC_SEP}%aI{_LOG_SEP}%an",
    )
    stats: Dict[str, Dict[str, Any]] = {}
    commits = 0
    for record in out.split(_REC_SEP):
        lines = [ln for ln in record.split("\n") if ln.strip()]
        if not lines or _LOG_SEP not in lines[0]:
            continue
        commits += 1
        date, author = lines[0].split(_LOG_SEP, 1)
        for ln in lines[1:]:
            cols = ln.split("\t")
            if len(cols) != 3:
                continue
            add, dele, path = cols
            if " => " in path:  # rename: a/{old => new}/b or old => new
                if "{" in path:
                    pre, rest = path.split("{", 1)
                    mid, post = rest.split("}", 1)
                    path = pre + mid.split(" => ")[1] + post
                else:
                    path = path.split(" => ")[1]
                path = path.replace("//", "/")
            entry = stats.setdefault(path, {"path": path, "commits": 0, "added": 0, "deleted": 0,
                                            "authors": set(), "last": date})
            entry["commits"] += 1
            entry["added"] += int(add) if add.isdigit() else 0
            entry["deleted"] += int(dele) if dele.isdigit() else 0
            entry["authors"].add(author)
            entry["last"] = max(entry["last"], date)
    files = []
    for entry in stats.values():
        full = os.path.join(root, entry["path"])
        if not os.path.isfile(full) or not _allowed(root, entry["path"]):
            continue
        files.append({**entry, "authors": len(entry["authors"]), "churn": entry["added"] + entry["deleted"]})
    files.sort(key=lambda f: (-f["churn"], f["path"]))
    return {"root": root, "days": days, "commits": commits, "files": files}


def commit_detail(root: str, ref: str) -> Dict[str, Any]:
    if not _SHA_RE.match(ref or ""):
        raise HTTPException(status_code=400, detail="Commit ref must be a hex SHA.")
    fmt = _LOG_SEP.join(("%H", "%h", "%an", "%aI", "%s", "%b"))
    meta = _git(root, "show", "-s", f"--format={fmt}", ref, check=False).split(_LOG_SEP)
    if len(meta) != 6:
        raise HTTPException(status_code=404, detail="Commit not found.")
    sha, short, author, date, subject, body = meta
    names = _git(root, "show", "--format=", "--name-only", "-z", sha).split("\0")
    paths = [p for p in names if p and _allowed(root, p)]
    stat = _git(root, "show", "--format=", "--stat", sha, "--", *paths) if paths else ""
    diff = _git(root, "show", "--format=", sha, "--", *paths) if paths else ""
    return {
        "sha": sha, "short": short, "author": author, "date": date,
        "subject": subject, "body": body.strip(), "files": paths,
        "stat": stat.rstrip(), **_cap(diff),
    }


@router.get("/commit/{ref}")
async def get_commit(ref: str, session=Depends(require_session)) -> Dict[str, Any]:
    return commit_detail(_repo_root(session), ref)


# ---------------------------------------------------------------------------
# notes
# ---------------------------------------------------------------------------


def _notes_path(session) -> str:
    sm = getattr(session, "session_manager", None)
    name = getattr(sm, "current_session_name", None)
    if sm is None or not name:
        raise HTTPException(status_code=412, detail="No session loaded.")
    return os.path.join(sm._get_session_dir(name), "workspace_notes.md")


class NotesBody(BaseModel):
    content: str


@router.get("/notes")
async def get_notes(session=Depends(require_session)) -> Dict[str, Any]:
    path = _notes_path(session)
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return {"content": fh.read()}
    except FileNotFoundError:
        return {"content": ""}


@router.put("/notes")
async def put_notes(body: NotesBody, session=Depends(require_session)) -> Dict[str, Any]:
    if len(body.content) > _NOTES_CAP:
        raise HTTPException(status_code=413, detail="Notes are too long.")
    path = _notes_path(session)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(body.content)
    os.replace(tmp, path)
    return {"ok": True}


# ---------------------------------------------------------------------------
# feature board
# ---------------------------------------------------------------------------


@router.get("/board")
async def get_board(session=Depends(require_session)) -> Dict[str, Any]:
    """The active feature's tasks as kanban columns (local; no Jira)."""
    from mu.feature import engine

    plan = engine.active_plan(session, cached=True)
    columns = [{"id": cid, "title": title, "tasks": []} for cid, title, _ in _BOARD_COLUMNS]
    if plan is None:
        return {"feature": None, "columns": columns}
    by_status = {s: col for col, (_, _, statuses) in zip(columns, _BOARD_COLUMNS) for s in statuses}
    for task in plan.tasks:
        col = by_status.get(task.status)
        if col is None:
            continue
        met = sum(1 for c in task.criteria if getattr(c, "met", False))
        col["tasks"].append({
            "id": task.id, "title": task.title, "status": task.status,
            "objective": task.objective, "origin": task.origin,
            "criteria_total": len(task.criteria), "criteria_met": met,
        })
    feature: Optional[Dict[str, Any]] = {
        "id": getattr(plan, "feature_id", None),
        "title": getattr(plan, "title", None),
        "status": getattr(plan, "status", None),
    }
    return {"feature": feature, "columns": columns}


# ---------------------------------------------------------------------------
# chat references
# ---------------------------------------------------------------------------

_COMMIT_REF_RE = re.compile(r"@commit:([0-9a-fA-F]{4,40})\b")
_REF_DIFF_CAP = 20_000
_REF_MAX = 5


def expand_commit_refs(session, text: str) -> str:
    """Append the detail of each ``@commit:<sha>`` in ``text`` for the agent.

    The user's words stay as typed; a "Referenced commits" block follows with
    each commit's message, files and (capped) patch. Unknown refs, a missing
    workspace or a non-git folder leave the text unchanged.
    """
    refs = list(dict.fromkeys(_COMMIT_REF_RE.findall(text or "")))[:_REF_MAX]
    if not refs:
        return text
    try:
        root = _repo_root(session)
    except HTTPException:
        return text
    blocks = []
    for ref in refs:
        try:
            c = commit_detail(root, ref)
        except HTTPException:
            continue
        diff = c["diff"]
        if len(diff) > _REF_DIFF_CAP:
            diff = diff[:_REF_DIFF_CAP] + "\n[diff truncated]"
        blocks.append(
            f"### @commit:{ref} = {c['sha']}\n"
            f"Author: {c['author']}  Date: {c['date']}\n"
            f"Subject: {c['subject']}\n"
            + (f"\n{c['body']}\n" if c["body"] else "")
            + f"\nFiles:\n{c['stat']}\n\n```diff\n{diff}\n```"
        )
    if not blocks:
        return text
    return text + "\n\n---\nReferenced commits (from the workspace git history):\n\n" + "\n\n".join(blocks)
