"""Tests for the /api/config surface and the mutating-request guard."""

import pytest
from aiohttp.test_utils import TestClient, TestServer

from bridge_web.app import create_app
from bridge_web.security import GUARD_HEADER, GUARD_VALUE
from bridge_web.settings import Settings

from .conftest import NIMIQ_KEY, POLYGON_KEY

GUARD = {GUARD_HEADER: GUARD_VALUE}


@pytest.fixture
async def client(settings: Settings):
    app = create_app(settings=settings)
    async with TestClient(TestServer(app)) as client:
        yield client


async def test_get_config_redacts_private_keys(client: TestClient):
    response = await client.get("/api/config")

    assert response.status == 200
    body = await response.json()
    assert body["valid"] is True
    assert body["values"]["nimiq_private_key"] == "0x1111...1111"
    # The raw keys must not appear anywhere in the payload.
    raw = await response.text()
    assert NIMIQ_KEY not in raw
    assert POLYGON_KEY not in raw


async def test_health_reports_config_validity(client: TestClient):
    body = await (await client.get("/api/health")).json()

    assert body["config_valid"] is True


async def test_post_config_applies_an_override(client: TestClient):
    response = await client.post(
        "/api/config",
        json={"polygon_rpc_url": "https://other.example.test"},
        headers=GUARD,
    )

    assert response.status == 200
    body = await response.json()
    assert body["values"]["polygon_rpc_url"] == "https://other.example.test"
    assert body["overridden"] == ["polygon_rpc_url"]


async def test_post_config_rejects_an_invalid_value(client: TestClient):
    response = await client.post(
        "/api/config", json={"polygon_rpc_url": "not-a-url"}, headers=GUARD
    )

    assert response.status == 400


async def test_post_config_rejects_an_unknown_field(client: TestClient):
    response = await client.post("/api/config", json={"nope": "x"}, headers=GUARD)

    assert response.status == 400
    assert "Unknown configuration field" in await response.text()


async def test_post_config_rejects_a_non_object_body(client: TestClient):
    response = await client.post("/api/config", json=["not", "an", "object"], headers=GUARD)

    assert response.status == 400


async def test_post_config_rejects_malformed_json(client: TestClient):
    response = await client.post(
        "/api/config",
        data="{not json",
        headers={**GUARD, "Content-Type": "application/json"},
    )

    assert response.status == 400


async def test_round_tripping_the_redacted_key_preserves_it(client: TestClient):
    # Read the redacted view, then post it straight back, as a naive UI would.
    snapshot = await (await client.get("/api/config")).json()

    response = await client.post("/api/config", json=snapshot["values"], headers=GUARD)

    assert response.status == 200
    # The real key survived; the config is still valid and usable.
    assert (await response.json())["valid"] is True


async def test_reset_drops_overrides(client: TestClient):
    await client.post(
        "/api/config", json={"polygon_rpc_url": "https://x.example.test"}, headers=GUARD
    )

    response = await client.post("/api/config/reset", headers=GUARD)

    assert response.status == 200
    assert (await response.json())["overridden"] == []


async def test_mutating_requests_without_the_guard_header_are_refused(client: TestClient):
    response = await client.post("/api/config", json={"network_id": "mainnet"})

    assert response.status == 403
    assert GUARD_HEADER in await response.text()


async def test_cross_origin_mutating_requests_are_refused(client: TestClient):
    response = await client.post(
        "/api/config",
        json={"network_id": "mainnet"},
        headers={**GUARD, "Origin": "http://evil.example.test"},
    )

    assert response.status == 403


async def test_same_origin_mutating_requests_are_allowed(client: TestClient):
    origin = f"http://{client.host}:{client.port}"

    response = await client.post(
        "/api/config",
        json={"network_id": "mainnet"},
        headers={**GUARD, "Origin": origin},
    )

    assert response.status == 200


async def test_reads_do_not_require_the_guard_header(client: TestClient):
    assert (await client.get("/api/config")).status == 200
