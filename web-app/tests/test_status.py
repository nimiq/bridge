"""Tests for the status probes, against a stub relayer and stub chain clients."""

from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer
from bridge_tool.network import NETWORKS, get_evm_chain_id

from bridge_web_app import status as status_module
from bridge_web_app.status import gather_status, relayer_mismatches

from .conftest import (
    BRIDGE_ADDRESS,
    EVM_BRIDGE_ADDRESS,
    EVM_ORACLE_ADDRESS,
    EVM_RPC_URL,
    ORACLE_ADDRESS,
)

INFO = {
    "evm": {
        "chain_id": 80002,
        "bridge": EVM_BRIDGE_ADDRESS.lower(),
        "oracle": EVM_ORACLE_ADDRESS,
        "header_interval": 60,
    },
    "nimiq": {"network": "TestAlbatross", "bridge": BRIDGE_ADDRESS, "oracle": ORACLE_ADDRESS},
}
READ_AT = 1_764_892_800
#: All that `evm-relayer/src/api/relay_status.rs` serves.
RELAY_STATUS = {
    "submitted_height": 120,
    "nimiq_macro_height": 120,
    "backlog": 0,
    "header_interval": 60,
    "evm_scanned_block": 890,
    "evm_finality_read_at": READ_AT,
    "evm_latest_block": 898,
    "evm_final_block": 890,
    "evm_finality_lag": 8,
    "evm_finality_stalled": False,
    "deep_reorg_alarms": [],
}
#: What it serves before its workers' first checks.
NOT_YET = dict.fromkeys(RELAY_STATUS) | {"deep_reorg_alarms": []}


class FakeEvmClient:
    web3 = SimpleNamespace(eth=SimpleNamespace(block_number=900, chain_id=80002))

    async def get_oracle_state(self, address):
        return SimpleNamespace(latest_height=120, header_interval=60)


class FakeWallet:
    async def get_block_number(self):
        return 130


@pytest.fixture
def orchestrator():
    return SimpleNamespace(
        evm_client=FakeEvmClient(),
        nimiq_client=SimpleNamespace(rpc_wallet=FakeWallet()),
    )


@pytest.fixture
async def relayer(config):
    """A relayer whose answers a test can replace."""
    answers = {"/relay-status": RELAY_STATUS, "/root": {"record_count": 7}, "/info": INFO}

    async def handle(request):
        answer = answers[request.path]
        if isinstance(answer, str):
            return web.Response(status=503, text=answer)
        if isinstance(answer, int):
            return web.Response(status=answer)
        return web.json_response(answer)

    app = web.Application()
    app.add_routes([web.get(path, handle) for path in answers])
    async with TestServer(app) as server:
        config.bridge_monitor_url = str(server.make_url("/"))
        yield answers


async def test_everything_up(config, orchestrator, relayer):
    status = await gather_status(orchestrator, config)

    assert status["errors"] == {}
    assert status["connections"] == {"nimiq": True, "evm": True, "relay": True}
    assert status["nimiq"] == {"block_height": 130}
    evm = status["evm"]
    assert (evm["block_height"], evm["served_chain_id"]) == (900, 80002)
    assert (evm["oracle_latest_height"], evm["oracle_header_interval"]) == (120, 60)
    assert status["relayer"]["record_count"] == 7 and status["relayer"]["mismatches"] == []
    assert status["relayer"]["refuses"] is False


@pytest.mark.parametrize(
    "now, age",
    [(READ_AT + 12.9, 12), (READ_AT + 86_400, 86_400), (READ_AT, 0), (READ_AT - 30, 0)],
)
async def test_says_how_old_the_relayers_look_at_finality_is(
    config, orchestrator, relayer, monkeypatch, now, age
):
    monkeypatch.setattr(status_module, "time", SimpleNamespace(time=lambda: now))
    status = await gather_status(orchestrator, config)
    assert status["relayer"] == RELAY_STATUS | {
        "record_count": 7,
        "mismatches": [],
        "refuses": False,
        "evm_finality_age": age,
    }


@pytest.mark.parametrize(
    "answer",
    [
        NOT_YET,
        {"submitted_height": 120},
        RELAY_STATUS | {"evm_finality_read_at": "yesterday"},
        RELAY_STATUS | {"evm_finality_read_at": True},
        # Its own word for it does not count.
        NOT_YET | {"evm_finality_age": 1},
    ],
)
async def test_the_age_of_a_look_that_never_was_is_unknown(config, orchestrator, relayer, answer):
    relayer["/relay-status"] = answer
    status = await gather_status(orchestrator, config)
    assert status["relayer"]["evm_finality_age"] is None
    assert status["connections"]["relay"] is True and status["errors"] == {}


async def test_a_relayer_that_is_down_leaves_the_age_unknown(config, orchestrator, relayer):
    relayer["/relay-status"] = 500
    status = await gather_status(orchestrator, config)
    assert status["connections"]["relay"] is False
    assert status["relayer"]["evm_finality_age"] is None


async def test_one_failing_probe_leaves_the_rest(config, orchestrator, relayer):
    async def down():
        raise ConnectionError(f"refused by {EVM_RPC_URL}")

    orchestrator.nimiq_client.rpc_wallet.get_block_number = down
    status = await gather_status(orchestrator, config)

    assert status["errors"] == {"nimiq": "refused by [the EVM node]"}
    assert status["connections"] == {"nimiq": False, "evm": True, "relay": True}


async def test_a_relayer_that_refuses_its_bridge_says_why(config, orchestrator, relayer):
    relayer["/info"] = "the bridge names another oracle"
    status = await gather_status(orchestrator, config)

    assert status["connections"]["relay"] is True
    assert "names another oracle" in status["errors"]["relayer"]
    assert status["relayer"]["refuses"] is True


async def test_a_relayer_that_fails_on_info_does_not_refuse(config, orchestrator, relayer):
    relayer["/info"] = 500
    status = await gather_status(orchestrator, config)

    assert "relayer" in status["errors"]
    assert status["relayer"]["refuses"] is False


def test_a_relayer_for_another_bridge_is_noticed(config):
    other = {
        "evm": {**INFO["evm"], "chain_id": 137},
        "nimiq": {**INFO["nimiq"], "network": "MainAlbatross"},
    }
    chain, network = relayer_mismatches(config, other)
    assert "137" in chain and "80002" in chain
    assert "MainAlbatross" in network


@pytest.mark.parametrize("network_id", NETWORKS)
def test_a_relayer_on_the_same_nimiq_network_is_no_mismatch(config, network_id):
    """It names the network as the Nimiq node does."""
    config.network_id = network_id
    names = {
        "devnet": "UnitAlbatross",
        "bridge-devnet": "DevAlbatross",
        "testnet": "TestAlbatross",
        "mainnet": "MainAlbatross",
    }
    info = {
        "evm": {**INFO["evm"], "chain_id": get_evm_chain_id(network_id)},
        "nimiq": {**INFO["nimiq"], "network": names[network_id]},
    }
    assert relayer_mismatches(config, info) == []


def test_an_address_either_side_leaves_out_is_no_mismatch(config):
    config.nimiq_oracle_address = None
    info = {"evm": {**INFO["evm"], "bridge": None}, "nimiq": INFO["nimiq"]}
    assert relayer_mismatches(config, info) == []
