"""TCP relay for a ``host`` grant: one LAN host and port, reachable from one sandbox.

The sandbox's network namespace blocks the host, the LAN and every private range
(``netns_setup``). A host grant opens exactly one destination for the grant's lifetime:

* a listener on an ephemeral loopback port of this computer relays bytes to the granted
  host and port, resolving the name here (IPv4 or IPv6, private addresses included);
* pasta forwards the same port number inside the sandbox to that listener;
* the sandbox's ``/etc/hosts`` maps the granted name to 127.0.0.1, so ``git``, ``ssh``
  and ``curl`` use the real name and port unchanged.

Names that resolve to this computer are refused: Mu's own ports go through port grants.
The relay closes when its grant expires or is revoked.
"""

from __future__ import annotations

import ipaddress
import socket
import threading
from typing import Dict, List, Tuple

_lock = threading.Lock()
_relays: Dict[str, "Relay"] = {}


def split_target(target: str) -> Tuple[str, int]:
    """``host:port`` (or ``[v6]:port``) to its parts; raises ``ValueError``."""
    text = str(target or "").strip()
    if text.startswith("["):
        host, _, rest = text[1:].partition("]")
        port_text = rest.lstrip(":")
    else:
        host, _, port_text = text.rpartition(":")
    host = host.strip().lower().rstrip(".")
    if not host or not port_text:
        raise ValueError(f"give a host and port, like git.example.com:22 (got {target!r})")
    port = int(port_text)
    if not 1 <= port <= 65535:
        raise ValueError(f"port out of range: {port}")
    return host, port


def is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def resolve(host: str, port: int) -> List[tuple]:
    """Addresses for ``host``; refuses anything that is this computer."""
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not infos:
        raise ValueError(f"{host} does not resolve")
    for *_, sockaddr in infos:
        address = ipaddress.ip_address(sockaddr[0].split("%")[0])
        if address.is_loopback or address.is_unspecified:
            raise ValueError(f"{host} is this computer; use a port grant instead")
    return infos


class Relay:
    def __init__(self, grant_id: str, host: str, port: int) -> None:
        self.grant_id, self.host, self.target_port = grant_id, host, port
        self._server = socket.create_server(("127.0.0.1", 0))
        self.port = self._server.getsockname()[1]
        self._closed = threading.Event()
        threading.Thread(target=self._accept, name=f"mu-host-relay-{grant_id}", daemon=True).start()

    def close(self) -> None:
        self._closed.set()
        try:
            self._server.close()
        except OSError:
            pass

    def _accept(self) -> None:
        while not self._closed.is_set():
            try:
                client, _ = self._server.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(client,), daemon=True).start()

    def _serve(self, client: socket.socket) -> None:
        upstream = None
        try:
            for family, kind, proto, _, sockaddr in resolve(self.host, self.target_port):
                try:
                    upstream = socket.socket(family, kind, proto)
                    upstream.settimeout(15)
                    upstream.connect(sockaddr)
                    upstream.settimeout(None)
                    break
                except OSError:
                    upstream.close()
                    upstream = None
            if upstream is None:
                return
            done = threading.Event()
            threading.Thread(target=_pump, args=(upstream, client, done), daemon=True).start()
            _pump(client, upstream, done)
            done.wait()
        except (OSError, ValueError):
            pass
        finally:
            for sock in (client, upstream):
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass


def _pump(src: socket.socket, dst: socket.socket, done: threading.Event) -> None:
    try:
        while chunk := src.recv(65536):
            dst.sendall(chunk)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        done.set()


def relay_for(grant) -> Relay:
    """The running relay for an active host grant (opened on first use)."""
    from mu.sandbox import grants

    host, port = split_target(grant.target)
    with _lock:
        relay = _relays.get(grant.id)
        created = relay is None
        if created:
            relay = _relays[grant.id] = Relay(grant.id, host, port)
    if created:
        grants.STORE.on_end([grant.id], lambda: close(grant.id))
    return relay


def close(grant_id: str) -> None:
    with _lock:
        relay = _relays.pop(grant_id, None)
    if relay is not None:
        relay.close()


__all__ = ["Relay", "close", "is_ip", "relay_for", "resolve", "split_target"]
