"""The lock and mint flows against fake Nimiq and EVM clients."""

import dataclasses
import struct
from types import SimpleNamespace

import pytest
from click.testing import CliRunner
from eth_account import Account
from eth_account.messages import encode_typed_data
from web3 import Web3
from web3.exceptions import Web3RPCError

from bridge_tool.address import bytes_to_nimiq_address
from bridge_tool.config import BridgeConfig
from bridge_tool.errors import (
    BridgeOrchestratorError,
    EvmClientError,
    NimiqClientError,
    TransferFailedError,
)
from bridge_tool.evm_mint import EvmMintMixin, OracleState, mint_authorization_typed_data
from bridge_tool.lock_flow import EXIT_NOT_YET, LockFlow, NotYetMintable, _about, lock, mint
from bridge_tool.lock_proof import (
    ZERO_HASH,
    HistoryProof,
    header_version,
    leaf_hash,
    parse_macro_header,
)
from bridge_tool.mint_tx_builder import build_lock_recipient_data, build_signed_lock_transaction
from bridge_tool.nimiq_rpc_wallet_ws import NimiqWalletRPCError
from bridge_tool.nimiq_transaction import blake2b_hash
from bridge_tool.retry import TransientError

from .evm_vectors import b, header_format, historic_transaction, history_proofs
from .test_mint_tx_builder import VECTOR_SENDER_KEY

V = history_proofs()
NIMIQ_BRIDGE = b(V["nimiqBridge"])
NETWORK = V["networkId"]
CHAIN_ID = V["evmChainId"]
EVM_BRIDGE = "0x5FbDB2315678afecb367f032d93F642f64180aa3"
EVM_ORACLE = Web3.to_checksum_address("0x" + "0c" * 20)
# Hardhat's second account: the vectors' destination.
DESTINATION_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
DESTINATION = Account.from_key(DESTINATION_KEY).address
SPONSOR_KEY = "0x" + "42" * 32
TEMPLATE = b(V["trees"][0]["header"]["content"])
FORMAT = header_format()
HEIGHT = parse_macro_header(TEMPLATE, FORMAT).block_number
ROOT_AT = FORMAT.history_root


def leb128(v: int) -> bytes:
    out = bytearray()
    while True:
        byte, v = v & 0x7F, v >> 7
        out.append(byte | (0x80 if v else 0))
        if not v:
            return bytes(out)


def content_hash(tx: bytes) -> bytes:
    """The hash of a lock built by the tool: its fields are at fixed offsets."""
    content = (
        struct.pack(">H", 56)
        + tx[45:101]
        + tx[1:21]
        + tx[21:22]
        + tx[23:43]
        + tx[43:44]
        + tx[101:123]
        + b"\x00"
    )
    return blake2b_hash(content)


def proof_for(tx: bytes) -> tuple[HistoryProof, bytes]:
    """A one-leaf history tree holding `tx`, and a header committing to it."""
    historic = bytes([NETWORK]) + leb128(HEIGHT - 10) + leb128(1_790_000_000_000) + b"\x00\x00"
    historic += tx
    leaf = leaf_hash(historic)
    header = TEMPLATE[:ROOT_AT] + leaf + TEMPLATE[ROOT_AT + 32 :]
    return HistoryProof(HEIGHT, 1, 0, (), historic), header


def vector_proof(name: str) -> tuple[HistoryProof, bytes]:
    """A core-rs proof of a vector lock, from the smallest tree that holds it."""
    serialized = historic_transaction(name)["serialized"]
    leaf_index = next(i for i, leaf in enumerate(V["leaves"]) if leaf["serialized"] == serialized)
    for tree in V["trees"]:
        for p in tree["proofs"]:
            if p["leafIndex"] == leaf_index:
                proof = HistoryProof(
                    tree["header"]["height"],
                    p["proof"]["mmrSize"],
                    leaf_index,
                    tuple(b(n) for n in p["proof"]["nodes"]),
                    b(serialized),
                )
                return proof, b(tree["header"]["content"])
    raise AssertionError(name)


class FakeRpcWallet:
    def __init__(self, nimiq):
        self.nimiq = nimiq
        self.head = 3_464_100
        # Blocks the chain advances each time the head is read.
        self.advance = 0
        # The macro block that finalizes a lock, if not the one its proof is served at.
        self.finalized_at: int | None = None
        self.balance = 10**12
        self.balance_error: Exception | None = None

    async def get_account(self, address):
        if self.balance_error:
            raise self.balance_error
        return {"type": "basic", "address": address, "balance": self.balance}

    async def get_block_number(self):
        self.head += self.advance
        return self.head

    async def get_transaction_by_hash(self, tx_hash):
        return self.nimiq.chain.get(tx_hash.removeprefix("0x"))

    async def wait_for_transaction_in_macro_block(self, tx_hash):
        if tx_hash not in self.nimiq.proofs:
            raise NimiqWalletRPCError("not finalized within 600s")
        return self.finalized_at or self.nimiq.proofs[tx_hash][0].block_number


