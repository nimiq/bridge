"""Smoke tests for the application factory and its scaffolding routes."""

from pathlib import Path

from aiohttp.test_utils import TestClient, TestServer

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


async def test_health_reports_a_loaded_config(tmp_path: Path):
    config = tmp_path / "config.toml"
    config.write_text("")

    async with TestClient(TestServer(create_app(config_path=config))) as client:
        response = await client.get("/api/health")

        assert response.status == 200
        assert (await response.json())["config_loaded"] is True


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
