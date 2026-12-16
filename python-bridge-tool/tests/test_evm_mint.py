"""The EVM side of minting: authorization digests, oracle indices and ring segments."""

import struct
from types import SimpleNamespace

import pytest
from eth_abi import encode
from eth_account import Account
from eth_account.messages import encode_typed_data
from hexbytes import HexBytes
from web3 import Web3
from web3.datastructures import AttributeDict
from web3.exceptions import ContractLogicError

from bridge_tool.config import BridgeConfig
from bridge_tool.errors import EvmClientError
from bridge_tool.evm_mint import (
    EvmMintMixin,
    OracleState,
    mint_authorization_digest,
    mint_authorization_typed_data,
)
from bridge_tool.lock_proof import ZERO_HASH, HeaderFormat, ring_fold
from bridge_tool.nimiq_transaction import blake2b_hash

from .evm_vectors import b, mint_authorization

ORACLE = "0x" + "0c" * 20
TOPIC = Web3.keccak(text="Submitted(uint256,uint32,bytes32,bytes32)")
BRIDGE = "0x" + "0b" * 20


class TestMintAuthorization:
    def test_digest_matches_the_contracts(self):
        v = mint_authorization()
        digest = mint_authorization_digest(v["chainId"], v["verifyingContract"], b(v["leaf"]))
        assert digest == b(v["digest"])

    def test_digest_binds_chain_bridge_and_leaf(self):
        v = mint_authorization()
        leaf, bridge = b(v["leaf"]), v["verifyingContract"]
        digests = {
            mint_authorization_digest(v["chainId"], bridge, leaf),
            mint_authorization_digest(v["chainId"] + 1, bridge, leaf),
            mint_authorization_digest(v["chainId"], "0x" + "01" * 20, leaf),
            mint_authorization_digest(v["chainId"], bridge, bytes(32)),
        }
        assert len(digests) == 4

    def test_signature_recovers_to_the_destination(self):
        v = mint_authorization()
        account = Account.from_key("0x" + "42" * 32)
        client = Client(account=account)
        sig = client.sign_mint_authorization(v["chainId"], v["verifyingContract"], b(v["leaf"]))
        typed = mint_authorization_typed_data(v["chainId"], v["verifyingContract"], b(v["leaf"]))
        message = encode_typed_data(typed["domain"], typed["types"], typed["message"])
        assert Account.recover_message(message, signature=sig) == account.address


class TestOracleIndex:
    STATE = OracleState(
        block_number=0,
        anchor_height=3_032_010,
        header_interval=60,
        window=1024,
        next_index=10,
        latest_height=3_032_670,
        blocks_per_epoch=720 * 60,
    )

    def test_headers_are_one_batch_apart_from_the_anchor(self):
        assert self.STATE.index_for_height(3_032_070) == 0
        assert self.STATE.index_for_height(3_032_670) == 10

    @pytest.mark.parametrize("height", [3_032_010, 3_031_950, 3_032_071])
    def test_rejects_the_anchor_earlier_blocks_and_micro_blocks(self, height):
        with pytest.raises(EvmClientError):
            self.STATE.index_for_height(height)

    def test_a_lock_is_proven_against_its_own_macro_block(self):
        assert self.STATE.stored_height_from(3_032_070) == 3_032_070
        assert self.STATE.stored_height_from(3_032_670) == 3_032_670

    def test_an_oracle_of_election_blocks_stores_them_an_epoch_apart(self):
        epoch = 720 * 60
        state = OracleState(0, 3_032_010, epoch, 1024, 2, 3_032_010 + 2 * epoch, epoch)
        assert state.index_for_height(3_032_010 + epoch) == 0
        assert state.index_for_height(3_032_010 + 2 * epoch) == 1
        with pytest.raises(EvmClientError, match="one every 43200 blocks"):
            state.index_for_height(3_032_070)
        # A checkpoint's lock is proven against the election block that closes its epoch.
        assert state.stored_height_from(3_032_070) == 3_032_010 + epoch
        assert state.stored_height_from(3_032_010 + epoch) == 3_032_010 + epoch
        assert state.stored_height_from(3_032_070 + epoch) == 3_032_010 + 2 * epoch

    def test_an_oracle_of_some_macro_blocks_stores_every_election_block_among_them(self):
        epoch, interval = 720 * 60, 240 * 60
        state = OracleState(0, 3_032_010, interval, 1024, 3, 3_032_010 + epoch, epoch)
        assert state.index_for_height(3_032_010 + interval) == 0
        assert state.index_for_height(3_032_010 + epoch) == 2
        assert state.stored_height_from(3_032_070) == 3_032_010 + interval
        assert state.stored_height_from(3_032_070 + interval) == 3_032_010 + 2 * interval
        assert state.epoch_end(3_032_070) == 3_032_010 + epoch
        assert state.is_election_block(3_032_010 + epoch)
        assert not state.is_election_block(3_032_010 + interval)


