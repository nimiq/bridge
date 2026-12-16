"""`deploy`: the pieces that need no chain. The e2e suite deploys every instance with it."""

import os
import signal
import threading
import time
from itertools import count
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from click.testing import CliRunner
from eth_account import Account
from web3.utils.address import get_create_address

from bridge_tool import deploy as deploy_module
from bridge_tool.deploy import (
    SETTER_GAS,
    OracleHeaders,
    counting_nonces,
    deploy,
    deploy_instance,
    evm_oracle_args,
    header_format,
    load_artifact,
    read_at_mined_block,
    require_evm_funds,
    run_interruptibly,
    send,
    wire_evm_bridge,
)
from bridge_tool.errors import BridgeOrchestratorError

REPO = Path(__file__).resolve().parents[2]
# Unit-albatross: 60 blocks a batch, 12 batches an epoch.
POLICY = {
    "genesisBlockNumber": 0,
    "blocksPerBatch": 60,
    "batchesPerEpoch": 12,
    "blocksPerEpoch": 720,
}


def test_the_header_format_is_core_rs_layout():
    length, *offsets = header_format(REPO)
    assert length == 371
    assert all(0 < offset < length for offset in offsets)


def test_a_missing_artifact_names_the_compile_step(tmp_path):
    with pytest.raises(BridgeOrchestratorError, match="npx hardhat compile"):
        load_artifact(tmp_path, "EvmBridge")


def orchestrator(rpc_chain: int = 11_155_111, chain_id: int = 11_155_111, **config):
    """An orchestrator on EVM chain `chain_id` whose RPC serves `rpc_chain`."""
    orchestrator = SimpleNamespace(
        config=SimpleNamespace(
            **{
                "network_id": "testnet",
                "evm_chain": "ethereum-sepolia",
                "nimiq_oracle_address": None,
                "nimiq_bridge_address": None,
                **config,
            }
        ),
        evm_client=SimpleNamespace(chain_id=chain_id, web3=MagicMock()),
        nimiq_client=MagicMock(get_policy_constants=AsyncMock(return_value=POLICY)),
    )
    orchestrator.evm_client.web3.eth.chain_id = rpc_chain
    return orchestrator


@pytest.mark.parametrize(
    "setup, refusal",
    [
        ({"rpc_chain": 80002}, "serves chain 80002"),
        ({"rpc_chain": 137, "chain_id": 137}, "no Nimiq chain config for EVM chain 137"),
        ({"nimiq_bridge_address": "NQ07 0000"}, "creates new Nimiq contracts"),
    ],
)
async def test_refuses_before_deploying_anything(setup, refusal):
    instance = orchestrator(**setup)
    with pytest.raises(BridgeOrchestratorError, match=refusal):
        await deploy_instance(instance, REPO, "0x" + "11" * 32, "0x" + "22" * 32)
    instance.nimiq_client.get_policy_constants.assert_not_awaited()
    instance.evm_client.web3.eth.send_raw_transaction.assert_not_called()


ORACLE_OWNER_KEY = "0x" + "11" * 32
DEPLOYER_KEY = "0x" + "22" * 32


def tx_hash(index: int) -> str:
    return f"0x{index:064x}"


@pytest.fixture
def stub_evm(monkeypatch):
    """Every EVM transaction is sent with nonce = its index, counted from 0, and succeeds,
    creating the next of a run of addresses, unless its index is in the returned set, when it
    fails once sent; every contract has code. Returns the set and the addresses created so
    far."""
    failing: set[int] = set()
    created: list[str] = []
    sent = count()

    def fake_send(w3, key, tx, on_sent=None):
        index = next(sent)
        if on_sent is not None:
            on_sent(tx_hash(index), index)
        if index in failing:
            raise BridgeOrchestratorError(f"transaction {index} reverted")
        created.append("0x" + f"{index + 1:040x}")
        return SimpleNamespace(contractAddress=created[-1], blockNumber=index + 1, status=1)

    monkeypatch.setattr(deploy_module, "send", fake_send)
    monkeypatch.setattr(
        deploy_module,
        "load_artifact",
        lambda repo, name: {"abi": [], "bytecode": "0x", "contractName": name},
    )
    monkeypatch.setattr(deploy_module, "creation_gas", lambda *args: 1)
    monkeypatch.setattr(deploy_module, "require_evm_funds", lambda w3, gas: None)
    return failing, created


