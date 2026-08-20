"""JSON API handlers.

Handlers translate ``bridge_tool`` exceptions into HTTP status codes and
must never put a private key in a response — read config through
:meth:`Settings.snapshot`, not :meth:`Settings.current`.
"""

from __future__ import annotations

import json
import logging
from typing import Any

from aiohttp import web
from bridge_tool.config import ConfigurationError

from bridge_web.jobs import JobRunner
from bridge_web.settings import Settings

logger = logging.getLogger(__name__)

#: Typed app key for the shared :class:`Settings` instance.
SETTINGS: web.AppKey[Settings] = web.AppKey("settings")

#: Typed app key for the shared :class:`JobRunner`.
JOBS: web.AppKey[JobRunner] = web.AppKey("jobs")


async def _read_json_object(request: web.Request) -> dict[str, Any]:
    """Parse a JSON object body, or raise 400."""
    try:
        payload = await request.json()
    except json.JSONDecodeError as exc:
        raise web.HTTPBadRequest(text=f"Invalid JSON: {exc}") from exc
    if not isinstance(payload, dict):
        raise web.HTTPBadRequest(text="Request body must be a JSON object")
    return payload


async def handle_get_config(request: web.Request) -> web.Response:
    """Return the effective configuration with private keys redacted."""
    return web.json_response(request.app[SETTINGS].snapshot())


async def handle_update_config(request: web.Request) -> web.Response:
    """Apply session-scoped configuration overrides.

    Overrides live in memory only; ``config.toml`` is never rewritten.
    """
    payload = await _read_json_object(request)
    settings = request.app[SETTINGS]

    try:
        settings.apply(payload)
    except ConfigurationError as exc:
        # Messages are sanitized by bridge_tool, so they are safe to return.
        raise web.HTTPBadRequest(text=str(exc)) from exc

    return web.json_response(settings.snapshot())


async def handle_reset_config(request: web.Request) -> web.Response:
    """Drop all overrides and fall back to the loaded ``config.toml``."""
    settings = request.app[SETTINGS]
    settings.reset()
    return web.json_response(settings.snapshot())


def add_routes(app: web.Application) -> None:
    """Register the API routes on ``app``."""
    app.add_routes(
        [
            web.get("/api/config", handle_get_config),
            web.post("/api/config", handle_update_config),
            web.post("/api/config/reset", handle_reset_config),
        ]
    )