class FakeNimiq:
    nimiq_network_id = NETWORK

    def __init__(self):
        self.rpc_wallet = FakeRpcWallet(self)
        self.chain: dict[str, dict] = {}  # tx hash -> getTransactionByHash
        self.proofs: dict[str, tuple[HistoryProof, bytes]] = {}
        self.sent: list[bytes] = []
        self.refuse = False
        self.transport_failures = 0
        self.proof_error: Exception | None = None
        self.on_send = None
        self.proven_at: list[int] = []
        # Blocks the node has pruned: it serves no proof against them, nor their headers.
        self.pruned: set[int] = set()

    async def connect(self):
        pass

    async def send_raw_lock(self, raw_tx):
        if self.on_send:
            self.on_send(raw_tx)
        if self.transport_failures:
            self.transport_failures -= 1
            raise TransientError("connection reset")
        if self.refuse:
            raise NimiqClientError("RPC error: insufficient funds")
        self.sent.append(raw_tx)
        return content_hash(raw_tx).hex()

    async def get_transaction_history_proof(self, tx_hash, macro_block_number):
        if self.proof_error:
            raise self.proof_error
        if macro_block_number in self.pruned:
            raise NimiqClientError(
                f"RPC error: Internal error (Block not found: {macro_block_number})"
            )
        self.proven_at.append(macro_block_number)
        return self.proofs[tx_hash][0]

    async def get_raw_macro_header(self, block_number):
        if block_number in self.pruned:
            raise NimiqClientError(f"RPC error: Internal error (Block not found: {block_number})")
        # A lock finalized elsewhere than its proof's block is checked against that header too.
        finalized_at = self.rpc_wallet.finalized_at
        return next(
            h for p, h in self.proofs.values() if block_number in (p.block_number, finalized_at)
        )

    def include(self, tx: bytes, ok: bool = True) -> str:
        """Include a lock the tool sent and, if it succeeded, serve a proof of it."""
        tx_hash = content_hash(tx).hex()
        self.chain[tx_hash] = {"blockNumber": HEIGHT - 10, "executionResult": ok}
        if ok:
            self.proofs[tx_hash] = proof_for(tx)
        return tx_hash


class FakeEvm(EvmMintMixin):
    chain_id = CHAIN_ID

    def __init__(self, key=DESTINATION_KEY):
        self.account = Account.from_key(key)
        self.config = SimpleNamespace(evm_oracle_start_block=0)
        self.web3 = SimpleNamespace(eth=SimpleNamespace(chain_id=CHAIN_ID))
        self.binding = (NIMIQ_BRIDGE, NETWORK, EVM_ORACLE)
        self.nonces: dict[str, int] = {}
        self.minted: list[tuple] = []
        self.preflights: list = []
        self.preflight_error: str | None = None
        self.formats = {header_version(TEMPLATE): FORMAT}
        self.format_reads = 0
        self.lock_parser = True
        self.oracles: list[str] = []
        # The oracle waits and lock-parser lookups, in order.
        self.reads: list[str] = []
        self.mint_reverts = 0
        # Stores every macro block: the proofs' block is the one after the anchor.
        self.oracle_state = OracleState(1, HEIGHT - 60, 60, 1024, 1, HEIGHT, 4 * 60)

    @property
    def address(self):
        return self.account.address

    async def get_bridge_binding(self, bridge_address):
        return self.binding

    async def get_mint_nonce(self, bridge_address, destination):
        return self.nonces.get(destination.lower(), 0)

    async def get_header_format(self, oracle_address, version):
        self.format_reads += 1
        if version not in self.formats:
            raise EvmClientError(f"The EVM oracle has no format for header version {version} yet")
        return self.formats[version]

    async def get_lock_parser(self, bridge_address, version, height):
        self.reads.append("parser")
        if not self.lock_parser:
            raise EvmClientError(
                f"The EVM bridge has no lock parser for the history of block {height} "
                f"(header version {version}) yet"
            )
        return "0x" + "11" * 20

    async def get_oracle_state(self, oracle_address):
        return self.oracle_state

    async def wait_for_oracle_height(self, oracle_address, height):
        self.oracles.append(oracle_address)
        self.reads.append("oracle")
        return dataclasses.replace(self.oracle_state, latest_height=height)

    async def build_ring(self, oracle_address, state, index, block_hash, height):
        return [ZERO_HASH]

    async def preflight_mint(self, bridge_address, call):
        if self.preflight_error:
            raise EvmClientError(f"Mint pre-flight reverted: {self.preflight_error}")
        self.preflights.append(call)

    async def send_mint(self, bridge_address, call, signature=None):
        if self.mint_reverts:
            self.mint_reverts -= 1
            raise EvmClientError(f"Mint reverted on-chain (tx=0x{'ab' * 32}, block=7)")
        self.minted.append((call, signature))
        self.nonces[DESTINATION.lower()] = self.nonces.get(DESTINATION.lower(), 0) + 1
        return {"tx_hash": "ab" * 32, "block_number": 7, "gas_used": 1}


