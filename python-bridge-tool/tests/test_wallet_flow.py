"""Transfers signed by a wallet: what it gets to sign, and how far they are."""

import struct
from types import SimpleNamespace

import pytest
from web3 import Web3
from web3.exceptions import TransactionNotFound

from bridge_tool.abi import load_abi
from bridge_tool.address import bytes_to_nimiq_address, nimiq_address_to_bytes
from bridge_tool.burn_tree import Burn
from bridge_tool.config import BridgeConfig, ConfigurationError
from bridge_tool.errors import BridgeOrchestratorError, NimiqClientError, TransactionRefusedError
from bridge_tool.evm_client import EvmClient
from bridge_tool.evm_mint import OracleState
from bridge_tool.mint_tx_builder import build_lock_recipient_data, build_signed_lock_transaction
from bridge_tool.nimiq_rpc_wallet_ws import NimiqWalletRPCError
from bridge_tool.orchestrator import BridgeOrchestrator
from bridge_tool.wallet_flow import NonceError, NotReadyError, SentBurn, WalletFlow

from . import test_burn_flow as burns
from . import test_lock_flow as locks
from .burn_fixtures import records, tx_hash, unhex, vectors, written
from .test_mint_tx_builder import VECTOR_SENDER_KEY

SENDER = bytes_to_nimiq_address(b"\x11" * 20)
CONTRACT = Web3().eth.contract(
    address=Web3.to_checksum_address(locks.EVM_BRIDGE), abi=load_abi("EvmBridge.json")
)
POLICY = {
    "genesisBlockNumber": locks.HEIGHT - 60 * 10,
    "blocksPerBatch": 60,
    "transactionValidityWindow": 7200,
}


def lock_tx(nonce=1, block=locks.HEIGHT - 10, **changes) -> dict:
    """A lock as `getTransactionByHash` serves it."""
    data = build_lock_recipient_data(
        nonce,
        bytes.fromhex(locks.DESTINATION[2:]),
        locks.CHAIN_ID,
        bytes.fromhex(locks.EVM_BRIDGE[2:]),
    )
    return {
        "hash": "aa" * 32,
        "from": SENDER,
        "to": bytes_to_nimiq_address(locks.NIMIQ_BRIDGE),
        "value": 100_000,
        "recipientData": data.hex(),
        "blockNumber": block,
        "executionResult": True,
        **changes,
    }


@pytest.fixture
def flow():
    """A keyless flow whose sender holds 5 NIM."""

    class Flow(locks.Flow, WalletFlow):
        pass

    flow = Flow()
    flow.config.nimiq_private_key = flow.config.evm_private_key = ""
    flow.evm_client.account = None
    flow.evm_client._bridge = lambda address: CONTRACT
    rpc = flow.nimiq_client.rpc_wallet
    rpc.pushed = []

    async def policy():
        return POLICY

    async def account(address):
        return {"type": "basic", "balance": 500_000}

    async def push(tx_hex):
        rpc.pushed.append(tx_hex)
        return "aa" * 32

    rpc.get_policy_constants, rpc.get_account, rpc.push_transaction = policy, account, push
    return flow


class TestKeylessConfig:
    def test_the_files_keys_are_ignored(self, tmp_path):
        path = tmp_path / "config.toml"
        path.write_text(
            '[network]\nnimiq_rpc_url = "ws://localhost:8648"\nevm_rpc_url = "http://localhost"\n'
            'bridge_monitor_url = "http://localhost"\nnetwork_id = "testnet"\n'
            f'[keys]\nnimiq_private_key = "{"11" * 32}"\nevm_private_key = "{"22" * 32}"\n'
        )
        config = BridgeConfig.from_file(str(path), require_keys=False)
        assert (config.nimiq_private_key, config.evm_private_key) == ("", "")
        assert BridgeOrchestrator(config).evm_client.account is None

    def test_keys_are_required_by_default(self, flow):
        flow.config.validate(require_keys=False)
        with pytest.raises(ConfigurationError, match="nimiq_private_key"):
            flow.config.validate()

    async def test_a_keyless_client_sends_nothing(self, flow):
        client = EvmClient(flow.config)
        with pytest.raises(Exception, match="Account is not loaded"):
            await client.send_burn(locks.EVM_BRIDGE, load_abi("EvmBridge.json"), bytes(20), 1, 1)


