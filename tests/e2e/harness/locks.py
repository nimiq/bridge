"""Lock-direction helpers that go past the CLI.

`lock_data` reads a lock's recipient data back from the chain, apart from the
tool that wrote it. `send_lock` makes a lock with recipient data of the
caller's choosing, which the CLI would refuse to make, and `mint_call` builds a
lock's mint arguments as the CLI builds them, without its checks before it
mints, so a scenario can ask the EVM bridge itself and show that the contract
refuses it too. `oracle_ring` finds where the EVM oracle stores a header and
the ring segment to its slot, for a mint the CLI cannot build, such as one
against a fabricated header. All go through the bridge-tool library rather
than the CLI, which is the code under test and exposes none of them.
"""

import asyncio
from dataclasses import dataclass
from pathlib import Path

from web3 import Web3

from bridge_tool.address import eth_address_to_bytes, nimiq_address_to_bytes
from bridge_tool.config import BridgeConfig
from bridge_tool.mint_tx_builder import (
    build_lock_recipient_data,
    build_signed_lock_transaction,
)
from bridge_tool.nimiq_lock import normalize_tx_hash
from bridge_tool.nimiq_rpc_wallet_ws import NimiqWalletRPC
from bridge_tool.orchestrator import BridgeOrchestrator
from bridge_tool.evm_mint import MintCall

from . import stack
from .configgen import NIMIQ_NETWORK_ID
from .probes import NimiqProbe


@dataclass(frozen=True)
class LockData:
    """A lock's 56-byte recipient data: the nonce, the destination, and the EVM
    chain and bridge that may mint it."""

    nonce: int
    destination: str
    evm_chain_id: int
    evm_bridge: str


def lock_data(nimiq: NimiqProbe, tx_hash: str) -> LockData:
    raw = bytes.fromhex(
        str(nimiq.transaction(tx_hash)["recipientData"]).removeprefix("0x")
    )
    assert len(raw) == 56, f"lock {tx_hash} carries {len(raw)} bytes of recipient data"
    return LockData(
        nonce=int.from_bytes(raw[:8], "big"),
        destination=Web3.to_checksum_address(raw[8:28]),
        evm_chain_id=int.from_bytes(raw[28:36], "big"),
        evm_bridge=Web3.to_checksum_address(raw[36:]),
    )


def send_lock(
    nimiq_key: str, nimiq_bridge: str, data: LockData, value_luna: int
) -> str:
    """Lock `value_luna` from `nimiq_key` with `data` as its recipient data, and
    wait until a macro block covers it. Returns the lock's hash."""

    async def _send() -> str:
        rpc = NimiqWalletRPC(stack.NIMIQ_WS)
        raw, tx_hash, _ = build_signed_lock_transaction(
            sender_private_key_hex=nimiq_key,
            recipient_address=nimiq_address_to_bytes(nimiq_bridge),
            recipient_data=build_lock_recipient_data(
                data.nonce,
                eth_address_to_bytes(data.destination),
                data.evm_chain_id,
                eth_address_to_bytes(data.evm_bridge),
            ),
            value_luna=value_luna,
            fee_luna=0,
            validity_start_height=await rpc.get_block_number(),
            network_id=NIMIQ_NETWORK_ID,
        )
        sent = normalize_tx_hash(str(await rpc.send_raw_transaction(raw.hex())))
        if sent != tx_hash.hex():
            raise AssertionError(f"the node reported {sent} for lock {tx_hash.hex()}")
        await rpc.wait_for_transaction_in_macro_block(tx_hash.hex())
        return tx_hash.hex()

    return asyncio.run(_send())


def oracle_ring(
    config_path: Path, evm_oracle: str, height: int, block_hash: bytes
) -> tuple[int, list[bytes]]:
    """The index at which `evm_oracle` stores the header of `height`, which must
    hash to `block_hash`, and the ring segment from it to the slot's current
    value: what `mint` needs besides the lock and its history proof."""

    async def _build() -> tuple[int, list[bytes]]:
        config = BridgeConfig.from_file(str(config_path))
        async with BridgeOrchestrator(config) as orchestrator:
            client = orchestrator.evm_client
            state = await client.wait_for_oracle_height(evm_oracle, height)
            index = state.index_for_height(height)
            ring = await client.build_ring(evm_oracle, state, index, block_hash, height)
            return index, ring

    return asyncio.run(_build())


def mint_call(config_path: Path, tx_hash: str) -> MintCall:
    """The arguments of `mint` for the lock `tx_hash`, built as the CLI with
    `config_path` builds them, but without its checks before it mints: that the
    lock names this bridge, takes its destination's next nonce and has a lock
    parser."""

    async def _build() -> MintCall:
        config = BridgeConfig.from_file(str(config_path))
        async with BridgeOrchestrator(config) as orchestrator:
            return await orchestrator.build_mint_call(tx_hash)

    return asyncio.run(_build())
