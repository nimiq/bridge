"""Client for the relayer's proof API (`evm-relayer`, § 6.3).

`GET /proof/:tx_hash` returns one entry per record the transaction forwarded: the record, a path
through the tree and buffer levels to the current value of the oracle slot, and the index the
root was written at. An answer holds at most `PROOFS_PER_ANSWER` entries; a full one is followed
by the next, asked for with `?from_log_index=` the log index after its last. The proofs need no
trust in this API: the caller checks each path against the Nimiq oracle, whose roots the oracle
owner attests (§ 5.1).
"""

import logging
from dataclasses import dataclass
from typing import Any

import aiohttp

from .burn_tree import PathNode, record_leaf
from .config import BridgeConfig
from .retry import NonTransientError, TransientError, retry_with_backoff

logger = logging.getLogger(__name__)

#: Most entries one `GET /proof` answer holds (the relayer's `MAX_PROOFS`).
PROOFS_PER_ANSWER = 64


class BridgeMonitorError(Exception):
    """Base exception for bridge monitor errors, with private keys redacted."""

    def __init__(self, message: str):
        from bridge_tool.security import sanitize_error_message

        super().__init__(sanitize_error_message(message))


class ProofNotFoundError(TransientError):
    """The relayer has not seen the record yet, or has not published a root covering it."""


class ProofValidationError(NonTransientError):
    """The relayer answered with a malformed proof."""


@dataclass(frozen=True)
class RecordProof:
    """A forwarded record and its path to the oracle slot of `oracle_index`."""

    tx_hash: str
    block_number: int
    log_index: int
    record: bytes
    path: tuple[PathNode, ...]
    merkle_root: bytes
    oracle_index: int


def _hash(value: Any, what: str) -> bytes:
    """Hex, with or without 0x, to a 32-byte hash; anything else is a `ProofValidationError`."""
    raw = bytes.fromhex(str(value).removeprefix("0x"))
    if len(raw) != 32:
        raise ProofValidationError(f"{what} is {len(raw)} bytes, expected 32")
    return raw


def parse_proofs(data: Any, tx_hash: str) -> list[RecordProof]:
    """Parse a `GET /proof` answer, checking each leaf against its record."""
    if not isinstance(data, list) or not data:
        raise ProofValidationError(f"expected a non-empty list of proofs for {tx_hash}")
    proofs = []
    for entry in data:
        try:
            stored = entry["record"]
            record = bytes.fromhex(stored["record"].removeprefix("0x"))
            if record_leaf(record) != _hash(stored["leaf"], "leaf"):
                raise ProofValidationError(f"the leaf served for {tx_hash} is not its record's")
            path = tuple(
                PathNode(_hash(node["hash"], "path node"), bool(node["left"]))
                for node in entry["merkle_path"]
            )
            if not path:
                # A root reaches the oracle through at least the slot's previous value.
                raise ProofValidationError(f"the path served for {tx_hash} has no buffer level")
            proofs.append(
                RecordProof(
                    tx_hash=stored["tx_hash"],
                    block_number=int(stored["block_number"]),
                    log_index=int(stored["log_index"]),
                    record=record,
                    path=path,
                    merkle_root=_hash(entry["merkle_root"], "merkle root"),
                    oracle_index=int(entry["oracle_index"]),
                )
            )
        except (KeyError, TypeError, ValueError) as e:
            if isinstance(e, ProofValidationError):
                raise
            raise ProofValidationError(f"malformed proof for {tx_hash}: {e!r}") from e
    return proofs


class BridgeMonitorClient:
    """Fetches record proofs from the relayer, retrying while it catches up."""

    def __init__(self, config: BridgeConfig):
        self.base_url = config.bridge_monitor_url.rstrip("/")
        self.config = config
        self.session: aiohttp.ClientSession | None = None
        logger.debug(f"Initialized BridgeMonitorClient with base URL: {self.base_url}")

    async def _ensure_session(self) -> aiohttp.ClientSession:
        if self.session is None or self.session.closed:
            self.session = aiohttp.ClientSession()
        return self.session

    async def close(self) -> None:
        if self.session and not self.session.closed:
            await self.session.close()
            logger.debug("Closed BridgeMonitorClient session")

    async def get_proofs(
        self,
        tx_hash: str,
        max_attempts: int | None = None,
        delay: float | None = None,
    ) -> list[RecordProof]:
        """Every record `tx_hash` forwarded, proven against the relayer's newest root.

        A 404 means the record is not indexed or not yet published, and is retried. A full answer
        is followed by the next, from the log index after its last.
        """

        async def _get_once(from_log_index: int) -> list[RecordProof]:
            session = await self._ensure_session()
            url = f"{self.base_url}/proof/{tx_hash}"
            params = {"from_log_index": from_log_index} if from_log_index else None
            timeout = aiohttp.ClientTimeout(total=10)
            try:
                async with session.get(url, params=params, timeout=timeout) as response:
                    if response.status == 404:
                        raise ProofNotFoundError(f"no published proof for {tx_hash} yet")
                    if response.status != 200:
                        text = await response.text()
                        raise BridgeMonitorError(f"API error (status {response.status}): {text}")
                    body = await response.json()
                    if from_log_index and body == []:
                        return []  # the answer before held the transaction's last record
                    return parse_proofs(body, tx_hash)
            except aiohttp.ClientError as e:
                raise TransientError(f"Network error retrieving proof: {e}") from e

        attempts = max_attempts or self.config.max_retries

        async def _get(from_log_index: int) -> list[RecordProof]:
            return await retry_with_backoff(
                lambda: _get_once(from_log_index),
                max_attempts=attempts,
                initial_delay=delay if delay is not None else self.config.initial_retry_delay,
                max_delay=self.config.max_retry_delay,
                operation_name=f"get_proofs({tx_hash[:10]}...)",
            )

        try:
            proofs = page = await _get(0)
            while len(page) >= PROOFS_PER_ANSWER:
                page = await _get(page[-1].log_index + 1)
                proofs = proofs + page
            return proofs
        except ProofNotFoundError:
            raise BridgeMonitorError(
                f"The relayer published no proof for {tx_hash} after {attempts} attempts. It "
                "may still be waiting for the burn's block to be finalized; retry later, or use "
                "--self-relay."
            ) from None

    async def __aenter__(self):
        await self._ensure_session()
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb):
        await self.close()
