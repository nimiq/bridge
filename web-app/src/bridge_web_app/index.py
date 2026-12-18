"""The bridge's transfers, read from the chains themselves.

A lock or burn takes the number after its destination's last *redeemed* one. A user who makes a
second transfer before redeeming the first therefore loses one of the two. The browser remembers
its own transfers, but not those of the user's other devices, or from before its storage was
cleared. The chains know them all.

Locks come from the Nimiq bridge's transaction list, burns from the EVM bridge's `TokensBurned`
logs. The logs take one request per thousand blocks, so what was read is kept, and can be kept on
disk. The file holds nothing but public chain data, and may be deleted at any time.
"""

from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any

from bridge_tool.orchestrator import BridgeOrchestrator
from bridge_tool.wallet_flow import SentBurn, SentLock

logger = logging.getLogger(__name__)

#: Blocks per `eth_getLogs` call, the range public RPC providers accept.
BURN_CHUNK = 1_000
#: Calls in one go, before others get their turn.
CHUNKS_PER_RUN = 50
#: Blocks read again each time, because a reorg may have replaced them.
EVM_OVERLAP = 128
NIMIQ_OVERLAP = 120
#: Transactions per page of the Nimiq bridge's list.
LOCK_PAGE = 500
#: How far behind the chain a request may still wait for the index to catch up.
MAX_BEHIND = 10 * BURN_CHUNK
#: How far the index moves on without a new burn before it is worth writing down.
SAVE_EVERY = 100 * BURN_CHUNK
#: How long an EVM node may report an older block than before, as the nodes behind one endpoint do.
MAX_LAG_SECONDS = 60.0


class IndexNotReadyError(RuntimeError):
    """The index has not read the whole chain yet, so it could miss a transfer."""


def _compact(address: str) -> str:
    return address.replace(" ", "").lower()


def _caught_up(cursor: int | None, head: int | None) -> bool:
    """Whether so little is missing that a request may wait for the next `refresh` to add it."""
    return cursor is not None and head is not None and head - cursor <= MAX_BEHIND


def describe_lock(lock: SentLock, nimiq: str, is_next: bool) -> dict[str, Any]:
    """`lock` as the API lists it for the user of the address `nimiq`."""
    return {
        "kind": "lock",
        "tx_hash": lock.tx_hash,
        "nonce": lock.nonce,
        "amount_luna": lock.value_luna,
        "from": lock.sender,
        "to": lock.destination,
        "own": _compact(lock.sender) == _compact(nimiq),
        "next": is_next,
    }


def take_over(old: Path, new: Path, scope: str) -> None:
    """Make ``old`` the file of the bridge named by ``scope``, if it is that bridge's and the
    bridge has none yet. An older version kept the index of its one bridge there."""
    if new.exists() or not old.is_file():
        return
    try:
        if json.loads(old.read_text(encoding="utf-8"))["scope"] != scope:
            return
        os.replace(old, new)
        logger.info("Took %s over as %s", old, new)
    except (OSError, ValueError, KeyError, TypeError):
        logger.warning("Could not take %s over", old, exc_info=True)