async def test_an_oracle_deployed_before_the_header_interval_says_to_redeploy(monkeypatch):
    def reverts():
        raise ContractLogicError("execution reverted")

    old = SimpleNamespace(functions=SimpleNamespace(headerInterval=lambda: Call(reverts)))
    client = Client(web3=SimpleNamespace(eth=SimpleNamespace(block_number=5)))
    monkeypatch.setattr(client, "_oracle", lambda address: old)
    with pytest.raises(EvmClientError, match="deployed before oracles took a header interval"):
        await client.get_oracle_state(ORACLE)


def submitted_log(index: int, block_hash: bytes, new_entry: bytes, block: int):
    word = lambda v: HexBytes(v.to_bytes(32, "big"))  # noqa: E731
    return {
        "address": Web3.to_checksum_address(ORACLE),
        "topics": [TOPIC, word(index), word(60 * (index + 1))],
        "data": HexBytes(encode(["bytes32", "bytes32"], [block_hash, new_entry])),
        "blockNumber": block,
        "blockHash": HexBytes(b"\x00" * 32),
        "transactionHash": HexBytes(index.to_bytes(32, "big")),
        "transactionIndex": 0,
        "logIndex": 0,
        "removed": False,
    }


class FakeEth:
    """`eth_getLogs` over a list of logs, honouring the block range and the index topics."""

    def __init__(
        self, logs: list, entries: dict, formats: dict | None = None, parsers: dict | None = None
    ):
        self.logs = logs
        self.entries = entries
        self.formats = formats or {}
        self.parsers = parsers or {}
        self.ranges: list[tuple[int, int]] = []
        self.nonces: dict[str, int] = {}
        self.mint_revert: str | None = None
        self.mint_callers: list[str] = []
        self.binding = ("0x" + "ab" * 20, 24, "0x" + "0c" * 20)
        self.gas_price = 1
        self.sent: list[bytes] = []
        self.receipt_status = 1

    def contract(self, address, abi):
        real = Web3().eth.contract(address=address, abi=abi)
        return FakeContract(real, self.entries, self.formats, self.parsers, self)

    def get_logs(self, params):
        lo, hi = params["fromBlock"], params["toBlock"]
        self.ranges.append((lo, hi))
        topic0, wanted = params["topics"]
        wanted = {HexBytes(t) for t in wanted}
        return [
            log
            for log in self.logs
            if lo <= log["blockNumber"] <= hi
            and log["topics"][0] == topic0
            and log["topics"][1] in wanted
        ]

    def get_transaction_count(self, address):
        return 0

    def send_raw_transaction(self, raw):
        self.sent.append(bytes(raw))
        return HexBytes(Web3.keccak(raw))

    def wait_for_transaction_receipt(self, tx_hash):
        return AttributeDict(
            {"status": self.receipt_status, "blockNumber": 7, "gasUsed": 21_000, "logs": []}
        )


