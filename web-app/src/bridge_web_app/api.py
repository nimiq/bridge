"""JSON API handlers.

Nothing here is secret or tied to a user: every answer is public chain data, and the only thing a
request can do is push a transaction that somebody signed. So there are no sessions, and no request
changes the server.

Errors are ``{"error": message, "code": code}``. The status says whether a ``/api/send`` may have
gone out: not after a 4xx, perhaps after a 5xx.
"""

from __future__ import annotations

import json
import logging
from typing import Any

from aiohttp import web
from aiohttp.typedefs import Handler
from bridge_tool.conversion import MAX_LUNA
from bridge_tool.errors import BridgeOrchestratorError, TransactionRefusedError
from bridge_tool.wallet_flow import NonceError, NotReadyError

from bridge_web_app import validation
from bridge_web_app.config import bridge_entry, public_config, scrub
from bridge_web_app.index import IndexNotReadyError
from bridge_web_app.service import (
    BridgeService,
    BusyError,
    ForeignTransferError,
    UnfinishedTransferError,
)
from bridge_web_app.validation import RequestValidationError

logger = logging.getLogger(__name__)

#: The service of each bridge, by the bridge's name, the first one first.
SERVICES: web.AppKey[dict[str, BridgeService]] = web.AppKey("services")


class NoBridgeError(LookupError):
    """The address names a bridge that this server does not serve."""

    def __init__(self, name: str) -> None:
        super().__init__(f"This server has no bridge named {name}.")


def _service(request: web.Request) -> BridgeService:
    """The service of the bridge that the request's address names."""
    name = request.match_info["bridge"]
    try:
        return request.app[SERVICES][name]
    except KeyError:
        raise NoBridgeError(name) from None


# -- errors -----------------------------------------------------------------


def _describe(exc: Exception) -> tuple[int, str]:
    """The HTTP status and code for an exception."""
    if isinstance(exc, RequestValidationError):
        return 400, "invalid"
    if isinstance(exc, NoBridgeError):
        return 404, "no-bridge"
    if isinstance(exc, UnfinishedTransferError):
        return 409, "unfinished"
    if isinstance(exc, ForeignTransferError):
        return 409, "foreign"
    if isinstance(exc, NonceError):
        return 409, "spent"
    if isinstance(exc, NotReadyError):
        return 409, "not_ready"
    if isinstance(exc, TransactionRefusedError):
        return 422, "refused"
    if isinstance(exc, BridgeOrchestratorError):
        return 422, "impossible"
    if isinstance(exc, BusyError | IndexNotReadyError):
        return 503, "busy"
    return 502, "unreachable"


@web.middleware
async def json_errors(request: web.Request, handler: Handler) -> web.StreamResponse:
    """Turn every failure of an API route into JSON, free of the configured endpoints."""
    if not request.path.startswith("/api/"):
        return await handler(request)
    try:
        return await handler(request)
    except web.HTTPException as exc:
        return web.json_response({"error": exc.text, "code": "http"}, status=exc.status)
    except Exception as exc:
        status, code = _describe(exc)
        if status == 502:
            logger.warning("%s %s failed", request.method, request.path, exc_info=True)
        message = str(exc) or type(exc).__name__
        # An error of a bridge's work may quote that bridge's endpoints.
        served = request.app[SERVICES].get(request.match_info.get("bridge", ""))
        body: dict[str, Any] = {
            "error": scrub(message, served.config.bridge) if served else message,
            "code": code,
        }
        if isinstance(exc, UnfinishedTransferError):
            body["transfers"] = [exc.transfer]
        if isinstance(exc, ForeignTransferError):
            body["transfers"] = exc.transfers
        return web.json_response(body, status=status)


async def _body(request: web.Request) -> dict[str, Any]:
    try:
        payload = await request.json()
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise RequestValidationError("The request body must be JSON") from exc
    if not isinstance(payload, dict):
        raise RequestValidationError("The request body must be a JSON object")
    return payload


# -- reads --------------------------------------------------------------------


async def handle_bridges(request: web.Request) -> web.Response:
    """The bridges of this server. The first one is where a first visit leads."""
    served = request.app[SERVICES].values()
    return web.json_response({"bridges": [bridge_entry(service.config) for service in served]})


async def handle_config(request: web.Request) -> web.Response:
    served = [service.config for service in request.app[SERVICES].values()]
    return web.json_response(
        {
            **public_config(_service(request).config, served),
            "min_amount_luna": 1,
            # A whole Nimiq transaction: 2^53 - 1, so JavaScript holds it exactly.
            "max_amount_luna": MAX_LUNA,
        }
    )


