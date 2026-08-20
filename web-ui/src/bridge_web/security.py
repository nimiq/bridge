"""Request guards for state-changing endpoints.

The server binds loopback by default, but "localhost" is not a security boundary
for a browser: any page the operator visits can issue requests to
``http://127.0.0.1:8080``. Since this server signs with real private keys, every
mutating route is gated on two checks that a cross-origin page cannot satisfy:

* a custom request header, which forces a CORS preflight the server never
  approves (no ``Access-Control-Allow-*`` is ever sent), and
* an ``Origin`` that matches the host being addressed.

Simple ``<form>`` posts and ``no-cors`` fetches cannot set a custom header, so
they are rejected outright.
"""

from __future__ import annotations

import logging
from urllib.parse import urlparse

from aiohttp import web
from aiohttp.typedefs import Handler

logger = logging.getLogger(__name__)

#: Header the frontend must send on every mutating request.
GUARD_HEADER = "X-Bridge-Tool"
GUARD_VALUE = "1"

#: Methods treated as state-changing.
MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})


def _origin_matches_host(origin: str, host: str | None) -> bool:
    """Whether ``Origin`` refers to the same host:port the request addressed."""
    if not host:
        return False
    parsed = urlparse(origin)
    return bool(parsed.netloc) and parsed.netloc == host


@web.middleware
async def guard_mutating_requests(request: web.Request, handler: Handler) -> web.StreamResponse:
    """Reject cross-origin or non-XHR attempts at state-changing routes."""
    if request.method not in MUTATING_METHODS:
        return await handler(request)

    if request.headers.get(GUARD_HEADER) != GUARD_VALUE:
        logger.warning(
            "Blocked %s %s: missing %s header", request.method, request.path, GUARD_HEADER
        )
        raise web.HTTPForbidden(
            text=f"{GUARD_HEADER}: {GUARD_VALUE} header is required for {request.method} requests"
        )

    origin = request.headers.get("Origin")
    if origin is not None and not _origin_matches_host(origin, request.host):
        logger.warning(
            "Blocked %s %s: cross-origin request from %s", request.method, request.path, origin
        )
        raise web.HTTPForbidden(text="Cross-origin requests are not allowed")

    return await handler(request)
