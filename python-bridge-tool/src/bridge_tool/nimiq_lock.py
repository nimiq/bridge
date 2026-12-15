"""Nimiq side of the lock direction: history proofs and raw macro headers."""

from collections.abc import Awaitable, Callable
from typing import Any

from .errors import NimiqClientError
from .lock_proof import HistoryProof, LockProofError
from .nimiq_push import PUSH_METHOD, refusal_of


def normalize_tx_hash(tx_hash: str) -> str:
    return tx_hash.lower().removeprefix("0x")


def _rpc_data(result: Any) -> Any:
    return result.get("data", result) if isinstance(result, dict) else result


class NimiqLockMixin:
    """Lock-direction methods of `NimiqClient`."""

    _rpc_call: Callable[[str, list[Any]], Awaitable[Any]]

    async def get_transaction_history_proof(
        self, tx_hash: str, macro_block_number: int
    ) -> HistoryProof:
        """The history-tree proof of `tx_hash` against macro block `macro_block_number`, which
        must be in the transaction's epoch and not before it. Needs a node with the history
        index."""
        result = await self._rpc_call(
            "getTransactionHistoryProof", [normalize_tx_hash(tx_hash), macro_block_number]
        )
        try:
            return HistoryProof.from_rpc(_rpc_data(result), macro_block_number)
        except (KeyError, TypeError, ValueError, LockProofError) as e:
            raise NimiqClientError(f"Unexpected history proof payload: {e}") from e

    async def get_raw_macro_header(self, block_number: int) -> bytes:
        """The content serialization of a macro header: the bytes whose Blake2b-256 hash is the
        block hash."""
        result = await self._rpc_call("getRawMacroHeader", [block_number])
        try:
            return bytes.fromhex(str(_rpc_data(result)).removeprefix("0x"))
        except ValueError as e:
            raise NimiqClientError(f"Unexpected raw header payload: {e}") from e

    async def get_policy_constants(self) -> dict[str, Any]:
        """The node's policy: batch and epoch lengths and the genesis height, camelCase keys."""
        result = _rpc_data(await self._rpc_call("getPolicyConstants", []))
        if not isinstance(result, dict):
            raise NimiqClientError(f"Unexpected policy constants payload: {result!r}")
        return result

    async def get_last_election_block(self, block_number: int) -> int:
        """The newest election block at or below `block_number`, by the node's policy."""
        result = _rpc_data(await self._rpc_call("getLastElectionBlock", [block_number]))
        if not isinstance(result, int):
            raise NimiqClientError(f"Unexpected election block payload: {result!r}")
        return result

    async def send_raw_lock(self, raw_tx: bytes) -> str:
        """Broadcast a signed lock and return the hash the node reports.

        Raises `TransactionRefusedError` if the node refused the transaction, `TransientError` if
        the connection failed, and `NimiqClientError` for any other error. Only the first says
        that the lock was not sent.
        """
        try:
            result = await self._rpc_call(PUSH_METHOD, [raw_tx.hex()])
        except NimiqClientError as e:
            if refused := refusal_of(e):
                raise refused from e
            raise
        return normalize_tx_hash(str(_rpc_data(result)))
