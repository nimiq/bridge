"""EVM side of the lock direction: mint nonces, the EVM oracle's ring and minting wNIM."""

import asyncio
import logging
from dataclasses import dataclass

from eth_account.messages import encode_typed_data
from eth_account.signers.local import LocalAccount
from web3 import Web3
from web3.exceptions import BadFunctionCallOutput, ContractLogicError
from web3.logs import DISCARD

from .abi import load_abi
from .config import BridgeConfig
from .errors import EvmClientError
from .lock_proof import (
    HeaderFormat,
    HistoryProof,
    SlotWrite,
    ring_fold,
    ring_indices,
    ring_segment,
)

logger = logging.getLogger(__name__)

# Blocks per `eth_getLogs` call; matches the relayer's MAX_BLOCK_RANGE.
RING_SCAN_CHUNK = 1_000

_SUBMITTED_TOPIC = Web3.keccak(text="Submitted(uint256,uint32,bytes32,bytes32)")


def mint_authorization_typed_data(chain_id: int, bridge: str, leaf: bytes) -> dict:
    """The EIP-712 `MintAuthorization(bytes32 leaf)` a destination signs for a sponsor."""
    return {
        "domain": {
            "name": "Nimiq Bridge",
            "version": "1",
            "chainId": chain_id,
            "verifyingContract": Web3.to_checksum_address(bridge),
        },
        "types": {"MintAuthorization": [{"name": "leaf", "type": "bytes32"}]},
        "message": {"leaf": leaf},
    }


def mint_authorization_digest(chain_id: int, bridge: str, leaf: bytes) -> bytes:
    """The digest the destination signs; `EvmBridge.mintAuthorizationDigest(leaf)`."""
    typed = mint_authorization_typed_data(chain_id, bridge, leaf)
    message = encode_typed_data(typed["domain"], typed["types"], typed["message"])
    return bytes(Web3.keccak(b"\x19" + message.version + message.header + message.body))


def _preflight(fn, sender: str) -> None:
    """Run a mint call as an `eth_call` from `sender`, so a revert costs no gas."""
    try:
        fn.call({"from": sender})
    except ContractLogicError as e:
        raise EvmClientError(f"Mint pre-flight reverted: {e}") from e


