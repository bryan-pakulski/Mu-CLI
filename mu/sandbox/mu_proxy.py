"""Read-only door from a sandbox to Mu's own GUI, opened by a port grant.

A port grant for the Mu GUI port never forwards to the GUI itself. It forwards to a
listener here, on an ephemeral loopback port, that:

* allows only GET and HEAD, and never WebSocket upgrades;
* refuses operator surfaces (pairing, devices, CSRF, providers, security, settings,
  grants, opt-ins, orchestration, publish tokens);
* drops any incoming ``X-Mu-Sandbox-Grant`` header and sets its own, so the GUI knows the
  request is a sandbox's and can enforce the same rules (``SandboxPrincipal``);
* closes when its grant expires or is revoked.

The orchestration endpoint is never grantable: it is the node control plane.
"""

from __future__ import annotations

import http.client
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Dict, Optional

GRANT_HEADER = "X-Mu-Sandbox-Grant"
SAFE_METHODS = ("GET", "HEAD")
DENIED_PREFIXES = (
    "/api/devices", "/api/csrf", "/api/providers", "/api/security", "/api/orchestration",
    "/api/sandbox", "/api/jobs/publish", "/api/jobs/settings", "/api/jobs/jira",
    "/settings", "/pair",
)
_HOP_HEADERS = {"connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"}

_gui_port: Optional[int] = None


def set_gui_port(port: int) -> None:
    """Called by the GUI app so grants know which port is Mu's."""
    global _gui_port
    _gui_port = int(port)


def gui_port() -> int:
    return _gui_port or int(os.environ.get("MUCLI_GUI_PORT", "30311") or 30311)


def orchestration_port() -> int:
    """The node endpoint port: the configured one, else the default.

    Read straight from the settings table in read-only mode, so asking never
    creates orchestration state on a machine that has none.
    """
    import json
    import sqlite3

    from mu.orchestration.service import DEFAULT_NETWORK
    from mu.orchestration.store import orchestration_home

    port = int(DEFAULT_NETWORK["port"])
    db = os.path.join(orchestration_home(), "orch.sqlite3")
    if not os.path.isfile(db):
        return port
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
        try:
            row = conn.execute("SELECT value FROM settings WHERE key='network'").fetchone()
        finally:
            conn.close()
        configured = (json.loads(row[0]) or {}).get("port") if row else None
        return int(configured or port)
    except (sqlite3.Error, ValueError, TypeError, AttributeError):
        return port


def is_mu_port(port: int) -> bool:
    return int(port) == gui_port()


def refusal(method: str, path: str, upgrade: bool = False) -> Optional[str]:
    """Why a sandbox request to Mu is refused, or ``None`` when it may pass."""
    if upgrade:
        return "websocket upgrades are not allowed from a sandbox"
    if method.upper() not in SAFE_METHODS:
        return f"{method} is not allowed from a sandbox; Mu ports are read-only"
    clean = "/" + path.split("?", 1)[0].lstrip("/")
    if any(clean == p or clean.startswith(p + "/") or clean.startswith(p + "?") for p in DENIED_PREFIXES):
        return f"{clean} is an operator surface and is never reachable from a sandbox"
    return None


class RestrictedProxy:
    def __init__(self, grant_id: str, upstream_port: int) -> None:
        self.grant_id = grant_id
        self.upstream_port = int(upstream_port)
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self._server.daemon_threads = True
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, name=f"mu-proxy-{grant_id}", daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def _handler(self):
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):  # quiet; grants are audited elsewhere
                pass

            def _forward(self):
                upgrade = "upgrade" in (self.headers.get("Connection", "") or "").lower() or bool(self.headers.get("Upgrade"))
                reason = refusal(self.command, self.path, upgrade)
                if reason:
                    body = (reason + "\n").encode()
                    self.send_response(403)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    if self.command != "HEAD":
                        self.wfile.write(body)
                    return
                headers = {k: v for k, v in self.headers.items()
                           if k.lower() not in _HOP_HEADERS and k.lower() != GRANT_HEADER.lower()
                           and k.lower() not in ("cookie", "authorization")}
                headers[GRANT_HEADER] = proxy.grant_id
                conn = http.client.HTTPConnection("127.0.0.1", proxy.upstream_port, timeout=30)
                try:
                    conn.request(self.command, self.path, headers=headers)
                    resp = conn.getresponse()
                    data = resp.read()
                except OSError as exc:
                    body = f"Mu is not reachable: {exc}\n".encode()
                    self.send_response(502)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                finally:
                    conn.close()
                self.send_response(resp.status)
                for key, value in resp.getheaders():
                    if key.lower() not in _HOP_HEADERS and key.lower() not in ("content-length", "set-cookie"):
                        self.send_header(key, value)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)

            do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _forward

        return Handler


_proxies: Dict[str, RestrictedProxy] = {}
_lock = threading.Lock()


def proxy_for(grant) -> RestrictedProxy:
    """The listener serving ``grant`` (created on first use, closed when the grant ends)."""
    from mu.sandbox import grants

    with _lock:
        proxy = _proxies.get(grant.id)
        if proxy is None:
            proxy = _proxies[grant.id] = RestrictedProxy(grant.id, int(grant.target))
            created = True
        else:
            created = False
    if created:
        grants.STORE.on_end([grant.id], lambda: close(grant.id))
    return proxy


def close(grant_id: str) -> None:
    with _lock:
        proxy = _proxies.pop(grant_id, None)
    if proxy is not None:
        proxy.close()


def open_ports() -> Dict[str, int]:
    with _lock:
        return {gid: p.port for gid, p in _proxies.items()}


__all__ = [
    "DENIED_PREFIXES", "GRANT_HEADER", "RestrictedProxy", "close", "gui_port", "is_mu_port",
    "open_ports", "orchestration_port", "proxy_for", "refusal", "set_gui_port",
]