class FakeContract:
    def __init__(self, real, entries, formats, parsers, eth):
        self.address = real.address
        self.events = real.events
        self.functions = self
        self._entries = entries
        self._formats = formats
        self._parsers = parsers
        self._eth = eth

    def nimiqBridgeAddress(self):  # noqa: N802
        return Call(lambda: self._eth.binding[0])

    def nimiqNetworkId(self):  # noqa: N802
        return Call(lambda: self._eth.binding[1])

    def oracle(self):
        return Call(lambda: self._eth.binding[2])

    def mintNonces(self, destination):  # noqa: N802
        return Call(lambda: self._eth.nonces.get(destination, 0))

    def mint(self, *args):
        return Preflight(self._eth)

    def entryAt(self, index):  # noqa: N802
        return Call(lambda: self._entries[index])

    def headerFormat(self, version):  # noqa: N802
        def read():
            if version not in self._formats:
                raise ContractLogicError(
                    "execution reverted: EvmOracle: unsupported header version"
                )
            return self._formats[version]

        return Call(read)

    def lockParserFor(self, version, height):  # noqa: N802
        def read():
            if (version, height) not in self._parsers:
                raise ContractLogicError(
                    "execution reverted: No lock parser for the protocol version"
                )
            return self._parsers[(version, height)]

        return Call(read)


class Call:
    def __init__(self, result):
        self._result = result

    def call(self, block_identifier=None):
        return self._result()


class Preflight:
    """`mint` as an `eth_call`, which records the caller and reverts when told to, or as a
    transaction."""

    def __init__(self, eth):
        self._eth = eth

    def call(self, transaction):
        self._eth.mint_callers.append(transaction["from"])
        if self._eth.mint_revert:
            raise ContractLogicError(f"execution reverted: {self._eth.mint_revert}")

    def estimate_gas(self, transaction):
        return 100_000

    def build_transaction(self, transaction):
        to = Web3.to_checksum_address(BRIDGE)
        return {**transaction, "to": to, "value": 0, "data": "0x", "chainId": 80002}


class FakeWeb3:
    to_checksum_address = staticmethod(Web3.to_checksum_address)

    def __init__(self, eth):
        self.eth = eth


class Client(EvmMintMixin):
    def __init__(self, web3=None, account=None, oracle_start_block=0):
        self.web3 = web3
        self.account = account
        self.config = BridgeConfig(
            nimiq_rpc_url="ws://localhost:8648",
            evm_rpc_url="http://localhost:8545",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
            evm_oracle_start_block=oracle_start_block,
        )


def simulate(window: int, writes: int, blocks_per_write: int = 100):
    """An oracle that stored `writes` headers, one every `blocks_per_write` EVM blocks."""
    buffer = [ZERO_HASH] * window
    hashes, logs = [], []
    for i in range(writes):
        h = blake2b_hash(struct.pack(">Q", i))
        slot = i % window
        buffer[slot] = blake2b_hash(buffer[slot] + h)
        hashes.append(h)
        logs.append(submitted_log(i, h, buffer[slot], block=1_000 + i * blocks_per_write))
    entries = {i: buffer[i % window] for i in range(writes)}
    return hashes, logs, entries


class TestHeaderFormat:
    async def test_reads_the_oracles_format_for_a_version(self):
        eth = FakeEth([], {}, formats={3: (371, 3, 11, 51, 243, 307)})
        client = Client(web3=FakeWeb3(eth))
        fmt = await client.get_header_format(ORACLE, 3)
        assert fmt == HeaderFormat(371, 3, 11, 51, 243, 307)
        with pytest.raises(EvmClientError, match="no format for header version 4"):
            await client.get_header_format(ORACLE, 4)


class TestBridgeBinding:
    async def test_reads_the_nimiq_bridge_network_and_oracle(self):
        client = Client(web3=FakeWeb3(FakeEth([], {})))
        assert await client.get_bridge_binding(BRIDGE) == (
            bytes.fromhex("ab" * 20),
            24,
            Web3.to_checksum_address("0x" + "0c" * 20),
        )


