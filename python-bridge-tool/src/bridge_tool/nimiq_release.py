"""Nimiq side of the burn direction: deploying the oracle and bridge, and releasing burns."""

import logging
from collections.abc import Callable
from dataclasses import dataclass

from .address import bytes_to_nimiq_address, nimiq_address_to_bytes
from .chain_config import NIMIQ_ORACLE_HASH_ALGORITHM
from .config import BridgeConfig
from .creation_tx_builder import (
    ACCOUNT_BRIDGE,
    ACCOUNT_ORACLE,
    bridge_creation_data,
    build_signed_creation,
    oracle_creation_data,
)
from .errors import NimiqClientError, TransactionRefusedError
from .nimiq_rpc_wallet_ws import NimiqWalletRPC, NimiqWalletRPCError
from .nimiq_transaction import private_key_to_public_key, public_key_to_address

logger = logging.getLogger(__name__)

# Core's `Policy::ORACLE_SLOT_DEPOSIT`, in Luna: what an oracle deposits per slot. Withdrawing the
# oracle, in steps of at most 50 slots, returns it.
ORACLE_SLOT_DEPOSIT = 100_000_000
# Core's `Policy::ORACLE_MAX_HASH_COUNT`: the most slots an oracle can have.
ORACLE_MAX_HASH_COUNT = 500

# What `init` pays to create the Nimiq contracts, in luna: each account's initial balance and its
# creation's fee. The oracle's balance is its deposit, `ORACLE_SLOT_DEPOSIT` per slot.
ORACLE_CREATION_FEE = 1
BRIDGE_CREATION_VALUE = 1_000_000
BRIDGE_CREATION_FEE = 0


def oracle_creation_value(hash_count: int) -> int:
    """The deposit an oracle of `hash_count` slots makes. Withdrawing the oracle returns it."""
    return hash_count * ORACLE_SLOT_DEPOSIT


def contracts_creation_cost(hash_count: int) -> int:
    """What `init` pays to create an oracle of `hash_count` slots and its bridge."""
    return (
        oracle_creation_value(hash_count)
        + ORACLE_CREATION_FEE
        + BRIDGE_CREATION_VALUE
        + BRIDGE_CREATION_FEE
    )


# IncomingOracleTransactionData::Update, and AnyHash's binary tag for Blake2b.
_ORACLE_UPDATE = 0
_BLAKE2B_TAG = 1
_CONTRACT_CREATION_FLAG = 0b1
_HISTORY_PAGE = 500
# The node's `MAX_ORACLE_SLOTS_PER_CALL`.
_SLOTS_PER_CALL = 1000
_SNAPSHOT_ATTEMPTS = 3


@dataclass(frozen=True)
class OracleState:
    """The oracle as consensus holds it: every slot, zero if never written, and the index
    ordering them."""

    hash_count: int
    slots: list[bytes]
    latest_index: int | None


def _hash_bytes(value) -> bytes:
    """An `AnyHash` as JSON-RPC serves it, `{"algorithm": ..., "hash": hex}`, or bare hex."""
    raw = value.get("hash", "") if isinstance(value, dict) else value
    return bytes.fromhex(str(raw).removeprefix("0x"))


def _varint(data: bytes, at: int) -> tuple[int, int]:
    value = shift = 0
    while True:
        if at >= len(data):
            raise ValueError("truncated varint")
        byte = data[at]
        value |= (byte & 0x7F) << shift
        at += 1
        if not byte & 0x80:
            return value, at
        shift += 7


def parse_oracle_update(recipient_data: bytes) -> list[bytes] | None:
    """The values an oracle `Update` writes, or None for any other oracle transaction.

    Postcard: the variant, the hash count, then each `AnyHash` as its tag and 32 bytes. The
    signature proof that follows is not needed.
    """
    variant, at = _varint(recipient_data, 0)
    if variant != _ORACLE_UPDATE:
        return None
    count, at = _varint(recipient_data, at)
    hashes = []
    for _ in range(count):
        if at + 33 > len(recipient_data):
            raise ValueError("truncated oracle update")
        if recipient_data[at] != _BLAKE2B_TAG:
            raise ValueError(f"oracle update with a non-Blake2b hash (tag {recipient_data[at]})")
        hashes.append(recipient_data[at + 1 : at + 33])
        at += 33
    return hashes


