"""The burn and release flows against fake clients, on the A-6 vectors (§ 3.2, § 5.3, § 6.4)."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from click.testing import CliRunner

from bridge_tool.address import nimiq_address_to_bytes
from bridge_tool.bridge_monitor_client import BridgeMonitorError, RecordProof
from bridge_tool.burn_flow import BurnFlow, burn
from bridge_tool.burn_tree import OracleRing, PathNode, RecordTree
from bridge_tool.chain_config import POLYGON_AMOY_CHAIN_ID, POLYGON_MAINNET_CHAIN_ID
from bridge_tool.conversion import LUNA_PER_NIM, MAX_LUNA
from bridge_tool.errors import (
    BridgeOrchestratorError,
    EvmClientError,
    NimiqClientError,
    TransactionRefusedError,
    TransferFailedError,
)
from bridge_tool.nimiq_release import OracleState
from bridge_tool.nimiq_transaction import blake2b_hash

from .burn_fixtures import address, forwarded, nodes, records, tx_hash, unhex, vectors, written

RELEASE = vectors()["release"]
HASH_COUNT = vectors()["oracle"]["hashCount"]
TARGET = RELEASE["targetUserFriendly"]
KEY = RELEASE["privateKey"]
OTHER_KEY = "0x" + "07" * 32
NIMIQ_BRIDGE = unhex(vectors()["addresses"]["nimiqBridge"])


class FakeNimiq:
    def __init__(self, written_values: list[bytes], on_chain: int = 0, head: int = 9):
        self.ring = OracleRing(HASH_COUNT, written_values)
        self.on_chain = on_chain
        self.head = head
        self.unwritten_reads = 0  # getEntry answers "not written" this many more times
        self.replayed: list[bytes] | None = None
        self.sent: list[bytes] = []
        self.refusal: str | None = None
        self.included = True
        self.nimiq_network_id = RELEASE["networkId"]
        self.account_type: str | None = "basic"  # None: the lookup fails
        self.bridge: dict | None = {"type": "bridge", "sourceChainId": POLYGON_AMOY_CHAIN_ID}
        self.rpc_wallet = SimpleNamespace(get_block_number=self._head, get_account=self._account)

    async def _head(self) -> int:
        return self.head

    async def _account(self, address: str) -> dict:
        if nimiq_address_to_bytes(address) == NIMIQ_BRIDGE:
            account = self.bridge
        else:
            account = None if self.account_type is None else {"type": self.account_type}
        if account is None:
            raise NimiqClientError("connection refused")
        return account

    async def get_bridge_nonce(self, target: str) -> int:
        return self.on_chain

    async def get_oracle_entry(self, index: int) -> bytes | None:
        if self.unwritten_reads:
            self.unwritten_reads -= 1
            return None
        if self.ring.latest_index is None or index > self.ring.latest_index:
            return None
        return self.ring.slot_value(index)

    async def get_oracle_state(self) -> OracleState:
        return OracleState(HASH_COUNT, list(self.ring.slots), self.ring.latest_index)

    async def get_oracle_writes(self) -> list[bytes]:
        return list(self.ring.written if self.replayed is None else self.replayed)

    async def send_release(self, transaction: bytes) -> str:
        if self.refusal:
            raise TransactionRefusedError(self.refusal)
        self.sent.append(transaction)
        return RELEASE["hash"].removeprefix("0x")

    async def wait_for_transaction(self, tx_hash: str, timeout: int = 300) -> dict:
        if not self.included:
            raise NimiqClientError(f"Transaction {tx_hash} not included within {timeout}s")
        return {"blockNumber": self.head + 1}

    async def get_transaction_status(self, tx_hash: str) -> dict:
        return {"included": self.included}


class FakeEvm:
    chain_id = POLYGON_AMOY_CHAIN_ID

    def __init__(self, forwarded_records=()):
        self.web3 = SimpleNamespace(eth=SimpleNamespace(chain_id=self.chain_id))
        self.binding = (NIMIQ_BRIDGE, RELEASE["networkId"], "0x" + "0E" * 20)
        self.records = list(forwarded_records)
        self.sent: list[tuple[bytes, int, int]] = []
        self.mines = True
        self.status = 1

    async def get_bridge_binding(self, bridge_address):
        return self.binding

    async def send_burn(self, bridge, abi, target, nonce, amount) -> str:
        self.sent.append((target, nonce, amount))
        return "0x" + blake2b_hash(target + nonce.to_bytes(8, "big")).hex()

    def wait_for_burn(self, tx_hash: str):
        if not self.mines:
            raise EvmClientError("not mined within 180s")
        return SimpleNamespace(status=self.status, blockNumber=77)

    async def fetch_forwarded_records(self, oracle_address: str):
        return self.records


class FakeMonitor:
    def __init__(self, proofs: list[RecordProof] | None = None):
        self.proofs = proofs
        self.calls = 0

    async def get_proofs(self, tx_hash: str, max_attempts=None, delay=None):
        self.calls += 1
        if self.proofs is None:
            raise BridgeMonitorError("the relayer is down")
        return self.proofs


def relayer_proof(path: list[PathNode] | None = None) -> RecordProof:
    """What the relayer serves for record 0 after update 5: the vector release's proof."""
    return RecordProof(
        tx_hash=tx_hash(0),
        block_number=100,
        log_index=0,
        record=records()[0],
        path=tuple(path or nodes(RELEASE["path"])),
        merkle_root=RecordTree(forwarded()).root(),
        oracle_index=RELEASE["oracleIndex"],
    )


