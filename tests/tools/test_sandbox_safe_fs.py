"""SafeRoot keeps every file operation beneath its root, enforced by the kernel."""

import os

import pytest

from mu.sandbox.safe_fs import EscapeRefused, SafeRoot, openat2_available

pytestmark = pytest.mark.skipif(not openat2_available(), reason="needs Linux openat2")


@pytest.fixture
def layout(tmp_path):
    root = tmp_path / "root"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    (outside / "secret.txt").write_text("host secret")
    with SafeRoot(str(root)) as safe:
        yield safe, root, outside


def test_nested_write_read_list_walk(layout):
    safe, root, _ = layout
    safe.write_text("a/b/c.txt", "hello")
    assert safe.read_text("a/b/c.txt") == "hello"
    assert (root / "a" / "b" / "c.txt").read_text() == "hello"
    assert safe.listdir("a") == ["b"]
    assert [(e.path, e.is_dir) for e in safe.walk()] == [("a", True), ("a/b", True), ("a/b/c.txt", False)]
    safe.write_text("a/b/c.txt", "again")
    assert safe.read_text("a/b/c.txt") == "again"
    safe.remove("a/b/c.txt")
    assert not safe.exists("a/b/c.txt")


def test_symlink_inside_root_is_followed(layout):
    safe, root, _ = layout
    safe.write_text("real.txt", "inside")
    os.symlink("real.txt", root / "link.txt")
    assert safe.read_text("link.txt") == "inside"


@pytest.mark.parametrize("path", ["../outside/secret.txt", "a/../../outside/secret.txt"])
def test_dotdot_escape_refused(layout, path):
    safe, _, _ = layout
    safe.mkdirs("a")
    with pytest.raises(EscapeRefused):
        safe.read_text(path)
    with pytest.raises(EscapeRefused):
        safe.write_text(path, "x")


def test_absolute_paths_refused(layout):
    safe, _, outside = layout
    for path in (str(outside / "secret.txt"), "/etc/passwd", "/proc/self/root/etc/passwd"):
        with pytest.raises(EscapeRefused):
            safe.read_text(path)
    with pytest.raises(EscapeRefused):
        safe.mkdirs("/tmp/escape")


def test_outward_symlinks_refused(layout):
    safe, root, outside = layout
    os.symlink(outside / "secret.txt", root / "abs_file")
    os.symlink("../outside", root / "rel_dir")
    with pytest.raises(EscapeRefused):
        safe.read_text("abs_file")
    with pytest.raises(EscapeRefused):
        safe.read_text("rel_dir/secret.txt")
    with pytest.raises(EscapeRefused):
        safe.write_text("rel_dir/new.txt", "x")
    assert not (outside / "new.txt").exists()
    # The walk lists neither link and never descends into the outside tree.
    assert [e.path for e in safe.walk()] == []


def test_proc_magic_link_refused(layout):
    safe, root, _ = layout
    os.symlink("/proc/self/root", root / "procroot")
    with pytest.raises(EscapeRefused):
        safe.read_text("procroot/etc/passwd")


def test_symlink_swapped_in_after_check_is_refused(layout):
    safe, root, outside = layout
    safe.write_text("work/file.txt", "inside")
    assert safe.stat("work").st_mode  # a userspace "check" passes on the real directory
    # Attacker swaps the checked directory for a link to the outside tree.
    os.rename(root / "work", root / "work.bak")
    os.symlink(outside, root / "work")
    with pytest.raises(EscapeRefused):
        safe.read_text("work/secret.txt")
    with pytest.raises(EscapeRefused):
        safe.write_text("work/planted.txt", "x")
    assert not (outside / "planted.txt").exists()


def test_write_does_not_follow_final_symlink_out(layout):
    safe, root, outside = layout
    os.symlink(outside / "secret.txt", root / "target.txt")
    safe.write_text("target.txt", "replaced")
    # The link itself is replaced; the outside file is untouched.
    assert (outside / "secret.txt").read_text() == "host secret"
    assert not os.path.islink(root / "target.txt")
    assert safe.read_text("target.txt") == "replaced"


def test_rewrite_keeps_existing_file_mode(tmp_path):
    script = tmp_path / "run.sh"
    script.write_text("#!/bin/sh\n")
    script.chmod(0o755)
    with SafeRoot(str(tmp_path)) as root:
        root.write_bytes("run.sh", b"#!/bin/sh\necho hi\n")
        root.write_bytes("new.txt", b"x")
    assert script.stat().st_mode & 0o777 == 0o755
    assert script.read_text() == "#!/bin/sh\necho hi\n"
    assert (tmp_path / "new.txt").stat().st_mode & 0o777 == 0o644 & ~_umask()


def _umask():
    mask = os.umask(0)
    os.umask(mask)
    return mask


def test_quota_limits_file_size_total_and_count(tmp_path):
    from mu.sandbox.safe_fs import Quota, QuotaExceeded

    quota = Quota(max_total_bytes=10, max_files=2, max_file_bytes=6)
    with SafeRoot(str(tmp_path), quota=quota) as root:
        root.write_bytes("a", b"12345")
        with pytest.raises(QuotaExceeded):
            root.write_bytes("big", b"1234567")  # per-file
        root.write_bytes("b", b"12345")
        with pytest.raises(QuotaExceeded):
            root.write_bytes("c", b"1")  # file count
        with pytest.raises(QuotaExceeded):
            root.write_bytes("a", b"123456")  # total: 5 + 6 > 10
        root.write_bytes("a", b"1234")  # replacing within quota is fine
    assert not (tmp_path / "big").exists() and not (tmp_path / "c").exists()
    assert (tmp_path / "a").read_bytes() == b"1234"


def test_rename_and_rmdir_stay_beneath_root(tmp_path):
    root_dir = tmp_path / "root"
    root_dir.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (root_dir / "f.txt").write_text("x")
    (root_dir / "empty").mkdir()
    os.symlink(str(outside), root_dir / "out")
    with SafeRoot(str(root_dir)) as root:
        root.rename("f.txt", "g.txt")
        with pytest.raises(PermissionError):
            root.rename("g.txt", "../escaped.txt")
        with pytest.raises(PermissionError):
            root.rename("g.txt", "out/escaped.txt")
        root.rmdir("empty")
        with pytest.raises(PermissionError):
            root.rmdir("../outside")
    assert (root_dir / "g.txt").read_text() == "x"
    assert not (root_dir / "empty").exists()
    assert outside.exists() and not list(outside.iterdir())
    assert not (tmp_path / "escaped.txt").exists()
