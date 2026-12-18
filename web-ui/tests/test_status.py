"""Tests for the status probes, against a stub relayer and stub chain clients."""

from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from bridge_web import status as status_module
from bridge_web.status import gather_status, relayer_mismatches

from .conftest import (
    BRIDGE_ADDRESS,
    EVM_BRIDGE_ADDRESS,
    EVM_ORACLE_ADDRESS,
    ORACLE_ADDRESS,
    OWN_EVM,
    OWN_NIMIQ,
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
RELAY_STATUS = {"submitted_height": 120, "backlog": 0, "evm_finality_stalled": False}


class FakeEvmClient:
    web3 = SimpleNamespace(eth=SimpleNamespace(block_number=900, chain_id=80002))

    def get_balance(self):
        return 10**18

    async def get_token_balance(self, **kwargs):
        return 12_345

    async def get_oracle_state(self, address):
        return SimpleNamespace(latest_height=120, header_interval=60)


class FakeWallet:
    async def get_block_number(self):
        return 130

    async def get_account(self, address):
        assert address == OWN_NIMIQ
        return {"type": "basic", "balance": 500_000}


@pytest.fixture
def orchestrator(monkeypatch):
    fake = SimpleNamespace(
        evm_client=FakeEvmClient(),
        nimiq_client=SimpleNamespace(rpc_wallet=FakeWallet()),
        _load_abi=lambda name: [],
    )
    monkeypatch.setattr(status_module, "BridgeOrchestrator", lambda config: fake)
    return fake


@pytest.fixture
async def relayer(config):
    """A relayer whose answers a test can replace."""
    answers = {"/relay-status": RELAY_STATUS, "/root": {"record_count": 7}, "/info": INFO}

    async def handle(request):
        answer = answers[request.path]
        if isinstance(answer, str):
            return web.Response(status=503, text=answer)
        return web.json_response(answer)

    app = web.Application()
    app.add_routes([web.get(path, handle) for path in answers])
    async with TestServer(app) as server:
        config.bridge_monitor_url = str(server.make_url("/"))
        yield answers


async def test_everything_up(config, orchestrator, relayer):
    status = await gather_status(config)

    assert status["errors"] == {}
    assert status["connections"] == {"nimiq": True, "evm": True, "relay": True}
    assert status["nimiq"] == {
        "block_height": 130,
        "account": OWN_NIMIQ,
        "balance_luna": 500_000,
    }
    evm = status["evm"]
    assert (evm["account"], evm["wnim_balance_luna"]) == (OWN_EVM, 12_345)
    assert (evm["oracle_latest_height"], evm["oracle_header_interval"]) == (120, 60)
    assert evm["native_balance_wei"] == str(10**18)
    assert status["relayer"]["record_count"] == 7 and status["relayer"]["mismatches"] == []


async def test_one_failing_probe_leaves_the_rest(config, orchestrator, relayer):
    async def down():
        raise ConnectionError("refused")

    orchestrator.nimiq_client.rpc_wallet.get_block_number = down
    status = await gather_status(config)

    assert status["errors"] == {"nimiq": "refused"}
    assert status["connections"] == {"nimiq": False, "evm": True, "relay": True}


async def test_a_relayer_that_refuses_its_bridge_says_why(config, orchestrator, relayer):
    relayer["/info"] = "the bridge names another oracle"
    status = await gather_status(config)

    assert status["connections"]["relay"] is True
    assert "names another oracle" in status["errors"]["relayer"]


def test_a_relayer_for_another_bridge_is_noticed(config):
    other = {
        "evm": {**INFO["evm"], "chain_id": 137},
        "nimiq": {**INFO["nimiq"], "network": "MainAlbatross"},
    }
    chain, network = relayer_mismatches(config, other)
    assert "137" in chain and "80002" in chain
    assert "MainAlbatross" in network


def test_an_address_either_side_leaves_out_is_no_mismatch(config):
    config.nimiq_oracle_address = None
    info = {"evm": {**INFO["evm"], "bridge": None}, "nimiq": INFO["nimiq"]}
    assert relayer_mismatches(config, info) == []