class Flow(LockFlow):
    def __init__(self, evm=None, nimiq=None):
        self.config = BridgeConfig(
            nimiq_rpc_url="ws://localhost:8648",
            evm_rpc_url="http://localhost:8545",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + VECTOR_SENDER_KEY,
            evm_private_key=DESTINATION_KEY,
            nimiq_bridge_address=bytes_to_nimiq_address(NIMIQ_BRIDGE),
            evm_bridge_address=EVM_BRIDGE,
            evm_oracle_address=EVM_ORACLE,
        )
        self.evm_client = evm or FakeEvm()
        self.nimiq_client = nimiq or FakeNimiq()


@pytest.fixture
def flow():
    return Flow()


async def _no_sleep(_seconds):
    pass


class TestLock:
    async def test_locks_with_the_destinations_next_nonce(self, flow):
        flow.evm_client.nonces[DESTINATION.lower()] = 3
        result = await flow.execute_lock_flow(DESTINATION, 100_000, wait=False)
        assert result["nonce"] == 4 and result["status"] == "broadcast"
        assert [content_hash(tx).hex() for tx in flow.nimiq_client.sent] == [
            result["nimiq_tx_hash"]
        ]

    async def test_lock_carries_the_destination_chain_and_bridge(self, flow):
        result = await flow.execute_lock_flow(DESTINATION, 100_000, wait=False)
        data = flow.nimiq_client.sent[0][45:101]
        assert data == (
            struct.pack(">Q", result["nonce"])
            + b(DESTINATION)
            + struct.pack(">Q", CHAIN_ID)
            + b(EVM_BRIDGE)
        )

    async def test_reports_the_hash_once_sent_before_waiting(self, flow):
        reported = []
        flow.nimiq_client.on_send = lambda tx: flow.nimiq_client.chain.update(
            {content_hash(tx).hex(): {"blockNumber": HEIGHT - 10, "executionResult": True}}
        )
        result = await flow.execute_lock_flow(DESTINATION, 100_000, on_sent=reported.append)
        assert "not final" in result["warning"]
        assert reported == [result["nimiq_tx_hash"]]

    async def test_refuses_a_lock_to_the_zero_address(self, flow):
        with pytest.raises(BridgeOrchestratorError, match="zero address"):
            await flow.execute_lock_flow("0x" + "00" * 20, 100_000, wait=False)
        assert not flow.nimiq_client.sent

    async def test_a_second_lock_before_the_first_mints_takes_the_same_nonce(self, flow):
        first = await flow.execute_lock_flow(DESTINATION, 100_000, wait=False)
        second = await flow.execute_lock_flow(DESTINATION, 200_000, wait=False)
        assert first["nonce"] == second["nonce"] == 1

    async def test_a_minted_lock_frees_the_next_nonce(self, flow):
        flow.nimiq_client.on_send = flow.nimiq_client.include
        first = await flow.execute_lock_flow(DESTINATION, 100_000)
        await flow.execute_mint_flow(first["nimiq_tx_hash"])
        second = await flow.execute_lock_flow(DESTINATION, 100_000)
        assert (first["nonce"], second["nonce"]) == (1, 2)

    async def test_a_refused_lock_fails_and_reports_no_hash(self, flow):
        reported = []
        flow.nimiq_client.refuse = True
        with pytest.raises(BridgeOrchestratorError, match="refused the lock"):
            await flow.execute_lock_flow(DESTINATION, 100_000, on_sent=reported.append)
        assert not reported

    async def test_a_lock_the_account_cannot_pay_for_is_not_sent(self, flow):
        """The node takes such a lock, answers with its hash, and drops it without a word."""
        reported = []
        flow.nimiq_client.rpc_wallet.balance = 100_009
        with pytest.raises(BridgeOrchestratorError, match="holds 100009 luna, .* costs 100010"):
            await flow.execute_lock_flow(DESTINATION, 100_000, fee_luna=10, on_sent=reported.append)
        assert not reported and not flow.nimiq_client.sent

        flow.nimiq_client.rpc_wallet.balance = 100_010
        await flow.execute_lock_flow(DESTINATION, 100_000, fee_luna=10, wait=False)
        assert len(flow.nimiq_client.sent) == 1

    @pytest.mark.parametrize("error", [NimiqWalletRPCError("boom"), TransientError("reset")])
    async def test_an_unreadable_balance_sends_nothing(self, flow, error):
        flow.nimiq_client.rpc_wallet.balance_error = error
        with pytest.raises(BridgeOrchestratorError, match="Could not read the balance"):
            await flow.execute_lock_flow(DESTINATION, 100_000)
        assert not flow.nimiq_client.sent

    async def test_a_lost_connection_resends_the_same_bytes(self, flow, monkeypatch):
        monkeypatch.setattr("bridge_tool.lock_flow.asyncio.sleep", _no_sleep)
        attempts = []
        flow.nimiq_client.on_send = attempts.append
        flow.nimiq_client.transport_failures = 1
        result = await flow.execute_lock_flow(DESTINATION, 100_000, wait=False)
        assert len(attempts) == 2 and attempts[0] == attempts[1]
        assert result["status"] == "broadcast"

    async def test_a_refusal_after_a_lost_connection_is_not_a_failure(self, flow, monkeypatch):
        monkeypatch.setattr("bridge_tool.lock_flow.asyncio.sleep", _no_sleep)
        flow.nimiq_client.transport_failures = 1
        flow.nimiq_client.refuse = True  # e.g. the node already holds it
        result = await flow.execute_lock_flow(DESTINATION, 100_000, wait=False)
        assert result["status"] == "broadcast"

    async def test_an_unreachable_node_reports_the_hash_and_says_not_to_lock_again(
        self, flow, monkeypatch
    ):
        monkeypatch.setattr("bridge_tool.lock_flow.asyncio.sleep", _no_sleep)
        attempts, reported = [], []
        flow.nimiq_client.on_send = attempts.append
        flow.nimiq_client.transport_failures = 3
        with pytest.raises(BridgeOrchestratorError, match="Do not lock again"):
            await flow.execute_lock_flow(DESTINATION, 100_000, on_sent=reported.append)
        assert reported == [content_hash(attempts[0]).hex()]

    async def test_waits_for_the_macro_block_that_makes_it_provable(self, flow):
        flow.nimiq_client.on_send = flow.nimiq_client.include
        result = await flow.execute_lock_flow(DESTINATION, 100_000)
        assert result["status"] == "final" and result["macro_block_number"] == HEIGHT

    async def test_a_failed_lock_fails(self, flow):
        flow.nimiq_client.on_send = lambda tx: flow.nimiq_client.include(tx, ok=False)
        with pytest.raises(TransferFailedError, match="failed on Nimiq"):
            await flow.execute_lock_flow(DESTINATION, 100_000)

    async def test_a_lock_whose_header_version_has_no_format_yet_mints_later(self, flow):
        flow.nimiq_client.on_send = flow.nimiq_client.include
        formats, flow.evm_client.formats = flow.evm_client.formats, {}
        result = await flow.execute_lock_flow(DESTINATION, 100_000)
        assert result["status"] == "broadcast" and "no format" in result["warning"]
        flow.evm_client.formats = formats
        assert (await flow.execute_mint_flow(result["nimiq_tx_hash"]))["status"] == "minted"

    @pytest.mark.parametrize(
        "error",
        [
            NimiqClientError("RPC error: Method not found"),
            NimiqWalletRPCError("connection closed"),
            TransientError("connection reset"),
        ],
    )
    async def test_a_proof_the_node_cannot_serve_is_reported(self, flow, error):
        flow.nimiq_client.on_send = flow.nimiq_client.include
        flow.nimiq_client.proof_error = error
        result = await flow.execute_lock_flow(DESTINATION, 100_000)
        assert result["status"] == "broadcast"
        assert "Cannot fetch the history proof" in result["warning"]

    async def test_a_lock_not_yet_final_is_reported(self, flow):
        flow.nimiq_client.on_send = lambda tx: flow.nimiq_client.chain.update(
            {content_hash(tx).hex(): {"blockNumber": HEIGHT - 10, "executionResult": True}}
        )
        result = await flow.execute_lock_flow(DESTINATION, 100_000)
        assert result["status"] == "broadcast" and "not final" in result["warning"]

    @pytest.mark.parametrize("configured", [None, EVM_ORACLE.lower()])
    async def test_the_oracle_is_the_one_the_bridge_mints_against(self, flow, configured):
        flow.config.evm_oracle_address = configured
        flow.nimiq_client.on_send = flow.nimiq_client.include
        tx_hash = (await flow.execute_lock_flow(DESTINATION, 100_000))["nimiq_tx_hash"]
        await flow.execute_mint_flow(tx_hash)
        assert flow.evm_client.oracles == [EVM_ORACLE]

    @pytest.mark.parametrize(
        "evm_change",
        [
            {"web3": SimpleNamespace(eth=SimpleNamespace(chain_id=1))},
            {"binding": (b"\x01" * 20, NETWORK, EVM_ORACLE)},
            {"binding": (NIMIQ_BRIDGE, NETWORK + 1, EVM_ORACLE)},
            {"binding": (NIMIQ_BRIDGE, NETWORK, "0x" + "00" * 20)},
            {"binding": (NIMIQ_BRIDGE, NETWORK, "0x" + "0D" * 20)},
        ],
    )
    async def test_refuses_a_lock_that_could_never_mint(self, flow, evm_change):
        for key, value in evm_change.items():
            setattr(flow.evm_client, key, value)
        with pytest.raises(BridgeOrchestratorError):
            await flow.execute_lock_flow(DESTINATION, 100_000, wait=False)
        assert not flow.nimiq_client.sent


