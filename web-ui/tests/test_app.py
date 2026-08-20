"""Smoke tests for the application factory and its scaffolding routes."""

from pathlib import Path

import pytest
from aiohttp.test_utils import TestClient, TestServer
from bridge_tool.config import ConfigurationError

from bridge_web import __version__
from bridge_web.app import STATIC_DIR, create_app


async def test_health_reports_ok_without_a_config():
    async with TestClient(TestServer(create_app())) as client:
        response = await client.get("/api/health")

        assert response.status == 200
        body = await response.json()
        assert body["status"] == "ok"
        assert body["version"] == __version__
        assert body["config_loaded"] is False


async def test_health_reports_a_loaded_config(config_file: Path):
    async with TestClient(TestServer(create_app(config_path=config_file))) as client:
        response = await client.get("/api/health")

        assert response.status == 200
        body = await response.json()
        assert body["config_loaded"] is True
        assert body["config_valid"] is True


def test_an_invalid_config_file_fails_at_startup(tmp_path: Path):
    # Better to refuse to start than to fail at the first bridge operation.
    empty = tmp_path / "config.toml"
    empty.write_text("")

    with pytest.raises(ConfigurationError):
        create_app(config_path=empty)


async def test_index_is_served():
    async with TestClient(TestServer(create_app())) as client:
        response = await client.get("/")

        assert response.status == 200
        assert response.content_type == "text/html"
        assert "Nimiq" in await response.text()


async def test_static_assets_are_served():
    async with TestClient(TestServer(create_app())) as client:
        response = await client.get("/static/app.js")

        assert response.status == 200


def test_static_assets_ship_inside_the_package():
    # Guards against the abis/ packaging trap in the sibling CLI, where assets
    # resolve only for an editable install.
    assert STATIC_DIR.is_dir()
    assert (STATIC_DIR / "index.html").is_file()
    assert STATIC_DIR.parent.name == "bridge_web"
