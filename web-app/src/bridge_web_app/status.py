"""Bridge status: the health of the two chains and of the relayer between them.

Each fact is probed independently, and a failure is recorded against that probe alone, so the page
still says something when one of the three is down.

The three are asked side by side on the server's event loop. Only the calls to the EVM node are
**synchronous web3** underneath, and go to a thread.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable, Coroutine
from concurrent.futures import Executor
from typing import Any

import aiohttp
from bridge_tool.config import BridgeConfig
from bridge_tool.network import get_evm_chain_id, get_nimiq_network_id
from bridge_tool.orchestrator import BridgeOrchestrator

from bridge_web_app.chains import chain_info
from bridge_web_app.config import scrub

logger = logging.getLogger(__name__)

#: Runs a blocking call in a thread, and gives what it returns.
InThread = Callable[[Callable[[], Any]], Awaitable[Any]]

#: Probes that were given up on, and may take a while to close their connection to a node that does
#: not answer that either. Kept here, as the event loop does not.
_leaving: set[asyncio.Task[None]] = set()

#: Per-probe network timeout for the relayer's HTTP API.
RELAYER_TIMEOUT_SECONDS = 5.0

#: How the relayer, like the Nimiq node, spells the networks.
_NETWORK_NAMES: dict[int, str] = {
    5: "TestAlbatross",
    6: "DevAlbatross",
    7: "UnitAlbatross",
    24: "MainAlbatross",
}


async def _probe_nimiq(orchestrator: BridgeOrchestrator, out: dict[str, Any]) -> None:
    height = await orchestrator.nimiq_client.rpc_wallet.get_block_number()
    out["nimiq"]["block_height"] = int(height)
    out["connections"]["nimiq"] = True


async def _probe_evm(
    orchestrator: BridgeOrchestrator, in_thread: InThread, out: dict[str, Any]
) -> None:
    """Chain head, and the chain the endpoint serves."""
    web3 = orchestrator.evm_client.web3
    if web3 is None:
        raise RuntimeError("Web3 instance is not initialized")
    out["evm"]["block_height"] = int(await in_thread(lambda: web3.eth.block_number))
    out["connections"]["evm"] = True
    out["evm"]["served_chain_id"] = int(await in_thread(lambda: web3.eth.chain_id))


async def _probe_evm_oracle(
    orchestrator: BridgeOrchestrator,
    config: BridgeConfig,
    in_thread: InThread,
    out: dict[str, Any],
) -> None:
    """The newest Nimiq header the EVM oracle stores, and how far apart it stores them."""
    address = config.evm_oracle_address
    if not address:
        return
    # A coroutine that blocks, so it gets a loop of its own there.
    state = await in_thread(lambda: asyncio.run(orchestrator.evm_client.get_oracle_state(address)))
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


def finality_age(relayer: dict[str, Any]) -> int | None:
    """How many seconds ago the relayer last read the EVM node; None if it does not say.

    What it says of the EVM chain is as old as that, and stays there if it cannot read any more. A
    browser's clock may be wrong, so the age is told and not the time.
    """
    read_at = relayer.get("evm_finality_read_at")
    if not isinstance(read_at, int) or isinstance(read_at, bool):
        return None
    return max(0, int(time.time()) - read_at)


async def _probe_relayer(config: BridgeConfig, out: dict[str, Any]) -> None:
    """Relayer health, from the endpoints that say more than whether it answers."""
    base = config.bridge_monitor_url.rstrip("/")
    timeout = aiohttp.ClientTimeout(total=RELAYER_TIMEOUT_SECONDS)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        async with session.get(f"{base}/relay-status") as response:
            response.raise_for_status()
            out["relayer"].update(await response.json())
        out["relayer"]["evm_finality_age"] = finality_age(out["relayer"])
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
                out["relayer"]["refuses"] = True
                # The contracts were rewired under the relayer; the body says how.
                raise RuntimeError(f"The relayer refuses its bridge: {await response.text()}")
            response.raise_for_status()
            out["relayer"]["mismatches"] = relayer_mismatches(config, await response.json())


async def gather_status(
    orchestrator: BridgeOrchestrator,
    config: BridgeConfig,
    *,
    pool: Executor | None = None,
    nimiq_timeout: float | None = None,
    deadline: float | None = None,
) -> dict[str, Any]:
    """Collect everything the status view shows.

    Every probe is isolated: a failure is recorded in ``errors`` and the rest still runs. After
    ``deadline`` seconds it is told without what is missing then, whose probes are in ``errors``.

    ``pool`` has the threads for the EVM node. What runs in one cannot be stopped. For the node's head
    and chain that is one call, and no other is started once the answer was given. The oracle is read
    in one go, of many calls: it goes on to its end, or to the first call that fails, and has its
    thread until then. What waits for a thread is taken back, so nothing piles up behind a node that
    hangs.
    """
    out: dict[str, Any] = {
        "connections": {"nimiq": False, "evm": False, "relay": False},
        "nimiq": {"block_height": None},
        "evm": {
            **chain_info(config),
            "served_chain_id": None,
            "block_height": None,
            "oracle_latest_height": None,
            "oracle_header_interval": None,
        },
        "relayer": {"mismatches": [], "refuses": False, "evm_finality_age": None},
        "errors": {},
    }
    loop = asyncio.get_running_loop()
    end = None if deadline is None else loop.time() + deadline

    async def in_thread(call: Callable[[], Any]) -> Any:
        return await loop.run_in_executor(pool, call)

    async def run(
        name: str, probe: Coroutine[Any, Any, None], timeout: float | None = None
    ) -> None:
        limits = [timeout, None if end is None else max(0.0, end - loop.time())]
        task = asyncio.ensure_future(probe)
        # Not `wait_for`: that also waits until the probe has closed its connection.
        done, _ = await asyncio.wait(
            {task}, timeout=min((limit for limit in limits if limit is not None), default=None)
        )
        if not done:
            _leaving.add(task)
            task.add_done_callback(_leaving.discard)
            task.add_done_callback(lambda t: t.cancelled() or t.exception())
            task.cancel()
            out["errors"][name] = "No answer in time."
            return
        exc = task.exception()
        if exc is not None:
            logger.debug("Status probe %s failed: %s", name, exc)
            out["errors"][name] = scrub(str(exc) or type(exc).__name__, config)

    async def evm() -> None:
        await run("evm", _probe_evm(orchestrator, in_thread, out))
        # Contract reads only make sense once the RPC itself answered.
        if out["connections"]["evm"]:
            await run("evm_oracle", _probe_evm_oracle(orchestrator, config, in_thread, out))

    await asyncio.gather(
        run("nimiq", _probe_nimiq(orchestrator, out), nimiq_timeout),
        evm(),
        run("relayer", _probe_relayer(config, out)),
    )
    return out
