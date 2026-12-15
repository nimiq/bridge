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
from bridge_tool.network import get_evm_chain_id, get_nimiq_network_id
from bridge_tool.orchestrator import BridgeOrchestrator

from bridge_web.chains import chain_info, own_accounts
from bridge_web.settings import Settings

logger = logging.getLogger(__name__)

#: How long a gathered status stays fresh. Collapses rapid polls from the UI.
DEFAULT_TTL_SECONDS = 5.0

#: Per-probe network timeout for the relayer's HTTP API.
RELAYER_TIMEOUT_SECONDS = 5.0

#: How the relayer, like the Nimiq node, spells the networks.
_NETWORK_NAMES: dict[int, str] = {7: "UnitAlbatross", 5: "TestAlbatross", 24: "MainAlbatross"}


async def _probe_nimiq(orchestrator: BridgeOrchestrator, out: dict[str, Any]) -> None:
    """Head block height. ``rpc_wallet`` opens its own socket per call, so this
    needs no persistent connection."""
    height = await orchestrator.nimiq_client.rpc_wallet.get_block_number()
    out["nimiq"]["block_height"] = int(height)
    out["connections"]["nimiq"] = True


async def _probe_nimiq_balance(orchestrator: BridgeOrchestrator, out: dict[str, Any]) -> None:
    account = await orchestrator.nimiq_client.rpc_wallet.get_account(out["nimiq"]["account"])
    out["nimiq"]["balance_luna"] = int(account["balance"])


def _probe_evm(orchestrator: BridgeOrchestrator, out: dict[str, Any]) -> None:
    """Chain head, the chain the endpoint serves, and native balance. Blocking web3 calls."""
    client = orchestrator.evm_client
    if client.web3 is None:
        raise RuntimeError("Web3 instance is not initialized")
    out["evm"]["block_height"] = int(client.web3.eth.block_number)
    out["connections"]["evm"] = True
    out["evm"]["served_chain_id"] = int(client.web3.eth.chain_id)
    # A string: a balance in wei is past what JavaScript's numbers hold exactly.
    out["evm"]["native_balance_wei"] = str(client.get_balance())


async def _probe_wnim_balance(
    orchestrator: BridgeOrchestrator, config: BridgeConfig, out: dict[str, Any]
) -> None:
    if not config.evm_bridge_address:
        return
    out["evm"]["wnim_balance_luna"] = await orchestrator.evm_client.get_token_balance(
        bridge_contract_address=config.evm_bridge_address,
        bridge_contract_abi=orchestrator._load_abi("EvmBridge.json"),
    )


async def _probe_evm_oracle(
    orchestrator: BridgeOrchestrator, config: BridgeConfig, out: dict[str, Any]
) -> None:
    """The newest Nimiq header the EVM oracle stores, and how far apart it stores them."""
    if not config.evm_oracle_address:
        return
    state = await orchestrator.evm_client.get_oracle_state(config.evm_oracle_address)
    out["evm"]["oracle_latest_height"] = state.latest_height
    out["evm"]["oracle_header_interval"] = state.header_interval


def relayer_mismatches(config: BridgeConfig, info: dict[str, Any]) -> list[str]:
    """Where the relayer's bridge is not the configured one.

    A relayer for another bridge is reachable and healthy, and never relays this one's transfers.
    """

    def same(a: Any, b: Any) -> bool:
        return str(a).replace(" ", "").lower() == str(b).replace(" ", "").lower()

    evm, nimiq = info["evm"], info["nimiq"]
    network = get_nimiq_network_id(config.network_id)
    compared = [
        ("EVM chain", evm["chain_id"], get_evm_chain_id(config.network_id, config.evm_chain)),
        ("EVM bridge", evm["bridge"], config.evm_bridge_address),
        ("EVM oracle", evm["oracle"], config.evm_oracle_address),
        ("Nimiq network", nimiq["network"], _NETWORK_NAMES[network]),
        ("Nimiq bridge", nimiq["bridge"], config.nimiq_bridge_address),
        ("Nimiq oracle", nimiq["oracle"], config.nimiq_oracle_address),
    ]
    return [
        f"{what}: the relayer serves {theirs}, this server is configured for {ours}"
        for what, theirs, ours in compared
        # Either side may leave an address out.
        if theirs is not None and ours is not None and not same(theirs, ours)
    ]


async def _probe_relayer(config: BridgeConfig, out: dict[str, Any]) -> None:
    """Relayer health, from the endpoints that say more than whether it answers."""
    base = config.bridge_monitor_url.rstrip("/")
    timeout = aiohttp.ClientTimeout(total=RELAYER_TIMEOUT_SECONDS)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        async with session.get(f"{base}/relay-status") as response:
            response.raise_for_status()
            out["relayer"].update(await response.json())
        out["connections"]["relay"] = True

        # The rest is not fatal: the relayer is already known to answer.
        try:
            async with session.get(f"{base}/root") as response:
                response.raise_for_status()
                out["relayer"].update(await response.json())
        except Exception as exc:
            logger.debug("Relayer /root probe failed: %s", exc)

        async with session.get(f"{base}/info") as response:
            if response.status == 503:
                # The contracts were rewired under the relayer; the body says how.
                raise RuntimeError(f"The relayer refuses its bridge: {await response.text()}")
            response.raise_for_status()
            out["relayer"]["mismatches"] = relayer_mismatches(config, await response.json())


async def gather_status(config: BridgeConfig) -> dict[str, Any]:
    """Collect everything the status view shows.

    Every probe is isolated: a failure is recorded in ``errors`` and the rest
    still runs. Contains blocking web3 calls — do not await this on the server
    loop.
    """
    accounts = own_accounts(config)
    out: dict[str, Any] = {
        "configured": True,
        "network_id": config.network_id,
        "endpoints": {
            "nimiq_rpc_url": config.nimiq_rpc_url,
            "evm_rpc_url": config.evm_rpc_url,
            "bridge_monitor_url": config.bridge_monitor_url,
        },
        "contracts": {
            "nimiq_oracle_address": config.nimiq_oracle_address,
            "nimiq_bridge_address": config.nimiq_bridge_address,
            "evm_oracle_address": config.evm_oracle_address,
            "evm_bridge_address": config.evm_bridge_address,
        },
        "connections": {"nimiq": False, "evm": False, "relay": False},
        "nimiq": {"block_height": None, "account": accounts["nimiq"], "balance_luna": None},
        "evm": {
            **chain_info(config),
            "served_chain_id": None,
            "block_height": None,
            "account": accounts["evm"],
            "native_balance_wei": None,
            "wnim_balance_luna": None,
            "oracle_latest_height": None,
            "oracle_header_interval": None,
        },
        "relayer": {"mismatches": []},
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
            out["errors"][name] = str(exc) or type(exc).__name__

    await run("nimiq", lambda: _probe_nimiq(orchestrator, out))
    if out["connections"]["nimiq"]:
        await run("nimiq_balance", lambda: _probe_nimiq_balance(orchestrator, out))
    await run("evm", lambda: _probe_evm(orchestrator, out))
    # Contract reads only make sense once the RPC itself answered.
    if out["connections"]["evm"]:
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