def deployable(initialize_bridge, chain_id: int = 11_155_111) -> SimpleNamespace:
    """An orchestrator on EVM chain `chain_id` that passes every check before deploying, whose
    `init` is `initialize_bridge`."""
    instance = orchestrator(rpc_chain=chain_id, chain_id=chain_id)
    instance.nimiq_client = MagicMock(
        get_policy_constants=AsyncMock(return_value=POLICY),
        get_last_election_block=AsyncMock(return_value=720),
        get_raw_macro_header=AsyncMock(return_value=bytes(371)),
    )
    instance.nimiq_client.rpc_wallet.get_block_number = AsyncMock(return_value=750)
    instance.evm_client.web3.eth.get_code.return_value = b"\x01"
    instance.evm_client.web3.eth.account = Account
    instance.require_creation_funds = AsyncMock()
    instance.initialize_bridge = initialize_bridge
    return instance


async def test_the_anchor_is_the_nodes_last_election_block(stub_evm):
    instance = deployable(AsyncMock(side_effect=BridgeOrchestratorError("stop")))
    with pytest.raises(BridgeOrchestratorError, match="stop"):
        await deploy_instance(instance, REPO, ORACLE_OWNER_KEY, DEPLOYER_KEY)
    instance.nimiq_client.get_last_election_block.assert_awaited_once_with(750)
    instance.nimiq_client.get_raw_macro_header.assert_awaited_once_with(720)


def test_an_oracle_stores_a_header_every_whole_number_of_batches_that_divides_the_epoch():
    anchor = bytes(371)
    assert evm_oracle_args(REPO, anchor, POLICY, 5)[3:] == (720, 60, 5)
    assert evm_oracle_args(REPO, anchor, POLICY, 5, "election")[3:] == (720, 720, 5)
    assert evm_oracle_args(REPO, anchor, POLICY, 5, 3)[3:] == (720, 180, 5)
    for headers in (5, 0, 24, "checkpoints"):
        with pytest.raises(BridgeOrchestratorError, match="divides the epoch's 12"):
            evm_oracle_args(REPO, anchor, POLICY, 5, headers)


def test_the_oracle_headers_are_named_as_deploy_takes_them():
    for headers, name, described in [
        ("macro", "macro", "every macro block"),
        (1, "macro", "every macro block"),
        ("election", "election", "only the election blocks"),
        (12, "election", "only the election blocks"),
        (4, "4", "one macro block in 4"),
    ]:
        stored = OracleHeaders.of(POLICY, headers)
        assert (stored.name, str(stored)) == (name, described)


def test_the_oracle_checks_its_anchor_against_the_nodes_genesis():
    testnet = {**POLICY, "genesisBlockNumber": 3_032_010}
    assert evm_oracle_args(REPO, bytes(371), testnet, 5)[2] == 3_032_010


@pytest.mark.parametrize(
    "chain_id, headers, layout",
    [
        (11_155_111, None, (720, 720)),
        (1, None, (720, 720)),
        (80_002, None, (720, 60)),
        (11_155_111, "macro", (720, 60)),
        (80_002, "election", (720, 720)),
        (80_002, 6, (720, 360)),
    ],
)
async def test_the_oracle_stores_only_election_blocks_on_ethereum_unless_told(
    stub_evm, monkeypatch, chain_id, headers, layout
):
    built = []
    args = deploy_module.evm_oracle_args
    monkeypatch.setattr(
        deploy_module, "evm_oracle_args", lambda *a: built.append(args(*a)) or built[-1]
    )
    instance = deployable(AsyncMock(side_effect=BridgeOrchestratorError("stop")), chain_id)
    with pytest.raises(BridgeOrchestratorError, match="stop"):
        await deploy_instance(instance, REPO, ORACLE_OWNER_KEY, DEPLOYER_KEY, headers=headers)
    # Built once for the funds check and once to deploy.
    assert [oracle[3:5] for oracle in built] == [layout, layout]