def make_flow(nimiq=None, evm=None, monitor=None, key=KEY) -> BurnFlow:
    flow = BurnFlow()
    flow.config = SimpleNamespace(
        nimiq_private_key=key,
        evm_bridge_address=vectors()["addresses"]["evmBridge"],
        nimiq_bridge_address=vectors()["addresses"]["nimiqBridgeUserFriendly"],
        evm_oracle_address="0x" + "0e" * 20,
        evm_bridge_start_block=0,
        evm_chain=None,
        network_id="testnet",
    )
    flow.nimiq_client = nimiq or FakeNimiq([])
    flow.evm_client = evm or FakeEvm()
    flow.monitor_client = monitor or FakeMonitor()
    flow._load_abi = lambda name: []
    return flow


class TestBurn:
    async def test_the_nonce_is_the_bridge_nonce_plus_one(self):
        evm = FakeEvm()
        flow = make_flow(FakeNimiq([], on_chain=3), evm)
        result = await flow.execute_burn_flow(TARGET, amount_luna=LUNA_PER_NIM)
        assert result["nonce"] == 4
        assert evm.sent == [(unhex(RELEASE["target"]), 4, LUNA_PER_NIM)]

    async def test_the_hash_is_reported_before_confirmation(self):
        evm = FakeEvm()
        evm.mines = False
        sent = []
        with pytest.raises(BridgeOrchestratorError, match="Do not burn again"):
            await make_flow(evm=evm).execute_burn_flow(
                TARGET, amount_luna=LUNA_PER_NIM, on_sent=sent.append
            )
        # In full: errors redact long hex strings.
        assert sent == [
            "0x" + blake2b_hash(unhex(RELEASE["target"]) + (1).to_bytes(8, "big")).hex()
        ]

    async def test_a_reverted_burn(self):
        evm = FakeEvm()
        evm.status = 0
        with pytest.raises(TransferFailedError, match="reverted"):
            await make_flow(evm=evm).execute_burn_flow(TARGET, amount_luna=LUNA_PER_NIM)