class TransferIndex:
    """Every lock and burn of one bridge.

    `refresh` reads the chains and must not run twice at once; the caller sees to that. It puts
    whole new lists in place of the old ones, so the queries can run on other threads meanwhile.
    """

    def __init__(self, scope: str, path: Path | None = None) -> None:
        """
        Args:
            scope: Names the bridge, so that another one's file is not taken for its own.
            path: Where to keep the burns. Without one they are read anew at each start.
        """
        self._scope = scope
        self._path = path
        self._locks: dict[str, SentLock] = {}
        self._burns: list[SentBurn] = []
        self._burners: dict[tuple[str, int], str] = {}
        #: Burns that were there, and that the last look at their block did not find.
        self._missing: set[tuple[str, int]] = set()
        #: Burns are complete below this EVM block.
        self._cursor: int | None = None
        self._start = 0
        self._head: int | None = None
        self._head_at = 0.0
        self._load()
        self._saved_cursor = self._cursor or 0

    # -- reading the chains ----------------------------------------------------

    async def refresh(self, orchestrator: BridgeOrchestrator) -> bool:
        """Read what is new on both chains; whether the index is complete now.

        Raises:
            IndexNotReadyError: If the EVM node is behind what was read from it before.
        """
        if not self._read_burns(orchestrator):
            return False
        await self._read_locks(orchestrator)
        return True

    def _read_burns(self, orchestrator: BridgeOrchestrator) -> bool:
        assert orchestrator.evm_client.web3 is not None
        head = int(orchestrator.evm_client.web3.eth.block_number)
        self._start = orchestrator.config.evm_bridge_start_block
        if head < max(self._head or 0, (self._cursor or 0) - 1):
            # Another node behind the same endpoint, which does not know the last blocks yet. What
            # was read from the others stays true, for a while.
            if time.monotonic() - self._head_at > MAX_LAG_SECONDS:
                raise IndexNotReadyError(
                    "The server's EVM node is behind the chain. Try again in a few minutes."
                )
            return True
        self._head, self._head_at = head, time.monotonic()

        start = self._start
        if self._cursor is not None:
            start = max(start, self._cursor - EVM_OVERLAP)
        for _ in range(CHUNKS_PER_RUN):
            if start > head:
                break
            end = min(start + BURN_CHUNK - 1, head)
            found = orchestrator.list_burns(start, end)
            # Kept after each part, so that a failure further on does not cost it.
            self._cursor = end + 1
            self._take(found, start, end)
            start = end + 1
            if self._cursor - self._saved_cursor >= SAVE_EVERY:
                self._save()
        return start > head

    def _take(self, found: list[SentBurn], start: int, end: int) -> None:
        """Replace the burns of a range of blocks by what was just read there.

        One that is gone stays until its block is too old for a reorg. It may come back in a later
        block, or the node just does not have it yet, and forgetting it would give out its nonce
        a second time.
        """
        now = {(burn.tx_hash, burn.nonce) for burn in found}
        kept = []
        missing = self._missing - now
        for burn in self._burns:
            key = (burn.tx_hash, burn.nonce)
            if key in now:
                continue
            if start <= burn.block_number <= end:
                missing.add(key)
            elif burn.block_number < start and key in missing:
                missing.discard(key)
                continue
            kept.append(burn)
        burns = sorted(kept + found, key=lambda burn: (burn.block_number, burn.nonce))
        changed = burns != self._burns
        self._burns, self._missing = burns, missing
        if changed:
            self._save()

    async def _read_locks(self, orchestrator: BridgeOrchestrator) -> None:
        """Page back from the newest transaction to the first one that is known and settled."""
        newest = max((lock.block_number for lock in self._locks.values()), default=0)
        settled = {h for h, k in self._locks.items() if k.block_number < newest - NIMIQ_OVERLAP}
        found = {h: self._locks[h] for h in settled}
        start_at = None
        while True:
            page = await orchestrator.list_locks(LOCK_PAGE, start_at)
            known = False
            for tx in page:
                lock = orchestrator.parse_lock(tx)
                if lock is not None:
                    known = known or lock.tx_hash in settled
                    found[lock.tx_hash] = lock
            if known or len(page) < LOCK_PAGE:
                break
            start_at = str(page[-1]["hash"])
        self._locks = found

    def progress(self) -> dict[str, Any]:
        """How much of the EVM chain's past is read, for the status page.

        It is complete when requests are let through, by the rule of `require_caught_up`: the last
        blocks are missing each time the chain has new ones.
        """
        # Read once, as `refresh` moves them on another thread.
        cursor, head = self._cursor, self._head
        if _caught_up(cursor, head):
            return {"complete": True, "percent": 100}
        if cursor is None or head is None:
            return {"complete": False, "percent": 0}
        # Blocks are missing, so this is less than 1.
        done = (cursor - self._start) / max(1, head - self._start + 1)
        return {"complete": False, "percent": int(100 * done)}

    # -- queries ---------------------------------------------------------------

    def require_caught_up(self) -> None:
        """Answer at once while there is much to read, or every request would wait for it.

        Raises:
            IndexNotReadyError: While the chain's past is still being read.
        """
        if not _caught_up(self._cursor, self._head):
            raise IndexNotReadyError(
                f"The server is still reading the bridge's past, {self.progress()['percent']} %"
                " so far. Try again in a few minutes."
            )

    def rivals(self, kind: str, to: str, nonce: int, tx_hash: str) -> bool:
        """Whether another transfer to `to` carries the same nonce, so that only one of them can
        have been redeemed."""
        if kind == "lock":
            return any(
                k.nonce == nonce and k.tx_hash != tx_hash and k.succeeded
                for k in self._locks.values()
                if k.destination == to
            )
        return any(
            b.nonce == nonce and b.tx_hash != tx_hash
            for b in self._burns
            if _compact(b.target) == _compact(to)
        )

    async def open_transfers(
        self, orchestrator: BridgeOrchestrator, nimiq: str, evm: str
    ) -> list[dict[str, Any]]:
        """The locks to `evm` and burns to `nimiq` that are not redeemed, lowest number first.

        `own` tells those the user made from those somebody else did. `next` marks the ones that
        carry the number the user's next transfer would take.
        """
        locks = [k for k in self._locks.values() if k.destination == evm and k.succeeded]
        burns = [b for b in self._burns if _compact(b.target) == _compact(nimiq)]
        transfers: list[dict[str, Any]] = []
        if locks:
            bridge = orchestrator.config.evm_bridge_address or ""
            minted = await orchestrator.evm_client.get_mint_nonce(bridge, evm)
            transfers += [
                describe_lock(lock, nimiq, lock.nonce == minted + 1)
                for lock in locks
                if lock.nonce > minted
            ]
        if burns:
            released = await orchestrator.nimiq_client.get_bridge_nonce(nimiq)
            for burn in burns:
                if burn.nonce <= released:
                    continue
                burner = self._burner(orchestrator, burn)
                transfers.append(
                    {
                        "kind": "burn",
                        "tx_hash": burn.tx_hash,
                        "nonce": burn.nonce,
                        "amount_luna": burn.amount_luna,
                        "from": burner,
                        "to": burn.target,
                        "own": _compact(burner) == _compact(evm),
                        "next": burn.nonce == released + 1,
                    }
                )
        return sorted(transfers, key=lambda t: (t["nonce"], not t["own"]))

    def _burner(self, orchestrator: BridgeOrchestrator, burn: SentBurn) -> str:
        key = (burn.tx_hash, burn.nonce)
        if key not in self._burners:
            self._burners[key] = orchestrator.burner_of(burn)
        return self._burners[key]

    # -- the file --------------------------------------------------------------

    def _load(self) -> None:
        if self._path is None or not self._path.is_file():
            return
        try:
            stored = json.loads(self._path.read_text(encoding="utf-8"))
            if stored["scope"] != self._scope:
                logger.info("%s is of another bridge; starting over", self._path)
                return
            self._burns = [SentBurn(**burn) for burn in stored["burns"]]
            self._cursor = int(stored["cursor"])
        except (ValueError, KeyError, TypeError):
            logger.warning("Could not read %s; starting over", self._path)

    def _save(self) -> None:
        if self._path is None:
            return
        stored = {
            "scope": self._scope,
            "cursor": self._cursor,
            "burns": [asdict(burn) for burn in self._burns],
        }
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            partial = self._path.with_suffix(".partial")
            partial.write_text(json.dumps(stored), encoding="utf-8")
            os.replace(partial, self._path)
            self._saved_cursor = self._cursor or 0
        except OSError:
            logger.warning("Could not write %s", self._path, exc_info=True)