async def test_an_interval_that_does_not_divide_the_epoch_deploys_nothing(stub_evm):
    _, created = stub_evm
    instance = deployable(AsyncMock())
    with pytest.raises(BridgeOrchestratorError, match="not 5"):
        await deploy_instance(instance, REPO, ORACLE_OWNER_KEY, DEPLOYER_KEY, headers=5)
    assert created == []


async def test_a_failed_init_names_every_contract_it_left_behind(stub_evm):
    _, created = stub_evm

    async def init_creating_only_the_oracle(oracle_hash_count, deployed):
        deployed["Nimiq oracle"] = "NQ07 ORACLE"
        raise BridgeOrchestratorError("the bridge could not be created")

    deployed: dict[str, str] = {}
    instance = deployable(init_creating_only_the_oracle)
    with pytest.raises(BridgeOrchestratorError, match="could not be created"):
        await deploy_instance(instance, REPO, ORACLE_OWNER_KEY, DEPLOYER_KEY, deployed=deployed)
    # Transactions: the oracle, the bridge, setOracle, the lock parser.
    assert deployed == {
        "EvmOracle": created[0],
        "EvmBridge": created[1],
        "LockParser": created[3],
        "Nimiq oracle": "NQ07 ORACLE",
    }


async def test_a_bridge_whose_set_oracle_fails_is_named_too(stub_evm):
    failing, created = stub_evm
    failing.add(2)  # setOracle
    deployed: dict[str, str] = {}
    instance = deployable(AsyncMock())
    with pytest.raises(BridgeOrchestratorError, match="transaction 2 reverted"):
        await deploy_instance(instance, REPO, ORACLE_OWNER_KEY, DEPLOYER_KEY, deployed=deployed)
    assert deployed == {"EvmOracle": created[0], "EvmBridge": created[1]}
    instance.initialize_bridge.assert_not_awaited()


async def test_a_creation_sent_but_not_mined_is_named_with_its_transaction(stub_evm):
    failing, created = stub_evm
    failing.add(1)  # the EvmBridge's creation: its receipt never comes
    deployed: dict[str, str] = {}
    instance = deployable(AsyncMock())
    with pytest.raises(BridgeOrchestratorError):
        await deploy_instance(instance, REPO, ORACLE_OWNER_KEY, DEPLOYER_KEY, deployed=deployed)
    deployer = Account.from_key(DEPLOYER_KEY).address
    assert deployed == {
        "EvmOracle": created[0],
        "EvmBridge": f"{get_create_address(deployer, 1)}, not yet mined: transaction " + tx_hash(1),
    }


@pytest.mark.parametrize("same_key", [False, True])
async def test_the_funds_check_covers_each_keys_part(stub_evm, monkeypatch, same_key):
    creation = {"EvmOracle": 1_000_000, "EvmBridge": 2_000_000, "LockParser": 300_000}
    monkeypatch.setattr(
        deploy_module,
        "creation_gas",
        lambda w3, key, artifact, *args: creation[artifact["contractName"]],
    )
    checked = []

    def check(w3, gas):
        checked.append(gas)
        raise BridgeOrchestratorError("checked")

    monkeypatch.setattr(deploy_module, "require_evm_funds", check)
    owner_key = DEPLOYER_KEY if same_key else ORACLE_OWNER_KEY
    with pytest.raises(BridgeOrchestratorError, match="checked"):
        await deploy_instance(deployable(AsyncMock()), REPO, owner_key, DEPLOYER_KEY)
    owner, deployer = (Account.from_key(key).address for key in (owner_key, DEPLOYER_KEY))
    deployer_part = 2_000_000 + 300_000 + 4 * SETTER_GAS
    if same_key:
        assert checked == [{deployer: 1_000_000 + deployer_part}]
    else:
        assert checked == [{owner: 1_000_000, deployer: deployer_part}]