class TestBurnRefusals:
    async def test_a_fee_not_below_the_amount_burns_nothing(self):
        evm = FakeEvm()
        flow = make_flow(evm=evm)
        with pytest.raises(BridgeOrchestratorError, match="strictly below"):
            await flow.execute_burn_flow(TARGET, amount_luna=1, fee_luna=1)
        assert evm.sent == []

    @pytest.mark.parametrize("amount", [0, MAX_LUNA + 1, True, 1.5])
    async def test_an_amount_no_release_can_pay_burns_nothing(self, amount):
        evm = FakeEvm()
        with pytest.raises(BridgeOrchestratorError, match="not a Nimiq amount"):
            await make_flow(evm=evm).execute_burn_flow(TARGET, amount_luna=amount)
        assert evm.sent == []

    async def test_a_fee_that_is_not_a_whole_number_of_luna_burns_nothing(self):
        evm = FakeEvm()
        with pytest.raises(BridgeOrchestratorError, match="whole number of luna"):
            await make_flow(evm=evm).execute_burn_flow(
                TARGET, amount_luna=LUNA_PER_NIM, fee_luna=0.5
            )
        assert evm.sent == []

    async def test_the_amount_is_named(self):
        evm = FakeEvm()
        with pytest.raises(TypeError):
            await make_flow(evm=evm).execute_burn_flow(TARGET, LUNA_PER_NIM)
        assert evm.sent == []

    async def test_a_target_this_key_cannot_release_burns_nothing(self):
        evm = FakeEvm()
        flow = make_flow(evm=evm, key=OTHER_KEY)
        with pytest.raises(BridgeOrchestratorError, match="signed by its target"):
            await flow.execute_burn_flow(TARGET, amount_luna=LUNA_PER_NIM)
        assert evm.sent == []
        await flow.execute_burn_flow(TARGET, amount_luna=LUNA_PER_NIM, will_release=False)
        assert len(evm.sent) == 1

    @pytest.mark.parametrize(
        ("kind", "named"),
        [("htlc", "of type htlc"), ("vesting", "of type vesting"), (None, "could not be read")],
    )
    async def test_an_unreleased_burn_to_an_account_with_no_key_burns_nothing(self, kind, named):
        nimiq, evm = FakeNimiq([]), FakeEvm()
        nimiq.account_type = kind
        flow = make_flow(nimiq, evm, key=OTHER_KEY)
        with pytest.raises(BridgeOrchestratorError, match=f"Only a basic account .* {named}"):
            await flow.execute_burn_flow(TARGET, amount_luna=LUNA_PER_NIM, will_release=False)
        assert evm.sent == []


class TestBurnWiring:
    """A Nimiq bridge releases only burns of its source chain that name it, and the EvmBridge
    writes its own chain and Nimiq bridge into each record. A burn whose deployment is wired
    otherwise is never released, so the tool refuses it before reading the nonce."""

    @pytest.mark.parametrize("chain", [POLYGON_AMOY_CHAIN_ID, POLYGON_MAINNET_CHAIN_ID])
    async def test_a_bridge_that_releases_another_chains_burns_burns_nothing(self, chain):
        evm = FakeEvm()
        evm.chain_id = chain
        evm.web3.eth.chain_id = chain
        flow = make_flow(evm=evm)
        if chain == POLYGON_AMOY_CHAIN_ID:
            # Control: the bridge releases this chain's burns.
            await flow.execute_burn_flow(TARGET, amount_luna=LUNA_PER_NIM)
            assert len(evm.sent) == 1
            return
        with pytest.raises(
            BridgeOrchestratorError, match=f"chain {POLYGON_AMOY_CHAIN_ID}, not 137"
        ):
            await flow.execute_burn_flow(TARGET, amount_luna=LUNA_PER_NIM)
        assert evm.sent == []

    @pytest.mark.parametrize(
        ("change", "refusal"),
        [
            ({"rpc_chain": 1}, "The EVM RPC serves chain 1"),
            ({"binding": b"\xd4" * 20}, "wired to the Nimiq bridge"),
            ({"network": 6}, "wired to Nimiq network 6"),
            ({"bridge": {"type": "basic"}}, "is of type basic, not a Nimiq bridge"),
            ({"bridge": None}, "could not be read, not a Nimiq bridge"),
            ({"bridge": {"type": "bridge"}}, "releases the burns of chain None"),
        ],
    )
    @pytest.mark.parametrize("will_release", [True, False])
    async def test_a_burn_no_bridge_can_release_burns_nothing(self, change, refusal, will_release):
        nimiq, evm = FakeNimiq([]), FakeEvm()
        if "rpc_chain" in change:
            evm.web3.eth.chain_id = change["rpc_chain"]
        if "binding" in change:
            evm.binding = (change["binding"], *evm.binding[1:])
        if "network" in change:
            evm.binding = (evm.binding[0], change["network"], evm.binding[2])
        if "bridge" in change:
            nimiq.bridge = change["bridge"]
        flow = make_flow(nimiq, evm)
        with pytest.raises(BridgeOrchestratorError, match=refusal):
            await flow.execute_burn_flow(
                TARGET, amount_luna=LUNA_PER_NIM, will_release=will_release
            )
        assert evm.sent == []


