"""Tests for the endpoints that start, finish and list transfers."""

import asyncio

import pytest
from aiohttp.test_utils import TestClient, TestServer

from bridge_web import api
from bridge_web.app import create_app
from bridge_web.chains import bridge_scope
from bridge_web.history import FAILED
from bridge_web.security import GUARD_HEADER, GUARD_VALUE
from bridge_web.settings import Settings

from .conftest import OTHER_EVM, OTHER_NIMIQ, OWN_EVM, OWN_NIMIQ

GUARD = {GUARD_HEADER: GUARD_VALUE}
HASH = "ab" * 32


@pytest.fixture
async def client(settings: Settings):
    app = create_app(settings=settings)
    async with TestClient(TestServer(app)) as client:
        started = client.started = []

        async def flow(job, config):
            started.append((job.kind, job.params))
            return {"status": "ok"}

        app[api.JOBS]._execute = flow
        yield client


async def post(client, path, **body):
    response = await client.post(path, json=body, headers=GUARD)
    return response.status, await response.text()


def unfinished(client, config, **fields):
    """Put a lock that was sent, and not minted, on record."""
    client.app[api.JOBS].history.save(
        {
            "id": "old",
            "kind": "lock",
            "params": {"evm_address": OWN_EVM, "amount_luna": 1, "redeem": True},
            "scope": bridge_scope(config),
            "sent_hash": HASH,
            "status": FAILED,
            "started_at": 1.0,
            **fields,
        }
    )


async def test_a_lock_is_started(client):
    status, _ = await post(client, "/api/lock", evm_address=OWN_EVM, amount="0.5")
    assert status == 202
    await asyncio.sleep(0.05)
    params = {"evm_address": OWN_EVM, "amount_luna": 50_000, "redeem": True}
    assert client.started == [("lock", params)]


@pytest.mark.parametrize(
    "path, body",
    [
        ("/api/lock", {"evm_address": OTHER_EVM, "amount": "1"}),
        ("/api/burn", {"nimiq_address": OTHER_NIMIQ, "amount": "1"}),
    ],
)
async def test_only_a_transfer_to_the_own_address_can_be_redeemed_here(client, path, body):
    status, text = await post(client, path, **body)
    assert status == 400 and "own key" in text
    status, _ = await post(client, path, **body, redeem=False)
    assert status == 202


async def test_nothing_that_mints_starts_without_the_oracles_start_block(client, settings):
    settings.apply({"evm_oracle_start_block": ""})
    for path, body in [
        ("/api/lock", {"evm_address": OWN_EVM, "amount": "1"}),
        ("/api/mint", {"tx_hash": HASH}),
    ]:
        status, text = await post(client, path, **body)
        assert status == 400 and "evm_oracle_start_block" in text
    assert client.started == []


async def test_a_release_is_started(client):
    status, _ = await post(client, "/api/release", tx_hash="0x" + HASH, self_relay=True)
    assert status == 202
    await asyncio.sleep(0.05)
    assert client.started == [("release", {"tx_hash": HASH, "self_relay": True})]


async def test_an_invalid_request_is_a_400(client):
    status, text = await post(client, "/api/lock", evm_address=OWN_EVM, amount="0.000001")
    assert status == 400 and "5 decimals" in text


async def test_an_unfinished_transfer_blocks_the_next_one(client, config):
    unfinished(client, config)
    body = {"evm_address": OWN_EVM, "amount": "1"}
    status, text = await post(client, "/api/lock", **body)
    assert status == 409 and HASH in text

    status, _ = await post(client, f"/api/pending/{HASH}/dismiss")
    assert status == 200
    status, _ = await post(client, "/api/lock", **body)
    assert status == 202


async def test_pending_says_which_transfers_this_server_can_finish(client, config):
    unfinished(client, config)
    theirs = {"evm_address": OTHER_EVM, "amount_luna": 1, "redeem": False}
    unfinished(client, config, id="theirs", sent_hash="cd" * 32, params=theirs)

    body = await (await client.get("/api/pending")).json()
    assert {t["id"]: t["redeemable"] for t in body["transfers"]} == {"old": True, "theirs": False}


async def test_dismissing_an_unknown_transfer_is_a_404(client):
    status, _ = await post(client, f"/api/pending/{HASH}/dismiss")
    assert status == 404


async def test_history_lists_what_ran(client):
    await post(client, "/api/burn", nimiq_address=OWN_NIMIQ, amount="1")
    await asyncio.sleep(0.05)
    body = await (await client.get("/api/history")).json()
    [operation] = body["operations"]
    assert operation["kind"] == "burn" and operation["evm"]["label"] == "Polygon Amoy"


async def test_limits_carry_the_bounds_and_each_half_of_the_plans(client):
    body = await (await client.get("/api/limits")).json()
    assert (body["min_amount_luna"], body["max_amount_luna"]) == (1, 2**53 - 1)
    assert set(body["plans"]) == {"lock", "mint", "burn", "release"}
    assert len(body["plans"]["lock"]) == 4


async def test_an_unconfigured_server_still_lists_plans_and_nothing_pending():
    async with TestClient(TestServer(create_app())) as client:
        assert (await client.get("/api/limits")).status == 200
        assert await (await client.get("/api/pending")).json() == {"transfers": []}