class TestPrepareLock:
    async def test_names_everything_the_keyguard_checks(self, flow):
        flow.evm_client.nonces[locks.DESTINATION.lower()] = 3
        prepared = await flow.prepare_lock(SENDER, locks.DESTINATION.lower(), 100_000)
        assert prepared == {
            "sender": SENDER,
            "bridge": bytes_to_nimiq_address(locks.NIMIQ_BRIDGE),
            "evm_chain_id": locks.CHAIN_ID,
            "evm_bridge": locks.EVM_BRIDGE,
            "evm_recipient": locks.DESTINATION,
            "nonce": 4,
            "value_luna": 100_000,
            "validity_start_height": 3_464_100,
            "expires_at_block": 3_471_300,
        }

    @pytest.mark.parametrize(
        ("change", "refusal"),
        [
            ({"value": 500_001}, "holds 500000 luna"),
            ({"value": 0}, "not a Nimiq amount"),
            ({"destination": "0x" + "00" * 20}, "zero address"),
            ({"destination": locks.EVM_BRIDGE}, "EVM bridge itself"),
            ({"sender": "NQ00 BOGUS"}, "Invalid Nimiq address"),
            ({"type": "vesting"}, "of type vesting"),
            ({"binding": b"\xd4" * 20}, "wired to the Nimiq bridge"),
            ({"network": 6}, "wired to Nimiq network 6"),
        ],
    )
    async def test_refuses_what_would_fail_or_be_lost(self, flow, change, refusal):
        if "binding" in change:
            flow.evm_client.binding = (change["binding"], *flow.evm_client.binding[1:])
        if "network" in change:
            bridge, _, oracle = flow.evm_client.binding
            flow.evm_client.binding = (bridge, change["network"], oracle)
        if "type" in change:

            async def account(address):
                return {"type": change["type"], "balance": 500_000}

            flow.nimiq_client.rpc_wallet.get_account = account
        with pytest.raises(BridgeOrchestratorError, match=refusal):
            await flow.prepare_lock(
                change.get("sender", SENDER),
                change.get("destination", locks.DESTINATION),
                change.get("value", 100_000),
            )