async def handle_status(request: web.Request) -> web.Response:
    return web.json_response(await _service(request).status())


async def handle_accounts(request: web.Request) -> web.Response:
    """The balances of the accounts asked for: ``nimiq``, ``evm`` or both."""
    if "nimiq" not in request.query and "evm" not in request.query:
        raise RequestValidationError("Ask for 'nimiq', 'evm' or both")
    nimiq = validation.nimiq_address(request.query) if "nimiq" in request.query else None
    evm = validation.evm_address(request.query) if "evm" in request.query else None
    return web.json_response(await _service(request).accounts(nimiq, evm))


async def handle_transfers(request: web.Request) -> web.Response:
    """The transfers to a user's two accounts that are not redeemed yet."""
    nimiq, evm = validation.nimiq_address(request.query), validation.evm_address(request.query)
    transfers = await _service(request).open_transfers(nimiq, evm)
    return web.json_response({"transfers": transfers})


async def handle_lock(request: web.Request) -> web.Response:
    """How far a lock is."""
    tx_hash = validation.canonical_hash(request.match_info["tx_hash"])
    return web.json_response(await _service(request).lock(tx_hash))


async def handle_burn(request: web.Request) -> web.Response:
    """How far a burn is. ``target`` picks one, if the transaction burned for several."""
    tx_hash = validation.canonical_hash(request.match_info["tx_hash"])
    target = (
        validation.nimiq_address(request.query, "target") if "target" in request.query else None
    )
    return web.json_response(await _service(request).burn(tx_hash, target))


async def handle_transaction(request: web.Request) -> web.Response:
    """Whether a transaction on either chain was included."""
    tx_hash = validation.canonical_hash(request.match_info["tx_hash"])
    chain = request.match_info["chain"]
    return web.json_response(await _service(request).transaction(chain, tx_hash))


# -- what the wallets sign ------------------------------------------------------


async def handle_prepare_lock(request: web.Request) -> web.Response:
    body = await _body(request)
    nimiq, evm = validation.nimiq_address(body), validation.evm_address(body)
    amount, ignore = validation.amount_luna(body), validation.tx_hashes(body, "ignore")
    return web.json_response(await _service(request).prepare_lock(nimiq, evm, amount, ignore))


async def handle_prepare_mint(request: web.Request) -> web.Response:
    body = await _body(request)
    tx_hash, evm = validation.tx_hash(body), validation.evm_address(body)
    return web.json_response(await _service(request).prepare_mint(tx_hash, evm))


async def handle_prepare_burn(request: web.Request) -> web.Response:
    body = await _body(request)
    nimiq, evm = validation.nimiq_address(body), validation.evm_address(body)
    amount, ignore = validation.amount_luna(body), validation.tx_hashes(body, "ignore")
    return web.json_response(await _service(request).prepare_burn(nimiq, evm, amount, ignore))


async def handle_prepare_release(request: web.Request) -> web.Response:
    body = await _body(request)
    tx_hash, nimiq = validation.tx_hash(body), validation.nimiq_address(body)
    return web.json_response(await _service(request).prepare_release(tx_hash, nimiq))


async def handle_send(request: web.Request) -> web.Response:
    """Push a signed lock or release. Sending the same one again is harmless."""
    raw_tx = validation.transaction(await _body(request))
    service = _service(request)
    send = service.send_lock if request.match_info["kind"] == "lock" else service.send_release
    return web.json_response(await send(raw_tx))


def add_routes(app: web.Application) -> None:
    """Register the API routes on ``app``: the list of bridges, and each bridge's own below its
    name."""
    app.add_routes(
        [
            web.get("/api/bridges", handle_bridges),
            web.get("/api/{bridge}/config", handle_config),
            web.get("/api/{bridge}/status", handle_status),
            web.get("/api/{bridge}/accounts", handle_accounts),
            web.get("/api/{bridge}/transfers", handle_transfers),
            web.get("/api/{bridge}/locks/{tx_hash}", handle_lock),
            web.get("/api/{bridge}/burns/{tx_hash}", handle_burn),
            web.get("/api/{bridge}/transactions/{chain:nimiq|evm}/{tx_hash}", handle_transaction),
            web.post("/api/{bridge}/prepare/lock", handle_prepare_lock),
            web.post("/api/{bridge}/prepare/mint", handle_prepare_mint),
            web.post("/api/{bridge}/prepare/burn", handle_prepare_burn),
            web.post("/api/{bridge}/prepare/release", handle_prepare_release),
            web.post("/api/{bridge}/send/{kind:lock|release}", handle_send),
        ]
    )
