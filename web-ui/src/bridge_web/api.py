"""JSON API handlers.

Handlers translate ``bridge_tool`` exceptions into HTTP status codes and
must never put a private key in a response — read config through
:meth:`Settings.snapshot`, not :meth:`Settings.current`.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from typing import Any

from aiohttp import web
from bridge_tool.config import ConfigurationError

from bridge_web.events import Event
from bridge_web.jobs import BURN, MINT, JobBusyError, JobRunner, UnknownJobError
from bridge_web.progress import PLANS
from bridge_web.settings import Settings
from bridge_web.status import StatusProbe
from bridge_web.validation import (
    MAX_BURN_NIM,
    MIN_AMOUNT_NIM,
    RequestValidationError,
    validate_burn_request,
    validate_mint_request,
)

logger = logging.getLogger(__name__)

#: Typed app key for the shared :class:`Settings` instance.
SETTINGS: web.AppKey[Settings] = web.AppKey("settings")

#: Typed app key for the shared :class:`JobRunner`.
JOBS: web.AppKey[JobRunner] = web.AppKey("jobs")

#: Typed app key for the shared :class:`StatusProbe`.
STATUS: web.AppKey[StatusProbe] = web.AppKey("status")

#: Gap after which an idle SSE stream emits a comment, so proxies and browsers
#: keep the connection open through a step that can idle for ~25 minutes.
SSE_KEEPALIVE_SECONDS = 15.0


async def _read_json_object(request: web.Request) -> dict[str, Any]:
    """Parse a JSON object body, or raise 400."""
    try:
        payload = await request.json()
    except json.JSONDecodeError as exc:
        raise web.HTTPBadRequest(text=f"Invalid JSON: {exc}") from exc
    if not isinstance(payload, dict):
        raise web.HTTPBadRequest(text="Request body must be a JSON object")
    return payload


# -- configuration --------------------------------------------------------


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

    request.app[STATUS].invalidate()
    return web.json_response(settings.snapshot())


async def handle_reset_config(request: web.Request) -> web.Response:
    """Drop all overrides and fall back to the loaded ``config.toml``."""
    settings = request.app[SETTINGS]
    settings.reset()
    request.app[STATUS].invalidate()
    return web.json_response(settings.snapshot())


# -- status ---------------------------------------------------------------


async def handle_status(request: web.Request) -> web.Response:
    """Bridge health across both chains and the relayer."""
    force = request.query.get("refresh") == "1"
    return web.json_response(await request.app[STATUS].get(force=force))


async def handle_limits(request: web.Request) -> web.Response:
    """Amount bounds and step plans, so the UI does not hard-code them."""
    return web.json_response(
        {
            "min_amount_nim": MIN_AMOUNT_NIM,
            "max_burn_nim": MAX_BURN_NIM,
            "plans": {kind: [s.to_json() for s in plan] for kind, plan in PLANS.items()},
        }
    )


# -- operations -----------------------------------------------------------


async def _submit(request: web.Request, kind: str, params: dict[str, Any]) -> web.Response:
    """Resolve config, start the flow, and return the job."""
    try:
        config = request.app[SETTINGS].current()
    except ConfigurationError as exc:
        raise web.HTTPBadRequest(text=f"Configuration is incomplete: {exc}") from exc

    try:
        job = request.app[JOBS].submit(kind, params, config)
    except JobBusyError as exc:
        # 409: the bridge is busy. Serializing is required — the burn nonce is
        # sequential per target address.
        raise web.HTTPConflict(text=str(exc)) from exc

    return web.json_response(job.to_json(), status=202)


async def handle_mint(request: web.Request) -> web.Response:
    """Start a Nimiq → Polygon transfer."""
    payload = await _read_json_object(request)
    try:
        params = validate_mint_request(payload)
    except RequestValidationError as exc:
        raise web.HTTPBadRequest(text=str(exc)) from exc
    return await _submit(request, MINT, params)


async def handle_burn(request: web.Request) -> web.Response:
    """Start a Polygon → Nimiq transfer."""
    payload = await _read_json_object(request)
    try:
        params = validate_burn_request(payload)
    except RequestValidationError as exc:
        raise web.HTTPBadRequest(text=str(exc)) from exc
    return await _submit(request, BURN, params)


# -- jobs -----------------------------------------------------------------


def _get_job(request: web.Request) -> Any:
    try:
        return request.app[JOBS].get(request.match_info["job_id"])
    except UnknownJobError as exc:
        raise web.HTTPNotFound(text=f"No such job: {request.match_info['job_id']}") from exc


async def handle_current_job(request: web.Request) -> web.Response:
    """The running job, if any — how a reloaded page finds its way back."""
    job = request.app[JOBS].current
    return web.json_response({"job": job.to_json() if job else None})


async def handle_get_job(request: web.Request) -> web.Response:
    """A job's current state, including its result or error."""
    return web.json_response(_get_job(request).to_json())


