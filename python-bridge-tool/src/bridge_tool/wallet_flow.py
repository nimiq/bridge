"""Both directions as single steps, for a user who signs with their own wallet.

The flows of `lock_flow` and `burn_flow` hold the keys, so they run a transfer from end to end.
Here somebody else signs, whenever they get to it. `prepare_*` runs the same checks as the flows
and returns what the wallet has to sign, `*_state` says how far a transfer got, and `send_*` pushes
a signed Nimiq transaction. Each answers at once: none waits for a chain, and none needs a key
(`BridgeConfig.validate(require_keys=False)`). Calls to the EVM chain block, as in the flows.

The caller has to keep a user from signing a second transfer to a destination whose first is not
redeemed yet: both would carry the same nonce, and only one could ever be redeemed (§ 4.3).
"""

import logging
import struct
from dataclasses import dataclass
from typing import Any

from web3 import Web3
from web3.exceptions import TransactionNotFound
from web3.logs import DISCARD

from .address import bytes_to_nimiq_address, nimiq_address_to_bytes, validate_nimiq_address
from .bridge_monitor_client import BridgeMonitorError, ProofValidationError
from .bridge_tx_builder import serialize_path, signature_proof
from .burn_flow import BurnFlow, ReleaseProof
from .burn_tree import Burn
from .conversion import is_luna_amount
from .errors import (
    BridgeOrchestratorError,
    EvmClientError,
    NimiqClientError,
    TransactionRefusedError,
)
from .evm_burn import _hex
from .lock_flow import LockFlow
from .mint_tx_builder import serialize_lock_tx_content
from .nimiq_lock import normalize_tx_hash
from .nimiq_rpc_wallet_ws import NimiqWalletRPCError
from .nimiq_transaction import blake2b_hash, is_signed_by
from .retry import TransientError

logger = logging.getLogger(__name__)

#: How far a lock is. `unknown`: the node does not have it, so it is on its way, was never sent,
#: or is older than the history the node keeps. `mintable` is the only one that can be minted.
LOCK_PHASES = ("unknown", "failed", "included", "final", "mintable", "redeemed")

#: How far a burn is. `unknown` is as for a lock. `proven`: the relayer serves its proof, but the
#: Nimiq oracle does not hold it yet. `releasable` is the only one that can be released.
BURN_PHASES = (
    "unknown",
    "pending",
    "failed",
    "confirmed",
    "final",
    "proven",
    "releasable",
    "redeemed",
)

_LOCK_DATA = struct.Struct(">Q20sQ20s")
# Value, fee, validity start height, network id and flags, which follow the data.
_LOCK_AMOUNTS = struct.Struct(">QQIBB")
# A signature proof of one key: its type, the key, an empty Merkle path, the signature.
_PROOF_SIZE = 1 + 32 + 1 + 64
_EXTENDED = 1
_BRIDGE_ACCOUNT = 5

# Refusals of a transaction the node already has: sending it again changed nothing.
_ALREADY_SENT = ("already in mempool", "already included in chain")


class NotReadyError(BridgeOrchestratorError):
    """The transfer cannot be redeemed yet, or no more. Its state says which."""


class NonceError(BridgeOrchestratorError):
    """The signed lock does not carry its destination's next nonce. Sending it would lose it."""


@dataclass(frozen=True)
class SentLock:
    """A lock to the configured bridge, as the Nimiq node lists it."""

    tx_hash: str
    sender: str
    destination: str
    nonce: int
    value_luna: int
    block_number: int
    succeeded: bool


@dataclass(frozen=True)
class SentBurn:
    """A burn on the configured bridge, from its `TokensBurned` log."""

    tx_hash: str
    target: str
    nonce: int
    amount_luna: int
    block_number: int