class TestSend:
    def signed(self, bridge=locks.NIMIQ_BRIDGE, nonce=1) -> tuple[bytes, bytes, bytes]:
        data = bytes.fromhex(lock_tx(nonce)["recipientData"])
        return build_signed_lock_transaction(VECTOR_SENDER_KEY, bridge, data, 7, 0, 1, 5)

    def lock(self, bridge=locks.NIMIQ_BRIDGE) -> bytes:
        return self.signed(bridge)[0]

    def test_reads_back_what_was_signed(self, flow):
        raw, tx_hash_, sender = self.signed(nonce=3)
        lock = flow.read_lock(raw)
        assert (lock.tx_hash, lock.sender) == (tx_hash_.hex(), bytes_to_nimiq_address(sender))
        assert (lock.nonce, lock.value_luna, lock.destination) == (3, 7, locks.DESTINATION)

    async def test_takes_only_what_the_sender_signed(self, flow):
        raw = self.lock()
        for position in (5, 60, 110, 112, 130, len(raw) - 1):  # sender, data, value, ..., signature
            forged = bytearray(raw)
            forged[position] ^= 1
            with pytest.raises(BridgeOrchestratorError, match="not signed|not a lock"):
                await flow.send_lock(bytes(forged))
        assert flow.nimiq_client.rpc_wallet.pushed == []

    @pytest.mark.parametrize("consumed", [1, 2])
    async def test_does_not_send_a_lock_whose_number_is_used(self, flow, consumed):
        flow.evm_client.nonces[locks.DESTINATION.lower()] = consumed
        with pytest.raises(NonceError, match="could never be minted"):
            await flow.send_lock(self.lock())
        assert flow.nimiq_client.rpc_wallet.pushed == []

    async def test_does_not_send_a_lock_ahead_of_its_turn(self, flow):
        with pytest.raises(NonceError, match="number 2, but the next one to mint is 1"):
            await flow.send_lock(self.signed(nonce=2)[0])

    async def test_pushes_a_lock(self, flow):
        assert await flow.send_lock(self.lock()) == self.signed()[1].hex()
        assert flow.nimiq_client.rpc_wallet.pushed == [self.lock().hex()]

    async def test_is_no_relay_for_other_transactions(self, flow):
        for raw in (self.lock(b"\x99" * 20), b"", b"\x00" * 138, self.lock()[:80]):
            with pytest.raises(BridgeOrchestratorError, match="not a lock"):
                await flow.send_lock(raw)
        with pytest.raises(BridgeOrchestratorError, match="not a release"):
            await flow.send_release(self.lock())
        assert flow.nimiq_client.rpc_wallet.pushed == []

    @pytest.mark.parametrize(
        ("error", "raised"),
        [
            (TransactionRefusedError("Transaction already in mempool"), None),
            (TransactionRefusedError("Transaction already included in chain"), None),
            (TransactionRefusedError("Insufficient funds"), TransactionRefusedError),
            (NimiqWalletRPCError("connection reset"), NimiqClientError),
        ],
    )
    async def test_tells_a_refusal_from_a_maybe_and_from_a_resend(self, flow, error, raised):
        async def push(tx_hex):
            raise error

        flow.nimiq_client.rpc_wallet.push_transaction = push
        if raised is None:
            assert await flow.send_lock(self.lock()) == self.signed()[1].hex()
            return
        with pytest.raises(raised) as caught:
            await flow.send_lock(self.lock())
        assert isinstance(caught.value, TransactionRefusedError) == (
            raised is TransactionRefusedError
        )


class TestLockState:
    async def phase(self, flow, tx, head=locks.HEIGHT, oracle=locks.HEIGHT, interval=60) -> dict:
        flow.nimiq_client.rpc_wallet.head = head
        flow.evm_client.oracle_state = OracleState(
            1, locks.HEIGHT - 60, interval, 1024, 1, oracle, 4 * 60
        )
        flow.nimiq_client.chain["aa" * 32] = tx
        return await flow.lock_state("0x" + "AA" * 32)

    async def test_goes_through_every_phase(self, flow):
        assert (await self.phase(flow, None))["phase"] == "unknown"
        assert (await self.phase(flow, lock_tx(executionResult=False)))["phase"] == "failed"
        assert (await self.phase(flow, lock_tx(), head=locks.HEIGHT - 1))["phase"] == "included"
        assert (await self.phase(flow, lock_tx(), oracle=locks.HEIGHT - 60))["phase"] == "final"
        state = await self.phase(flow, lock_tx())
        assert state["phase"] == "mintable"
        assert (state["sender"], state["destination"]) == (SENDER, locks.DESTINATION)
        assert (state["nonce"], state["value_luna"]) == (1, 100_000)
        assert (state["final_at"], state["mintable_at"]) == (locks.HEIGHT, locks.HEIGHT)
        flow.evm_client.nonces[locks.DESTINATION.lower()] = 1
        assert (await self.phase(flow, lock_tx()))["phase"] == "redeemed"

    async def test_waits_for_the_election_block_where_the_oracle_stores_only_those(self, flow):
        state = await self.phase(flow, lock_tx(), interval=240)
        assert state["phase"] == "final"
        assert state["mintable_at"] == locks.HEIGHT + 180
        assert state["provable_until"] == locks.HEIGHT + 180 + 240

    async def test_a_lock_in_a_macro_blocks_own_batch_start(self, flow):
        state = await self.phase(flow, lock_tx(block=locks.HEIGHT - 59))
        assert state["final_at"] == locks.HEIGHT

    async def test_refuses_another_bridges_lock(self, flow):
        other = struct.pack(">Q20sQ20s", 1, b"\x01" * 20, locks.CHAIN_ID, b"\x02" * 20)
        for tx in (
            lock_tx(recipientData=""),
            lock_tx(recipientData=other.hex()),
            lock_tx(to=SENDER),
        ):
            with pytest.raises(BridgeOrchestratorError, match="not a lock"):
                await self.phase(flow, tx)


