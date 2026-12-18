"""Smoke tests for the application factory and its scaffolding routes."""

import asyncio
import os
import re
import sys
from pathlib import Path, PurePosixPath

import pytest
from aiohttp.test_utils import TestClient, TestServer

from bridge_web_app import __version__
from bridge_web_app.__main__ import main
from bridge_web_app.app import STATIC_DIR, create_app, security_headers
from bridge_web_app.service import BridgeService

# The page is built by `pnpm build`, and is not in the repository. CI sets the variable, so that a
# page that failed to build is a failure and not a skip.
needs_page = pytest.mark.skipif(
    not (STATIC_DIR / "index.html").is_file() and not os.environ.get("BRIDGE_WEB_APP_REQUIRE_PAGE"),
    reason="the page is not built: run pnpm build",
)


@pytest.fixture
async def client(web_config, page):
    """The app, its background reading of the chains aside: there are none."""
    service = BridgeService(web_config)
    service.keep_index = lambda: asyncio.sleep(0)
    async with TestClient(
        TestServer(create_app(web_config, service=service, static_dir=page))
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
