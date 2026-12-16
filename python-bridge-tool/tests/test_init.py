"""`init`: a Blake2b Nimiq oracle, and no bridge before the EVM oracle's anchor or for a wNIM not
denominated in luna. Existing contracts are kept only when asked."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from click.testing import CliRunner

from bridge_tool.address import bytes_to_nimiq_address
from bridge_tool.bridge_tx_builder import address_of, public_key_of
from bridge_tool.burn_flow import BurnFlow, init
from bridge_tool.chain_config import (
    ETHEREUM_SEPOLIA_CHAIN_ID,
    POLYGON_AMOY_CHAIN_ID,
    POLYGON_MAINNET_CHAIN_ID,
    chain_config,
)
from bridge_tool.errors import BridgeOrchestratorError, EvmClientError
from bridge_tool.nimiq_release import ORACLE_MAX_HASH_COUNT, contracts_creation_cost

# What `init` pays with its default oracle.
CONTRACTS_CREATION_COST = contracts_creation_cost(ORACLE_MAX_HASH_COUNT)

EVM_BRIDGE = "0x" + "4f" * 20
EVM_ORACLE = "0x" + "e0" * 20
OWNER = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
ANCHOR = 3_075_210
NIMIQ_ORACLE = bytes_to_nimiq_address(bytes([0x0A] * 20))
NIMIQ_BRIDGE = bytes_to_nimiq_address(bytes([0x0B] * 20))
OPERATOR_KEY = "c0" * 32
OPERATOR = bytes_to_nimiq_address(address_of(public_key_of(bytes.fromhex(OPERATOR_KEY))))


def init_flow(head: int, chain_id: int = POLYGON_AMOY_CHAIN_ID, **config) -> BurnFlow:
    """A BurnFlow on the EVM chain `chain_id` whose Nimiq head is `head`, before any contract
    exists, with an operator that can pay for both. `flow.accounts` holds what the node answers
    for each address, the contracts as init would create them."""
    flow = BurnFlow()
    flow.config = SimpleNamespace(
        **{
            "nimiq_oracle_address": None,
            "nimiq_bridge_address": None,
            "evm_oracle_address": EVM_ORACLE,
            "evm_bridge_address": EVM_BRIDGE,
            "nimiq_private_key": OPERATOR_KEY,
            **config,
        }
    )
    flow.evm_client = MagicMock()
    flow.evm_client.chain_id = chain_id
    flow.evm_client.web3.eth.chain_id = chain_id
    flow.evm_client.get_oracle_anchor_height.return_value = ANCHOR
    flow.evm_client.get_token_decimals.return_value = 5
    flow.nimiq_client = MagicMock()
    flow.nimiq_client.rpc_wallet.get_block_number = AsyncMock(return_value=head)
    flow.nimiq_client.deploy_oracle_contract = AsyncMock(return_value=NIMIQ_ORACLE)
    flow.nimiq_client.deploy_bridge_contract = AsyncMock(return_value=NIMIQ_BRIDGE)
    flow.accounts = {
        OPERATOR: {"type": "basic", "balance": CONTRACTS_CREATION_COST},
        NIMIQ_ORACLE: {"type": "oracle"},
        NIMIQ_BRIDGE: {"type": "bridge", "oracleAddress": NIMIQ_ORACLE, "sourceChainId": chain_id},
    }
    flow.nimiq_client.rpc_wallet.get_account = AsyncMock(
        side_effect=lambda address: flow.accounts.get(address, {"type": "basic", "balance": 0})
    )
    return flow


def init_flow_with_contracts(**bridge) -> BurnFlow:
    """An init_flow whose configured oracle and bridge both exist, the bridge with the oracle
    and chain init deploys it with unless `bridge` says otherwise. The config spells the
    oracle without the RPC's spaces."""
    oracle = NIMIQ_ORACLE.replace(" ", "")
    flow = init_flow(ANCHOR, nimiq_oracle_address=oracle, nimiq_bridge_address=NIMIQ_BRIDGE)
    accounts = {
        oracle: {"type": "oracle"},
        NIMIQ_BRIDGE: {
            "type": "bridge",
            "oracleAddress": NIMIQ_ORACLE,
            "sourceChainId": POLYGON_AMOY_CHAIN_ID,
            **bridge,
        },
    }
    flow.nimiq_client.rpc_wallet.get_account = AsyncMock(side_effect=accounts.get)
    return flow


def assert_nothing_deployed(flow: BurnFlow) -> None:
    flow.nimiq_client.deploy_oracle_contract.assert_not_awaited()
    flow.nimiq_client.deploy_bridge_contract.assert_not_awaited()


