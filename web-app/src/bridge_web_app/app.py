"""aiohttp application factory: static files, security headers, and the API's shared state."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator
from pathlib import Path

from aiohttp import web

from bridge_web_app import api
from bridge_web_app.config import WebConfig, bridge_scope, nimiq_info
from bridge_web_app.index import TransferIndex
from bridge_web_app.service import BridgeService

logger = logging.getLogger(__name__)

#: Where the application keeps the directory its page is served from.
STATIC = web.AppKey("static", Path)

#: The page, made by ``pnpm build``. It ships inside the package so that it resolves from a built
#: wheel too, not only from an editable install.
STATIC_DIR = Path(__file__).parent / "static"

#: The largest body is a signed release in hex.
MAX_BODY_BYTES = 64 * 1024

#: The headers of every answer, as `security_headers` makes them.
HEADERS = web.AppKey("headers", dict)


def security_headers(config: WebConfig) -> dict[str, str]:
    """The page signs transactions, so it runs only its own code and nobody may frame it. It talks
    to its server, and on a test network to the faucet: that one counts its taps by the user's
    address, so the server cannot ask in the user's place."""
    faucet = nimiq_info(config.bridge)["faucet_url"]
    connect = " ".join(["'self'", *([faucet] if faucet else [])])
    return {
        "Content-Security-Policy": "; ".join(
            [
                "default-src 'none'",
                "script-src 'self'",
                "style-src 'self'",
                "font-src 'self'",
                f"connect-src {connect}",
                # Wallets hand out their icons as data URLs, as does the Hub client its logo.
                "img-src 'self' data:",
                "base-uri 'none'",
                "form-action 'none'",
                "frame-ancestors 'none'",
            ]
        ),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        # Stricter would cut the page off from the Hub's popup.
        "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    }


async def _add_headers(request: web.Request, response: web.StreamResponse) -> None:
    response.headers.update(request.app[HEADERS])
    # Files are checked for a new version each time: an old page must not prepare transactions.
    caching = "no-store" if request.path.startswith("/api/") else "no-cache"
    response.headers.setdefault("Cache-Control", caching)


async def handle_health(request: web.Request) -> web.Response:
    """Liveness probe. Deliberately does no network I/O."""
    from bridge_web_app import __version__

    return web.json_response({"status": "ok", "version": __version__})


async def handle_index(request: web.Request) -> web.StreamResponse:
    """Serve the single-page shell."""
    return web.FileResponse(request.app[STATIC] / "index.html")


async def _run_service(app: web.Application) -> AsyncIterator[None]:
    service = app[api.SERVICE]
    indexing = asyncio.create_task(service.keep_index())
    yield
    indexing.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await indexing
    service.close()


def create_app(
    config: WebConfig,
    index_path: Path | None = None,
    service: BridgeService | None = None,
    static_dir: Path = STATIC_DIR,
) -> web.Application:
    """Build the aiohttp application.

    Args:
        config: What to serve.
        index_path: Where to keep the burns read from the EVM chain, so that a restart does not
            read them all again.
        service: A pre-built service, for tests.
        static_dir: The built page, with its ``index.html``.
    """
    app = web.Application(middlewares=[api.json_errors], client_max_size=MAX_BODY_BYTES)
    if service is None:
        service = BridgeService(config, TransferIndex(bridge_scope(config.bridge), index_path))
    app[api.SERVICE] = service
    app[STATIC] = static_dir
    app[HEADERS] = security_headers(config)
    app.cleanup_ctx.append(_run_service)
    app.on_response_prepare.append(_add_headers)

    app.add_routes([web.get("/", handle_index), web.get("/api/health", handle_health)])
    api.add_routes(app)
    app.add_routes([web.static("/static", static_dir, name="static")])
    return app
