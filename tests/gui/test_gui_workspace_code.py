"""Workspace panel API (/api/code): git changes, history, commit detail, notes, board."""

from __future__ import annotations

import subprocess
import threading
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from mu.gui.app import session_by_name
from mu.gui.routers import workspace_code as code_mod
from mu.workspace.folder_context import FolderContext


def _git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout


def _app(session):
    app = FastAPI()
    app.state.sessions = {"s1": session}
    app.state.session_locks = {"s1": threading.Lock()}
    app.state.current_session_name = "s1"
    app.state._fallback_lock = threading.Lock()
    app.state.session_by_name = lambda name=None: session_by_name(app, name)
    app.include_router(code_mod.router, prefix="/api/code")
    return TestClient(app)


def _session(fc, session_dir):
    sm = SimpleNamespace(
        folder_context=fc,
        current_session_name="s1",
        _get_session_dir=lambda name: str(session_dir),
        variables={},
    )
    return SimpleNamespace(folder_context=fc, variables={}, session_manager=sm)


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _git(root, "config", "user.email", "t@example.com")
    _git(root, "config", "user.name", "Tester")
    (root / "app.py").write_text("print('one')\n")
    _git(root, "add", ".")
    _git(root, "commit", "-q", "-m", "Add app")
    (root / "app.py").write_text("print('two')\n")
    _git(root, "commit", "-q", "-am", "Change greeting")
    fc = FolderContext()
    fc.add_folder(str(root))
    client = _app(_session(fc, tmp_path / "sess"))
    return client, root


def test_status_shows_working_tree_diff_and_untracked(repo):
    client, root = repo
    (root / "app.py").write_text("print('three')\n")
    (root / "new.txt").write_text("fresh\n")
    (root / ".env").write_text("SECRET=1\n")
    data = client.get("/api/code/status").json()
    paths = {f["path"]: f["status"] for f in data["files"]}
    assert paths["app.py"] == "modified"
    assert "new.txt" in paths
    assert ".env" not in paths
    assert "+print('three')" in data["diff"]
    assert data["branch"] == "main"


def test_file_diff_serves_one_changed_file(repo):
    client, root = repo
    (root / "app.py").write_text("print('three')\n")
    (root / "other.py").write_text("x = 1\n")
    (root / "new.txt").write_text("fresh\n")
    data = client.get("/api/code/diff", params={"path": "app.py"}).json()
    assert data["status"] == "modified"
    assert "+print('three')" in data["diff"] and "-print('two')" in data["diff"]
    assert "other.py" not in data["diff"]
    untracked = client.get("/api/code/diff", params={"path": "new.txt"}).json()
    assert untracked["status"] == "untracked"
    assert "+fresh" in untracked["diff"]


def test_file_diff_refuses_unchanged_denied_and_outside_paths(repo):
    client, root = repo
    (root / ".env").write_text("SECRET=1\n")
    for path in ("app.py", ".env", "../etc/passwd", "--output=/tmp/x"):
        assert client.get("/api/code/diff", params={"path": path}).status_code == 404


def test_status_clean_tree(repo):
    client, _ = repo
    data = client.get("/api/code/status").json()
    assert data["files"] == []
    assert data["diff"] == ""


def test_log_lists_commits_newest_first(repo):
    client, _ = repo
    commits = client.get("/api/code/log").json()["commits"]
    assert [c["subject"] for c in commits] == ["Change greeting", "Add app"]
    assert all(len(c["sha"]) == 40 and c["author"] == "Tester" for c in commits)


def test_commit_detail_has_patch_and_files(repo):
    client, root = repo
    sha = _git(root, "rev-parse", "HEAD").strip()
    data = client.get(f"/api/code/commit/{sha[:8]}").json()
    assert data["subject"] == "Change greeting"
    assert data["sha"] == sha
    assert "+print('two')" in data["diff"]
    assert data["files"] == ["app.py"]


def test_commit_rejects_non_sha_refs(repo):
    client, _ = repo
    assert client.get("/api/code/commit/HEAD~1").status_code in (400, 404)
    assert client.get("/api/code/commit/--output=x").status_code in (400, 404)
    assert client.get("/api/code/commit/deadbeef").status_code == 404


def test_not_a_repo_returns_404(tmp_path):
    plain = tmp_path / "plain"
    plain.mkdir()
    fc = FolderContext()
    fc.add_folder(str(plain))
    client = _app(_session(fc, tmp_path / "sess"))
    assert client.get("/api/code/status").status_code == 404


def test_no_workspace_returns_409(tmp_path):
    client = _app(_session(FolderContext(), tmp_path / "sess"))
    assert client.get("/api/code/log").status_code == 409


def test_notes_roundtrip_and_cap(repo):
    client, _ = repo
    assert client.get("/api/code/notes").json()["content"] == ""
    assert client.put("/api/code/notes", json={"content": "- idea: zen mode"}).status_code == 200
    assert client.get("/api/code/notes").json()["content"] == "- idea: zen mode"
    assert client.put("/api/code/notes", json={"content": "x" * 300_000}).status_code == 413


