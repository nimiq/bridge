"""The API over a fake bridge: what it lets through, and what its errors say."""

import asyncio
import socket
import threading
import time
from types import SimpleNamespace

import pytest
import requests
import websockets
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from bridge_tool.errors import (
    BridgeOrchestratorError,
    NimiqClientError,
    TransactionRefusedError,
)
from bridge_tool.wallet_flow import NonceError, NotReadyError

from bridge_web_app import service as service_module
from bridge_web_app.app import create_app
from bridge_web_app.service import BridgeService

from .conftest import (
    EVM_BRIDGE_ADDRESS,
    EVM_RPC_URL,
    OTHER_NIMIQ,
    SEPOLIA_EVM_BRIDGE_ADDRESS,
    USER_EVM,
    USER_NIMIQ,
)
from .fakes import FakeBridge, burn, lock

#: As it is, before a test makes it short.
STATUS_DEADLINE = service_module.STATUS_DEADLINE

WHO = {"nimiq": USER_NIMIQ, "evm": USER_EVM}
HASH = "a1" * 32


@pytest.fixture
def bridge(web_configs):
    """The bridge on Amoy, which the tests are about unless they say otherwise."""
    return FakeBridge(web_configs[0].bridge)


@pytest.fixture
def sepolia(web_configs):
    """The other bridge of the server."""
    return FakeBridge(web_configs[1].bridge)


@pytest.fixture
async def client(web_configs, bridge, sepolia, page, monkeypatch):
    monkeypatch.setattr(service_module, "INDEX_TTL", 0.0)
    services = {}
    for config, fake in zip(web_configs, (bridge, sepolia), strict=True):
        services[config.name] = BridgeService(config)
        services[config.name]._orchestrator = lambda fake=fake: fake
    async with TestClient(
        TestServer(create_app(web_configs, services=services, static_dir=page))
    ) as client:
        while not all(service.index.progress()["complete"] for service in services.values()):
            await asyncio.sleep(0.01)
        yield client


async def answer(response):
    return response.status, await response.json()


async def test_config_is_public_and_read_only(client):
    status, body = await answer(await client.get("/api/polygon-amoy/config"))
    assert status == 200 and body["hub_url"] == "https://hub.nimiq-testnet.com"
    assert "example.test" not in str(body)
    for method in ("post", "put", "patch", "delete"):
        for path in ("/api/polygon-amoy/config", "/api/polygon-amoy/config/reset"):
            assert (await getattr(client, method)(path, json={})).status in (404, 405)


async def test_each_bridge_answers_for_itself(client, bridge, sepolia):
    _, amoy = await answer(await client.get("/api/polygon-amoy/config"))
    _, other = await answer(await client.get("/api/ethereum-sepolia/config"))
    assert amoy["contracts"]["evm_bridge"] == EVM_BRIDGE_ADDRESS
    assert other["contracts"]["evm_bridge"] == SEPOLIA_EVM_BRIDGE_ADDRESS
    assert (amoy["evm"]["chain_id"], other["evm"]["chain_id"]) == (80002, 11155111)
    assert [b["name"] for b in other["bridges"]] == ["polygon-amoy", "ethereum-sepolia"]

    body = {**WHO, "amount": "1.5"}
    assert (await client.post("/api/ethereum-sepolia/prepare/lock", json=body)).status == 200
    assert sepolia.prepared == [("lock", USER_NIMIQ, USER_EVM, 150_000)]
    assert bridge.prepared == []


async def test_a_bridge_that_is_not_served_is_named_as_such(client, bridge, sepolia):
    status, body = await answer(await client.get("/api/ethereum/config"))
    assert (status, body["code"]) == (404, "no-bridge")
    status, body = await answer(
        await client.post("/api/polygon/prepare/lock", json={**WHO, "amount": "1"})
    )
    assert (status, body["code"]) == (404, "no-bridge")
    assert bridge.prepared == sepolia.prepared == []


async def test_the_addresses_of_one_bridge_alone_are_gone(client):
    for path in ("/api/config", "/api/status", "/api/accounts", "/api/transfers"):
        assert (await client.get(path, params=WHO)).status == 404


async def test_the_only_writes_are_prepare_and_send(client):
    writing = {
        route.resource.canonical
        for route in client.app.router.routes()
        if route.method not in ("GET", "HEAD")
    }
    assert writing == {
        "/api/{bridge}/prepare/lock",
        "/api/{bridge}/prepare/mint",
        "/api/{bridge}/prepare/burn",
        "/api/{bridge}/prepare/release",
        "/api/{bridge}/send/{kind}",
    }


