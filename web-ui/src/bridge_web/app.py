"""aiohttp application factory.

Owns the wiring (static assets, health check, shared app state) that the API
handlers hang off.
"""

from __future__ import annotations

import logging
from pathlib import Path

from aiohttp import web

from bridge_web import api
from bridge_web.history import History
from bridge_web.jobs import JobRunner
from bridge_web.security import guard_mutating_requests
from bridge_web.settings import Settings
from bridge_web.status import StatusProbe

logger = logging.getLogger(__name__)

#: Static assets ship inside the package so they resolve from a built wheel too,
#: not only from an editable install.
STATIC_DIR = Path(__file__).parent / "static"

#: Path to the ``config.toml`` the server was started with, or ``None`` when the
#: app is built without one (tests, ``--help``). Typed app keys keep aiohttp from
#: warning about bare string keys.
CONFIG_PATH: web.AppKey[Path | None] = web.AppKey("config_path")


async def handle_health(request: web.Request) -> web.Response:
    """Liveness probe. Deliberately does no network I/O."""
    from bridge_web import __version__

    settings = request.app[api.SETTINGS]
    return web.json_response(
        {
            "status": "ok",
            "version": __version__,
            "config_loaded": request.app[CONFIG_PATH] is not None,
            "config_valid": settings.is_valid(),
        }
    )


async def handle_index(request: web.Request) -> web.StreamResponse:
    """Serve the single-page shell."""
    index = STATIC_DIR / "index.html"
    if not index.is_file():
        raise web.HTTPNotFound(text="index.html is missing from the installed package")
    return web.FileResponse(index)


async def _start_jobs(app: web.Application) -> None:
    """Bring up the worker thread that runs bridge flows."""
    app[api.JOBS].start()


async def _stop_jobs(app: web.Application) -> None:
    """Tear the worker thread down, cancelling anything still in flight."""
    app[api.JOBS].stop()


def create_app(
    config_path: Path | None = None,
    settings: Settings | None = None,
    history_path: Path | None = None,
) -> web.Application:
    """Build the aiohttp application.

    Args:
        config_path: Path to a ``bridge_tool`` ``config.toml``. May be ``None``,
            in which case the endpoints and keys must come from the UI.
        settings: Pre-built :class:`Settings` to use instead of loading
            ``config_path``. Intended for tests.
        history_path: Where to keep the record of what was sent. Without one it
            is lost on exit, and with it the list of unfinished transfers.

    Returns:
        A configured, not-yet-running :class:`aiohttp.web.Application`.

    Raises:
        ConfigurationError: If ``config_path`` names a file that is unparseable
            or fails validation.
    """
    app = web.Application(middlewares=[guard_mutating_requests])
    app[CONFIG_PATH] = config_path
    resolved = settings if settings is not None else Settings(config_path)
    app[api.SETTINGS] = resolved
    app[api.JOBS] = JobRunner(History(history_path))
    app[api.STATUS] = StatusProbe(resolved)

    app.on_startup.append(_start_jobs)
    app.on_cleanup.append(_stop_jobs)

    app.add_routes(
        [
            web.get("/", handle_index),
            web.get("/api/health", handle_health),
        ]
    )
    api.add_routes(app)
    app.add_routes([web.static("/static", STATIC_DIR, name="static")])

    logger.info("Application created (config_path=%s)", config_path)
    return app
