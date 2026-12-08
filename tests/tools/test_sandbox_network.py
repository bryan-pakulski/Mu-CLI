"""Sandbox network: internet only, no host or private networks; port grants open one port."""

import http.server
import socket
import threading

import pytest

from mu.sandbox import grants, health, mu_proxy, netns_setup, runner
from mu.tools.shell.handlers import bash_command

OPERATOR = "operator:web"


class _FolderContext:
    def __init__(self, folders, sandbox_home, scope):
        self.folders = folders
        self.sandbox_home = sandbox_home
        self.scratch_root = None
        self.grant_scope = scope

    def is_ignored(self, _path):
        return False


class _Recorder(http.server.BaseHTTPRequestHandler):
    seen = []

    def _reply(self):
        type(self).seen.append((self.command, self.path, self.headers.get(mu_proxy.GRANT_HEADER)))
        body = b"HOST-SERVICE"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = _reply

    def log_message(self, *_args):
        pass


@pytest.fixture()
def service():
    _Recorder.seen = []
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Recorder)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server.server_address[1]
    server.shutdown()


@pytest.fixture()
def ws(tmp_path, monkeypatch):
    if runner.unavailable_reason():
        pytest.fail(f"sandbox unavailable: {runner.unavailable_reason()}")
    if not health.capability("network").available:
        pytest.fail(f"sandbox network unavailable: {health.capability('network').reason}")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    work = tmp_path / "project"
    work.mkdir()
    grants.STORE.clear()
    yield _FolderContext([str(work)], str(tmp_path / "sandbox-home"), "sess-net"), work
    grants.STORE.clear()


def _curl(fc, work, url, method="GET"):
    return bash_command(
        f"curl -s -m4 -X {method} -o - -w ' code:%{{http_code}}' {url} || echo ' code:blocked'",
        fc, cwd=str(work), timeout_seconds=30,
    )


def _host_ip():
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.connect(("192.0.2.1", 9))
        return probe.getsockname()[0]
    finally:
        probe.close()


def test_plan_blocks_private_ranges_and_on_link_subnets_but_keeps_dns():
    routes = [
        {"dst": "default", "gateway": "192.168.20.1", "dev": "wlan0"},
        {"dst": "192.168.20.0/24", "dev": "wlan0", "scope": "link"},
    ]
    blocked = {c[3] for c in netns_setup.plan(routes) if c[:3] == ["route", "replace", "unreachable"]}
    for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16",
                "192.168.20.0/25", "192.168.20.128/25"):
        assert net in blocked
    assert "127.0.0.0/8" not in blocked
    assert netns_setup.plan(routes)[-1][:3] == ["route", "replace", f"{netns_setup.DNS_ADDRESS}/32"]
    with pytest.raises(RuntimeError):
        netns_setup.plan([{"dst": "10.0.0.0/8", "scope": "link"}])


def test_internet_works_but_host_and_private_networks_do_not(ws, service):
    fc, work = ws
    assert "code:200" in _curl(fc, work, "https://example.com")
    for url in (f"http://127.0.0.1:{service}/", f"http://{_host_ip()}:{service}/", "http://169.254.169.254/"):
        out = _curl(fc, work, url)
        assert "HOST-SERVICE" not in out and "code:blocked" in out, url
    assert _Recorder.seen == []


def test_port_grant_reaches_one_host_port_until_revoked(ws, service):
    fc, work = ws
    url = f"http://127.0.0.1:{service}/"
    assert "HOST-SERVICE" not in _curl(fc, work, url)
    gid = grants.STORE.request("sess-net", "port", str(service), reason="debug my dev server").id
    assert "HOST-SERVICE" not in _curl(fc, work, url)  # pending is not access
    grants.STORE.approve(gid, actor=OPERATOR)
    assert "HOST-SERVICE" in _curl(fc, work, url)
    assert _Recorder.seen[-1][2] is None  # ordinary ports are forwarded untouched
    grants.STORE.revoke(gid, actor=OPERATOR)
    assert "HOST-SERVICE" not in _curl(fc, work, url)


def test_mu_port_grant_goes_through_the_read_only_listener(ws, service, monkeypatch):
    fc, work = ws
    monkeypatch.setattr(mu_proxy, "_gui_port", service)  # the service plays Mu's GUI
    gid = grants.STORE.request("sess-net", "port", str(service), reason="debug a session").id
    grants.STORE.approve(gid, actor=OPERATOR)
    base = f"http://127.0.0.1:{service}"

    assert "HOST-SERVICE" in _curl(fc, work, f"{base}/api/sessions")
    assert _Recorder.seen[-1] == ("GET", "/api/sessions", gid)
    for path, method in (("/api/sessions", "POST"), ("/api/devices", "GET"), ("/api/sandbox/grants", "GET")):
        before = len(_Recorder.seen)
        out = _curl(fc, work, f"{base}{path}", method)
        assert "code:403" in out and len(_Recorder.seen) == before, (method, path)

    proxy_port = mu_proxy.open_ports()[gid]
    grants.STORE.revoke(gid, actor=OPERATOR)
    assert gid not in mu_proxy.open_ports()
    with pytest.raises(OSError):
        socket.create_connection(("127.0.0.1", proxy_port), timeout=1).close()
