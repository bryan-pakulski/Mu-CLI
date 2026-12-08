"""Chat sessions get file tools and a sandboxed shell confined to their scratch folder."""

import os

import pytest

from mu.sandbox import runner
from mu.sandbox.safe_fs import Quota, openat2_available
from mu.session.manager import SessionManager
from mu.tools.capabilities import allowed_tools
from mu.tools.file.handlers import write_file
from mu.tools.shell.handlers import bash_command
from mu.tools.workspace.handlers import list_dir, read_file, search_for_string

pytestmark = pytest.mark.skipif(
    not openat2_available() or runner.unavailable_reason() is not None,
    reason="host feature: openat2 and an unprivileged bwrap sandbox",
)


@pytest.fixture()
def chat(monkeypatch, tmp_path):
    home = tmp_path / "mucli-home"
    (home / "sessions").mkdir(parents=True)
    monkeypatch.setenv("MUCLI_HOME", str(home))
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(home))
    sm = SessionManager()
    sm.variables["session_type"] = "chat"
    sm.current_session_name = "scratchy"
    fc = sm.folder_context
    fc.scratch_root = sm.scratch_dir()
    return sm, fc, home


def test_chat_exposes_file_and_shell_tools():
    tools = allowed_tools("chat")
    for name in ("read_file", "write_file", "list_dir", "search_for_string", "bash", "bash_background"):
        assert name in tools


def test_write_read_and_run_a_script_in_scratch(chat):
    sm, fc, _ = chat
    write_file("hello.sh", "#!/bin/sh\necho from-scratch > out.txt\necho done\n", fc, session_type="chat")
    assert "from-scratch" in read_file("hello.sh", fc, session_type="chat")
    result = bash_command("sh hello.sh && cat out.txt && pwd", fc, session_type="chat")
    assert "Exit code: 0" in result and "from-scratch" in result
    scratch = sm.scratch_dir()
    assert os.path.isfile(os.path.join(scratch, "out.txt"))
    assert "hello.sh" in list_dir(".", fc, session_type="chat")
    assert "hello.sh" in search_for_string("from-scratch", fc, session_type="chat")


def test_escapes_are_refused(chat, tmp_path):
    sm, fc, home = chat
    secret = tmp_path / "host-secret.txt"
    secret.write_text("HOST-ONLY")
    write_file("x.txt", "x", fc, session_type="chat")
    os.symlink(str(secret), os.path.join(sm.scratch_dir(), "link.txt"))
    for target in (str(secret), "../../../host-secret.txt", "link.txt"):
        assert "HOST-ONLY" not in read_file(target, fc, session_type="chat")
    write_file(str(tmp_path / "planted.txt"), "x", fc, session_type="chat")
    assert not (tmp_path / "planted.txt").exists()
    result = bash_command(f"cat {secret} ../../../host-secret.txt 2>&1; touch {tmp_path}/shell-planted", fc, session_type="chat")
    assert "HOST-ONLY" not in result
    assert not (tmp_path / "shell-planted").exists()
    assert "Access denied" in bash_command("pwd", fc, cwd=str(tmp_path), session_type="chat")


def test_quota_overruns_are_refused(chat, monkeypatch):
    sm, fc, _ = chat
    monkeypatch.setattr("mu.sandbox.scratch.SCRATCH_QUOTA", Quota(max_total_bytes=20, max_files=2, max_file_bytes=10))
    write_file("a.txt", "12345", fc, session_type="chat")
    write_file("big.txt", "x" * 11, fc, session_type="chat")
    write_file("b.txt", "12345", fc, session_type="chat")
    write_file("c.txt", "1", fc, session_type="chat")
    assert sorted(os.listdir(sm.scratch_dir())) == ["a.txt", "b.txt"]


def test_scratch_is_removed_with_the_session(chat):
    sm, fc, _ = chat
    write_file("keep.txt", "x", fc, session_type="chat")
    scratch = sm.scratch_dir()
    assert os.path.isfile(os.path.join(scratch, "keep.txt"))
    sm.save_history()
    sm.current_session_name = "other"
    sm.delete_session("scratchy")
    assert not os.path.exists(scratch)


def test_non_chat_sessions_have_no_scratch(chat):
    sm, _, _ = chat
    sm.variables["session_type"] = "workspace"
    assert sm.scratch_dir() is None


def test_chat_shell_has_internet_but_not_the_host(chat):
    import http.server
    import threading

    from mu.sandbox import health

    _, fc, _ = chat
    if not health.capability("network").available:
        pytest.fail(f"sandbox network unavailable: {health.capability('network').reason}")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), http.server.SimpleHTTPRequestHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]
    try:
        out = bash_command(
            "curl -s -m8 -o /dev/null -w 'ext:%{http_code}\\n' https://example.com || echo ext:fail; "
            f"curl -s -m3 -o /dev/null -w 'host:%{{http_code}}\\n' http://127.0.0.1:{port}/ || echo host:blocked",
            fc, session_type="chat", timeout_seconds=60,
        )
    finally:
        server.shutdown()
    assert "ext:200" in out
    assert "host:blocked" in out