class TestPrepareMint:
    @pytest.fixture
    def minting(self, flow):
        """A lock the node has, with a proof of it."""
        data = bytes.fromhex(lock_tx()["recipientData"])
        raw, tx_hash_, _ = build_signed_lock_transaction(
            VECTOR_SENDER_KEY, locks.NIMIQ_BRIDGE, data, 100_000, 0, 1, locks.NETWORK
        )
        name = tx_hash_.hex()
        flow.nimiq_client.chain[name] = lock_tx(hash=name)
        flow.nimiq_client.proofs[name] = locks.proof_for(raw)
        flow.senders = []

        async def preflight(bridge, call, sender):
            flow.senders.append(sender)

        flow.evm_client.preflight_mint = preflight
        return flow, name

    async def test_is_the_call_the_destination_sends(self, minting):
        flow, name = minting
        prepared = await flow.prepare_mint(name, locks.DESTINATION.lower())
        function, args = CONTRACT.decode_function_input(prepared["data"])
        assert function.fn_name == "mint"
        assert args["historicTx"] == flow.nimiq_client.proofs[name][0].historic_transaction
        assert (prepared["to"], prepared["from"]) == (locks.EVM_BRIDGE, locks.DESTINATION)
        assert (prepared["chain_id"], prepared["nonce"]) == (locks.CHAIN_ID, 1)
        assert flow.senders == [locks.DESTINATION]

    async def test_refuses_anyone_else(self, minting):
        flow, name = minting
        with pytest.raises(BridgeOrchestratorError, match="Only the lock's destination"):
            await flow.prepare_mint(name, "0x" + "05" * 20)

    async def test_says_that_it_is_not_ready_instead_of_waiting(self, minting):
        flow, name = minting
        flow.evm_client.oracle_state = OracleState(
            1, locks.HEIGHT - 60, 240, 1024, 1, locks.HEIGHT, 240
        )
        with pytest.raises(NotReadyError, match="it is final"):
            await flow.prepare_mint(name, locks.DESTINATION)


# ---- burns ------------------------------------------------------------------------------------

BURN = Burn.parse(records()[0])
BURNER = Web3.to_checksum_address("0x" + "77" * 20)
BURN_BLOCK = 100


class FakeEth:
    chain_id = burns.POLYGON_AMOY_CHAIN_ID

    def __init__(self):
        self.receipt = {
            "status": 1,
            "blockNumber": BURN_BLOCK,
            "from": "0x" + "99" * 20,
            "logs": [],
        }
        self.known = True
        self.finalized = BURN_BLOCK

    def get_transaction_receipt(self, tx_hash_):
        if self.receipt is None:
            raise TransactionNotFound("no receipt")
        return self.receipt

    def get_transaction(self, tx_hash_):
        if not self.known:
            raise TransactionNotFound("no transaction")

    def get_block(self, tag):
        assert tag == "finalized"
        return {"number": self.finalized}