async def test_balances(client):
    status, body = await answer(await client.get("/api/polygon-amoy/accounts", params=WHO))
    assert status == 200
    assert body == {
        "nimiq": USER_NIMIQ,
        "evm": USER_EVM,
        "nim_luna": 500_000,
        "wnim_luna": 12_345,
        "native_wei": str(10**18),
    }


async def test_one_wallet_is_enough_for_its_balance(client):
    _, nimiq = await answer(
        await client.get("/api/polygon-amoy/accounts", params={"nimiq": WHO["nimiq"]})
    )
    assert nimiq == {"nimiq": USER_NIMIQ, "nim_luna": 500_000}
    _, evm = await answer(
        await client.get("/api/polygon-amoy/accounts", params={"evm": WHO["evm"]})
    )
    assert evm == {"evm": USER_EVM, "wnim_luna": 12_345, "native_wei": str(10**18)}
    status, body = await answer(await client.get("/api/polygon-amoy/accounts"))
    assert (status, body["code"]) == (400, "invalid")


async def test_prepares_a_lock_and_a_burn(client, bridge):
    body = {**WHO, "amount": "1.5"}
    assert (await client.post("/api/polygon-amoy/prepare/lock", json=body)).status == 200
    assert (await client.post("/api/polygon-amoy/prepare/burn", json=body)).status == 200
    assert bridge.prepared == [
        ("lock", USER_NIMIQ, USER_EVM, 150_000),
        ("burn", USER_EVM, USER_NIMIQ, 150_000),
    ]


@pytest.mark.parametrize("kind", ["lock", "burn"])
async def test_refuses_a_second_transfer_with_the_same_number(client, bridge, kind):
    bridge.locks, bridge.burns = [lock()], [burn(block=490)]
    status, body = await answer(
        await client.post(f"/api/polygon-amoy/prepare/{kind}", json={**WHO, "amount": "1"})
    )
    assert (status, body["code"]) == (409, "unfinished")
    assert [t["kind"] for t in body["transfers"]] == [kind]
    assert bridge.prepared == []


async def test_somebody_elses_transfer_needs_a_word_but_blocks_nobody(client, bridge):
    # It may be the user's, from another account: only they know.
    bridge.locks = [lock(sender=OTHER_NIMIQ)]
    body = {**WHO, "amount": "1"}
    status, refusal = await answer(await client.post("/api/polygon-amoy/prepare/lock", json=body))
    assert (status, refusal["code"]) == (409, "foreign")
    assert [(t["own"], t["from"]) for t in refusal["transfers"]] == [(False, OTHER_NIMIQ)]
    assert bridge.prepared == []

    ignore = [t["tx_hash"] for t in refusal["transfers"]]
    ok = await client.post("/api/polygon-amoy/prepare/lock", json={**body, "ignore": ignore})
    assert ok.status == 200
    # The other direction has numbers of its own.
    assert (await client.post("/api/polygon-amoy/prepare/burn", json=body)).status == 200
    _, found = await answer(await client.get("/api/polygon-amoy/transfers", params=WHO))
    assert [(t["own"], t["from"]) for t in found["transfers"]] == [(False, OTHER_NIMIQ)]


@pytest.mark.parametrize(
    ("body", "named"),
    [
        ({**WHO, "amount": 1}, "amount"),
        ({"nimiq": USER_NIMIQ, "amount": "1"}, "evm"),
        ({**WHO, "nimiq": "NQ12", "amount": "1"}, "Nimiq address"),
        ([], "JSON object"),
        ({**WHO, "amount": "1", "ignore": "all"}, "must be a list"),
        ({**WHO, "amount": "1", "ignore": [1]}, "transaction hash"),
    ],
)
async def test_says_what_is_wrong_with_a_request(client, bridge, body, named):
    status, body = await answer(await client.post("/api/polygon-amoy/prepare/lock", json=body))
    assert (status, body["code"]) == (400, "invalid") and named in body["error"]
    assert bridge.prepared == []


