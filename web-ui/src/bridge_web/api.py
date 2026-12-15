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
from collections.abc import Callable
from typing import Any

from aiohttp import web
from bridge_tool.config import BridgeConfig, ConfigurationError

from bridge_web.chains import UNKNOWN_CHAIN_LABEL, bridge_scope, own_accounts
from bridge_web.events import Event
from bridge_web.jobs import (
    JobBusyError,
    JobRunner,
    UnfinishedTransferError,
    UnknownJobError,
    steps_json,
)
from bridge_web.progress import BURN, LOCK, MINT, PLANS, RELEASE
from bridge_web.settings import Settings
from bridge_web.status import StatusProbe
from bridge_web.validation import (
    MAX_LUNA,
    RequestValidationError,
    validate_burn_request,
    validate_lock_request,
    validate_mint_request,
    validate_release_request,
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
    evm = request.app[SETTINGS].snapshot()["evm"] or {"label": UNKNOWN_CHAIN_LABEL}
    return web.json_response(
        {
            "min_amount_luna": 1,
            # A whole Nimiq transaction: 2^53 - 1, so JavaScript holds it exactly.
            "max_amount_luna": MAX_LUNA,
            # Each half on its own; the UI appends the second to the first.
            "plans": {kind: steps_json(kind, {"redeem": False}, evm) for kind in PLANS},
        }
    )


# -- transfers ------------------------------------------------------------


def _current_config(request: web.Request) -> BridgeConfig:
    try:
        return request.app[SETTINGS].current()
    except ConfigurationError as exc:
        raise web.HTTPBadRequest(text=f"Configuration is incomplete: {exc}") from exc


def _submit(
    request: web.Request, kind: str, params: dict[str, Any], config: BridgeConfig
) -> web.Response:
    """Start the flow and return the job."""
    try:
        job = request.app[JOBS].submit(kind, params, config)
    except (JobBusyError, UnfinishedTransferError) as exc:
        # 409: the bridge is busy, or the transfer would reuse the nonce of one
        # that is not redeemed yet.
        raise web.HTTPConflict(text=str(exc)) from exc
    return web.json_response(job.to_json(), status=202)


async def _validated(
    request: web.Request, validate: Callable[[dict[str, Any]], dict[str, Any]]
) -> dict[str, Any]:
    payload = await _read_json_object(request)
    try:
        return validate(payload)
    except RequestValidationError as exc:
        raise web.HTTPBadRequest(text=str(exc)) from exc


def _require_oracle_start_block(config: BridgeConfig) -> None:
    """The mint scans the oracle's events and refuses without a start block. Said before the lock
    goes out, not after."""
    if config.evm_oracle_start_block is None:
        raise web.HTTPBadRequest(
            text="Set evm_oracle_start_block, the EVM oracle's deployment block: minting needs it"
        )


async def handle_lock(request: web.Request) -> web.Response:
    """Start a Nimiq → EVM transfer: lock, and then mint unless told not to."""
    params = await _validated(request, validate_lock_request)
    config = _current_config(request)
    if params["redeem"]:
        own = own_accounts(config)["evm"]
        if params["evm_address"] != own:
            raise web.HTTPBadRequest(
                text=f"Only the destination's own key can mint, and this server holds {own}'s. "
                "Lock without minting to send to another address."
            )
        _require_oracle_start_block(config)
    return _submit(request, LOCK, params, config)


async def handle_mint(request: web.Request) -> web.Response:
    """Finish a Nimiq → EVM transfer: mint an earlier lock."""
    params = await _validated(request, validate_mint_request)
    config = _current_config(request)
    _require_oracle_start_block(config)
    return _submit(request, MINT, params, config)


async def handle_burn(request: web.Request) -> web.Response:
    """Start an EVM → Nimiq transfer: burn, and then release unless told not to."""
    params = await _validated(request, validate_burn_request)
    config = _current_config(request)
    if params["redeem"]:
        own = own_accounts(config)["nimiq"]
        if params["nimiq_address"] != own:
            raise web.HTTPBadRequest(
                text=f"Only the target's own key can release, and this server holds {own}'s. "
                "Burn without releasing to send to another address."
            )
    return _submit(request, BURN, params, config)


async def handle_release(request: web.Request) -> web.Response:
    """Finish an EVM → Nimiq transfer: release an earlier burn."""
    params = await _validated(request, validate_release_request)
    return _submit(request, RELEASE, params, _current_config(request))


# -- unfinished transfers -------------------------------------------------


def _pending_json(record: dict[str, Any], accounts: dict[str, str]) -> dict[str, Any]:
    params = record["params"]
    own = (
        params["evm_address"] == accounts["evm"]
        if record["kind"] == LOCK
        else params["nimiq_address"] == accounts["nimiq"]
    )
    # Anyone else's is theirs to redeem, with their own key.
    return {**record, "redeemable": own}


async def handle_pending(request: web.Request) -> web.Response:
    """Locks and burns over the configured bridge that are not redeemed yet."""
    try:
        config = request.app[SETTINGS].current()
    except ConfigurationError:
        return web.json_response({"transfers": []})
    accounts = own_accounts(config)
    pending = request.app[JOBS].history.pending(bridge_scope(config))
    return web.json_response({"transfers": [_pending_json(r, accounts) for r in pending]})


async def handle_dismiss_pending(request: web.Request) -> web.Response:
    """Forget an unfinished transfer, because it was redeemed or given up elsewhere."""
    scope = bridge_scope(_current_config(request))
    tx_hash = request.match_info["tx_hash"]
    if not request.app[JOBS].history.dismiss(tx_hash, scope):
        raise web.HTTPNotFound(text=f"No unfinished transfer {tx_hash}")
    return await handle_pending(request)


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
    return web.json_response({"operations": request.app[JOBS].history.recent(limit)})


def add_routes(app: web.Application) -> None:
    """Register the API routes on ``app``."""
    app.add_routes(
        [
            web.get("/api/config", handle_get_config),
            web.post("/api/config", handle_update_config),
            web.post("/api/config/reset", handle_reset_config),
            web.get("/api/status", handle_status),
            web.get("/api/limits", handle_limits),
            web.post("/api/lock", handle_lock),
            web.post("/api/mint", handle_mint),
            web.post("/api/burn", handle_burn),
            web.post("/api/release", handle_release),
            web.get("/api/pending", handle_pending),
            web.post("/api/pending/{tx_hash}/dismiss", handle_dismiss_pending),
            web.get("/api/jobs/current", handle_current_job),
            web.get("/api/jobs/{job_id}", handle_get_job),
            web.post("/api/jobs/{job_id}/cancel", handle_cancel_job),
            web.get("/api/jobs/{job_id}/events", handle_job_events),
            web.get("/api/history", handle_history),
        ]
    )
