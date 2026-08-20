"""Bridge status: what the CLI's ``status`` command should have shown.

Deliberately does **not** call ``BridgeOrchestrator.get_status()``. That method
needs ``initialize()`` to have succeeded, which raises if either chain is
unreachable — so it goes blind exactly when you most want a status page. It also
reports the monitor as connected merely because an aiohttp session object exists,
and it throws away the block heights it fetches.

Instead each fact is probed independently through the same ``bridge_tool``
clients, and a failure is recorded against that probe alone.

Several of these calls are **synchronous web3** underneath, so this module must
be run off the server's event loop — see :class:`StatusProbe`.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import aiohttp
from bridge_tool.config import BridgeConfig, ConfigurationError
from bridge_tool.orchestrator import BridgeOrchestrator

from bridge_web.settings import Settings

logger = logging.getLogger(__name__)

#: How long a gathered status stays fresh. Collapses rapid polls from the UI.
DEFAULT_TTL_SECONDS = 5.0

#: Per-probe network timeout for the relayer's HTTP API.
RELAYER_TIMEOUT_SECONDS = 5.0


async def _probe_nimiq(orchestrator: BridgeOrchestrator, out: dict[str, Any]) -> None:
    """Head block height. ``rpc_wallet`` opens its own socket per call, so this
    needs no persistent connection."""
    height = await orchestrator.nimiq_client.rpc_wallet.get_block_number()
    out["nimiq"]["block_height"] = int(height)
    out["connections"]["nimiq"] = True


def _probe_polygon(orchestrator: BridgeOrchestrator, out: dict[str, Any]) -> None:
    """Chain head, account, and native balance. Blocking web3 calls."""
    client = orchestrator.polygon_client
    if client.web3 is None:
        raise RuntimeError("Web3 instance is not initialized")
    out["polygon"]["block_height"] = int(client.web3.eth.block_number)
    out["polygon"]["account"] = client.address
    out["polygon"]["native_balance_wei"] = client.get_balance()
    out["connections"]["polygon"] = True


async def _probe_wnim_balance(
    orchestrator: BridgeOrchestrator, config: BridgeConfig, out: dict[str, Any]
) -> None:
    if not config.polygon_bridge_address:
        return
    abi = orchestrator._load_abi("PolygonBridge.json")
    out["polygon"]["wnim_balance"] = await orchestrator.polygon_client.get_token_balance(
        bridge_contract_address=config.polygon_bridge_address,
        bridge_contract_abi=abi,
    )


def _probe_evm_oracle(
    orchestrator: BridgeOrchestrator, config: BridgeConfig, out: dict[str, Any]
) -> None:
    """Latest Nimiq macro height the EVM oracle has ingested. Blocking."""
    if not config.polygon_oracle_address:
        return
    web3 = orchestrator.polygon_client.web3
    if web3 is None:
        raise RuntimeError("Web3 instance is not initialized")
    contract = web3.eth.contract(
        address=web3.to_checksum_address(config.polygon_oracle_address),
        abi=orchestrator._load_abi("EvmOracle.json"),
    )
    out["polygon"]["oracle_latest_height"] = int(contract.functions.latestHeight().call())


async def _probe_relayer(config: BridgeConfig, out: dict[str, Any]) -> None:
    """Real relayer health, from the two endpoints nothing else uses.

    ``/relay-status`` and ``/root`` are exposed by ``polygon-bridge-monitor`` but
    never consumed by the CLI, which is why its monitor indicator is meaningless.
    """
    base = config.bridge_monitor_url.rstrip("/")
    timeout = aiohttp.ClientTimeout(total=RELAYER_TIMEOUT_SECONDS)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        async with session.get(f"{base}/relay-status") as response:
            response.raise_for_status()
            out["relayer"].update(await response.json())
        out["connections"]["monitor"] = True

        # A missing /root is not fatal — the relayer is already known reachable.
        try:
            async with session.get(f"{base}/root") as response:
                response.raise_for_status()
                out["relayer"].update(await response.json())
        except Exception as exc:
            logger.debug("Relayer /root probe failed: %s", exc)


async def gather_status(config: BridgeConfig) -> dict[str, Any]:
    """Collect everything the status view shows.

    Every probe is isolated: a failure is recorded in ``errors`` and the rest
    still runs. Contains blocking web3 calls — do not await this on the server
    loop.
    """
    out: dict[str, Any] = {
        "configured": True,
        "network_id": config.network_id,
        "endpoints": {
            "nimiq_rpc_url": config.nimiq_rpc_url,
            "polygon_rpc_url": config.polygon_rpc_url,
            "bridge_monitor_url": config.bridge_monitor_url,
        },
        "contracts": {
            "nimiq_oracle_address": config.nimiq_oracle_address,
            "nimiq_bridge_address": config.nimiq_bridge_address,
            "polygon_oracle_address": config.polygon_oracle_address,
            "polygon_bridge_address": config.polygon_bridge_address,
        },
        "connections": {"nimiq": False, "polygon": False, "monitor": False},
        "nimiq": {"block_height": None},
        "polygon": {
            "block_height": None,
            "account": None,
            "native_balance_wei": None,
            "wnim_balance": None,
            "oracle_latest_height": None,
        },
        "relayer": {},
        "errors": {},
    }

    orchestrator = BridgeOrchestrator(config)

    async def run(name: str, probe: Any) -> None:
        try:
            result = probe()
            if asyncio.iscoroutine(result):
                await result
        except Exception as exc:
            logger.debug("Status probe %s failed: %s", name, exc)
            out["errors"][name] = str(exc)

    await run("nimiq", lambda: _probe_nimiq(orchestrator, out))
    await run("polygon", lambda: _probe_polygon(orchestrator, out))
    # Contract reads only make sense once the RPC itself answered.
    if out["connections"]["polygon"]:
        await run("wnim_balance", lambda: _probe_wnim_balance(orchestrator, config, out))
        await run("evm_oracle", lambda: _probe_evm_oracle(orchestrator, config, out))
    await run("relayer", lambda: _probe_relayer(config, out))

    return out


def _gather_in_new_loop(config: BridgeConfig) -> dict[str, Any]:
    """Entry point for the worker thread: own loop, own lifetime."""
    return asyncio.run(gather_status(config))


class StatusProbe:
    """Gathers status off the server loop, with a short TTL cache.

    Runs on a plain worker thread rather than the job runner's thread, so a
    status poll is never stuck behind a 25-minute burn.
    """

    def __init__(self, settings: Settings, ttl: float = DEFAULT_TTL_SECONDS) -> None:
        self._settings = settings
        self._ttl = ttl
        self._lock = asyncio.Lock()
        self._cached: dict[str, Any] | None = None
        self._cached_at = 0.0

    async def get(self, force: bool = False) -> dict[str, Any]:
        """Return the current status, possibly from cache.

        Never raises for a configuration problem — an unconfigured server still
        has a status, it is just ``{"configured": false}``.
        """
        loop = asyncio.get_running_loop()
        async with self._lock:
            now = loop.time()
            if not force and self._cached is not None and now - self._cached_at < self._ttl:
                return self._cached

            try:
                config = self._settings.current()
            except ConfigurationError as exc:
                return {"configured": False, "error": str(exc)}

            status = await asyncio.to_thread(_gather_in_new_loop, config)
            self._cached = status
            self._cached_at = loop.time()
            return status

    def invalidate(self) -> None:
        """Drop the cache, e.g. after the configuration changed."""
        self._cached = None
        self._cached_at = 0.0