class TestMint:
    async def lock(self, flow) -> str:
        flow.nimiq_client.on_send = flow.nimiq_client.include
        return (await flow.execute_lock_flow(DESTINATION, 100_000))["nimiq_tx_hash"]

    async def test_mints_a_lock_from_the_nodes_proof(self, flow):
        tx_hash = await self.lock(flow)
        result = await flow.execute_mint_flow(tx_hash)
        assert result["status"] == "minted" and result["nonce"] == 1
        [(call, signature)] = flow.evm_client.minted
        assert signature is None and call.index == 0

    async def test_reads_the_header_format_once(self, flow):
        tx_hash = await self.lock(flow)
        reads = flow.evm_client.format_reads
        await flow.execute_mint_flow(tx_hash)
        assert flow.evm_client.format_reads == reads + 1

    async def test_mints_a_lock_made_elsewhere(self, flow):
        flow.nimiq_client.proofs["cd" * 32] = vector_proof("lock")
        assert (await flow.execute_mint_flow("cd" * 32))["status"] == "minted"

    async def test_refuses_to_start_without_the_oracle_start_block(self, flow, monkeypatch):
        tx_hash = await self.lock(flow)
        flow.evm_client.config.evm_oracle_start_block = None

        async def no_wait(tx_hash):
            raise AssertionError("waited for the lock")

        monkeypatch.setattr(
            flow.nimiq_client.rpc_wallet, "wait_for_transaction_in_macro_block", no_wait
        )
        with pytest.raises(EvmClientError, match="evm_oracle_start_block"):
            await flow.execute_mint_flow(tx_hash)

    async def test_a_lock_the_node_does_not_know_is_reported(self, flow):
        with pytest.raises(BridgeOrchestratorError, match="does not know lock .*history node"):
            await flow.execute_mint_flow("cd" * 32)

    async def test_a_lock_waits_for_the_bridges_lock_parser(self, flow):
        tx_hash = await self.lock(flow)
        flow.evm_client.lock_parser = False
        with pytest.raises(BridgeOrchestratorError, match="cannot mint yet: .*no lock parser"):
            await flow.execute_mint_flow(tx_hash)
        assert not flow.evm_client.minted
        flow.evm_client.lock_parser = True
        assert (await flow.execute_mint_flow(tx_hash))["status"] == "minted"

    async def test_only_the_destination_mints_or_authorizes(self):
        flow = Flow(evm=FakeEvm(SPONSOR_KEY))
        tx_hash = await self.lock(flow)
        for authorize in (False, True):
            with pytest.raises(BridgeOrchestratorError, match="only the lock's destination"):
                await flow.execute_mint_flow(tx_hash, authorize=authorize)

    async def test_authorizes_a_sponsor_who_then_mints(self, flow):
        tx_hash = await self.lock(flow)
        auth = await flow.execute_mint_flow(tx_hash, authorize=True)
        signature = b(auth["signature"])
        typed = mint_authorization_typed_data(CHAIN_ID, EVM_BRIDGE, b(auth["leaf"]))
        message = encode_typed_data(typed["domain"], typed["types"], typed["message"])
        assert Account.recover_message(message, signature=signature) == DESTINATION
        assert not flow.evm_client.minted
        assert len(flow.evm_client.preflights) == 1

        sponsor = Flow(FakeEvm(SPONSOR_KEY), flow.nimiq_client)
        result = await sponsor.execute_mint_flow(tx_hash, signature=signature)
        assert result["status"] == "minted"
        assert sponsor.evm_client.minted[0][1] == signature

    async def test_does_not_authorize_a_lock_that_cannot_mint(self, flow):
        tx_hash = await self.lock(flow)
        flow.evm_client.preflight_error = "No lock parser for the protocol version"
        with pytest.raises(BridgeOrchestratorError, match="Authorization failed: .*No lock parser"):
            await flow.execute_mint_flow(tx_hash, authorize=True)

    async def test_reports_a_consumed_nonce(self, flow):
        tx_hash = await self.lock(flow)
        flow.evm_client.nonces[DESTINATION.lower()] = 1
        with pytest.raises(BridgeOrchestratorError, match="already consumed nonce 1"):
            await flow.execute_mint_flow(tx_hash)

    async def test_a_mint_reverted_on_chain_is_not_minted_and_mints_once_on_a_rerun(self, flow):
        tx_hash = await self.lock(flow)
        flow.evm_client.mint_reverts = 1
        with pytest.raises(BridgeOrchestratorError, match="Mint failed: Mint reverted on-chain"):
            await flow.execute_mint_flow(tx_hash)
        assert not flow.evm_client.minted
        assert (await flow.execute_mint_flow(tx_hash))["status"] == "minted"
        with pytest.raises(BridgeOrchestratorError, match="already consumed nonce 1"):
            await flow.execute_mint_flow(tx_hash)
        assert len(flow.evm_client.minted) == 1

    @pytest.mark.parametrize("kwargs", [{}, {"authorize": True}, {"signature": bytes(65)}])
    async def test_never_mints_a_lock_to_the_zero_address(self, flow, kwargs):
        # `lock` refuses to make one, so it comes from another wallet.
        data = build_lock_recipient_data(1, bytes(20), CHAIN_ID, b(EVM_BRIDGE))
        tx, _, _ = build_signed_lock_transaction(
            VECTOR_SENDER_KEY, NIMIQ_BRIDGE, data, 100_000, 0, HEIGHT - 20, NETWORK
        )
        tx_hash = flow.nimiq_client.include(tx)
        sponsor = Flow(FakeEvm(SPONSOR_KEY), flow.nimiq_client)
        with pytest.raises(BridgeOrchestratorError, match="zero address: it never mints"):
            await sponsor.execute_mint_flow(tx_hash, **kwargs)
        assert not sponsor.evm_client.minted and not sponsor.evm_client.preflights

    async def test_reports_an_earlier_lock_still_to_mint(self, flow):
        flow.nimiq_client.proofs["ef" * 32] = vector_proof("lock_2")
        with pytest.raises(BridgeOrchestratorError, match="nonce 1 must mint first"):
            await flow.execute_mint_flow("ef" * 32)

    async def test_refuses_an_invalid_proof_from_the_node(self, flow):
        proof, header = vector_proof("lock")
        tampered = header[:ROOT_AT] + bytes(32) + header[ROOT_AT + 32 :]
        flow.nimiq_client.proofs["cd" * 32] = (proof, tampered)
        with pytest.raises(BridgeOrchestratorError, match="cannot mint"):
            await flow.execute_mint_flow("cd" * 32)
        assert not flow.evm_client.minted

    async def test_builds_the_arguments_of_a_mint_it_would_refuse(self, flow):
        tx_hash = await self.lock(flow)
        flow.evm_client.nonces[DESTINATION.lower()] = 1
        flow.evm_client.lock_parser = False
        call = await flow.build_mint_call(tx_hash)
        assert (call.proof, call.header) == flow.nimiq_client.proofs[tx_hash]
        assert call.index == 0 and flow.evm_client.oracles == [EVM_ORACLE]
        assert not flow.evm_client.minted

    async def test_builds_the_arguments_of_a_lock_naming_another_bridge(self, flow):
        tx_hash = await self.lock(flow)
        flow.config.evm_bridge_address = "0x" + "77" * 20
        with pytest.raises(BridgeOrchestratorError, match="not the configured bridge"):
            await flow.execute_mint_flow(tx_hash)
        call = await flow.build_mint_call(tx_hash)
        assert (call.proof, call.header) == flow.nimiq_client.proofs[tx_hash]

    async def test_does_not_build_the_arguments_of_an_invalid_proof(self, flow):
        proof, header = vector_proof("lock")
        tampered = header[:ROOT_AT] + bytes(32) + header[ROOT_AT + 32 :]
        flow.nimiq_client.proofs["cd" * 32] = (proof, tampered)
        with pytest.raises(BridgeOrchestratorError, match="cannot mint"):
            await flow.build_mint_call("cd" * 32)