class FakeContract:
    """The EVM bridge, whose logs are read off the receipt."""

    address = Web3.to_checksum_address(vectors()["addresses"]["evmBridge"])

    def __init__(self, burned=((BURN.target, BURN.nonce, BURN.amount_luna),)):
        burned_logs = [
            self.log({"to": to, "nimiq_nonce": nonce, "amount": amount})
            for to, nonce, amount in burned
        ]
        transfers = [
            self.log({"from": BURNER, "to": "0x" + "00" * 20, "value": amount})
            for _, _, amount in burned
        ]
        self.events = SimpleNamespace(
            TokensBurned=lambda: SimpleNamespace(process_receipt=lambda r, e: burned_logs),
            Transfer=lambda: SimpleNamespace(process_receipt=lambda r, e: transfers),
        )

    def log(self, args):
        return {
            "args": args,
            "address": self.address,
            "transactionHash": unhex(tx_hash(0)),
            "blockNumber": BURN_BLOCK,
        }

    def encode_abi(self, function, args):
        return CONTRACT.encode_abi(function, args=args)


def burn_flow(nimiq=None, monitor=None, contract=None):
    class Flow(WalletFlow):
        pass

    flow = Flow()
    flow.__dict__.update(
        burns.make_flow(nimiq or burns.FakeNimiq(written(5)), monitor=monitor).__dict__
    )
    eth = FakeEth()
    flow.evm_client.web3 = SimpleNamespace(eth=eth)
    flow.evm_client._require_web3 = lambda: flow.evm_client.web3
    contract = contract or FakeContract()
    flow.evm_client._bridge = lambda address: contract

    async def balance(bridge, abi, address):
        return 1_000_000

    flow.evm_client.get_token_balance = balance
    return flow, eth


class TestBurns:
    async def test_the_call_burns_for_the_targets_next_nonce(self):
        flow, _ = burn_flow(burns.FakeNimiq([], on_chain=3))
        prepared = await flow.prepare_burn(BURNER.lower(), burns.TARGET, 1_000_000)
        function, args = CONTRACT.decode_function_input(prepared["data"])
        assert function.fn_name == "burn"
        assert args == {
            "target": unhex(burns.RELEASE["target"]),
            "nimiq_nonce": 4,
            "amount": 1_000_000,
        }
        assert (prepared["from"], prepared["nonce"]) == (BURNER, 4)

    async def test_refuses_more_than_the_burner_holds(self):
        flow, _ = burn_flow()
        with pytest.raises(BridgeOrchestratorError, match="holds 1000000 luna of wNIM"):
            await flow.prepare_burn(BURNER, burns.TARGET, 1_000_001)

    async def test_refuses_a_target_without_a_key(self):
        nimiq = burns.FakeNimiq([])
        nimiq.account_type = "htlc"
        flow, _ = burn_flow(nimiq)
        with pytest.raises(BridgeOrchestratorError, match="Only a basic account"):
            await flow.prepare_burn(BURNER, burns.TARGET, 1)

    async def test_goes_through_every_phase(self):
        nimiq = burns.FakeNimiq(written(5))
        monitor = burns.FakeMonitor([burns.relayer_proof()])
        flow, eth = burn_flow(nimiq, monitor)

        async def phase():
            return (await flow.burn_state(tx_hash(0)))["phase"]

        receipt, eth.receipt, eth.known = eth.receipt, None, False
        assert await phase() == "unknown"
        eth.known = True
        assert await phase() == "pending"
        eth.receipt = {**receipt, "status": 0}
        assert await phase() == "failed"
        eth.receipt, eth.finalized = receipt, BURN_BLOCK - 1
        assert await phase() == "confirmed"
        eth.finalized = BURN_BLOCK
        served, monitor.proofs = monitor.proofs, None
        assert await phase() == "final"
        monitor.proofs = served
        nimiq.unwritten_reads = 1
        assert await phase() == "proven"
        state = await flow.burn_state(tx_hash(0))
        assert state["phase"] == "releasable"
        assert state["burner"] == BURNER
        assert nimiq_address_to_bytes(state["target"]) == BURN.target
        assert (state["nonce"], state["amount_luna"]) == (BURN.nonce, BURN.amount_luna)
        nimiq.on_chain = BURN.nonce
        assert await phase() == "redeemed"

    async def test_of_several_burns_means_the_one_released_next(self):
        burned = [(BURN.target, 1, 10), (BURN.target, 2, 20), (b"\x05" * 20, 1, 30)]
        flow, _ = burn_flow(burns.FakeNimiq([], on_chain=1), contract=FakeContract(burned))
        state = await flow.burn_state(tx_hash(0), burns.TARGET)
        assert (state["nonce"], state["amount_luna"]) == (2, 20)

    async def test_another_contracts_transaction_is_no_burn(self):
        flow, _ = burn_flow(contract=FakeContract(burned=()))
        with pytest.raises(BridgeOrchestratorError, match="burned nothing"):
            await flow.burn_state(tx_hash(0))


