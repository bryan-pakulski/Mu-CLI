"""Requests that reached the GUI through a sandbox port grant (``mu/sandbox/mu_proxy.py``).

The restricted listener tags every request it forwards with ``X-Mu-Sandbox-Grant``. Those
requests arrive from loopback, so the device gate lets them in; this middleware is the
second guard: a tagged request must name a live grant and may only read non-sensitive
routes, exactly as the listener allows. Anything else is refused with 403.
"""

from __future__ import annotations

import json

from mu.sandbox import grants, mu_proxy

_HEADER = mu_proxy.GRANT_HEADER.lower().encode()


class SandboxPrincipalGate:
    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        grant_id = next((v.decode() for k, v in scope.get("headers") or [] if k == _HEADER), None)
        if grant_id is None:
            return await self.app(scope, receive, send)
        reason = self._refusal(scope, grant_id)
        if reason is None:
            scope.setdefault("state", {})["sandbox_grant"] = grant_id
            return await self.app(scope, receive, send)
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        body = json.dumps({"detail": reason}).encode()
        await send({"type": "http.response.start", "status": 403,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})

    @staticmethod
    def _refusal(scope, grant_id: str):
        grant = grants.STORE.get(grant_id)
        if grant is None or grant.status != grants.ACTIVE or grant.kind != "port":
            return "sandbox access grant is not active"
        path = scope.get("path") or "/"
        if scope.get("query_string"):
            path = f"{path}?{scope['query_string'].decode(errors='replace')}"
        method = scope.get("method", "GET") if scope["type"] == "http" else "GET"
        return mu_proxy.refusal(method, path, upgrade=scope["type"] == "websocket")


__all__ = ["SandboxPrincipalGate"]