class TestMintFromAnOracleOfElectionBlocks:
    """The oracle stores only election blocks, so a lock finalized by a checkpoint is proven
    against the election block that closes its epoch: `HEIGHT`, the proofs' block."""

    EPOCH = 4 * 60

    @pytest.fixture
    def flow(self):
        flow = Flow()
        # Two election blocks after the anchor: `HEIGHT` is the second, at index 1.
        flow.evm_client.oracle_state = OracleState(
            1, HEIGHT - 2 * self.EPOCH, self.EPOCH, 1024, 1, HEIGHT - self.EPOCH, self.EPOCH
        )
        flow.nimiq_client.rpc_wallet.finalized_at = HEIGHT - 2 * 60
        flow.nimiq_client.on_send = flow.nimiq_client.include
        return flow

    async def lock(self, flow) -> str:
        return (await flow.execute_lock_flow(DESTINATION, 100_000))["nimiq_tx_hash"]

    async def test_a_lock_is_proven_against_the_election_block_of_its_epoch(self, flow):
        tx_hash = await self.lock(flow)
        flow.nimiq_client.proven_at.clear()
        result = await flow.execute_mint_flow(tx_hash)
        assert result["status"] == "minted"
        assert (result["macro_block_number"], result["proven_at_block"]) == (HEIGHT - 120, HEIGHT)
        # The chain has the election block, so the lock is checked and proven against it only.
        assert flow.nimiq_client.proven_at == [HEIGHT]
        [(call, _)] = flow.evm_client.minted
        assert call.index == 1

    async def test_a_pruned_own_macro_block_is_not_proven_against(self, flow):
        # Once the epoch is old enough, every node prunes all its blocks but the election block.
        tx_hash = await self.lock(flow)
        flow.nimiq_client.pruned.add(HEIGHT - 120)
        flow.nimiq_client.rpc_wallet.head = HEIGHT + self.EPOCH
        flow.nimiq_client.proven_at.clear()
        result = await flow.execute_mint_flow(tx_hash)
        assert result["status"] == "minted" and flow.nimiq_client.proven_at == [HEIGHT]

    @pytest.mark.parametrize(
        "head, proven_at", [(HEIGHT - 1, [HEIGHT - 120, HEIGHT]), (HEIGHT, [HEIGHT])]
    )
    async def test_checks_against_its_own_macro_block_until_the_chain_has_the_election_block(
        self, flow, monkeypatch, head, proven_at
    ):
        monkeypatch.setattr("bridge_tool.lock_flow.asyncio.sleep", _no_sleep)
        tx_hash = await self.lock(flow)
        flow.nimiq_client.proven_at.clear()
        wallet = flow.nimiq_client.rpc_wallet
        # The first read of the head returns `head`.
        wallet.head, wallet.advance = head - 1, 1
        assert (await flow.execute_mint_flow(tx_hash))["status"] == "minted"
        assert flow.nimiq_client.proven_at == proven_at

    async def test_the_lock_parser_is_read_once_the_oracle_stores_the_header(self, flow):
        # On an election block that activates a version, the bridge picks the parser by the
        # version start the oracle records when it stores the header.
        tx_hash = await self.lock(flow)
        await flow.execute_mint_flow(tx_hash)
        assert flow.evm_client.reads[:2] == ["oracle", "parser"]

    async def test_waits_for_an_election_block_a_few_minutes_away(self, flow, monkeypatch):
        monkeypatch.setattr("bridge_tool.lock_flow.asyncio.sleep", _no_sleep)
        tx_hash = await self.lock(flow)
        wallet = flow.nimiq_client.rpc_wallet
        flow.nimiq_client.proven_at.clear()
        wallet.head, wallet.advance = HEIGHT - 500, 100
        result = await flow.execute_mint_flow(tx_hash)
        assert result["status"] == "minted" and wallet.head >= HEIGHT
        # First at its own macro block, for the checks, then at the election block.
        assert flow.nimiq_client.proven_at == [HEIGHT - 120, HEIGHT]

    async def test_a_node_that_stops_short_of_the_election_block_fails(self, flow, monkeypatch):
        monkeypatch.setattr("bridge_tool.lock_flow.asyncio.sleep", _no_sleep)
        monkeypatch.setattr("bridge_tool.lock_flow._HEADER_WAIT_SECONDS", -1)
        tx_hash = await self.lock(flow)
        flow.nimiq_client.rpc_wallet.head = HEIGHT - 5
        with pytest.raises(BridgeOrchestratorError, match=f"did not reach block {HEIGHT}"):
            await flow.execute_mint_flow(tx_hash)
        assert not flow.evm_client.minted

    async def test_an_election_block_hours_away_says_when_to_come_back(self, flow):
        tx_hash = await self.lock(flow)
        flow.nimiq_client.rpc_wallet.head = HEIGHT - 601
        with pytest.raises(NotYetMintable) as raised:
            await flow.execute_mint_flow(tx_hash)
        message = str(raised.value)
        assert f"Nimiq block {HEIGHT}, the election block that closes the lock's epoch" in message
        assert "601 blocks from now, about 10 min. Run `mint` again then." in message
        # A full node keeps the lock's epoch until the election block that closes the next one.
        assert f"until block {HEIGHT + self.EPOCH}, about 14 min from now" in message
        assert not flow.evm_client.minted

    @pytest.mark.parametrize(
        "refused, reason",
        [
            ("nonce", "already consumed nonce 1"),
            ("bridge", "not the configured bridge"),
            ("key", "only the lock's destination"),
        ],
    )
    async def test_a_lock_that_cannot_mint_is_refused_before_any_wait(self, flow, refused, reason):
        tx_hash = await self.lock(flow)
        flow.nimiq_client.rpc_wallet.head = HEIGHT - 601
        flow.nimiq_client.proven_at.clear()
        if refused == "nonce":
            flow.evm_client.nonces[DESTINATION.lower()] = 1
        elif refused == "bridge":
            flow.config.evm_bridge_address = "0x" + "77" * 20
        else:
            flow.evm_client.account = Account.from_key(SPONSOR_KEY)
        with pytest.raises(BridgeOrchestratorError, match=reason) as raised:
            await flow.execute_mint_flow(tx_hash)
        assert not isinstance(raised.value, NotYetMintable)
        assert flow.nimiq_client.proven_at == [HEIGHT - 120]

    async def test_a_lock_is_still_final_at_its_own_macro_block(self, flow):
        flow.nimiq_client.rpc_wallet.head = HEIGHT - 300
        result = await flow.execute_lock_flow(DESTINATION, 100_000)
        assert result["status"] == "final"
        assert flow.nimiq_client.proven_at == [HEIGHT - 2 * 60]
        # It says when it becomes mintable.
        assert (result["macro_block_number"], result["mintable_at_block"]) == (HEIGHT - 120, HEIGHT)
        assert result["note"].startswith(
            f"Mintable once the EVM oracle stores Nimiq block {HEIGHT}, the election block that "
            "closes the lock's epoch, about 5 min from now."
        )

    async def test_a_lock_stays_final_when_the_oracle_cannot_be_read(self, flow, monkeypatch):
        async def rate_limited(oracle_address):
            raise Web3RPCError("429 Too Many Requests")

        monkeypatch.setattr(flow.evm_client, "get_oracle_state", rate_limited)
        result = await flow.execute_lock_flow(DESTINATION, 100_000)
        assert result["status"] == "final" and "mintable_at_block" not in result


