"""Runs ``bridge_tool`` for many users at once.

``EvmClient`` makes **synchronous** web3 calls from inside ``async def``. On the server's loop those
would freeze every other request, so each piece of work gets a thread with a loop of its own.

The threads are also the limit: a public endpoint that starts work per request needs one. Equal
reads are shared, so a page that polls costs the nodes the same as a hundred that do. Sending, the
index and the status have threads of their own, so that none of them waits for a crowd of reads or for
a node that hangs.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any, TypeVar

from bridge_tool.errors import TransactionRefusedError
from bridge_tool.orchestrator import BridgeOrchestrator
from bridge_tool.wallet_flow import NonceError, SentLock
from web3 import HTTPProvider, Web3

from bridge_web_app.config import WebConfig, bridge_scope
from bridge_web_app.index import IndexNotReadyError, TransferIndex, describe_lock
from bridge_web_app.status import gather_status

logger = logging.getLogger(__name__)

T = TypeVar("T")

#: Pieces of work at a time, and how many more may wait before requests are turned away.
MAX_WORKERS = 16
MAX_WAITING = 64
MAX_SENDERS = 8
#: Threads for the status. One is told at a time, but one that was given up on may still read the
#: oracle of a slow node, and the next one must not take that for a node that is down.
MAX_CHECKERS = 4

#: When a piece of work is given up, and a single EVM call within it. A hanging node would otherwise
#: hold every thread.
WORK_TIMEOUT = 60.0
EVM_TIMEOUT = 10.0
EVM_TRIES = 2
#: The same for a look at each node's health, and when the status is told without what has not
#: answered by then. Some twenty calls to the EVM node are made for it, one after the other, so a
#: slow one needs its time. The page waits 20 s for it, and has to hear that a node hangs, or it says
#: that the server cannot be reached.
STATUS_TIMEOUT = 4.0
STATUS_DEADLINE = 15.0

#: How long an answer is shared. Short against a block time, long against a crowd of pollers.
STATE_TTL = 3.0
STATUS_TTL = 5.0
INDEX_TTL = 3.0

#: How long a lock that was sent here counts as open without being on chain. By then it is included
#: or past its validity window, two hours.
SENT_SECONDS = 2.25 * 3600
MAX_SENT = 20_000

#: Pause of the index after its scan failed, and between its looks at a chain it has caught up on.
INDEX_RETRY_SECONDS = 15.0
INDEX_IDLE_SECONDS = 60.0

#: What a request is told that was given up on.
TOO_SLOW = "The chains took too long to answer."


class BusyError(RuntimeError):
    """Too much work is waiting already."""

    def __init__(self) -> None:
        super().__init__("The server is busy. Try again in a moment.")


class UnfinishedTransferError(RuntimeError):
    """The user's earlier transfer to the same address is not redeemed yet, and holds its nonce."""

    def __init__(self, transfer: dict[str, Any]) -> None:
        self.transfer = transfer
        name, verb = ("lock", "mint") if transfer["kind"] == "lock" else ("burn", "release")
        super().__init__(
            f"Your earlier {name} is not finished. A new one would take the same number, and only "
            f"one of the two could ever be redeemed. {verb.capitalize()} that one first."
        )


class ForeignTransferError(RuntimeError):
    """Somebody else's open transfers carry the number the user's next one would."""

    def __init__(self, transfers: list[dict[str, Any]]) -> None:
        self.transfers = transfers
        super().__init__(
            "There are open transfers to your address from another one. If one of them is yours, "
            "finish it first: only one transfer with the same number can ever be redeemed."
        )