class TestPrepareRelease:
    async def test_is_the_vectors_proof_in_the_hubs_fields(self):
        nimiq = burns.FakeNimiq(written(5), head=77)
        flow, _ = burn_flow(nimiq, burns.FakeMonitor([burns.relayer_proof()]))
        prepared = await flow.prepare_release(tx_hash(0), burns.TARGET)
        assert bytes.fromhex(prepared["burn_record"]) == records()[0]
        assert prepared["oracle_state_index"] == burns.RELEASE["oracleIndex"]
        assert prepared["validity_start_height"] == 77
        # The signed vector transaction holds the same record and path, byte for byte.
        signed = unhex(burns.RELEASE["transaction"]).hex()
        assert prepared["burn_record"] + prepared["merkle_proof"] in signed

    async def test_says_that_there_is_no_proof_yet(self):
        flow, _ = burn_flow(monitor=burns.FakeMonitor(None))
        with pytest.raises(NotReadyError, match="cannot be released yet"):
            await flow.prepare_release(tx_hash(0), burns.TARGET)

    async def test_sends_only_this_bridges_releases(self):
        flow, _ = burn_flow()
        pushed = []

        async def push(tx_hex):
            pushed.append(tx_hex)
            return "ab" * 32

        flow.nimiq_client.rpc_wallet.push_transaction = push
        raw = unhex(burns.RELEASE["transaction"])
        assert await flow.send_release(raw) == "ab" * 32
        with pytest.raises(BridgeOrchestratorError, match="not a release"):
            await flow.send_release(raw[:1] + b"\x99" * 20 + raw[21:])
        assert pushed == [raw.hex()]


class TestParsing:
    def test_lists_a_lock(self, flow):
        lock = flow.parse_lock(lock_tx(nonce=7, executionResult=False))
        assert (lock.nonce, lock.sender, lock.destination) == (7, SENDER, locks.DESTINATION)
        assert not lock.succeeded

    def test_finds_whose_wnim_was_burned(self):
        flow, _ = burn_flow()
        name = tx_hash(0).removeprefix("0x")
        burn = SentBurn(name, burns.TARGET, BURN.nonce, BURN.amount_luna, BURN_BLOCK)
        assert flow.burner_of(burn) == BURNER

    def test_lists_a_burn_under_the_same_form_of_hash_as_a_lock(self):
        contract = FakeContract()
        logs = contract.events.TokensBurned().process_receipt(None, None)
        contract.events.TokensBurned = lambda: SimpleNamespace(
            get_logs=lambda from_block, to_block: logs
        )
        flow, _ = burn_flow(contract=contract)
        (burn,) = flow.list_burns(1, BURN_BLOCK)
        assert burn.tx_hash == tx_hash(0).removeprefix("0x")
        assert (burn.nonce, burn.amount_luna) == (BURN.nonce, BURN.amount_luna)
