"""Non-container sessions reach only their roots; container sessions are unaffected."""

import json
import os

import pytest

from mu.sandbox.safe_fs import openat2_available
from mu.tools._bounds import check_bounds, safe_root_for
from mu.tools.file.handlers import apply_diff, search_and_replace_file, write_file
from mu.tools.workspace.handlers import get_chunk, list_dir, read_file
from mu.workspace.folder_context import FolderContext

pytestmark = pytest.mark.skipif(not openat2_available(), reason="kernel lacks openat2")


@pytest.fixture
def layout(tmp_path):
    work = tmp_path / "work"
    outside = tmp_path / "outside"
    work.mkdir()
    outside.mkdir()
    (work / "inside.txt").write_text("hello\n")
    (outside / "host.txt").write_text("HOST-SECRET\n")
    fc = FolderContext()
    fc.add_folder(str(work))
    return work, outside, fc


def test_session_without_roots_reaches_nothing(layout):
    _, outside, _ = layout
    host = str(outside / "host.txt")
    for session_type in ("chat", "workspace"):
        assert not check_bounds(host, FolderContext(), session_type=session_type)
        assert not check_bounds(host, None, session_type=session_type)
        assert "HOST-SECRET" not in read_file(host, None, session_type=session_type)
        assert "Access denied" in write_file(str(outside / "new.txt"), "x", None, session_type=session_type)
        assert "Access denied" in list_dir(str(outside), None, session_type=session_type)
    assert not (outside / "new.txt").exists()


def test_workspace_tools_work_inside_and_refuse_outside(layout):
    work, outside, fc = layout
    assert read_file(str(work / "inside.txt"), fc) == "hello\n"
    assert "Successfully" in write_file("sub/new.txt", "made", fc)
    assert (work / "sub" / "new.txt").read_text() == "made"
    assert "new.txt" in list_dir(str(work / "sub"), fc)
    assert "hello" in get_chunk(str(work / "inside.txt"), 1, 1, fc)

    assert "HOST-SECRET" not in read_file(str(outside / "host.txt"), fc)
    assert "HOST-SECRET" not in read_file(str(work / ".." / "outside" / "host.txt"), fc)
    assert "Access denied" in write_file(str(outside / "evil.txt"), "x", fc)
    assert not (outside / "evil.txt").exists()


def test_symlink_out_of_workspace_is_refused(layout):
    work, outside, fc = layout
    os.symlink(outside / "host.txt", work / "link.txt")
    os.symlink(outside, work / "linkdir")
    assert "HOST-SECRET" not in read_file(str(work / "link.txt"), fc)
    assert "Access denied" in write_file(str(work / "linkdir" / "evil.txt"), "x", fc)
    assert not (outside / "evil.txt").exists()


def test_symlink_swapped_after_bounds_check_is_refused_by_kernel(layout):
    work, outside, fc = layout
    target = work / "swap.txt"
    target.write_text("inside\n")
    assert check_bounds(str(target), fc, session_type="workspace")
    root, rel = safe_root_for(str(target), fc, "workspace")
    target.unlink()
    os.symlink(outside / "host.txt", target)  # attacker swaps in a link after the check
    with root, pytest.raises(PermissionError):
        root.read_bytes(rel)


def test_edit_tools_stay_inside_and_do_not_follow_links(layout):
    work, outside, fc = layout
    result = json.loads(search_and_replace_file(str(work / "inside.txt"), "hello", "bye", folder_context=fc))
    assert result["success"] is True
    assert (work / "inside.txt").read_text() == "bye\n"

    diff = "--- a/inside.txt\n+++ b/inside.txt\n@@ -1 +1 @@\n-bye\n+patched\n"
    assert "Successfully" in apply_diff(str(work / "inside.txt"), diff, fc)
    assert (work / "inside.txt").read_text() == "patched\n"
    assert not list(work.glob("inside.txt.*")), "patch must not leave backup/reject files"

    os.symlink(outside / "host.txt", work / "out.txt")
    out = search_and_replace_file(str(work / "out.txt"), "HOST", "PWNED", folder_context=fc)
    assert "PWNED" not in (outside / "host.txt").read_text()
    assert "success\": true" not in out.lower()


@pytest.mark.parametrize("dirname", [".ssh", ".gnupg", ".aws"])
def test_nested_credential_dirs_are_hidden_from_file_tools(layout, dirname):
    work, _, fc = layout
    creds = work / "deploy" / dirname
    creds.mkdir(parents=True)
    (creds / "config").write_text("CREDENTIAL")
    target = str(creds / "config")
    assert not check_bounds(target, fc, session_type="workspace")
    assert "CREDENTIAL" not in read_file(target, fc, session_type="workspace")
    write_file(str(creds / "new"), "x", fc, session_type="workspace")
    assert not (creds / "new").exists()
    assert check_bounds(str(work / "deploy"), fc, session_type="workspace")


def test_read_document_stays_within_roots(layout):
    from mu.tools.research.handlers import read_document

    work, outside, fc = layout
    (outside / "paper.pdf").write_bytes(b"%PDF-1.4 HOST-SECRET")
    os.symlink(str(outside / "paper.pdf"), work / "paper.pdf")
    for target in (str(outside / "paper.pdf"), str(work / "paper.pdf")):
        result = read_document(target, fc, session_type="workspace")
        assert "HOST-SECRET" not in result and "Access denied" in result
    assert "hello" in read_document(str(work / "inside.txt"), fc, session_type="workspace")


def test_container_sessions_are_unrestricted(layout):
    _, outside, _ = layout
    host = str(outside / "host.txt")
    assert check_bounds(host, None, session_type="container")
    assert read_file(host, None, session_type="container") == "HOST-SECRET\n"
    assert "Successfully" in write_file(str(outside / "c.txt"), "ok", None, session_type="container")
    assert (outside / "c.txt").read_text() == "ok"