class TestBurnCommand:
    def invoke(self, amount):
        burned = []

        class Orchestrator:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

            async def execute_complete_burn_flow(self, nimiq_address, *, amount_luna, **kwargs):
                burned.append(amount_luna)
                raise BridgeOrchestratorError("stop here")

        obj = SimpleNamespace(orchestrator=Orchestrator)
        return CliRunner().invoke(burn, [TARGET, amount], obj=obj), burned

    def test_the_amount_is_read_exactly(self):
        # As a float, 0.29 NIM is 28,999.999999999996 luna.
        result, burned = self.invoke("0.29")
        assert burned == [29_000]
        assert "Burning 29000 luna of wNIM" in result.output

    @pytest.mark.parametrize("amount", ["0.000001", "1.0000000000000000000000000001", "abc"])
    def test_an_amount_that_is_no_whole_luna_burns_nothing(self, amount):
        result, burned = self.invoke(amount)
        assert result.exit_code == 1 and "✗ Burn failed" in result.output
        assert burned == []


class TestRelease:
    async def test_the_release_is_the_vector_transaction(self):
        nimiq = FakeNimiq(written(5), on_chain=0, head=RELEASE["validityStartHeight"])
        flow = make_flow(nimiq, monitor=FakeMonitor([relayer_proof()]))
        result = await flow.execute_release_flow(tx_hash(0), fee_luna=RELEASE["fee"])
        assert nimiq.sent == [unhex(RELEASE["transaction"])]
        assert result["nimiq_tx_hash"] == RELEASE["hash"].removeprefix("0x")
        assert (result["value_luna"], result["fee_luna"]) == (RELEASE["value"], RELEASE["fee"])
        assert result["oracle_index"] == RELEASE["oracleIndex"]

    async def test_the_fee_defaults_to_zero(self):
        nimiq = FakeNimiq(written(5))
        flow = make_flow(nimiq, monitor=FakeMonitor([relayer_proof()]))
        assert (await flow.execute_release_flow(tx_hash(0)))["value_luna"] == RELEASE["amount"]

    async def test_it_waits_until_the_oracle_holds_the_root(self):
        nimiq = FakeNimiq(written(5))
        nimiq.unwritten_reads = 2
        monitor = FakeMonitor([relayer_proof()])
        flow = make_flow(nimiq, monitor=monitor)
        await flow.execute_release_flow(tx_hash(0), oracle_delay=0)
        assert monitor.calls == 3 and len(nimiq.sent) == 1

    async def test_a_path_the_oracle_never_holds_is_never_signed(self):
        forged = nodes(RELEASE["path"])
        forged[0] = PathNode(bytes(32), forged[0].left)
        nimiq = FakeNimiq(written(5))
        flow = make_flow(nimiq, monitor=FakeMonitor([relayer_proof(forged)]))
        with pytest.raises(BridgeOrchestratorError, match="does not hold"):
            await flow.execute_release_flow(tx_hash(0), oracle_attempts=3, oracle_delay=0)
        assert nimiq.sent == []

    @pytest.mark.parametrize("fee", [RELEASE["amount"], RELEASE["amount"] + 1])
    async def test_a_fee_not_below_the_amount_is_refused(self, fee):
        nimiq = FakeNimiq(written(5))
        flow = make_flow(nimiq, monitor=FakeMonitor([relayer_proof()]))
        with pytest.raises(BridgeOrchestratorError, match="strictly below"):
            await flow.execute_release_flow(tx_hash(0), fee_luna=fee)
        assert nimiq.sent == []

    async def test_a_non_target_key_signs_nothing(self):
        nimiq = FakeNimiq(written(5))
        flow = make_flow(nimiq, monitor=FakeMonitor([relayer_proof()]), key=OTHER_KEY)
        with pytest.raises(BridgeOrchestratorError, match="no burn"):
            await flow.execute_release_flow(tx_hash(0))
        assert nimiq.sent == []


