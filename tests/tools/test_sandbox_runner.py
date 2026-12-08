"""Commands run by the bwrap runner see only what their profile grants."""

import os
import subprocess

import pytest

from mu.sandbox import runner
from mu.sandbox.profile import Limits, ProfileError, SandboxProfile
from mu.sandbox.runner import SandboxUnavailable

pytestmark = pytest.mark.skipif(runner.unavailable_reason() is not None,
                                reason=f"sandbox unavailable: {runner.unavailable_reason()}")


@pytest.fixture
def box(tmp_path):
    work = tmp_path / "work"
    home = tmp_path / "home"
    outside = tmp_path / "outside"
    for d in (work, home, outside):
        d.mkdir()
    (outside / "host.txt").write_text("host only")
    (work / "ok.txt").write_text("visible\n")
    profile = SandboxProfile(cwd=str(work), home_dir=str(home), rw_binds=[str(work)])
    return profile, work, home, outside


def sh(profile, command, timeout=30):
    return runner.run(profile, command, timeout=timeout)


def test_bound_directory_is_read_write(box):
    profile, work, _, _ = box
    result = sh(profile, "cat ok.txt && echo made > new.txt && pwd")
    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines() == ["visible", str(work)]
    assert (work / "new.txt").read_text() == "made\n"


def test_host_paths_outside_binds_are_invisible(box):
    profile, _, _, outside = box
    real_home = os.path.expanduser("~")
    result = sh(profile, f"ls {outside} ; ls -A {real_home} ; ls / ; cat /etc/shadow")
    assert "host.txt" not in result.stdout
    # The real home is replaced by the private home (empty apart from mount points).
    assert ".bashrc" not in result.stdout and ".ssh" not in result.stdout
    top = set(sh(profile, "ls /").stdout.split())
    assert top <= {"bin", "dev", "etc", "home", "lib", "lib64", "opt", "proc", "sbin", "tmp", "usr", "root"} | {
        os.path.realpath(real_home).split("/")[1], str(work_root(profile)).split("/")[1]}


def work_root(profile):
    return profile.rw_binds[0]


def test_private_home_is_writable_and_persists_on_host(box):
    profile, _, home, _ = box
    result = sh(profile, "echo cache > \"$HOME/.cache-probe\" && echo $HOME")
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == os.path.expanduser("~")
    assert (home / ".cache-probe").read_text() == "cache\n"


def test_system_is_read_only(box):
    profile, _, _, _ = box
    result = sh(profile, "touch /usr/mu-probe")
    assert result.returncode != 0
    assert not os.path.exists("/usr/mu-probe")


def test_environment_is_cleared(box, monkeypatch):
    profile, _, _, _ = box
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-should-not-leak")
    monkeypatch.setenv("MU_HOST_ONLY", "leak")
    profile.env = {"MU_ALLOWED": "yes"}
    out = sh(profile, "env").stdout
    assert "sk-test-should-not-leak" not in out and "MU_HOST_ONLY" not in out
    assert "MU_ALLOWED=yes" in out


def test_provider_keys_refused_even_when_named(box):
    profile, _, _, _ = box
    profile.env = {"ANTHROPIC_API_KEY": "x"}
    with pytest.raises(ProfileError):
        sh(profile, "true")


def test_root_and_home_binds_refused(box):
    profile, _, _, _ = box
    for path in ("/", os.path.expanduser("~")):
        profile.ro_binds = [path]
        with pytest.raises(ProfileError):
            sh(profile, "true")


def test_secrets_under_a_bind_are_masked(box):
    profile, work, _, _ = box
    (work / ".env").write_text("TOKEN=abc")
    (work / "nested").mkdir()
    (work / "nested" / "id_rsa").write_text("PRIVATE")
    (work / "nested" / "server.pem").write_text("CERTKEY")
    (work / "plain.txt").write_text("PUBLIC")
    result = sh(profile, "cat .env nested/id_rsa nested/server.pem plain.txt 2>&1; echo x > .env; echo rc=$?")
    for leaked in ("TOKEN=abc", "PRIVATE", "CERTKEY"):
        assert leaked not in result.stdout
    assert "PUBLIC" in result.stdout
    assert (work / ".env").read_text() == "TOKEN=abc"


