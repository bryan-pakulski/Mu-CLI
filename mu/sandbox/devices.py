"""PCI devices (GPUs, accelerators) an operator lets a workspace sandbox use.

One rule for every vendor: a device's own ``/dev`` nodes are the DRM render nodes and
compute-accelerator nodes the kernel lists under its sysfs directory, plus read-only
views of that directory, ``/sys/dev/char`` (so libraries can map a node back to its
device) and ``/sys/module/<driver>``. The full ``/sys`` tree is never exposed.

DRM primary nodes (``card*``) are not passed: they control displays, not compute.

A few drivers have control nodes the kernel doesn't link from sysfs. ``_DRIVER_NODES``
lists those; a driver missing from it still gets its render and accelerator nodes.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

SYS_PCI = "/sys/bus/pci/devices"
_ADDRESS = re.compile(r"^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$")
# PCI class prefixes offered in Settings: display (0x03), processing accelerators (0x12),
# co-processors (0x0b40).
_OFFERED_CLASSES = ("0x03", "0x12", "0x0b40")

# Driver control nodes sysfs doesn't link to the device. ``{minor}`` is the NVIDIA
# per-GPU minor number from /proc/driver/nvidia.
_DRIVER_NODES: Dict[str, Tuple[str, ...]] = {
    "nvidia": ("/dev/nvidiactl", "/dev/nvidia-uvm", "/dev/nvidia-uvm-tools", "/dev/nvidia-modeset",
               "/dev/nvidia{minor}"),
    "amdgpu": ("/dev/kfd",),
}


class DeviceError(ValueError):
    """Not a PCI device this machine has."""


@dataclass
class DeviceAccess:
    """What a sandbox needs to use some PCI devices."""

    dev_nodes: List[str] = field(default_factory=list)
    sys_ro: List[str] = field(default_factory=list)


def normalize(address: str) -> str:
    """``04:00.0`` or ``0000:04:00.0`` → ``0000:04:00.0``; raises for anything else."""
    clean = str(address or "").strip().lower()
    if re.match(r"^[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$", clean):
        clean = "0000:" + clean
    if not _ADDRESS.match(clean):
        raise DeviceError(f"not a PCI address: {address!r}")
    return clean


def _read(path: str) -> str:
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def _driver(sys_dir: str) -> str:
    link = os.path.join(sys_dir, "driver")
    return os.path.basename(os.path.realpath(link)) if os.path.islink(link) else ""


def _nvidia_minor(address: str) -> Optional[str]:
    text = _read(f"/proc/driver/nvidia/gpus/{address}/information")
    match = re.search(r"Device Minor:\s*(\d+)", text)
    return match.group(1) if match else None


def _char_dev(path: str) -> bool:
    try:
        import stat

        return stat.S_ISCHR(os.stat(path).st_mode)
    except OSError:
        return False


def access_for(addresses: List[str], *, sys_pci: str = SYS_PCI, dev_root: str = "/dev") -> DeviceAccess:
    """The device nodes and read-only sysfs paths for ``addresses``.

    Devices that are gone (unplugged, driver unloaded) contribute nothing.
    """
    access = DeviceAccess()

    def add(target: List[str], path: str) -> None:
        if path not in target:
            target.append(path)

    for raw in addresses:
        address = normalize(raw)
        link = os.path.join(sys_pci, address)
        if not os.path.exists(link):
            continue
        real = os.path.realpath(link)
        driver = _driver(real)
        for sub, prefixes in (("drm", ("render",)), ("accel", ("accel",))):
            try:
                names = sorted(os.listdir(os.path.join(real, sub)))
            except OSError:
                names = []
            for name in names:
                if not name.startswith(prefixes):
                    continue
                node = os.path.join(dev_root, "dri" if sub == "drm" else "accel", name)
                if _char_dev(node):
                    add(access.dev_nodes, node)
        minor = _nvidia_minor(address) if driver == "nvidia" else None
        for template in _DRIVER_NODES.get(driver, ()):
            if "{minor}" in template and minor is None:
                continue
            node = template.format(minor=minor or "").replace("/dev", dev_root, 1)
            if _char_dev(node):
                add(access.dev_nodes, node)
        add(access.sys_ro, real)
        if driver and os.path.isdir(f"/sys/module/{driver}"):
            add(access.sys_ro, f"/sys/module/{driver}")
    if access.sys_ro and os.path.isdir("/sys/dev/char"):
        access.sys_ro.append("/sys/dev/char")
    return access


def _pci_names() -> Dict[str, str]:
    """``vendor`` and ``vendor:device`` → name, from the system pci.ids if installed."""
    names: Dict[str, str] = {}
    for path in ("/usr/share/hwdata/pci.ids", "/usr/share/misc/pci.ids", "/usr/share/pci.ids"):
        try:
            with open(path, encoding="utf-8", errors="replace") as handle:
                vendor = ""
                for line in handle:
                    if line.startswith("C "):
                        break  # device classes follow; vendors are done
                    if not line.strip() or line.startswith("#"):
                        continue
                    if not line.startswith("\t"):
                        vendor = line[:4].lower()
                        names[vendor] = line[4:].strip()
                    elif not line.startswith("\t\t") and vendor:
                        names[f"{vendor}:{line[1:5].lower()}"] = line[5:].strip()
            return names
        except OSError:
            continue
    return names


def choices(*, sys_pci: str = SYS_PCI) -> List[dict]:
    """GPUs and accelerators on this machine, for the Settings picker."""
    try:
        entries = sorted(os.listdir(sys_pci))
    except OSError:
        return []
    names: Optional[Dict[str, str]] = None
    out: List[dict] = []
    for address in entries:
        sys_dir = os.path.join(sys_pci, address)
        cls = _read(os.path.join(sys_dir, "class"))
        if not cls.startswith(_OFFERED_CLASSES):
            continue
        vendor = _read(os.path.join(sys_dir, "vendor")).lower().removeprefix("0x")
        device = _read(os.path.join(sys_dir, "device")).lower().removeprefix("0x")
        if names is None:
            names = _pci_names()
        vendor_name = names.get(vendor, f"vendor {vendor}")
        model = names.get(f"{vendor}:{device}", f"device {device}")
        out.append({
            "address": address,
            "name": f"{vendor_name} {model}".strip(),
            "driver": _driver(os.path.realpath(sys_dir)),
            "usable": bool(access_for([address], sys_pci=sys_pci).dev_nodes),
        })
    return out


__all__ = ["DeviceAccess", "DeviceError", "access_for", "choices", "normalize"]
