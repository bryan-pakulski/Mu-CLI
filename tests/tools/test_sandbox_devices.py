"""PCI device opt-in: a sandbox sees only the GPUs and accelerators the operator picked.

The rule is the same for every vendor: the device's own render/accelerator nodes, read-only
views of its sysfs directory, its driver module and /sys/dev/char. Display (card*) nodes and
the rest of /sys stay hidden.
"""

import os

import pytest

from mu.sandbox import devices, optins, runner, session_access
from mu.sandbox.workspace import chat_profile


def _fake_pci(tmp_path, address, *, cls="0x030000", vendor="0x1002", device="0x73bf", driver="fakegpu",
              drm=("card3", "renderD130"), accel=()):
    """A sysfs PCI device with a driver link and DRM/accel entries, plus matching /dev nodes."""
    real = tmp_path / "sys" / "devices" / "pci0000:00" / address
    for sub, names in (("drm", drm), ("accel", accel)):
        for name in names:
            (real / sub / name).mkdir(parents=True)
    real.mkdir(parents=True, exist_ok=True)
    for name, value in (("class", cls), ("vendor", vendor), ("device", device)):
        (real / name).write_text(value + "\n")
    drivers = tmp_path / "sys" / "bus" / "pci" / "drivers" / driver
    drivers.mkdir(parents=True, exist_ok=True)
    (real / "driver").symlink_to(drivers)
    links = tmp_path / "sys" / "bus" / "pci" / "devices"
    links.mkdir(parents=True, exist_ok=True)
    (links / address).symlink_to(real)
    dev = tmp_path / "dev"
    for name in drm:
        (dev / "dri").mkdir(parents=True, exist_ok=True)
        (dev / "dri" / name).write_text("")
    for name in accel:
        (dev / "accel").mkdir(parents=True, exist_ok=True)
        (dev / "accel" / name).write_text("")
    return str(links), str(dev), str(real)


@pytest.fixture
def char_files(monkeypatch):
    # Real device nodes need mknod; plain files stand in for them here.
    monkeypatch.setattr(devices, "_char_dev", os.path.exists)


def test_addresses_are_normalised_and_junk_is_refused():
    assert devices.normalize("04:00.0") == "0000:04:00.0"
    assert devices.normalize(" 0000:0A:00.1 ") == "0000:0a:00.1"
    for bad in ("", "04:00", "/dev/nvidia0", "0000:04:00.9", "../../etc"):
        with pytest.raises(devices.DeviceError):
            devices.normalize(bad)


def test_a_device_gets_its_render_and_accel_nodes_but_never_display_nodes(tmp_path, char_files):
    sys_pci, dev, real = _fake_pci(tmp_path, "0000:0a:00.0", drm=("card3", "renderD130"), accel=("accel0",))

    access = devices.access_for(["0a:00.0", "0000:0b:00.0"], sys_pci=sys_pci, dev_root=dev)

    assert access.dev_nodes == [f"{dev}/dri/renderD130", f"{dev}/accel/accel0"]
    # Its own sysfs directory is shown read-only; an address the machine lacks adds nothing.
    assert real in access.sys_ro
    assert not any("0000:0b:00.0" in p for p in access.sys_ro)


def test_nothing_is_exposed_when_no_device_is_picked_or_present(tmp_path, char_files):
    sys_pci, dev, _ = _fake_pci(tmp_path, "0000:0a:00.0")
    assert devices.access_for([], sys_pci=sys_pci, dev_root=dev) == devices.DeviceAccess()
    assert devices.access_for(["0000:0c:00.0"], sys_pci=sys_pci, dev_root=dev) == devices.DeviceAccess()


def test_the_picker_lists_gpus_and_accelerators_only(tmp_path, char_files, monkeypatch):
    _fake_pci(tmp_path, "0000:0a:00.0", cls="0x030000", vendor="0x1002", device="0x73bf", driver="amdgpu")
    _fake_pci(tmp_path, "0000:0d:00.0", cls="0x120000", vendor="0x8086", device="0x7d1d", driver="intel_vpu",
              drm=(), accel=("accel0",))
    _fake_pci(tmp_path, "0000:01:00.0", cls="0x010802", vendor="0x144d", device="0xa808", driver="nvme", drm=())
    monkeypatch.setattr(devices, "_pci_names", lambda: {"1002": "AMD", "1002:73bf": "Navi 21"})

    found = devices.choices(sys_pci=str(tmp_path / "sys" / "bus" / "pci" / "devices"))

    assert [d["address"] for d in found] == ["0000:0a:00.0", "0000:0d:00.0"]  # the NVMe drive is not offered
    assert found[0]["name"] == "AMD Navi 21" and found[0]["driver"] == "amdgpu"
    # Without a pci.ids entry the ids are shown instead of a guess.
    assert found[1]["name"] == "vendor 8086 device 7d1d"


def test_workspace_and_session_settings_store_device_addresses(tmp_path, monkeypatch):
    monkeypatch.setattr("utils.config.HISTORY_DIR", str(tmp_path / "mu-home"))
    folder = tmp_path / "project"
    folder.mkdir()

    saved = optins.set_for(str(folder), optins.WorkspaceOptIns(pci_devices=["04:00.0", "0000:04:00.0"]))
    assert saved.pci_devices == ["0000:04:00.0"]
    assert optins.for_folders([str(folder)]).pci_devices == ["0000:04:00.0"]
    with pytest.raises(optins.OptInError):
        optins.set_for(str(folder), optins.WorkspaceOptIns(pci_devices=["/dev/nvidia0"]))

    access = session_access.set_for("chat", session_access.SessionAccess(pci_devices=["09:00.0"]), actor="operator:local")
    assert session_access.get("chat").pci_devices == access.pci_devices == ["0000:09:00.0"]
    with pytest.raises(session_access.SessionAccessError):
        session_access.validate(session_access.SessionAccess(pci_devices=["gpu0"]))


def test_device_settings_save_over_the_api(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from mu.gui import csrf
    from mu.gui.routers import sandbox as sandbox_router

    monkeypatch.setattr("utils.config.HISTORY_DIR", str(tmp_path / "mu-home"))
    monkeypatch.setattr(csrf, "check_request", lambda request: None)
    app = FastAPI()
    app.include_router(sandbox_router.router)
    client = TestClient(app)
    folder = tmp_path / "project"
    folder.mkdir()

    ok = client.put("/api/sandbox/optins", json={"folder": str(folder), "pci_devices": ["04:00.0"]})
    assert ok.status_code == 200 and ok.json()["pci_devices"] == ["0000:04:00.0"]
    bad = client.put("/api/sandbox/optins", json={"folder": str(folder), "pci_devices": ["nvidia0"]})
    assert bad.status_code == 422
    assert isinstance(client.get("/api/sandbox/optins/choices").json()["devices"], list)


_USABLE = [d for d in devices.choices() if d["usable"]] if runner.unavailable_reason() is None else []


@pytest.mark.skipif(not _USABLE, reason="needs the sandbox and a GPU or accelerator with a render/accel node")
def test_a_sandbox_sees_a_device_only_once_it_is_picked(tmp_path):
    picked = _USABLE[0]["address"]
    node = devices.access_for([picked]).dev_nodes[0]
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    probe = f"test -e {node} && echo has-node; test -d /sys && echo has-sys; true"

    plain = chat_profile(str(scratch), str(scratch))
    assert runner.run(plain, probe, timeout=60).stdout.split() == []

    opted = chat_profile(str(scratch), str(scratch))
    opted.pci_devices = [picked]
    assert runner.run(opted, probe, timeout=60).stdout.split() == ["has-node", "has-sys"]