@pytest.mark.parametrize("dirname", [".ssh", ".gnupg", ".aws"])
def test_nested_credential_dirs_are_masked(box, dirname):
    profile, work, _, _ = box
    creds = work / "deploy" / dirname
    creds.mkdir(parents=True)
    (creds / "config").write_text("CREDENTIAL")
    (work / "deploy" / "notes.txt").write_text("PUBLIC")
    result = sh(profile, f"cat deploy/{dirname}/config deploy/notes.txt 2>&1; ls -A deploy/{dirname}")
    assert "CREDENTIAL" not in result.stdout
    assert "PUBLIC" in result.stdout
    assert (creds / "config").read_text() == "CREDENTIAL"


def test_secret_mask_scan_is_cached_and_sees_new_secrets(tmp_path, monkeypatch):
    work = tmp_path / "w"
    (work / "a" / "b").mkdir(parents=True)
    (work / "a" / "b" / "plain.txt").write_text("x")
    assert runner.secret_masks([str(work)]) == ([], [])

    listed = []
    real_scandir = os.scandir
    monkeypatch.setattr(runner.os, "scandir", lambda p: (listed.append(p), real_scandir(p))[1])
    assert runner.secret_masks([str(work)]) == ([], [])
    assert listed == []  # unchanged tree: nothing re-listed

    (work / "a" / "b" / ".env").write_text("TOKEN=abc")
    (work / "a" / ".ssh").mkdir()
    files, dirs = runner.secret_masks([str(work)])
    assert files == [str(work / "a" / "b" / ".env")]
    assert dirs == [str(work / "a" / ".ssh")]
    assert sorted(listed) == [str(work / "a"), str(work / "a" / "b")]  # only changed dirs


def test_attaching_a_folder_warms_the_secret_scan(tmp_path, monkeypatch):
    work = tmp_path / "ws"
    (work / "a" / "b").mkdir(parents=True)
    secret = work / "a" / "b" / ".env"
    secret.write_text("TOKEN=x")
    thread = runner.warm_secret_masks([str(work)])
    assert thread is not None
    thread.join(timeout=30)
    assert runner.warm_secret_masks([]) is None
    listed = []
    real_scandir = os.scandir
    monkeypatch.setattr(runner.os, "scandir", lambda p: (listed.append(p), real_scandir(p))[1])
    files, _ = runner.secret_masks([str(work)])
    assert files == [str(secret)]
    assert listed == []  # the first command finds a warm cache


def test_namespaces_and_seccomp(box):
    profile, _, _, _ = box
    result = sh(profile, "unshare -U true 2>&1; echo rc=$?; ps -e --no-headers | wc -l; hostname")
    lines = result.stdout.split()
    assert "rc=0" not in result.stdout  # no nested user namespaces
    assert int(lines[-2]) <= 4  # own PID namespace: bash, ps, wc
    assert lines[-1] == "mu-sandbox"


def test_network_is_off(box):
    profile, _, _, _ = box
    result = sh(profile, "cat /sys/class/net/*/operstate 2>/dev/null; ls /sys/class/net 2>/dev/null; "
                         "(exec 3<>/dev/tcp/1.1.1.1/53) 2>&1; echo rc=$?")
    assert result.stdout.strip().endswith("rc=1")


def test_timeout_stops_the_sandbox(box):
    profile, work, _, _ = box
    with pytest.raises(subprocess.TimeoutExpired):
        sh(profile, "sleep 30 & sleep 30", timeout=1)


def test_cpu_limit(box):
    profile, _, _, _ = box
    profile.limits = Limits(cpu_seconds=1)
    result = sh(profile, "while :; do :; done", timeout=20)
    assert result.returncode != 0


def test_fails_closed_without_bwrap(box, monkeypatch):
    profile, _, _, _ = box
    monkeypatch.setattr(runner, "_bwrap", lambda: None)
    runner.unavailable_reason.cache_clear()
    try:
        with pytest.raises(SandboxUnavailable, match="bwrap"):
            sh(profile, "true")
    finally:
        monkeypatch.undo()
        runner.unavailable_reason.cache_clear()