async def test_nothing_is_deployed_without_the_funds(stub_evm, monkeypatch):
    _, created = stub_evm

    def short(w3, gas):
        raise BridgeOrchestratorError("Not enough to pay for the deployment")

    monkeypatch.setattr(deploy_module, "require_evm_funds", short)
    instance = deployable(AsyncMock())
    with pytest.raises(BridgeOrchestratorError, match="Not enough"):
        await deploy_instance(instance, REPO, ORACLE_OWNER_KEY, DEPLOYER_KEY)
    assert created == []

    monkeypatch.setattr(deploy_module, "require_evm_funds", lambda w3, gas: None)
    instance.require_creation_funds.side_effect = BridgeOrchestratorError("holds 5 luna")
    with pytest.raises(BridgeOrchestratorError, match="holds 5 luna"):
        await deploy_instance(instance, REPO, ORACLE_OWNER_KEY, DEPLOYER_KEY)
    assert created == []


def test_the_funds_check_prices_each_senders_gas_at_the_max_fee():
    w3 = MagicMock()
    w3.eth.get_block.return_value = {"baseFeePerGas": 10}
    w3.eth.max_priority_fee = 2
    balances = {"0xowner": 22 * 1_000, "0xdeployer": 22 * 2_000 - 1}
    w3.eth.get_balance.side_effect = balances.get
    with pytest.raises(BridgeOrchestratorError) as refusal:
        require_evm_funds(w3, {"0xowner": 1_000, "0xdeployer": 2_000})
    assert "0xdeployer" in str(refusal.value)
    assert "0xowner" not in str(refusal.value)
    require_evm_funds(w3, {"0xowner": 1_000, "0xdeployer": 1_999})


def test_a_wiring_read_back_wrong_is_refused(stub_evm, monkeypatch):
    monkeypatch.setattr(deploy_module, "nimiq_address_to_evm", lambda address: "0x" + "0b" * 20)
    w3 = MagicMock()
    bridge = w3.eth.contract.return_value
    reads = {
        "nimiqBridgeAddress": "0x" + "0b" * 20,
        "nimiqNetworkId": 24,
        "lockParsers": "0xparser",
        "oracle": "0xoracle",
    }
    for name, value in reads.items():
        getattr(bridge.functions, name).return_value.call.return_value = value

    def wire(network_id: int) -> None:
        wire_evm_bridge(
            w3, DEPLOYER_KEY, REPO, "0xbridge", "0xoracle", "NQ07", network_id, {3: "0xparser"}
        )

    with pytest.raises(BridgeOrchestratorError, match=r"wrong \['nimiqNetworkId'\]"):
        wire(5)
    wire(24)


def test_a_read_at_a_just_mined_block_is_retried(monkeypatch):
    monkeypatch.setattr(deploy_module, "READ_RETRY_SECS", 0)
    answers = iter([ValueError("header not found"), ValueError("header not found"), b"\x01"])

    def read():
        answer = next(answers)
        if isinstance(answer, Exception):
            raise answer
        return answer

    assert read_at_mined_block(read) == b"\x01"
    with pytest.raises(ValueError, match="header not found"):
        read_at_mined_block(lambda: (_ for _ in ()).throw(ValueError("header not found")))


async def test_a_node_behind_on_the_nonce_does_not_get_a_spent_one():
    w3 = MagicMock()
    w3.eth.get_transaction_count.return_value = 5
    w3.eth.send_raw_transaction.return_value = bytes(32)
    w3.eth.wait_for_transaction_receipt.return_value = SimpleNamespace(status=1)
    nonces = []
    w3.eth.account.from_key.return_value.sign_transaction.side_effect = lambda tx: (
        nonces.append(tx["nonce"]) or MagicMock()
    )
    sepolia = {"chainId": 11_155_111}

    @counting_nonces
    async def deployment():
        send(w3, ORACLE_OWNER_KEY, dict(sepolia))
        send(w3, ORACLE_OWNER_KEY, dict(sepolia))
        # Another chain has nonces of its own.
        send(w3, ORACLE_OWNER_KEY, {"chainId": 80_002})
        # A send that fails takes no nonce.
        w3.eth.send_raw_transaction.side_effect = ValueError("rejected")
        with pytest.raises(ValueError):
            send(w3, ORACLE_OWNER_KEY, dict(sepolia))
        w3.eth.send_raw_transaction.side_effect = None
        send(w3, ORACLE_OWNER_KEY, dict(sepolia))
        # A nonce the caller names is kept.
        send(w3, ORACLE_OWNER_KEY, {**sepolia, "nonce": 3})

    await deployment()
    assert nonces == [5, 6, 5, 7, 7, 3]

    # Outside a deployment, and in the next one, the node's count alone decides: a nonce counted
    # for a transaction that never landed, or that a test chain rolled back, holds nothing back.
    nonces.clear()
    send(w3, ORACLE_OWNER_KEY, dict(sepolia))

    @counting_nonces
    async def next_deployment():
        send(w3, ORACLE_OWNER_KEY, dict(sepolia))

    await next_deployment()
    assert nonces == [5, 5]
    assert deploy_module._next_nonce.get() is None