class TestMintFromAnOracleOfSomeMacroBlocks:
    """The oracle stores one macro block in two, so a lock finalized by the one between is proven
    against the next: `HEIGHT`, the proofs' block, a checkpoint."""

    @pytest.fixture
    def flow(self):
        flow = Flow()
        flow.evm_client.oracle_state = OracleState(
            1, HEIGHT - 8 * 60, 2 * 60, 1024, 3, HEIGHT - 2 * 60, 16 * 60
        )
        flow.nimiq_client.rpc_wallet.finalized_at = HEIGHT - 60
        flow.nimiq_client.on_send = flow.nimiq_client.include
        return flow

    async def test_a_lock_is_proven_against_the_next_macro_block_the_oracle_stores(self, flow):
        result = await flow.execute_lock_flow(DESTINATION, 100_000)
        assert result["mintable_at_block"] == HEIGHT
        assert f"Nimiq block {HEIGHT}, the next macro block it stores" in result["note"]
        flow.nimiq_client.proven_at.clear()
        result = await flow.execute_mint_flow(result["nimiq_tx_hash"])
        # The chain has that block, so the lock is checked and proven against it only.
        assert flow.nimiq_client.proven_at == [HEIGHT]
        assert (result["macro_block_number"], result["proven_at_block"]) == (HEIGHT - 60, HEIGHT)
        [(call, _)] = flow.evm_client.minted
        assert call.index == 3


