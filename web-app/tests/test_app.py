"""Smoke tests for the application factory and its scaffolding routes."""

import asyncio
import json
import os
import re
import sys
from pathlib import Path, PurePosixPath

import pytest
from aiohttp.test_utils import TestClient, TestServer

from bridge_web_app import __version__
from bridge_web_app.__main__ import main
from bridge_web_app.api import SERVICES
from bridge_web_app.app import STATIC_DIR, create_app, security_headers
from bridge_web_app.config import bridge_scope
from bridge_web_app.index import EVM_OVERLAP, TransferIndex
from bridge_web_app.service import BridgeService

from .fakes import FakeBridge, burn

# The page is built by `pnpm build`, and is not in the repository. CI sets the variable, so that a
# page that failed to build is a failure and not a skip.
needs_page = pytest.mark.skipif(
    not (STATIC_DIR / "index.html").is_file() and not os.environ.get("BRIDGE_WEB_APP_REQUIRE_PAGE"),
    reason="the page is not built: run pnpm build",
)


@pytest.fixture
async def client(web_configs, page):
    """The app with two bridges, its background reading of the chains aside: there are none."""
    services = {config.name: BridgeService(config) for config in web_configs}
    for service in services.values():
        service.keep_index = lambda: asyncio.sleep(0)
    async with TestClient(
        TestServer(create_app(web_configs, services=services, static_dir=page))
    ) as client:
        yield client


async def test_health(client):
    response = await client.get("/api/health")
    assert await response.json() == {"status": "ok", "version": __version__}


async def test_the_page_and_every_file_it_loads_are_served(client, page):
    response = await client.get("/")
    assert response.status == 200 and response.content_type == "text/html"
    for path in page.rglob("*.*"):
        assert (await client.get(f"/static/{path.relative_to(page)}")).status == 200


async def test_each_bridge_has_the_page_at_its_name(client):
    for path in ("/", "/polygon-amoy/", "/ethereum-sepolia/"):
        response = await client.get(path)
        assert response.status == 200 and response.content_type == "text/html", path
        assert "Content-Security-Policy" in response.headers


async def test_a_name_without_its_slash_leads_to_the_page(client):
    response = await client.get("/ethereum-sepolia", allow_redirects=False)
    assert response.status in (301, 302, 307, 308)
    assert response.headers["Location"] == "/ethereum-sepolia/"


async def test_there_is_no_page_for_a_bridge_that_is_not_served(client):
    for path in ("/ethereum/", "/polygon", "/polygon-amoy/more"):
        assert (await client.get(path, allow_redirects=False)).status == 404, path


async def test_the_bridges_are_listed_the_first_one_first(client):
    body = await (await client.get("/api/bridges")).json()
    assert [(b["name"], b["short_label"], b["suffix"]) for b in body["bridges"]] == [
        ("polygon-amoy", "Polygon", "Amoy"),
        ("ethereum-sepolia", "Ethereum", "Sepolia"),
    ]


async def test_an_index_of_an_older_version_is_taken_over_by_its_bridge(
    web_configs, page, tmp_path
):
    """It was `index.json`, of the one bridge there was. That one must not read all burns again."""
    amoy = FakeBridge(web_configs[0].bridge)
    amoy.burns = [burn()]
    old = TransferIndex(bridge_scope(web_configs[0].bridge), tmp_path / "index.json")
    while not await old.refresh(amoy):
        pass
    assert (tmp_path / "index.json").is_file()
    services = create_app(web_configs, data_dir=tmp_path, static_dir=page)[SERVICES]
    try:
        amoy.log_calls.clear()
        amoy.evm_client.web3.eth.block_number = 600
        assert await services["polygon-amoy"].index.refresh(amoy)
        assert amoy.log_calls == [(501 - EVM_OVERLAP, 600)]
        # The other bridge has nothing yet, and reads its chain from the start.
        sepolia = FakeBridge(web_configs[1].bridge)
        while not await services["ethereum-sepolia"].index.refresh(sepolia):
            pass
        assert sepolia.log_calls[0][0] == 0
    finally:
        for service in services.values():
            service.close()
    # The other bridge found no burn to keep.
    assert [path.name for path in tmp_path.glob("index*")] == ["index-polygon-amoy.json"]


def test_an_index_of_no_bridge_that_is_served_stays_where_it_is(web_configs, page, tmp_path):
    stored = json.dumps({"scope": "mainnet:137:0xab:NQ00", "cursor": 5, "burns": []})
    (tmp_path / "index.json").write_text(stored)
    services = create_app(web_configs, data_dir=tmp_path, static_dir=page)[SERVICES]
    for service in services.values():
        service.close()
    assert [path.name for path in tmp_path.glob("index*")] == ["index.json"]
    assert (tmp_path / "index.json").read_text() == stored