def test_a_sent_transaction_is_reported_before_the_wait():
    w3 = MagicMock()
    w3.eth.get_transaction_count.return_value = 9
    w3.eth.send_raw_transaction.return_value = bytes.fromhex("ab" * 32)
    w3.eth.wait_for_transaction_receipt.side_effect = TimeoutError("not mined")
    reported = []
    with pytest.raises(TimeoutError):
        send(w3, ORACLE_OWNER_KEY, {"chainId": 1}, on_sent=lambda h, n: reported.append((h, n)))
    assert reported == [("0x" + "ab" * 32, 9)]


def test_ctrl_c_interrupts_blocking_steps_at_once():
    async def blocking():
        time.sleep(5)

    threading.Timer(0.2, os.kill, (os.getpid(), signal.SIGINT)).start()
    started = time.monotonic()
    with pytest.raises(KeyboardInterrupt):
        run_interruptibly(blocking())
    assert time.monotonic() - started < 2
    assert signal.getsignal(signal.SIGINT) is signal.default_int_handler


def test_a_repo_without_contracts_is_refused_up_front(tmp_path):
    result = CliRunner().invoke(deploy, ["--repo", str(tmp_path)])
    assert result.exit_code == 2
    assert "is --repo the checkout's root?" in result.output


class CliOrchestrator:
    config = SimpleNamespace(evm_private_key=DEPLOYER_KEY)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


def test_an_interrupted_deployment_names_what_it_left_behind(monkeypatch):
    async def interrupted(
        orchestrator, repo, oracle_owner_key, deployer_key, hash_count, deployed, headers
    ):
        deployed["EvmOracle"] = "0x" + "01" * 20
        raise KeyboardInterrupt

    monkeypatch.setattr(deploy_module, "deploy_instance", interrupted)
    obj = SimpleNamespace(orchestrator=CliOrchestrator)
    result = CliRunner().invoke(deploy, ["--repo", str(REPO)], obj=obj)
    assert result.exit_code == 1
    assert "Deployment interrupted" in result.output
    assert "EvmOracle: 0x" + "01" * 20 in result.output


@pytest.mark.parametrize(
    "option, headers",
    [
        ([], None),
        (["--headers", "election"], "election"),
        (["--headers", "macro"], "macro"),
        (["--headers", "6"], 6),
    ],
)
def test_headers_names_what_the_oracle_stores(monkeypatch, option, headers):
    asked = []

    async def deploy_instance(*args, headers):
        asked.append(headers)
        raise BridgeOrchestratorError("stop")

    monkeypatch.setattr(deploy_module, "deploy_instance", deploy_instance)
    obj = SimpleNamespace(orchestrator=CliOrchestrator)
    result = CliRunner().invoke(deploy, ["--repo", str(REPO), *option], obj=obj)
    assert result.exit_code == 1 and "stop" in result.output
    assert asked == [headers]


@pytest.mark.parametrize("value", ["0", "-2", "checkpoints"])
def test_headers_refuses_anything_but_a_layout_or_a_number_of_batches(value):
    obj = SimpleNamespace(orchestrator=CliOrchestrator)
    result = CliRunner().invoke(deploy, ["--repo", str(REPO), "--headers", value], obj=obj)
    assert result.exit_code == 2
    assert "is not macro, election or a number of batches" in result.output