@pytest.mark.parametrize("head", [0, ANCHOR - 60, ANCHOR - 1])
async def test_refuses_before_the_anchor(head):
    flow = init_flow(head)
    with pytest.raises(BridgeOrchestratorError, match=f"anchor election block {ANCHOR}"):
        await flow.initialize_bridge()
    flow.evm_client.get_oracle_anchor_height.assert_called_once_with(EVM_ORACLE)
    assert_nothing_deployed(flow)


@pytest.mark.parametrize("chain_id", [POLYGON_AMOY_CHAIN_ID, ETHEREUM_SEPOLIA_CHAIN_ID])
@pytest.mark.parametrize("head", [ANCHOR, ANCHOR + 1])
async def test_deploys_from_the_anchor_on(head, chain_id):
    flow = init_flow(head, chain_id)
    deployed: dict[str, str] = {}
    result = await flow.initialize_bridge(oracle_hash_count=360, deployed=deployed)
    assert result == {"oracle_address": NIMIQ_ORACLE, "bridge_address": NIMIQ_BRIDGE}
    assert deployed == {"Nimiq oracle": NIMIQ_ORACLE, "Nimiq bridge": NIMIQ_BRIDGE}
    flow.nimiq_client.deploy_oracle_contract.assert_awaited_once()
    assert flow.nimiq_client.deploy_oracle_contract.await_args.kwargs["hash_count"] == 360
    flow.nimiq_client.deploy_bridge_contract.assert_awaited_once()
    assert flow.nimiq_client.deploy_bridge_contract.await_args.args == (
        NIMIQ_ORACLE,
        chain_config(chain_id, EVM_BRIDGE),
        chain_id,
    )


async def test_a_creation_sent_but_not_final_is_named_with_its_transaction():
    flow = init_flow(ANCHOR)

    async def sent_then_interrupted(oracle_address, blob, chain_id, on_sent):
        on_sent("cd" * 32)
        raise KeyboardInterrupt

    flow.nimiq_client.deploy_bridge_contract = AsyncMock(side_effect=sent_then_interrupted)
    deployed: dict[str, str] = {}
    with pytest.raises(KeyboardInterrupt):
        await flow.initialize_bridge(deployed=deployed)
    assert deployed == {
        "Nimiq oracle": NIMIQ_ORACLE,
        "Nimiq bridge": "not yet final: transaction " + "cd" * 32,
    }


@pytest.mark.parametrize("hash_count", [0, ORACLE_MAX_HASH_COUNT + 1])
async def test_refuses_an_oracle_size_core_rejects(hash_count):
    flow = init_flow(ANCHOR)
    with pytest.raises(BridgeOrchestratorError, match=f"from 1 to {ORACLE_MAX_HASH_COUNT}"):
        await flow.initialize_bridge(oracle_hash_count=hash_count)
    assert_nothing_deployed(flow)


async def test_refuses_an_operator_that_cannot_pay_for_both_contracts():
    flow = init_flow(ANCHOR)
    flow.accounts[OPERATOR] = {"type": "basic", "balance": CONTRACTS_CREATION_COST - 1}
    with pytest.raises(BridgeOrchestratorError, match=f"{OPERATOR} holds"):
        await flow.initialize_bridge()
    assert_nothing_deployed(flow)


@pytest.mark.parametrize(
    "created, refusal",
    [
        ({NIMIQ_ORACLE: {"type": "basic"}}, "no oracle at"),
        ({NIMIQ_BRIDGE: {"type": "basic"}}, "no bridge at"),
        (
            {
                NIMIQ_BRIDGE: {
                    "type": "bridge",
                    "oracleAddress": OWNER,
                    "sourceChainId": POLYGON_AMOY_CHAIN_ID,
                }
            },
            "Refusing to keep .* proves against the oracle",
        ),
        (
            {
                NIMIQ_BRIDGE: {
                    "type": "bridge",
                    "oracleAddress": NIMIQ_ORACLE,
                    "sourceChainId": POLYGON_MAINNET_CHAIN_ID,
                }
            },
            "Refusing to keep .* burns of chain 137",
        ),
    ],
)
async def test_what_init_created_is_checked(created, refusal):
    flow = init_flow(ANCHOR)
    flow.accounts.update(created)
    deployed: dict[str, str] = {}
    with pytest.raises(BridgeOrchestratorError, match=refusal):
        await flow.initialize_bridge(deployed=deployed)
    assert deployed == {"Nimiq oracle": NIMIQ_ORACLE, "Nimiq bridge": NIMIQ_BRIDGE}


async def test_refuses_an_rpc_of_another_chain():
    flow = init_flow(ANCHOR, ETHEREUM_SEPOLIA_CHAIN_ID, network_id="testnet", evm_chain=None)
    flow.evm_client.web3.eth.chain_id = POLYGON_AMOY_CHAIN_ID
    with pytest.raises(BridgeOrchestratorError, match="serves chain 80002"):
        await flow.initialize_bridge()
    assert_nothing_deployed(flow)