class TestLockParser:
    async def test_reads_the_bridges_parser_for_a_headers_history(self):
        parser = "0x" + "11" * 20
        eth = FakeEth([], {}, parsers={(4, 3_507_210): parser})
        client = Client(web3=FakeWeb3(eth))
        assert await client.get_lock_parser(BRIDGE, 4, 3_507_210) == parser
        with pytest.raises(EvmClientError, match="no lock parser for the history of block 60"):
            await client.get_lock_parser(BRIDGE, 4, 60)


class TestMint:
    async def test_reads_the_destinations_mint_nonce(self):
        destination = Web3.to_checksum_address("0x" + "d0" * 20)
        eth = FakeEth([], {})
        eth.nonces[destination] = 4
        client = Client(web3=FakeWeb3(eth))
        assert await client.get_mint_nonce(BRIDGE, destination.lower()) == 4

    async def test_preflights_mint_from_the_destination(self):
        account = Account.from_key("0x" + "42" * 32)
        eth = FakeEth([], {})
        client = Client(web3=FakeWeb3(eth), account=account)
        call = SimpleNamespace(args=lambda: [])
        await client.preflight_mint(BRIDGE, call)
        assert eth.mint_callers == [account.address]
        eth.mint_revert = "Wrong nonce"
        with pytest.raises(EvmClientError, match="Mint pre-flight reverted: .*Wrong nonce"):
            await client.preflight_mint(BRIDGE, call)

    async def test_a_mint_that_reverts_on_chain_is_not_reported_minted(self):
        # The pre-flight passed, but the chain moved before it was mined.
        eth = FakeEth([], {})
        eth.receipt_status = 0
        client = Client(web3=FakeWeb3(eth), account=Account.from_key("0x" + "42" * 32))
        with pytest.raises(EvmClientError, match=r"Mint reverted on-chain \(tx=.*, block=7\)"):
            await client.send_mint(BRIDGE, SimpleNamespace(args=lambda: []))
        assert len(eth.sent) == 1


class TestRingFromEvents:
    WINDOW, WRITES = 8, 30

    def setup_method(self):
        self.hashes, logs, entries = simulate(self.WINDOW, self.WRITES)
        self.eth = FakeEth(logs, entries)
        self.client = Client(web3=FakeWeb3(self.eth), oracle_start_block=1_000)
        self.head = 1_000 + self.WRITES * 100

    def state(self):
        return OracleState(self.head, 0, 60, self.WINDOW, self.WRITES, 60 * self.WRITES, 43_200)

    async def test_builds_the_segment_for_every_index(self):
        for index, block_hash in enumerate(self.hashes):
            ring = await self.client.build_ring(
                ORACLE, self.state(), index, block_hash, 60 * (index + 1)
            )
            assert ring_fold(block_hash, ring) == self.eth.entries[index]

    async def test_scans_back_only_as_far_as_the_oldest_write_needed(self):
        index = self.WRITES - 1  # the previous write to its slot is WINDOW writes earlier
        await self.client.fetch_slot_writes(
            ORACLE, [index - self.WINDOW, index], to_block=self.head, chunk_size=250
        )
        oldest_block = 1_000 + (index - self.WINDOW) * 100
        assert min(lo for lo, _ in self.eth.ranges) > oldest_block - 250
        assert all(hi - lo < 250 for lo, hi in self.eth.ranges)

    async def test_refuses_a_header_the_oracle_did_not_store(self):
        with pytest.raises(EvmClientError, match="different header"):
            await self.client.build_ring(ORACLE, self.state(), 3, bytes(32), 240)

    async def test_refuses_to_scan_without_a_start_block(self):
        client = Client(web3=FakeWeb3(self.eth), oracle_start_block=None)
        with pytest.raises(EvmClientError, match="evm_oracle_start_block"):
            await client.fetch_slot_writes(ORACLE, [10], to_block=self.head)
        assert not self.eth.ranges

    async def test_reports_events_missing_since_the_start_block(self):
        client = Client(web3=FakeWeb3(self.eth), oracle_start_block=1_000 + 10 * 100 + 1)
        with pytest.raises(EvmClientError, match="No Submitted events"):
            await client.fetch_slot_writes(ORACLE, [10, 18], to_block=self.head)