class WalletFlow(BurnFlow, LockFlow):
    """Transfers signed elsewhere; methods of `BridgeOrchestrator`."""

    # ---- lock: signed on Nimiq ------------------------------------------------------------------

    async def prepare_lock(
        self, sender: str, evm_destination: str, value_luna: int
    ) -> dict[str, Any]:
        """What `sender` has to sign to lock `value_luna` for `evm_destination`."""
        if not is_luna_amount(value_luna):
            raise BridgeOrchestratorError(f"{value_luna!r} luna is not a Nimiq amount")
        destination = self._lock_destination(evm_destination)
        target = await self._lock_target()
        if destination == target.evm_bridge:
            raise BridgeOrchestratorError("A lock to the EVM bridge itself can never be minted")
        address = self._nimiq_address(sender)
        account = await self.nimiq_client.rpc_wallet.get_account(address)
        kind, balance = account.get("type"), int(account.get("balance", 0))
        if kind != "basic":
            raise BridgeOrchestratorError(f"{address} is of type {kind}, not a basic account")
        if balance < value_luna:
            raise BridgeOrchestratorError(
                f"{address} holds {balance} luna, less than the {value_luna} to lock"
            )
        nonce = await self.evm_client.get_mint_nonce(target.evm_bridge, destination) + 1
        head, policy = await self._head(), await self._policy()
        return {
            "sender": address,
            "bridge": bytes_to_nimiq_address(target.nimiq_bridge),
            "evm_chain_id": target.evm_chain_id,
            "evm_bridge": target.evm_bridge,
            "evm_recipient": destination,
            "nonce": nonce,
            "value_luna": value_luna,
            "validity_start_height": head,
            # From this block on it can no longer be included.
            "expires_at_block": head + int(policy["transactionValidityWindow"]),
        }

    async def send_lock(self, raw_tx: bytes) -> str:
        """Push a signed lock to the configured bridge; returns its hash.

        Resending the same bytes is harmless, but time may have passed since they were signed, and
        another lock may have been minted with their nonce. So the nonce is checked here again.

        Raises `NonceError` or `TransactionRefusedError` if it was not sent, and `NimiqClientError`
        if it may have been.
        """
        lock = self.read_lock(raw_tx)
        evm_bridge, _ = self._bridges()
        consumed = await self.evm_client.get_mint_nonce(evm_bridge, lock.destination)
        if lock.nonce != consumed + 1:
            raise NonceError(
                f"This lock carries the number {lock.nonce}, but the next one to mint is "
                f"{consumed + 1}. It was not sent, as it could never be minted."
            )
        await self._push(raw_tx)
        return lock.tx_hash

    def read_lock(self, raw_tx: bytes) -> SentLock:
        """The lock in a transaction that its sender signed, with a single key."""
        _, nimiq_bridge = self._bridges()
        size = _LOCK_DATA.size
        data, rest = raw_tx[45 : 45 + size], raw_tx[45 + size :]
        # Extended format, from a basic account, whose sender data is empty.
        if (
            raw_tx[:1] != bytes([_EXTENDED])
            or raw_tx[21:45] != b"\x00\x00" + nimiq_bridge + bytes([_BRIDGE_ACCOUNT, size])
            or len(rest) != _LOCK_AMOUNTS.size + 1 + _PROOF_SIZE
        ):
            raise BridgeOrchestratorError("This is not a lock to the configured bridge")
        sender = raw_tx[1:21]
        value, fee, start, network_id, flags = _LOCK_AMOUNTS.unpack_from(rest)
        content = serialize_lock_tx_content(
            sender, nimiq_bridge, data, value, fee, start, network_id
        )
        proof = rest[-_PROOF_SIZE:]
        public_key, signature = proof[1:33], proof[-64:]
        if rest[_LOCK_AMOUNTS.size :] != bytes([_PROOF_SIZE]) + signature_proof(
            public_key, signature
        ) or not is_signed_by(sender, content, public_key, signature):
            raise BridgeOrchestratorError("The lock is not signed by its sender")
        lock = self.parse_lock(
            {
                "hash": blake2b_hash(content).hex(),
                "from": bytes_to_nimiq_address(sender),
                "to": bytes_to_nimiq_address(nimiq_bridge),
                "value": value,
                "recipientData": data.hex(),
                "blockNumber": 0,
            }
        )
        if lock is None or flags != 0:
            raise BridgeOrchestratorError("This is not a lock to the configured bridge")
        return lock

    async def lock_state(self, tx_hash: str) -> dict[str, Any]:
        """How far the lock `tx_hash` is: its `phase`, one of `LOCK_PHASES`, and the heights
        that decide it."""
        tx_hash = normalize_tx_hash(tx_hash)
        head = await self._head()
        tx = await self._transaction(tx_hash)
        if tx is None:
            return {"phase": "unknown", "head": head}
        lock = self.parse_lock(tx)
        if lock is None:
            raise BridgeOrchestratorError("This transaction is not a lock to the configured bridge")
        state: dict[str, Any] = {
            "head": head,
            "sender": lock.sender,
            "destination": lock.destination,
            "nonce": lock.nonce,
            "value_luna": lock.value_luna,
            "block_number": lock.block_number,
        }
        if not lock.succeeded:
            return {**state, "phase": "failed"}

        evm_bridge, _ = self._bridges()
        consumed = await self.evm_client.get_mint_nonce(evm_bridge, lock.destination)
        _, _, oracle_address = await self.evm_client.get_bridge_binding(evm_bridge)
        oracle = await self.evm_client.get_oracle_state(oracle_address)
        policy = await self._policy()
        batch = int(policy["blocksPerBatch"])
        final_at = lock.block_number + -(
            (lock.block_number - int(policy["genesisBlockNumber"])) % -batch
        )
        mintable_at = oracle.stored_height_from(final_at)
        state |= {
            "last_nonce": consumed,
            "final_at": final_at,
            "mintable_at": mintable_at,
            "oracle_height": oracle.latest_height,
            # Until when a full node with the default `max_epochs_stored` serves the proof.
            "provable_until": oracle.epoch_end(final_at) + oracle.blocks_per_epoch,
        }
        if lock.nonce <= consumed:
            phase = "redeemed"
        elif head < final_at:
            phase = "included"
        elif head < mintable_at or oracle.latest_height < mintable_at:
            phase = "final"
        else:
            phase = "mintable"
        return {**state, "phase": phase}

    async def prepare_mint(self, tx_hash: str, sender: str) -> dict[str, Any]:
        """The call `sender`, the lock's destination, has to send to mint the lock `tx_hash`."""
        tx_hash = normalize_tx_hash(tx_hash)
        state = await self.lock_state(tx_hash)
        if state["phase"] != "mintable":
            raise NotReadyError(f"The lock cannot be minted: it is {state['phase']}")
        target = await self._lock_target()
        oracle = await self.evm_client.get_oracle_state(target.evm_oracle)
        await self.nimiq_client.connect()
        proven = await self._prove_lock(tx_hash, target, oracle)
        destination = await self._mint_destination(tx_hash, proven.lock, target)
        if Web3.to_checksum_address(sender) != destination:
            raise BridgeOrchestratorError(f"Only the lock's destination {destination} can mint it")
        try:
            await self.evm_client.get_lock_parser(
                target.evm_bridge, proven.parsed.version, proven.parsed.block_number
            )
            call = await self._mint_call(target, proven, oracle)
            await self.evm_client.preflight_mint(target.evm_bridge, call, destination)
        except EvmClientError as e:
            raise BridgeOrchestratorError(f"The lock cannot be minted: {e}") from e
        return self._evm_call(
            target.evm_bridge, destination, "mint", call.args(), nonce=proven.lock.nonce
        )

    # ---- burn: signed on the EVM chain ----------------------------------------------------------

    async def prepare_burn(self, burner: str, nimiq_target: str, amount_luna: int) -> dict:
        """The call `burner` has to send to burn `amount_luna` for `nimiq_target`."""
        if not is_luna_amount(amount_luna):
            raise BridgeOrchestratorError(f"{amount_luna!r} luna is not a Nimiq amount")
        address = self._nimiq_address(nimiq_target)
        await self._require_basic_target(address)
        evm_bridge = await self._burn_target()
        burner = Web3.to_checksum_address(burner)
        balance = await self.evm_client.get_token_balance(
            evm_bridge, self._load_abi("EvmBridge.json"), burner
        )
        if balance < amount_luna:
            raise BridgeOrchestratorError(
                f"{burner} holds {balance} luna of wNIM, less than the {amount_luna} to burn"
            )
        nonce = await self.nimiq_client.get_bridge_nonce(address) + 1
        return {
            **self._evm_call(
                evm_bridge,
                burner,
                "burn",
                [nimiq_address_to_bytes(address), nonce, amount_luna],
                nonce=nonce,
            ),
            "target": address,
            "amount_luna": amount_luna,
        }

    async def burn_state(self, tx_hash: str, nimiq_target: str | None = None) -> dict[str, Any]:
        """How far the burn `tx_hash` is: its `phase`, one of `BURN_PHASES`, and what it burned.

        A contract wallet can burn several times in one transaction. Of those, the one to
        `nimiq_target` that is released next is meant.
        """
        tx_hash = "0x" + normalize_tx_hash(tx_hash)
        eth = self.evm_client._require_web3().eth
        try:
            receipt = eth.get_transaction_receipt(tx_hash)
        except TransactionNotFound:
            try:
                eth.get_transaction(tx_hash)
            except TransactionNotFound:
                return {"phase": "unknown"}
            return {"phase": "pending"}
        state: dict[str, Any] = {"block_number": int(receipt["blockNumber"])}
        if receipt["status"] != 1:
            return {**state, "phase": "failed"}

        evm_bridge, _ = self._bridges()
        contract = self.evm_client._bridge(evm_bridge)
        burns = self._burns_of(contract.events.TokensBurned().process_receipt(receipt, DISCARD))
        if nimiq_target is not None:
            wanted = self._nimiq_address(nimiq_target)
            burns = [burn for burn in burns if burn.target == wanted]
        if not burns:
            raise BridgeOrchestratorError(
                "This transaction burned nothing on the configured bridge"
            )
        last_nonce = await self.nimiq_client.get_bridge_nonce(burns[0].target)
        burns = [burn for burn in burns if burn.target == burns[0].target]
        burn = next(
            (b for b in sorted(burns, key=lambda b: b.nonce) if b.nonce > last_nonce), burns[-1]
        )
        state |= {
            "burner": self._burner_of(contract, receipt, burn),
            "target": burn.target,
            "nonce": burn.nonce,
            "amount_luna": burn.amount_luna,
            "last_nonce": last_nonce,
        }
        if burn.nonce <= last_nonce:
            return {**state, "phase": "redeemed"}
        state["finalized_block"] = int(eth.get_block("finalized")["number"])
        if state["finalized_block"] < state["block_number"]:
            return {**state, "phase": "confirmed"}
        try:
            proofs = await self.monitor_client.get_proofs(tx_hash, max_attempts=1)
        except (BridgeMonitorError, ProofValidationError, TransientError) as e:
            logger.debug(f"No proof for burn {tx_hash} yet: {e}")
            return {**state, "phase": "final"}
        wanted_fields = (nimiq_address_to_bytes(burn.target), burn.nonce)
        for served in proofs:
            try:
                record = Burn.parse(served.record)
            except ValueError:
                continue
            if (record.target, record.nonce) == wanted_fields:
                proof = ReleaseProof(served.record, served.path, served.oracle_index)
                held = await self._oracle_holds(proof)
                return {**state, "phase": "releasable" if held else "proven"}
        return {**state, "phase": "final"}

    async def prepare_release(self, tx_hash: str, nimiq_target: str) -> dict[str, Any]:
        """What `nimiq_target` has to sign to release the burn `tx_hash`. The proof is checked
        against the Nimiq oracle, so it does not rest on the relayer."""
        tx_hash = "0x" + normalize_tx_hash(tx_hash)
        address = self._nimiq_address(nimiq_target)
        target = nimiq_address_to_bytes(address)
        evm_bridge, nimiq_bridge = self._bridges()
        on_chain = await self.nimiq_client.get_bridge_nonce(address)

        def choose(records: list[bytes]) -> int:
            return self._choose_burn(tx_hash, records, target, nimiq_bridge, evm_bridge, on_chain)

        try:
            proof = await self._relayer_proof(tx_hash, choose, 3, 2.0, fetch_attempts=1)
        except (BridgeMonitorError, TransientError) as e:
            raise NotReadyError(f"The burn cannot be released yet: {e}") from e
        burn = Burn.parse(proof.record)
        return {
            "bridge": bytes_to_nimiq_address(nimiq_bridge),
            "recipient": address,
            "burn_record": proof.record.hex(),
            "merkle_proof": serialize_path(list(proof.path)).hex(),
            "oracle_state_index": proof.oracle_index,
            "validity_start_height": await self._head(),
            "nonce": burn.nonce,
            "amount_luna": burn.amount_luna,
        }

    async def send_release(self, raw_tx: bytes) -> str:
        """Push a signed release from the configured bridge; as `send_lock`."""
        _, nimiq_bridge = self._bridges()
        if raw_tx[:22] != bytes([_EXTENDED]) + nimiq_bridge + bytes([_BRIDGE_ACCOUNT]):
            raise BridgeOrchestratorError("This is not a release from the configured bridge")
        return await self._push(raw_tx)

    # ---- the bridge's transfers, whoever made them ----------------------------------------------

    async def list_locks(self, count: int, start_at: str | None = None) -> list[dict[str, Any]]:
        """The Nimiq bridge's latest `count` transactions before `start_at`, newest first, as the
        node serves them; `parse_lock` reads the locks among them. Needs `index_history`."""
        _, nimiq_bridge = self._bridges()
        return await self.nimiq_client.rpc_wallet.get_transactions_by_address(
            bytes_to_nimiq_address(nimiq_bridge), count, start_at
        )

    def parse_lock(self, tx: dict[str, Any]) -> SentLock | None:
        """`tx`, as the Nimiq node serves it, if it is a lock this bridge can mint."""
        evm_bridge, nimiq_bridge = self._bridges()
        data = bytes.fromhex(str(tx.get("recipientData") or "").removeprefix("0x"))
        if len(data) != _LOCK_DATA.size or nimiq_address_to_bytes(tx["to"]) != nimiq_bridge:
            return None
        nonce, destination, chain_id, bridge = _LOCK_DATA.unpack(data)
        if chain_id != self.evm_client.chain_id or "0x" + bridge.hex() != evm_bridge:
            return None
        return SentLock(
            tx_hash=normalize_tx_hash(str(tx["hash"])),
            sender=self._nimiq_address(tx["from"]),
            destination=Web3.to_checksum_address(destination),
            nonce=nonce,
            value_luna=int(tx["value"]),
            block_number=int(tx["blockNumber"]),
            succeeded=tx.get("executionResult") is not False,
        )

    def list_burns(self, from_block: int, to_block: int) -> list[SentBurn]:
        """The burns on the EVM bridge in a range of blocks, oldest first."""
        evm_bridge, _ = self._bridges()
        event = self.evm_client._bridge(evm_bridge).events.TokensBurned()
        return self._burns_of(event.get_logs(from_block=from_block, to_block=to_block))

    def burner_of(self, burn: SentBurn) -> str:
        """Whose wNIM `burn` burned, which its own log does not say."""
        evm_bridge, _ = self._bridges()
        receipt = self.evm_client._require_web3().eth.get_transaction_receipt("0x" + burn.tx_hash)
        return self._burner_of(self.evm_client._bridge(evm_bridge), receipt, burn)

    # ---- single transactions ----------------------------------------------------------------------

    async def nimiq_transaction_state(self, tx_hash: str) -> str:
        """`unknown`, `included` or `failed`."""
        tx = await self._transaction(normalize_tx_hash(tx_hash))
        if tx is None:
            return "unknown"
        return "failed" if tx.get("executionResult") is False else "included"

    def evm_transaction_state(self, tx_hash: str) -> str:
        """`unknown`, `pending`, `included` or `failed`."""
        eth = self.evm_client._require_web3().eth
        tx_hash = "0x" + normalize_tx_hash(tx_hash)
        try:
            return "included" if eth.get_transaction_receipt(tx_hash)["status"] == 1 else "failed"
        except TransactionNotFound:
            pass
        try:
            eth.get_transaction(tx_hash)
        except TransactionNotFound:
            return "unknown"
        return "pending"

    # ---- helpers ----------------------------------------------------------------------------------

    @staticmethod
    def _nimiq_address(address: str) -> str:
        """`address` in the one form the comparisons here use."""
        if not validate_nimiq_address(address):
            raise BridgeOrchestratorError(f"Invalid Nimiq address: {address}")
        return bytes_to_nimiq_address(nimiq_address_to_bytes(address))

    async def _head(self) -> int:
        return await self.nimiq_client.rpc_wallet.get_block_number()

    async def _policy(self) -> dict[str, Any]:
        return await self.nimiq_client.rpc_wallet.get_policy_constants()

    async def _transaction(self, tx_hash: str) -> dict[str, Any] | None:
        tx = await self.nimiq_client.rpc_wallet.get_transaction_by_hash(tx_hash)
        return tx if tx and tx.get("blockNumber") is not None else None

    async def _push(self, raw_tx: bytes) -> str:
        try:
            sent = await self.nimiq_client.rpc_wallet.push_transaction(raw_tx.hex())
        except TransactionRefusedError as e:
            if any(known in str(e) for known in _ALREADY_SENT):
                # The caller knows its hash; the node does not repeat it.
                return ""
            raise
        except NimiqWalletRPCError as e:
            raise NimiqClientError(f"The Nimiq node failed to send it: {e}") from e
        return normalize_tx_hash(str(sent))

    def _evm_call(
        self, evm_bridge: str, sender: str, function: str, args: list, **extra: Any
    ) -> dict[str, Any]:
        contract = self.evm_client._bridge(evm_bridge)
        return {
            "chain_id": self.evm_client.chain_id,
            "from": sender,
            "to": contract.address,
            "data": contract.encode_abi(function, args=args),
            **extra,
        }

    def _burns_of(self, logs: Any) -> list[SentBurn]:
        return [
            SentBurn(
                tx_hash=normalize_tx_hash(_hex(log["transactionHash"])),
                target=bytes_to_nimiq_address(bytes(log["args"]["to"])),
                nonce=int(log["args"]["nimiq_nonce"]),
                amount_luna=int(log["args"]["amount"]),
                block_number=int(log["blockNumber"]),
            )
            for log in logs
            if log["address"].lower() == self._bridges()[0]
        ]

    @staticmethod
    def _burner_of(contract: Any, receipt: Any, burn: SentBurn) -> str:
        """The token transfer to nobody that goes with the burn names its owner. The transaction's
        sender need not be it: a contract wallet's burns are sent by others."""
        for log in contract.events.Transfer().process_receipt(receipt, DISCARD):
            args = log["args"]
            if (
                log["address"] == contract.address
                and int(args["to"], 16) == 0
                and int(args["value"]) == burn.amount_luna
            ):
                return str(args["from"])
        return str(receipt["from"])