async def test_refuses_a_chain_it_has_no_chain_config_for():
    flow = init_flow(ANCHOR, POLYGON_MAINNET_CHAIN_ID)
    with pytest.raises(BridgeOrchestratorError, match="no Nimiq chain config for EVM chain 137"):
        await flow.initialize_bridge()
    assert_nothing_deployed(flow)


async def test_refuses_when_the_anchor_cannot_be_read():
    flow = init_flow(ANCHOR)
    flow.evm_client.get_oracle_anchor_height.side_effect = EvmClientError("no anchor")
    with pytest.raises(BridgeOrchestratorError, match="no anchor"):
        await flow.initialize_bridge()
    assert_nothing_deployed(flow)


@pytest.mark.parametrize("decimals", [0, 4, 6, 18])
async def test_refuses_a_wnim_not_in_luna(decimals):
    flow = init_flow(ANCHOR)
    flow.evm_client.get_token_decimals.return_value = decimals
    with pytest.raises(BridgeOrchestratorError, match=f"has {decimals} decimals"):
        await flow.initialize_bridge()
    flow.evm_client.get_token_decimals.assert_called_once_with(EVM_BRIDGE)
    assert_nothing_deployed(flow)


async def test_existing_contracts_are_kept_only_with_reuse():
    flow = init_flow_with_contracts()
    with pytest.raises(BridgeOrchestratorError, match="already exist .*--reuse"):
        await flow.initialize_bridge()
    result = await flow.initialize_bridge(reuse=True)
    assert result == {
        "oracle_address": flow.config.nimiq_oracle_address,
        "bridge_address": NIMIQ_BRIDGE,
    }
    assert_nothing_deployed(flow)


@pytest.mark.parametrize(
    "bridge, refusal",
    [
        ({"oracleAddress": bytes_to_nimiq_address(bytes(20))}, "proves against the oracle"),
        ({"oracleAddress": None}, "proves against the oracle"),
        ({"sourceChainId": POLYGON_MAINNET_CHAIN_ID}, "burns of chain 137"),
    ],
)
async def test_a_reused_bridge_must_name_the_oracle_and_chain(bridge, refusal):
    flow = init_flow_with_contracts(**bridge)
    with pytest.raises(BridgeOrchestratorError, match=refusal):
        await flow.initialize_bridge(reuse=True)
    assert_nothing_deployed(flow)


async def test_reused_contracts_still_need_a_wnim_in_luna():
    flow = init_flow_with_contracts()
    flow.evm_client.get_token_decimals.return_value = 18
    with pytest.raises(BridgeOrchestratorError, match="has 18 decimals"):
        await flow.initialize_bridge(reuse=True)
    assert_nothing_deployed(flow)


async def test_refuses_when_the_decimals_cannot_be_read():
    flow = init_flow(ANCHOR)
    flow.evm_client.get_token_decimals.side_effect = EvmClientError("no decimals")
    with pytest.raises(BridgeOrchestratorError, match="no decimals"):
        await flow.initialize_bridge()
    assert_nothing_deployed(flow)


@pytest.mark.parametrize("missing", ["evm_oracle_address", "evm_bridge_address"])
async def test_refuses_without_the_evm_contracts(missing):
    flow = init_flow(ANCHOR, **{missing: None})
    with pytest.raises(BridgeOrchestratorError, match=missing):
        await flow.initialize_bridge()
    assert_nothing_deployed(flow)


async def test_a_failed_read_of_what_init_created_is_not_a_missing_contract():
    flow = init_flow(ANCHOR)
    accounts = flow.nimiq_client.rpc_wallet.get_account.side_effect

    async def unreadable_bridge(address):
        if address == NIMIQ_BRIDGE:
            raise ConnectionError("socket closed")
        return accounts(address)

    flow.nimiq_client.rpc_wallet.get_account = AsyncMock(side_effect=unreadable_bridge)
    with pytest.raises(BridgeOrchestratorError, match="Could not read the bridge .*socket closed"):
        await flow.initialize_bridge()


def test_init_prints_what_it_created_before_failing_with_full_hashes():
    async def fails_after_the_oracle(oracle_hash_count, reuse, deployed):
        deployed["Nimiq oracle"] = NIMIQ_ORACLE
        deployed["Nimiq bridge"] = "not yet final: transaction " + "cd" * 32
        raise BridgeOrchestratorError("the bridge never became final")

    class Orchestrator:
        initialize_bridge = staticmethod(fails_after_the_oracle)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

    obj = SimpleNamespace(orchestrator=Orchestrator, config_path=None)
    result = CliRunner().invoke(init, [], obj=obj)
    assert result.exit_code == 1
    assert f"Nimiq oracle: {NIMIQ_ORACLE}" in result.output
    assert "cd" * 32 in result.output, "the hash is printed, not redacted"
