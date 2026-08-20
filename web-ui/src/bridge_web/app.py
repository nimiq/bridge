"""aiohttp application factory.

Owns the wiring (static assets, health check, shared app state) that the API
handlers hang off.
"""

from __future__ import annotations

import logging
from pathlib import Path

from aiohttp import web

logger = logging.getLogger(__name__)

#: Static assets ship inside the package so they resolve from a built wheel too,
#: not only from an editable install.
STATIC_DIR = Path(__file__).parent / "static"

#: Path to the ``config.toml`` the server was started with, or ``None`` when the
#: app is built without one (tests, ``--help``). Typed app keys keep aiohttp from
#: warning about bare string keys.
CONFIG_PATH: web.AppKey[Path | None] = web.AppKey("config_path")


async def handle_health(request: web.Request) -> web.Response:
    """Liveness probe. Deliberately does no network I/O and needs no config."""
    from bridge_web import __version__

    return web.json_response(
        {
            "status": "ok",
            "version": __version__,
            "config_loaded": request.app[CONFIG_PATH] is not None,
        }
    )


async def handle_index(request: web.Request) -> web.StreamResponse:
    """Serve the single-page shell."""
    index = STATIC_DIR / "index.html"
    if not index.is_file():
        raise web.HTTPNotFound(text="index.html is missing from the installed package")
    return web.FileResponse(index)


def create_app(config_path: Path | None = None) -> web.Application:
    """Build the aiohttp application.

    Args:
        config_path: Path to a ``bridge_tool`` ``config.toml``. May be ``None`` so
            the app can be constructed without touching a real config (tests).

    Returns:
        A configured, not-yet-running :class:`aiohttp.web.Application`.
    """
    app = web.Application()
    app[CONFIG_PATH] = config_path

    app.add_routes(
        [
            web.get("/", handle_index),
            web.get("/api/health", handle_health),
            web.static("/static", STATIC_DIR, name="static"),
        ]
    )

    logger.info("Application created (config_path=%s)", config_path)
    return app