class BridgeService:
    """The bridge, as the API serves it. Its methods run on the server's event loop."""

    def __init__(self, config: WebConfig, index: TransferIndex | None = None) -> None:
        self.config = config
        self.index = index if index is not None else TransferIndex(bridge_scope(config.bridge))
        self._readers = ThreadPoolExecutor(MAX_WORKERS, thread_name_prefix="read")
        self._senders = ThreadPoolExecutor(MAX_SENDERS, thread_name_prefix="send")
        self._indexer = ThreadPoolExecutor(1, thread_name_prefix="index")
        self._checker = ThreadPoolExecutor(MAX_CHECKERS, thread_name_prefix="status")
        self._running = 0
        self._shared: dict[Any, tuple[float, asyncio.Future[Any]]] = {}
        self._refreshing: asyncio.Future[bool] | None = None
        self._fresh_until = 0.0
        #: Locks sent here, which the chain may not show yet, by sender and destination.
        self._sent: dict[tuple[str, str], tuple[SentLock, float]] = {}

    def close(self) -> None:
        for pool in (self._readers, self._senders, self._indexer, self._checker):
            pool.shutdown(wait=False, cancel_futures=True)

    # -- running work --------------------------------------------------------

    def _orchestrator(self) -> BridgeOrchestrator:
        orchestrator = BridgeOrchestrator(self.config.bridge)
        self._limit_evm_calls(orchestrator, EVM_TIMEOUT)
        return orchestrator

    def _limit_evm_calls(self, orchestrator: BridgeOrchestrator, seconds: float) -> None:
        assert orchestrator.evm_client.web3 is not None
        provider = HTTPProvider(self.config.bridge.evm_rpc_url, request_kwargs={"timeout": seconds})
        if provider.exception_retry_configuration is not None:
            provider.exception_retry_configuration.retries = EVM_TRIES
        orchestrator.evm_client.web3.provider = provider

    async def _run(
        self,
        pool: ThreadPoolExecutor,
        work: Callable[[BridgeOrchestrator], Awaitable[T]],
        timeout: float | None = WORK_TIMEOUT,
    ) -> T:
        async def run() -> T:
            orchestrator = self._orchestrator()
            try:
                return await asyncio.wait_for(work(orchestrator), timeout)
            except asyncio.TimeoutError:
                raise TimeoutError(TOO_SLOW) from None
            finally:
                await orchestrator.cleanup()

        return await asyncio.get_running_loop().run_in_executor(pool, lambda: asyncio.run(run()))

    async def _work(self, work: Callable[[BridgeOrchestrator], Awaitable[T]]) -> T:
        if self._running >= MAX_WORKERS + MAX_WAITING:
            raise BusyError()
        self._running += 1
        try:
            return await self._run(self._readers, work)
        finally:
            self._running -= 1

    async def _share(self, key: Any, ttl: float, read: Callable[[], Awaitable[T]]) -> T:
        """The answer for ``key``, shared with everyone who asks within ``ttl`` of its start."""
        now = asyncio.get_running_loop().time()
        self._shared = {k: v for k, v in self._shared.items() if v[0] > now or not v[1].done()}
        if key not in self._shared:
            task = asyncio.ensure_future(read())
            # Retrieved even if everybody who asked is gone, or asyncio warns of it.
            task.add_done_callback(lambda t: t.cancelled() or t.exception())
            self._shared[key] = (now + ttl, task)
        # One who gives up must not cancel it for the others.
        result: T = await asyncio.shield(self._shared[key][1])
        return result

    async def _refresh_index(self) -> bool:
        """Bring the index up to date. All who ask meanwhile wait for the same run of it."""
        loop = asyncio.get_running_loop()
        if self._refreshing is None or self._refreshing.done():
            if loop.time() < self._fresh_until:
                return True

            async def refresh() -> bool:
                started = loop.time()
                # Each call has its own timeout; a long past may take many of them.
                complete = await self._run(self._indexer, self.index.refresh, timeout=None)
                self._fresh_until = started + INDEX_TTL if complete else 0.0
                return complete

            self._refreshing = asyncio.ensure_future(refresh())
            self._refreshing.add_done_callback(lambda t: t.cancelled() or t.exception())
        return await asyncio.shield(self._refreshing)

    async def _current_index(self) -> TransferIndex:
        """The index, up to date. A node that hangs must not keep a request for long."""
        self.index.require_caught_up()
        try:
            complete = await asyncio.wait_for(self._refresh_index(), WORK_TIMEOUT)
        except asyncio.TimeoutError:
            raise TimeoutError(TOO_SLOW) from None
        if not complete:
            raise IndexNotReadyError("The server is catching up with the chain. Try again soon.")
        return self.index

    # -- reads ---------------------------------------------------------------

    async def status(self) -> dict[str, Any]:
        return await self._share("status", STATUS_TTL, self._status)

    async def _status(self) -> dict[str, Any]:
        orchestrator = self._orchestrator()
        self._limit_evm_calls(orchestrator, STATUS_TIMEOUT)
        status = await gather_status(
            orchestrator,
            self.config.bridge,
            pool=self._checker,
            nimiq_timeout=STATUS_TIMEOUT,
            deadline=STATUS_DEADLINE,
        )
        status["index"] = self.index.progress()
        return status

    async def accounts(self, nimiq: str | None, evm: str | None) -> dict[str, Any]:
        """The balances of a user's accounts, of those asked for."""

        async def read(orchestrator: BridgeOrchestrator) -> dict[str, Any]:
            out: dict[str, Any] = {}
            if nimiq is not None:
                account = await orchestrator.nimiq_client.rpc_wallet.get_account(nimiq)
                out |= {"nimiq": nimiq, "nim_luna": int(account.get("balance", 0))}
            if evm is not None:
                client = orchestrator.evm_client
                assert client.web3 is not None
                out |= {
                    "evm": evm,
                    "wnim_luna": await client.get_token_balance(
                        self.config.bridge.evm_bridge_address or "",
                        orchestrator._load_abi("EvmBridge.json"),
                        evm,
                    ),
                    # A string: a balance in wei is past what JavaScript's numbers hold exactly.
                    "native_wei": str(client.web3.eth.get_balance(Web3.to_checksum_address(evm))),
                }
            return out

        return await self._share(("accounts", nimiq, evm), STATE_TTL, lambda: self._work(read))

    async def lock(self, tx_hash: str) -> dict[str, Any]:
        state = await self._share(
            ("lock", tx_hash), STATE_TTL, lambda: self._work(lambda o: o.lock_state(tx_hash))
        )
        if state["phase"] == "failed":
            self._forget(tx_hash)
        return await self._settle("lock", tx_hash, state, "destination")

    async def burn(self, tx_hash: str, target: str | None) -> dict[str, Any]:
        state = await self._share(
            ("burn", tx_hash, target),
            STATE_TTL,
            lambda: self._work(lambda o: o.burn_state(tx_hash, target)),
        )
        return await self._settle("burn", tx_hash, state, "target")

    async def _settle(
        self, kind: str, tx_hash: str, state: dict[str, Any], to: str
    ) -> dict[str, Any]:
        """Say of a redeemed transfer whether it is certain that it was this one.

        The chains only count: they know that the number was redeemed, not for which transfer.
        """
        if state["phase"] != "redeemed":
            return state
        index = await self._current_index()
        return {**state, "contested": index.rivals(kind, state[to], state["nonce"], tx_hash)}

    async def transaction(self, chain: str, tx_hash: str) -> dict[str, Any]:
        async def read(orchestrator: BridgeOrchestrator) -> dict[str, Any]:
            if chain == "nimiq":
                return {"phase": await orchestrator.nimiq_transaction_state(tx_hash)}
            return {"phase": orchestrator.evm_transaction_state(tx_hash)}

        return await self._share((chain, tx_hash), STATE_TTL, lambda: self._work(read))

    async def open_transfers(self, nimiq: str, evm: str) -> list[dict[str, Any]]:
        """Every transfer to the user's accounts that is not redeemed yet, and who made it."""
        return await self._share(
            ("open", nimiq, evm), STATE_TTL, lambda: self._open_transfers(nimiq, evm)
        )

    async def _open_transfers(self, nimiq: str, evm: str) -> list[dict[str, Any]]:
        index = await self._current_index()
        return await self._work(lambda o: index.open_transfers(o, nimiq, evm))

    # -- what the wallets sign -------------------------------------------------

    async def _prepare(
        self,
        kind: str,
        nimiq: str,
        evm: str,
        ignore: set[str],
        prepare: Callable[[BridgeOrchestrator], Awaitable[dict[str, Any]]],
    ) -> dict[str, Any]:
        """Refuse a transfer whose number an open one holds already.

        Somebody else's open transfer to the same address must not lock the user out, as anyone can
        make one with next to nothing in it. But it may be the user's, from another account. Only
        they know, so they have to name those that are not theirs, in ``ignore``.
        """
        found = [t for t in await self._open_transfers(nimiq, evm) if t["kind"] == kind]
        for transfer in found:
            if transfer["own"]:
                raise UnfinishedTransferError(transfer)
        foreign = [t for t in found if t["next"] and t["tx_hash"] not in ignore]
        if foreign:
            raise ForeignTransferError(foreign)
        prepared = await self._work(prepare)
        if kind == "lock":
            sent = self._sent_lock(nimiq, evm)
            if sent is not None and sent.nonce == prepared["nonce"]:
                raise UnfinishedTransferError(describe_lock(sent, nimiq, True))
        return prepared

    async def prepare_lock(
        self, nimiq: str, evm: str, amount_luna: int, ignore: set[str]
    ) -> dict[str, Any]:
        return await self._prepare(
            "lock", nimiq, evm, ignore, lambda o: o.prepare_lock(nimiq, evm, amount_luna)
        )

    async def prepare_burn(
        self, nimiq: str, evm: str, amount_luna: int, ignore: set[str]
    ) -> dict[str, Any]:
        return await self._prepare(
            "burn", nimiq, evm, ignore, lambda o: o.prepare_burn(evm, nimiq, amount_luna)
        )

    async def prepare_mint(self, tx_hash: str, evm: str) -> dict[str, Any]:
        return await self._work(lambda o: o.prepare_mint(tx_hash, evm))

    async def prepare_release(self, tx_hash: str, nimiq: str) -> dict[str, Any]:
        return await self._work(lambda o: o.prepare_release(tx_hash, nimiq))

    # -- sending ---------------------------------------------------------------

    async def send_release(self, raw_tx: bytes) -> dict[str, Any]:
        """Push a signed release. It names one burn, so nothing else can take its place."""
        return {"tx_hash": await self._run(self._senders, lambda o: o.send_release(raw_tx))}

    async def send_lock(self, raw_tx: bytes) -> dict[str, Any]:
        """Push a signed lock, unless its sender has another one open to the same address.

        It was checked when it was prepared, but that can be hours ago, and on another device the
        user may have made another one since.
        """

        async def read(orchestrator: BridgeOrchestrator) -> SentLock:
            return orchestrator.read_lock(raw_tx)

        lock = await self._run(self._senders, read)
        index = await self._current_index()
        found = await self._run(
            self._senders, lambda o: index.open_transfers(o, lock.sender, lock.destination)
        )
        for transfer in found:
            if (
                transfer["kind"] == "lock"
                and transfer["own"]
                and transfer["tx_hash"] != lock.tx_hash
            ):
                raise UnfinishedTransferError(transfer)

        # Nothing is awaited from here until the lock is noted, so of two at once one gets through.
        sent = self._sent_lock(lock.sender, lock.destination)
        if sent is not None and sent.nonce == lock.nonce and sent.tx_hash != lock.tx_hash:
            raise UnfinishedTransferError(describe_lock(sent, lock.sender, True))
        known = sent is not None and sent.tx_hash == lock.tx_hash
        now = asyncio.get_running_loop().time()
        if not known:
            if len(self._sent) >= MAX_SENT:
                raise BusyError()
            self._sent[(lock.sender, lock.destination)] = (lock, now + SENT_SECONDS)
        try:
            return {"tx_hash": await self._run(self._senders, lambda o: o.send_lock(raw_tx))}
        except (NonceError, TransactionRefusedError):
            # If it was sent before, it may still be on its way.
            if not known:
                self._forget(lock.tx_hash)
            raise

    def _sent_lock(self, nimiq: str, evm: str) -> SentLock | None:
        now = asyncio.get_running_loop().time()
        self._sent = {key: value for key, value in self._sent.items() if value[1] > now}
        found = self._sent.get((nimiq, evm))
        return found[0] if found else None

    def _forget(self, tx_hash: str) -> None:
        self._sent = {k: v for k, v in self._sent.items() if v[0].tx_hash != tx_hash}

    # -- the index -------------------------------------------------------------

    async def keep_index(self) -> None:
        """Read the bridge's past in the background, so that requests only add what is new."""
        while True:
            try:
                complete = await self._refresh_index()
                pause = INDEX_IDLE_SECONDS if complete else 0.0
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("Could not read the bridge's transfers; retrying", exc_info=True)
                pause = INDEX_RETRY_SECONDS
            await asyncio.sleep(pause)