async def test_a_body_that_is_no_json_and_one_that_is_too_large(client):
    assert (await client.post("/api/polygon-amoy/prepare/lock", data="nope")).status == 400
    assert (await client.post("/api/polygon-amoy/send/lock", data="x" * 100_000)).status == 413


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (TransactionRefusedError("Insufficient funds"), (422, "refused")),
        (BridgeOrchestratorError("This is not a lock"), (422, "impossible")),
        (NotReadyError("It is final"), (409, "not_ready")),
        (NonceError("Used"), (409, "spent")),
        (NimiqClientError("connection reset"), (502, "unreachable")),
        (ConnectionError("reset"), (502, "unreachable")),
    ],
)
async def test_a_4xx_means_that_nothing_was_sent(client, bridge, error, expected):
    bridge.send_error = error
    status, body = await answer(
        await client.post("/api/polygon-amoy/send/lock", json={"transaction": "01"})
    )
    assert (status, body["code"]) == expected


async def test_sends_what_was_signed(client, bridge):
    for kind, raw, tx_hash in (("lock", "01", HASH), ("release", "77", "c1" * 32)):
        reply = await client.post(f"/api/polygon-amoy/send/{kind}", json={"transaction": raw})
        assert await answer(reply) == (200, {"tx_hash": tx_hash})
    assert bridge.sent == [b"\x01", b"\x77"]
    assert (
        await client.post("/api/polygon-amoy/send/anything", json={"transaction": "01"})
    ).status == 404


async def test_errors_do_not_give_endpoints_away(client, bridge):
    bridge.error = ConnectionError(f"401 Unauthorized for url: {EVM_RPC_URL}")
    status, body = await answer(await client.get("/api/polygon-amoy/accounts", params=WHO))
    assert status == 502
    assert body["error"] == "401 Unauthorized for url: [the EVM node]"


async def test_equal_reads_are_shared_and_errors_are_not_kept(client, bridge, monkeypatch):
    replies = await asyncio.gather(
        *(client.get(f"/api/polygon-amoy/locks/{HASH}") for _ in range(20))
    )
    assert {reply.status for reply in replies} == {200}
    assert bridge.prepared == [("state", HASH)]

    monkeypatch.setattr(service_module, "STATE_TTL", 0.0)
    bridge.error = ConnectionError("reset")
    assert (await client.get("/api/polygon-amoy/locks/" + "c3" * 32)).status == 502
    bridge.error = None
    assert (await client.get("/api/polygon-amoy/locks/" + "c3" * 32)).status == 200


async def test_turns_requests_away_when_too_many_wait(client, monkeypatch):
    monkeypatch.setattr(service_module, "MAX_WORKERS", 0)
    monkeypatch.setattr(service_module, "MAX_WAITING", 0)
    status, body = await answer(await client.get(f"/api/polygon-amoy/locks/{HASH}"))
    assert (status, body["code"]) == (503, "busy")


async def test_every_answer_is_locked_down(client):
    for path in (
        "/",
        "/static/assets/app.js",
        "/api/polygon-amoy/config",
        "/api/polygon-amoy/nothing",
    ):
        headers = (await client.get(path)).headers
        policy = headers["Content-Security-Policy"]
        assert "script-src 'self'" in policy and "unsafe" not in policy
        assert "frame-ancestors 'none'" in policy
        # The Hub's popup has to reach the page that opened it.
        assert headers["Cross-Origin-Opener-Policy"] == "same-origin-allow-popups"


async def send_lock(client, raw):
    status, body = await answer(
        await client.post("/api/polygon-amoy/send/lock", json={"transaction": raw})
    )
    return status, body.get("code")


async def test_a_lock_signed_before_another_one_was_made_is_not_sent(client, bridge):
    # Signed on the phone, which then lost its connection; meanwhile another one on the laptop.
    bridge.locks = [lock(name="a2")]
    assert await send_lock(client, "01") == (409, "unfinished")
    assert bridge.sent == []
    # The same one again is no other one.
    assert await send_lock(client, "02") == (200, None)


async def test_of_two_locks_sent_at_once_one_gets_through(client, bridge):
    replies = await asyncio.gather(send_lock(client, "01"), send_lock(client, "02"))
    assert sorted(replies, key=str) == [(200, None), (409, "unfinished")]
    assert len(bridge.sent) == 1