def test_board_without_feature_has_empty_columns(repo, monkeypatch):
    client, _ = repo
    from mu.feature import engine
    monkeypatch.setattr(engine, "active_plan", lambda owner, cached=False: None)
    data = client.get("/api/code/board").json()
    assert data["feature"] is None
    assert [c["title"] for c in data["columns"]]
    assert all(c["tasks"] == [] for c in data["columns"])


def test_board_groups_feature_tasks_by_status(repo, monkeypatch):
    client, _ = repo
    from mu.feature import engine
    tasks = [
        engine.FeatureTask(id=1, title="Design", status="completed"),
        engine.FeatureTask(id=2, title="Build", status="in_progress"),
        engine.FeatureTask(id=3, title="Ship", status="not_started"),
        engine.FeatureTask(id=4, title="Stuck", status="blocked"),
    ]
    plan = SimpleNamespace(feature_id="ws", title="Workspace", status="executing", tasks=tasks)
    monkeypatch.setattr(engine, "active_plan", lambda owner, cached=False: plan)
    data = client.get("/api/code/board").json()
    assert data["feature"]["id"] == "ws"
    placed = {t["title"]: c["id"] for c in data["columns"] for t in c["tasks"]}
    assert placed["Ship"] != placed["Build"] != placed["Design"]
    assert len(placed) == 4


def test_commit_refs_expand_into_agent_text(repo):
    from mu.gui.routers.workspace_code import expand_commit_refs

    _, root = repo
    sha = _git(root, "rev-parse", "HEAD").strip()
    fc = FolderContext()
    fc.add_folder(str(root))
    session = SimpleNamespace(folder_context=fc)
    out = expand_commit_refs(session, f"what did we do at @commit:{sha[:7]} ?")
    assert out.startswith(f"what did we do at @commit:{sha[:7]} ?")
    assert sha in out and "Change greeting" in out and "+print('two')" in out
    assert expand_commit_refs(session, "no refs here") == "no refs here"
    assert expand_commit_refs(session, "@commit:deadbeef") == "@commit:deadbeef"


@pytest.fixture
def branched(tmp_path):
    """main: A - B - M (merge of feature: C); tag v1 on B; feature branch kept; gone.txt deleted."""
    root = tmp_path / "branched"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _git(root, "config", "user.email", "t@example.com")
    _git(root, "config", "user.name", "Tester")
    (root / "hot.py").write_text("a\n")
    (root / "gone.txt").write_text("x\n")
    _git(root, "add", ".")
    _git(root, "commit", "-q", "-m", "A")
    (root / "hot.py").write_text("a\nb\nc\n")
    _git(root, "commit", "-q", "-am", "B")
    _git(root, "tag", "v1")
    _git(root, "checkout", "-q", "-b", "feature")
    (root / "cold.md").write_text("doc\n")
    _git(root, "add", ".")
    _git(root, "commit", "-q", "-m", "C")
    _git(root, "checkout", "-q", "main")
    (root / "hot.py").write_text("a\nb\nc\nd\n")
    _git(root, "rm", "-q", "gone.txt")
    _git(root, "commit", "-q", "-am", "D")
    _git(root, "merge", "-q", "--no-ff", "-m", "M", "feature")
    fc = FolderContext()
    fc.add_folder(str(root))
    return _app(_session(fc, tmp_path / "sess")), root


def test_log_carries_parents_and_refs_for_the_flow_graph(branched):
    client, _ = branched
    commits = client.get("/api/code/log").json()["commits"]
    by_subject = {c["subject"]: c for c in commits}
    assert set(by_subject) == {"A", "B", "C", "D", "M"}
    assert commits[0]["subject"] == "M"
    assert len(by_subject["M"]["parents"]) == 2
    assert by_subject["A"]["parents"] == []
    head_refs = {(r["name"], r["kind"]) for r in by_subject["M"]["refs"]}
    assert ("HEAD", "head") in head_refs and ("main", "branch") in head_refs
    assert ("feature", "branch") in {(r["name"], r["kind"]) for r in by_subject["C"]["refs"]}
    assert ("v1", "tag") in {(r["name"], r["kind"]) for r in by_subject["B"]["refs"]}
    # Topological order: every parent appears after its child.
    index = {c["sha"]: i for i, c in enumerate(commits)}
    assert all(index[p] > index[c["sha"]] for c in commits for p in c["parents"])


def test_churn_ranks_existing_files_by_lines_changed(branched):
    client, _ = branched
    data = client.get("/api/code/churn?days=30").json()
    files = {f["path"]: f for f in data["files"]}
    assert list(files)[0] == "hot.py"
    assert files["hot.py"]["commits"] == 3 and files["hot.py"]["added"] == 4
    assert files["cold.md"]["commits"] == 1
    assert "gone.txt" not in files  # deleted files are not hotspots
    assert data["commits"] == 4  # merges are excluded


def test_log_limits_to_a_path_and_refuses_escapes(branched):
    client, root = branched
    subjects = [c["subject"] for c in client.get("/api/code/log", params={"path": "cold.md"}).json()["commits"]]
    assert subjects == ["C"]
    assert client.get("/api/code/log", params={"path": "../outside"}).status_code == 400