class TestReleaseChoice:
    async def released(self, k: int, on_chain: int, self_relay: bool = True):
        nimiq = FakeNimiq(written(5), on_chain=on_chain)
        flow = make_flow(nimiq, evm=FakeEvm(forwarded()))
        return await flow.execute_release_flow(tx_hash(k), self_relay=self_relay)

    async def test_a_consumed_nonce(self):
        with pytest.raises(BridgeOrchestratorError, match="already consumed"):
            await self.released(0, on_chain=1)

    async def test_a_later_nonce_waits_for_the_earlier_burn(self):
        with pytest.raises(BridgeOrchestratorError, match="next is 1"):
            await self.released(4, on_chain=0)

    async def test_a_burn_shaped_record_from_another_contract(self):
        with pytest.raises(BridgeOrchestratorError, match="no burn from"):
            await self.released(2, on_chain=1)

    async def test_the_next_burn_releases(self):
        assert (await self.released(4, on_chain=1))["nonce"] == 2


class TestReleaseAgain:
    async def test_a_refused_release_says_why_and_is_not_waited_for(self):
        nimiq = FakeNimiq(written(5))
        nimiq.refusal = "A release to the same target is pending"
        nimiq.wait_for_transaction = AsyncMock()
        flow = make_flow(nimiq, FakeEvm(forwarded()), FakeMonitor([relayer_proof()]))
        with pytest.raises(BridgeOrchestratorError, match="refused the release: A release to the"):
            await flow.execute_release_flow(tx_hash(0))
        nimiq.wait_for_transaction.assert_not_awaited()

    async def test_a_release_that_did_not_land_is_signed_again_on_a_rerun(self):
        nimiq = FakeNimiq(written(5), head=RELEASE["validityStartHeight"])
        nimiq.included = False
        flow = make_flow(nimiq, monitor=FakeMonitor([relayer_proof()]))
        with pytest.raises(BridgeOrchestratorError, match="signs it against a fresh proof"):
            await flow.execute_release_flow(tx_hash(0), fee_luna=RELEASE["fee"])
        nimiq.included, nimiq.head = True, nimiq.head + 60
        result = await flow.execute_release_flow(tx_hash(0), fee_luna=RELEASE["fee"])
        assert len(nimiq.sent) == 2 and nimiq.sent[1] != nimiq.sent[0]
        assert result["status"] == "completed"


class TestSelfRelay:
    async def test_it_rebuilds_the_vector_release(self):
        nimiq = FakeNimiq(written(5), head=RELEASE["validityStartHeight"])
        monitor = FakeMonitor(None)
        flow = make_flow(nimiq, evm=FakeEvm(forwarded()), monitor=monitor)
        result = await flow.execute_release_flow(
            tx_hash(0), self_relay=True, fee_luna=RELEASE["fee"]
        )
        assert nimiq.sent == [unhex(RELEASE["transaction"])]
        assert result["proof_source"] == "self-relay" and monitor.calls == 0

    async def test_records_past_the_newest_root_do_not_matter(self):
        # The newest root after update 4 covers 11 records; 18 are forwarded.
        nimiq = FakeNimiq(written(4))
        flow = make_flow(nimiq, evm=FakeEvm(forwarded()))
        result = await flow.execute_release_flow(tx_hash(0), self_relay=True)
        assert result["oracle_index"] == 7

    async def test_no_root_covers_the_burn_yet(self):
        nimiq = FakeNimiq(written(2), on_chain=1)
        flow = make_flow(nimiq, evm=FakeEvm(forwarded()))
        with pytest.raises(BridgeOrchestratorError, match="no root covering"):
            await flow.execute_release_flow(tx_hash(4), self_relay=True)

    async def test_an_incomplete_oracle_history_is_refused(self):
        nimiq = FakeNimiq(written(5))
        nimiq.replayed = written(5)[:-1]
        flow = make_flow(nimiq, evm=FakeEvm(forwarded()))
        with pytest.raises(BridgeOrchestratorError, match="index_history"):
            await flow.execute_release_flow(tx_hash(0), self_relay=True)
        assert nimiq.sent == []


def test_the_fixture_addresses_are_the_vectors():
    assert address("nimiqBridge") == vectors()["addresses"]["nimiqBridgeUserFriendly"]
    assert address("oracle") != TARGET
    assert unhex(RELEASE["target"]) == make_flow_key_address()


def make_flow_key_address() -> bytes:
    return BurnFlow._release_key(SimpleNamespace(config=SimpleNamespace(nimiq_private_key=KEY)))[1]
