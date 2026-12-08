"""Harden a pasta network namespace before the sandbox starts (stdlib only).

pasta runs this as the namespace's root, before ``bwrap`` drops every capability.
It makes every private, link-local, CGNAT, multicast and on-link address
unreachable, so the sandbox reaches the internet but not the host, the LAN, a
Docker bridge, Tailscale or a cloud metadata service. One /32 stays routed: the
DNS address pasta forwards to the host resolver.

Exit status is non-zero when any step fails; the shim then refuses to run the
command (fail closed).
"""

from __future__ import annotations

import ipaddress
import json
import subprocess
import sys

DNS_ADDRESS = "169.254.1.53"

BLOCKED_V4 = (
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "224.0.0.0/4",
    "240.0.0.0/4",
)


def _ip(*args: str) -> str:
    return subprocess.run(["ip", *args], check=True, capture_output=True, text=True).stdout


def on_link_halves(routes: list) -> list:
    """Two half-prefixes per on-link subnet: more specific than the connected route."""
    halves = []
    for route in routes:
        if route.get("scope") != "link" or route.get("dst") in (None, "default"):
            continue
        net = ipaddress.ip_network(route["dst"], strict=False)
        if net.prefixlen < 32:
            halves.extend(str(s) for s in net.subnets(prefixlen_diff=1))
    return halves


def plan(routes: list) -> list:
    """The ``ip route`` commands that harden the namespace, in order."""
    default = next((r for r in routes if r.get("dst") == "default"), None)
    if default is None:
        raise RuntimeError("no default route in the sandbox network namespace")
    commands = []
    for net in (*BLOCKED_V4, *on_link_halves(routes)):
        # 127/8 is served by the namespace's own lo; only block it off-box.
        if net == "127.0.0.0/8":
            continue
        commands.append(["route", "replace", "unreachable", net])
    commands.append(["route", "replace", f"{DNS_ADDRESS}/32", "via", default["gateway"],
                     "dev", default["dev"], "onlink"])
    return commands


def main() -> int:
    try:
        routes = json.loads(_ip("-4", "-j", "route", "show"))
        for command in plan(routes):
            _ip(*command)
    except Exception as exc:  # any failure: refuse to start the sandbox
        print(f"mu-sandbox: network hardening failed: {exc}", file=sys.stderr)
        return 97  # runner.NETNS_SETUP_FAILED (this file stays stdlib-only)
    return 0


if __name__ == "__main__":
    sys.exit(main())