async def test_a_lock_on_its_way_holds_its_number_before_the_chain_shows_it(client, bridge):
    body = {**WHO, "amount": "1"}
    assert await send_lock(client, "01") == (200, None)
    status, refusal = await answer(await client.post("/api/polygon-amoy/prepare/lock", json=body))
    assert (status, refusal["code"]) == (409, "unfinished")
    assert refusal["transfers"][0]["tx_hash"] == HASH
    # Once it is minted, the number is the next one.
    bridge.minted = 1
    assert (await client.post("/api/polygon-amoy/prepare/lock", json=body)).status == 200


@pytest.mark.parametrize(
    ("error", "freed"),
    [
        (TransactionRefusedError("Insufficient funds"), True),
        (NonceError("Used"), True),
        (NimiqClientError("connection reset"), False),
    ],
)
async def test_only_a_lock_that_was_surely_not_sent_frees_its_number(client, bridge, error, freed):
    bridge.send_error = error
    await send_lock(client, "01")
    bridge.send_error = None
    assert (await send_lock(client, "02") == (200, None)) == freed


async def test_says_whether_a_redeemed_number_was_used_twice(client, bridge):
    bridge.burns, bridge.released = [burn(1, name="b1", block=490)], 2
    path = "/api/polygon-amoy/burns/" + "b1" * 32
    assert (await answer(await client.get(path)))[1]["contested"] is False
    bridge.burns.append(burn(1, name="b3", block=491))
    assert (await answer(await client.get(path)))[1]["contested"] is True


async def test_a_hanging_index_stops_neither_sending_a_release_nor_reading(client, bridge):
    hang = threading.Event()
    bridge.list_burns = lambda start, end: hang.wait(10) and []
    try:
        waiting = [
            asyncio.ensure_future(
                client.get(
                    "/api/polygon-amoy/transfers",
                    params={"nimiq": USER_NIMIQ, "evm": f"0x{n:040x}"},
                )
            )
            for n in range(1, 41)
        ]
        await asyncio.sleep(0.1)
        state = await asyncio.wait_for(client.get("/api/polygon-amoy/locks/" + "d4" * 32), 2)
        sent = await asyncio.wait_for(
            client.post("/api/polygon-amoy/send/release", json={"transaction": "77"}), 2
        )
        assert (state.status, sent.status) == (200, 200)
    finally:
        hang.set()
        await asyncio.gather(*waiting)


def test_a_hanging_evm_node_is_given_up_on(web_config, monkeypatch):
    """With the real client, against a server that accepts and then says nothing."""
    monkeypatch.setattr(service_module, "EVM_TIMEOUT", 0.2)
    with socket.create_server(("127.0.0.1", 0)) as server:
        web_config.bridge.evm_rpc_url = f"http://127.0.0.1:{server.getsockname()[1]}"
        client = BridgeService(web_config)._orchestrator().evm_client
        started = time.monotonic()
        with pytest.raises(requests.exceptions.ReadTimeout):
            client.web3.eth.get_block_number()
        assert time.monotonic() - started < 3


@pytest.fixture
def status_of(web_config, monkeypatch):
    """Make a service for nodes at these addresses, whose status is in a hurry."""
    monkeypatch.setattr(service_module, "STATUS_TIMEOUT", 0.2)
    monkeypatch.setattr(service_module, "STATUS_DEADLINE", 1.0, raising=False)
    monkeypatch.setattr(service_module, "STATUS_TTL", 0.0)
    services = []

    # The relayer is at a port that refuses, if it is not what this is about.
    def make(nimiq, evm, relayer="http://127.0.0.1:1"):
        web_config.bridge.nimiq_rpc_url = nimiq
        web_config.bridge.evm_rpc_url = evm
        web_config.bridge.bridge_monitor_url = relayer
        services.append(BridgeService(web_config))
        return services[-1]

    yield make
    for service in services:
        service.close()


@pytest.fixture
def silent():
    """The address of a server that accepts and then says nothing."""
    with socket.create_server(("127.0.0.1", 0)) as server:
        yield f"127.0.0.1:{server.getsockname()[1]}"


async def test_the_status_names_nodes_that_hang(status_of, silent):
    """Before the browser gives up on the answer, and would say that the server is not reachable."""
    service = status_of(f"ws://{silent}", f"http://{silent}", f"http://{silent}")
    status = await asyncio.wait_for(service.status(), 3)
    assert status["connections"] == {"nimiq": False, "evm": False, "relay": False}
    assert set(status["errors"]) == {"nimiq", "evm", "relayer"}