@dataclass(frozen=True)
class OracleState:
    """The EVM oracle as of one EVM block."""

    block_number: int
    anchor_height: int
    header_interval: int
    window: int
    next_index: int
    latest_height: int
    blocks_per_epoch: int

    def index_for_height(self, height: int) -> int:
        """The global index of the header at `height`: headers are `header_interval` apart
        from the anchor, which itself is not stored. That is a whole number of batches: one to
        store every macro block, an epoch's to store only the election blocks."""
        offset = height - self.anchor_height
        if offset <= 0 or offset % self.header_interval:
            raise EvmClientError(
                f"Block {height} is not a header the oracle stores after its anchor "
                f"{self.anchor_height}, one every {self.header_interval} blocks; a lock from "
                "before the anchor cannot be minted"
            )
        return offset // self.header_interval - 1

    def stored_height_from(self, height: int) -> int:
        """The first height the oracle stores at or after the macro block `height`: that block,
        or where the oracle stores only some, the next one it stores; where it stores only the
        election blocks, the one that closes `height`'s epoch."""
        return self._round_up(height, self.header_interval)

    def epoch_end(self, height: int) -> int:
        """The election block that closes `height`'s epoch. The anchor is an election block, so
        epochs are counted from it."""
        return self._round_up(height, self.blocks_per_epoch)

    def is_election_block(self, height: int) -> bool:
        return (height - self.anchor_height) % self.blocks_per_epoch == 0

    def _round_up(self, height: int, step: int) -> int:
        offset = height - self.anchor_height
        return self.anchor_height + -(-offset // step) * step


@dataclass(frozen=True)
class MintCall:
    """The arguments of `EvmBridge.mint`, without the signature."""

    proof: HistoryProof
    header: bytes
    index: int
    ring: list[bytes]

    def args(self) -> list:
        p = self.proof
        mmr_proof = (p.mmr_size, p.leaf_index, list(p.nodes))
        return [p.historic_transaction, mmr_proof, self.header, self.index, self.ring]


class EvmMintMixin:
    """Lock-direction methods of `EvmClient`."""

    config: BridgeConfig
    web3: Web3 | None
    account: LocalAccount | None

    def _contract(self, address: str, abi_file: str):
        if self.web3 is None:
            raise EvmClientError("Web3 instance is not initialized")
        return self.web3.eth.contract(
            address=self.web3.to_checksum_address(address), abi=load_abi(abi_file)
        )

    def _bridge(self, address: str):
        return self._contract(address, "EvmBridge.json")

    def _oracle(self, address: str):
        return self._contract(address, "EvmOracle.json")

    async def get_bridge_binding(self, bridge_address: str) -> tuple[bytes, int, str]:
        """The Nimiq bridge address and network id the EVM bridge accepts locks from, and the
        oracle it mints against."""
        f = self._bridge(bridge_address).functions
        nimiq_bridge = bytes.fromhex(f.nimiqBridgeAddress().call()[2:])
        return (
            nimiq_bridge,
            int(f.nimiqNetworkId().call()),
            Web3.to_checksum_address(f.oracle().call()),
        )

    async def get_mint_nonce(self, bridge_address: str, destination: str) -> int:
        """The last mint nonce `destination` consumed; its next lock must carry this plus one."""
        contract = self._bridge(bridge_address)
        return int(contract.functions.mintNonces(Web3.to_checksum_address(destination)).call())

    async def get_oracle_state(self, oracle_address: str) -> OracleState:
        contract = self._oracle(oracle_address)
        assert self.web3 is not None
        block = int(self.web3.eth.block_number)
        f = contract.functions
        try:
            header_interval = int(f.headerInterval().call(block_identifier=block))
            blocks_per_epoch = int(f.blocksPerEpoch().call(block_identifier=block))
        except (ContractLogicError, BadFunctionCallOutput) as e:
            raise EvmClientError(
                f"The EVM oracle {oracle_address} does not answer its header interval or epoch "
                "length: it is no EvmOracle, or one deployed before oracles took a header "
                f"interval, which has to be redeployed ({e})"
            ) from e
        return OracleState(
            block_number=block,
            anchor_height=int(f.anchorHeight().call(block_identifier=block)),
            header_interval=header_interval,
            window=int(f.windowSize().call(block_identifier=block)),
            next_index=int(f.nextIndex().call(block_identifier=block)),
            latest_height=int(f.latestHeight().call(block_identifier=block)),
            blocks_per_epoch=blocks_per_epoch,
        )

    async def get_header_format(self, oracle_address: str, version: int) -> HeaderFormat:
        """The format the EVM oracle holds for header version `version`, which the bridge reads
        a header of that version with."""
        contract = self._oracle(oracle_address)
        try:
            fields = contract.functions.headerFormat(version).call()
        except ContractLogicError as e:
            raise EvmClientError(
                f"The EVM oracle has no format for header version {version} yet"
            ) from e
        return HeaderFormat(*(int(v) for v in fields))

    async def get_lock_parser(self, bridge_address: str, version: int, height: int) -> str:
        """The parser the EVM bridge reads the locks of a header of protocol `version` at block
        `height` with: the parser of the version their records were written under."""
        contract = self._bridge(bridge_address)
        try:
            return str(contract.functions.lockParserFor(version, height).call())
        except ContractLogicError as e:
            raise EvmClientError(
                f"The EVM bridge has no lock parser for the history of block {height} "
                f"(header version {version}) yet"
            ) from e

    async def wait_for_oracle_height(
        self,
        oracle_address: str,
        height: int,
        max_attempts: int = 60,
        delay: float = 10.0,
    ) -> OracleState:
        """Wait until the EVM oracle has stored the macro header at `height`."""
        for attempt in range(1, max_attempts + 1):
            state = await self.get_oracle_state(oracle_address)
            if state.latest_height >= height:
                return state
            logger.info(
                f"EVM oracle at height {state.latest_height}, need {height}; "
                f"waiting (attempt {attempt}/{max_attempts})"
            )
            if attempt < max_attempts:
                await asyncio.sleep(delay)
        raise EvmClientError(
            f"The EVM oracle did not reach block {height} after {max_attempts * delay:.0f}s; "
            "is the Nimiq → EVM relayer running?"
        )

    def oracle_scan_floor(self) -> int:
        """`evm_oracle_start_block`, where the scan for the oracle's events stops. It must be
        set: from block 0 a missing event would cost one `eth_getLogs` call per 1,000 blocks back
        to genesis."""
        floor = self.config.evm_oracle_start_block
        if floor is None:
            raise EvmClientError(
                "evm_oracle_start_block is not configured; set it to the block the EVM "
                "oracle was deployed at"
            )
        return floor

    async def fetch_slot_writes(
        self,
        oracle_address: str,
        indices: list[int],
        to_block: int,
        chunk_size: int = RING_SCAN_CHUNK,
    ) -> dict[int, SlotWrite]:
        """The oracle's `Submitted` events for the given global indices.

        Scans backwards from `to_block` in `chunk_size` windows, filtering on the indexed
        `index`, and stops once every event is found. The oldest one a ring segment needs was
        written about one window rotation before the header, so a prompt mint scans little.
        """
        floor = self.oracle_scan_floor()
        contract = self._oracle(oracle_address)
        assert self.web3 is not None
        event = contract.events.Submitted()
        index_topics = ["0x" + i.to_bytes(32, "big").hex() for i in indices]
        missing = set(indices)
        writes: dict[int, SlotWrite] = {}
        end = to_block
        while missing and end >= floor:
            start = max(floor, end - chunk_size + 1)
            logs = self.web3.eth.get_logs(
                {
                    "address": contract.address,
                    "fromBlock": start,
                    "toBlock": end,
                    "topics": [_SUBMITTED_TOPIC, index_topics],
                }
            )
            for log in logs:
                args = event.process_log(log)["args"]
                index = int(args["index"])
                if index in missing:
                    missing.discard(index)
                    writes[index] = SlotWrite(
                        index=index,
                        height=int(args["height"]),
                        block_hash=bytes(args["blockHash"]),
                        new_entry=bytes(args["newEntry"]),
                    )
            end = start - 1
        if missing:
            raise EvmClientError(
                f"No Submitted events for oracle indices {sorted(missing)} since block {floor}"
            )
        return writes

    async def build_ring(
        self,
        oracle_address: str,
        state: OracleState,
        index: int,
        block_hash: bytes,
        height: int,
    ) -> list[bytes]:
        """The ring segment from `block_hash`, stored at `index`, to the slot's value as of
        `state`, checked against the oracle's `Submitted` events and `entryAt(index)`."""
        indices = ring_indices(index, state.window, state.next_index)
        writes = await self.fetch_slot_writes(oracle_address, indices, to_block=state.block_number)
        stored = writes[index]
        if stored.block_hash != block_hash or stored.height != height:
            raise EvmClientError(
                f"The EVM oracle stored a different header at index {index} "
                f"(height {stored.height}) than the Nimiq node served for block {height}"
            )
        ring = ring_segment(index, state.window, state.next_index, writes)
        contract = self._oracle(oracle_address)
        entry = bytes(contract.functions.entryAt(index).call(block_identifier=state.block_number))
        if ring_fold(block_hash, ring) != entry:
            raise EvmClientError(f"The ring segment for index {index} does not reach entryAt")
        return ring

    def sign_mint_authorization(self, chain_id: int, bridge_address: str, leaf: bytes) -> bytes:
        """The loaded account's EIP-712 authorization to mint the lock with `leaf`."""
        if self.account is None:
            raise EvmClientError("Account is not loaded")
        typed = mint_authorization_typed_data(chain_id, bridge_address, leaf)
        signed = self.account.sign_typed_data(typed["domain"], typed["types"], typed["message"])
        return bytes(signed.signature)

    async def preflight_mint(
        self, bridge_address: str, call: MintCall, sender: str | None = None
    ) -> None:
        """Run `mint` from `sender`, the lock's destination, as an `eth_call`; by default from the
        loaded account.

        It needs no signature, so it checks a lock before its destination signs anything.
        """
        if sender is None:
            if self.account is None:
                raise EvmClientError("Account is not loaded")
            sender = self.account.address
        contract = self._bridge(bridge_address)
        _preflight(contract.functions.mint(*call.args()), sender)

    async def send_mint(
        self,
        bridge_address: str,
        call: MintCall,
        signature: bytes | None = None,
    ) -> dict:
        """Pre-flight, then send `mint` (or `mintWithSignature`) and wait for the receipt.

        Returns the transaction hash, block number, gas used and the `Minted` event's fields.
        """
        if self.web3 is None:
            raise EvmClientError("Web3 instance is not initialized")
        if self.account is None:
            raise EvmClientError("Account is not loaded")
        contract = self._bridge(bridge_address)
        if signature is None:
            fn = contract.functions.mint(*call.args())
        else:
            fn = contract.functions.mintWithSignature(*call.args(), signature)
        sender = self.account.address
        _preflight(fn, sender)

        try:
            gas = fn.estimate_gas({"from": sender})
            tx = fn.build_transaction(
                {
                    "from": sender,
                    "nonce": self.web3.eth.get_transaction_count(sender),
                    "gas": gas + gas // 5,
                    "gasPrice": self.web3.eth.gas_price,
                }
            )
            signed = self.account.sign_transaction(tx)
            tx_hash = self.web3.eth.send_raw_transaction(signed.raw_transaction)
            logger.info(f"Mint transaction sent: {tx_hash.hex()}")
            receipt = self.web3.eth.wait_for_transaction_receipt(tx_hash)
        except Exception as e:
            raise EvmClientError(f"Failed to send mint: {e}") from e
        if receipt.status != 1:
            raise EvmClientError(
                f"Mint reverted on-chain (tx={tx_hash.hex()}, block={receipt.blockNumber})"
            )
        minted = contract.events.Minted().process_receipt(receipt, errors=DISCARD)
        if len(minted) != 1:
            raise EvmClientError(f"Expected one Minted event, got {len(minted)}")
        args = minted[0]["args"]
        logger.info(f"Mint confirmed in block {receipt.blockNumber}")
        return {
            "tx_hash": tx_hash.hex(),
            "block_number": int(receipt.blockNumber),
            "gas_used": int(receipt.gasUsed),
            "destination": args["destination"],
            "nonce": int(args["nonce"]),
            "leaf": bytes(args["leaf"]),
        }