class NimiqReleaseMixin:
    """Burn-direction methods of `NimiqClient`."""

    config: BridgeConfig
    private_key: str
    oracle_contract: str | None
    bridge_contract: str | None
    rpc_wallet: NimiqWalletRPC
    nimiq_network_id: int

    async def _create_contract(
        self,
        kind: str,
        account_type: int,
        recipient_data: bytes,
        value: int,
        fee: int,
        on_sent: Callable[[str], None] | None,
    ) -> str:
        """Sign the creation of a `kind` account with this tool's key, send it raw, wait until a
        macro block confirms it, and return the account's address. The node only relays it."""
        creation = build_signed_creation(
            sender_private_key_hex=self.private_key,
            recipient_type=account_type,
            recipient_data=recipient_data,
            value_luna=value,
            fee_luna=fee,
            validity_start_height=await self.rpc_wallet.get_block_number(),
            network_id=self.nimiq_network_id,
        )
        tx_hash = creation.hash.hex()
        address = bytes_to_nimiq_address(creation.contract)
        sent = await self.rpc_wallet.send_raw_transaction(creation.transaction.hex())
        if on_sent is not None:
            on_sent(tx_hash)
        if str(sent).lower().removeprefix("0x") != tx_hash:
            raise NimiqClientError(
                f"The node names the {kind} creation {sent}, but its hash is {tx_hash}"
            )
        logger.info(f"{kind.capitalize()} creation sent: {tx_hash}, creating {address}")
        await self.rpc_wallet.wait_for_transaction_confirmation(tx_hash)
        # A creation that fails is still included, and creates nothing.
        account = await self.rpc_wallet.get_account(address)
        if not isinstance(account, dict) or account.get("type") != kind:
            raise NimiqClientError(f"{tx_hash} is confirmed, but {address} holds no {kind}")
        logger.info(f"{kind.capitalize()} contract address: {address}")
        return address

    def _own_address(self) -> bytes:
        return public_key_to_address(private_key_to_public_key(self.private_key))

    async def deploy_oracle_contract(
        self,
        hash_count: int = ORACLE_MAX_HASH_COUNT,
        on_sent: Callable[[str], None] | None = None,
    ) -> str:
        """
        Create a Blake2b oracle owned by this tool's key.

        Args:
            hash_count: Ring-buffer capacity — how many history roots the
                oracle retains before the oldest is evicted, at most
                `ORACLE_MAX_HASH_COUNT`. The creation deposits
                `ORACLE_SLOT_DEPOSIT` per slot, which withdrawing the oracle
                returns in steps of at most 50 slots.
            on_sent: Given the creation's hash once it is sent, before the wait for its
                macro block, so that one interrupted or timed out can still be found

        Returns:
            The oracle's address

        Raises:
            NimiqClientError: If deployment fails
        """
        try:
            logger.info("Deploying Oracle contract")
            data = oracle_creation_data(
                self._own_address(), hash_count, NIMIQ_ORACLE_HASH_ALGORITHM
            )
            return await self._create_contract(
                "oracle",
                ACCOUNT_ORACLE,
                data,
                oracle_creation_value(hash_count),
                ORACLE_CREATION_FEE,
                on_sent,
            )
        except Exception as e:
            logger.error(f"Failed to deploy Oracle contract: {e}", exc_info=True)
            raise NimiqClientError(f"Oracle deployment failed: {e}") from e

    async def deploy_bridge_contract(
        self,
        oracle_address: str,
        chain_config: str,
        source_chain_id: int,
        on_sent: Callable[[str], None] | None = None,
    ) -> str:
        """
        Create a bridge owned by this tool's key that proves against `oracle_address`.

        Args:
            oracle_address: Address of the deployed Oracle contract
            chain_config: Serialized ChainConfig as hex string
            source_chain_id: The EVM chain whose burns it releases, as `chain_config` names it
            on_sent: Given the creation's hash once it is sent, as for the oracle

        Returns:
            The bridge's address

        Raises:
            NimiqClientError: If deployment fails
        """
        try:
            logger.info(f"Deploying Bridge contract with Oracle: {oracle_address}")
            data = bridge_creation_data(
                self._own_address(),
                nimiq_address_to_bytes(oracle_address),
                source_chain_id,
                bytes.fromhex(chain_config.lower().removeprefix("0x")),
            )
            return await self._create_contract(
                "bridge", ACCOUNT_BRIDGE, data, BRIDGE_CREATION_VALUE, BRIDGE_CREATION_FEE, on_sent
            )
        except Exception as e:
            logger.error(f"Failed to deploy Bridge contract: {e}", exc_info=True)
            raise NimiqClientError(f"Bridge deployment failed: {e}") from e

    async def get_bridge_nonce(self, target: str) -> int:
        """The last release nonce the bridge consumed for `target`; the next release takes +1."""
        if not self.bridge_contract:
            raise NimiqClientError("nimiq_bridge_address is not configured")
        return await self.rpc_wallet.get_bridge_nonce(self.bridge_contract, target)

    async def get_oracle_entry(self, index: int) -> bytes | None:
        """The current value of the slot `index` was written to, or None if it is not written yet.

        A release's path must fold to exactly this value (§ 4.1).
        """
        if not self.oracle_contract:
            raise NimiqClientError("nimiq_oracle_address is not configured")
        try:
            return _hash_bytes(await self.rpc_wallet.get_oracle_entry(self.oracle_contract, index))
        except NimiqWalletRPCError as e:
            if "not been written" in str(e) or "no data" in str(e).lower():
                return None
            raise

    async def _oracle_header(self) -> tuple[int, int | None]:
        """The oracle's slot count and newest index, None before the first write."""
        account = await self.rpc_wallet.get_account(self.oracle_contract)
        if not isinstance(account, dict) or account.get("type") != "oracle":
            raise NimiqClientError(f"{self.oracle_contract} is not an oracle account")
        latest = account.get("latestIndex")
        return int(account["hashCount"]), None if latest is None else int(latest)

    async def get_oracle_state(self) -> OracleState:
        """Every slot of the oracle and its newest index.

        The slots take a call per 1000, so a write landing meanwhile would mix two states: the
        header is read again after them, and the read repeated until it did not move.
        """
        if not self.oracle_contract:
            raise NimiqClientError("nimiq_oracle_address is not configured")
        for _ in range(_SNAPSHOT_ATTEMPTS):
            hash_count, latest = await self._oracle_header()
            slots: list[bytes] = []
            for start in range(0, hash_count, _SLOTS_PER_CALL):
                count = min(_SLOTS_PER_CALL, hash_count - start)
                values = await self.rpc_wallet.get_oracle_slots(self.oracle_contract, start, count)
                slots.extend(_hash_bytes(value) for value in values)
            if await self._oracle_header() == (hash_count, latest):
                return OracleState(hash_count, slots, latest)
        raise NimiqClientError(
            f"The oracle {self.oracle_contract} kept changing while its slots were read"
        )

    async def get_oracle_writes(self) -> list[bytes]:
        """Every value written to the oracle, oldest first, from its `Update` transactions.

        This is the oracle's history as consensus applied it, so a self-relayed proof needs no
        relayer, but it needs a node with `index_history`. The caller checks the replay against
        the oracle's current state.
        """
        if not self.oracle_contract:
            raise NimiqClientError("nimiq_oracle_address is not configured")
        oracle = self.oracle_contract.replace(" ", "").upper()
        transactions: list[dict] = []
        start_at = None
        while True:
            page = await self.rpc_wallet.get_transactions_by_address(
                self.oracle_contract, _HISTORY_PAGE, start_at
            )
            transactions.extend(page)
            if len(page) < _HISTORY_PAGE:
                break
            start_at = page[-1]["hash"]
        writes = []
        # The RPC lists the newest first.
        for tx in reversed(transactions):
            if (
                str(tx.get("to", "")).replace(" ", "").upper() != oracle
                or not tx.get("executionResult", True)
                or int(tx.get("flags", 0)) & _CONTRACT_CREATION_FLAG
            ):
                continue
            data = bytes.fromhex(str(tx.get("recipientData") or "").removeprefix("0x"))
            hashes = parse_oracle_update(data) if data else None
            if hashes:
                writes.extend(hashes)
        return writes

    async def send_release(self, transaction: bytes) -> str:
        """Broadcast a signed release. Raises `TransactionRefusedError` if the node refused it."""
        try:
            return await self.rpc_wallet.push_transaction(transaction.hex())
        except TransactionRefusedError:
            raise
        except Exception as e:
            raise NimiqClientError(f"Failed to send the release: {e}") from e