@pytest.mark.parametrize(
    "reads", [service_module.MAX_WORKERS, service_module.MAX_WORKERS + service_module.MAX_WAITING]
)
async def test_the_status_does_not_wait_for_reads_that_hang(status_of, silent, reads):
    service = status_of(f"ws://{silent}", f"http://{silent}")
    hang = threading.Event()

    async def read(orchestrator):
        hang.wait(10)

    waiting = [asyncio.ensure_future(service._work(read)) for _ in range(reads)]
    try:
        await asyncio.sleep(0.1)
        status = await asyncio.wait_for(service.status(), 3)
    finally:
        hang.set()
        await asyncio.gather(*waiting)
    assert {"nimiq", "evm"} <= set(status["errors"])


@pytest.mark.parametrize("trickles", [False, True])
async def test_the_status_is_in_time_if_nodes_answer_only_at_first(status_of, trickles):
    """One call is answered, and the next one never, or a byte at a time."""
    over = asyncio.Event()

    async def greet_only(ws):
        # Reads nothing either, so that it does not answer when the connection is closed.
        ws.transport.pause_reading()
        await over.wait()
        ws.transport.abort()

    async def stall(request):
        response = web.StreamResponse()
        await response.prepare(request)
        while not over.is_set():
            if trickles:
                await response.write(b" ")
            await asyncio.sleep(0.05)
        return response

    async def evm(request):
        call = await request.json()
        if call["method"] != "eth_blockNumber":
            return await stall(request)
        return web.json_response({"jsonrpc": "2.0", "id": call["id"], "result": "0x384"})

    async def relay_status(request):
        return web.json_response({"submitted_height": 120})

    app = web.Application()
    app.add_routes(
        [
            web.post("/", evm),
            web.get("/relay-status", relay_status),
            web.get("/root", stall),
            web.get("/info", stall),
        ]
    )
    async with (
        websockets.serve(greet_only, "127.0.0.1", 0, ping_interval=None) as nimiq,
        TestServer(app) as server,
    ):
        address = str(server.make_url("/"))
        port = nimiq.sockets[0].getsockname()[1]
        service = status_of(f"ws://127.0.0.1:{port}", address, address)
        try:
            # The second one finds what the first one gave up on still there.
            first = await asyncio.wait_for(service.status(), 3)
            second = await asyncio.wait_for(service.status(), 3)
        finally:
            over.set()
    assert first["connections"] == {"nimiq": False, "evm": True, "relay": True}
    assert first["evm"]["block_height"] == 900
    assert {"nimiq", "evm", "relayer"} <= set(first["errors"])
    assert {"nimiq", "evm", "relayer"} <= set(second["errors"])


@pytest.fixture
async def slow_node():
    """The address of an EVM node that answers everything, each time after ``pause`` seconds."""
    node = SimpleNamespace(pause=0.0, url="")

    async def answer(request):
        call = await request.json()
        await asyncio.sleep(node.pause)
        # The oracle's numbers are all 60.
        results = {"eth_blockNumber": "0x384", "eth_chainId": "0x13882"}
        result = results.get(call["method"], "0x" + "3c".rjust(64, "0"))
        return web.json_response({"jsonrpc": "2.0", "id": call["id"], "result": result})

    app = web.Application()
    app.add_routes([web.post("/", answer)])
    async with TestServer(app) as server:
        node.url = str(server.make_url("/"))
        yield node


async def test_a_node_that_takes_half_a_second_for_each_answer_is_healthy(
    status_of, silent, slow_node, monkeypatch
):
    """At a tenth of the real times."""
    service = status_of(f"ws://{silent}", slow_node.url)
    monkeypatch.setattr(service_module, "STATUS_DEADLINE", STATUS_DEADLINE / 10)
    slow_node.pause = 0.05
    status = await service.status()
    assert status["evm"]["oracle_latest_height"] == 60
    assert set(status["errors"]) == {"nimiq", "relayer"}


async def test_an_oracle_read_that_was_given_up_on_does_not_make_the_node_look_down(
    status_of, silent, slow_node
):
    service = status_of(f"ws://{silent}", slow_node.url)
    slow_node.pause = 0.1
    for _ in range(3):
        status = await service.status()
        # It goes on in its thread, after the status was told without it.
        assert status["errors"]["evm_oracle"] == "No answer in time."
        assert status["connections"]["evm"] is True
        assert "evm" not in status["errors"]