async def handle_cancel_job(request: web.Request) -> web.Response:
    """Request cancellation of the running job.

    Best-effort: it lands at the next ``await``, and cannot recall a transaction
    that is already on-chain.
    """
    job = _get_job(request)
    current = request.app[JOBS].current
    if current is None or current.id != job.id:
        raise web.HTTPConflict(text="That job is not running")
    request.app[JOBS].cancel_current()
    return web.json_response(job.to_json(), status=202)


def _format_sse(event: Event) -> bytes:
    """One server-sent event. ``id:`` lets a reconnect resume precisely.

    Payloads are already coerced by :func:`bridge_web.events.jsonable`; the
    ``default`` here is a backstop, because raising mid-stream would kill the
    connection and leave the transfer unwatchable for the rest of its run.
    """
    payload = json.dumps(event.to_json(), default=str)
    return f"id: {event.seq}\nevent: {event.type}\ndata: {payload}\n\n".encode()


async def handle_job_events(request: web.Request) -> web.StreamResponse:
    """Stream a job's events, replaying everything that already happened.

    Replay is what makes a mid-burn browser reload harmless. A reconnecting
    ``EventSource`` sends ``Last-Event-ID`` automatically and resumes from there;
    ``?since=`` does the same thing explicitly.
    """
    job = _get_job(request)

    position = 0
    last_event_id = request.headers.get("Last-Event-ID") or request.query.get("since")
    if last_event_id:
        try:
            # Last-Event-ID is the last seq *seen*, so resume after it.
            position = int(last_event_id) + (0 if "since" in request.query else 1)
        except ValueError:
            position = 0

    response = web.StreamResponse(
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            # Defeats proxy buffering, which would otherwise hold events back.
            "X-Accel-Buffering": "no",
        }
    )
    await response.prepare(request)

    try:
        while True:
            events = await job.bus.wait_for_events(since=position, timeout=SSE_KEEPALIVE_SECONDS)
            if events:
                for event in events:
                    await response.write(_format_sse(event))
                position += len(events)
                continue

            if job.bus.closed:
                break
            await response.write(b": keepalive\n\n")

    except (ConnectionResetError, asyncio.CancelledError):
        logger.debug("SSE client disconnected from job %s", job.id)
        raise
    finally:
        with contextlib.suppress(Exception):
            await response.write_eof()

    return response


async def handle_history(request: web.Request) -> web.Response:
    """Recent operations, newest first."""
    try:
        limit = int(request.query.get("limit", 50))
    except ValueError:
        raise web.HTTPBadRequest(text="'limit' must be an integer") from None
    limit = max(1, min(limit, 200))
    return web.json_response(
        {"operations": [job.to_json() for job in request.app[JOBS].recent(limit)]}
    )


def add_routes(app: web.Application) -> None:
    """Register the API routes on ``app``."""
    app.add_routes(
        [
            web.get("/api/config", handle_get_config),
            web.post("/api/config", handle_update_config),
            web.post("/api/config/reset", handle_reset_config),
            web.get("/api/status", handle_status),
            web.get("/api/limits", handle_limits),
            web.post("/api/mint", handle_mint),
            web.post("/api/burn", handle_burn),
            web.get("/api/jobs/current", handle_current_job),
            web.get("/api/jobs/{job_id}", handle_get_job),
            web.post("/api/jobs/{job_id}/cancel", handle_cancel_job),
            web.get("/api/jobs/{job_id}/events", handle_job_events),
            web.get("/api/history", handle_history),
        ]
    )