def test_the_command_line_serves_every_config_from_its_data_directory(
    config_file, sepolia_file, page, tmp_path, monkeypatch
):
    served = []
    monkeypatch.setattr("bridge_web_app.app.STATIC_DIR", page)
    monkeypatch.setattr("bridge_web_app.__main__.web.run_app", lambda app, **_: served.append(app))
    data = tmp_path / "data"
    data.mkdir()
    sepolia_scope = (
        "testnet:11155111:0x742d35cc6634c0532925a3b844bc9e7595f0beb0:"
        "NQ0700000000000000000000000000000000"
    )
    (data / "index.json").write_text(json.dumps({"scope": sepolia_scope, "cursor": 5, "burns": []}))
    arguments = ["--config", str(sepolia_file), "--config", str(config_file), "--data", str(data)]
    assert main(arguments) == 0
    services = served[0][SERVICES]
    for service in services.values():
        service.close()
    assert list(services) == ["ethereum-sepolia", "polygon-amoy"]
    assert [path.name for path in data.iterdir()] == ["index-ethereum-sepolia.json"]


def test_the_command_line_needs_a_usable_config(tmp_path, capsys):
    with pytest.raises(SystemExit):
        main([])
    empty = tmp_path / "config.toml"
    empty.write_text("")
    assert main(["--config", str(empty)]) == 1
    assert "Configuration error" in capsys.readouterr().err


def test_a_page_that_is_not_built_is_named(config_file, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr("bridge_web_app.app.STATIC_DIR", tmp_path / "static")
    assert main(["--config", str(config_file)]) == 1
    assert "pnpm build" in capsys.readouterr().err


def test_every_directory_the_build_writes_to_ships_in_the_package():
    # A wheel holds only what package-data names. Vite writes to static/ and static/assets/.
    if sys.version_info >= (3, 11):
        import tomllib
    else:  # the bridge tool, which this depends on, brings tomli before 3.11
        import tomli as tomllib

    project = Path(__file__).resolve().parents[1] / "pyproject.toml"
    package_data = tomllib.loads(project.read_text())["tool"]["setuptools"]["package-data"]
    globs = package_data["bridge_web_app"]
    for directory in ("static", "static/assets"):
        # Globs match per path segment, as in setuptools: `*` does not reach into a directory.
        probe = PurePosixPath(directory, "probe.txt")
        assert any(
            len(PurePosixPath(glob).parts) == len(probe.parts) and probe.match(glob)
            for glob in globs
        ), f"{directory} is not shipped"


async def test_the_page_may_reach_only_its_server_and_its_networks_faucet(client):
    policy = (await client.get("/")).headers["Content-Security-Policy"]
    # The test configuration is on testnet.
    assert "connect-src 'self' https://faucet.pos.nimiq-testnet.com;" in policy


def test_without_a_faucet_the_page_reaches_only_its_server(web_config):
    web_config.bridge.network_id = "mainnet"
    policy = security_headers(web_config)["Content-Security-Policy"]
    assert "connect-src 'self';" in policy


async def test_the_page_may_load_only_its_own_fonts(client):
    policy = (await client.get("/")).headers["Content-Security-Policy"]
    assert "font-src 'self'" in policy and "default-src 'none'" in policy
    assert "unsafe-inline" not in policy


@needs_page
def test_the_fonts_licence_ships_with_the_page():
    assert "SIL OPEN FONT LICENSE" in (STATIC_DIR / "OFL.txt").read_text()


@needs_page
def test_the_built_page_keeps_to_the_security_policy():
    html = (STATIC_DIR / "index.html").read_text()
    assert re.findall(r'<script[^>]+src="(/static/assets/[^"]+\.js)"', html)
    assert not re.search(r"<script(?![^>]+src=)|<style|\sstyle=|https?://", html)


@needs_page
def test_licences_ship_with_the_page():
    licences = (STATIC_DIR / "LICENSES.md").read_text()
    assert "## @vue/runtime-vapor - " in licences
    # Vendored, so the bundler does not know it.
    assert re.search(r"^## @nimiq/hub-api - .+ \(Apache-2\.0\)$", licences, re.MULTILINE)
    assert "/static/Apache-2.0.txt" in licences
    assert "Apache License" in (STATIC_DIR / "Apache-2.0.txt").read_text()