def test_a_wait_reads_as_a_time():
    assert _about(30) == "about 30 s"
    assert _about(600) == "about 10 min"
    assert _about(24_000) == "about 6 h 40 min"


class TestCommands:
    """Every failure is one line on stderr and exit status 1."""

    def invoke(self, command, args, error, entered=None):
        class Orchestrator:
            async def __aenter__(self):
                if entered is not None:
                    entered.append(True)
                return self

            async def __aexit__(self, *exc):
                return False

            async def execute_lock_flow(self, *args, **kwargs):
                raise error

            execute_mint_flow = execute_lock_flow

        return CliRunner().invoke(command, args, obj=SimpleNamespace(orchestrator=Orchestrator))

    @pytest.mark.parametrize(
        "error",
        [
            BridgeOrchestratorError("no route"),
            EvmClientError("no route"),
            NimiqClientError("no route"),
            NimiqWalletRPCError("no route"),
            TransientError("no route"),
        ],
    )
    @pytest.mark.parametrize(
        "command, args, action",
        [(mint, ["ab" * 32], "Mint"), (lock, [DESTINATION, "1"], "Lock")],
    )
    def test_client_errors_fail_in_one_line(self, command, args, action, error):
        result = self.invoke(command, args, error)
        assert result.exit_code == 1
        assert f"✗ {action} failed: no route" in result.output
        assert "Traceback" not in result.output

    def test_a_lock_that_mints_later_exits_with_its_own_status(self):
        result = self.invoke(mint, ["ab" * 32], NotYetMintable("Run `mint` again then."))
        assert result.exit_code == EXIT_NOT_YET == 75
        assert "Not mintable yet: Run `mint` again then." in result.output
        assert "✗" not in result.output

    def test_an_unexpected_error_still_fails_cleanly(self):
        result = self.invoke(mint, ["ab" * 32], KeyError("surprise"))
        assert result.exit_code == 1 and "✗ Unexpected error" in result.output

    def test_an_invalid_amount_fails_before_connecting(self):
        entered = []
        result = self.invoke(lock, [DESTINATION, "0.000001"], AssertionError("called"), entered)
        assert result.exit_code == 1 and "✗ Lock failed: Amount must be positive" in result.output
        assert not entered
