"""Smoke tests for the application factory and its scaffolding routes."""

import re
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


@pytest.mark.parametrize(
    "asset",
    [
        "/static/styles.css",
        "/static/js/app.js",
        "/static/js/track.js",
        "/static/js/transfer.js",
        "/static/js/pending.js",
        "/static/js/context.js",
        "/static/js/api.js",
        "/static/js/format.js",
        "/static/js/status.js",
        "/static/js/settings.js",
        "/static/js/history.js",
    ],
)
async def test_static_assets_are_served(asset: str):
    async with TestClient(TestServer(create_app())) as client:
        assert (await client.get(asset)).status == 200


def test_static_assets_ship_inside_the_package():
    # Guards against the abis/ packaging trap in the sibling CLI, where assets
    # resolve only for an editable install.
    assert STATIC_DIR.is_dir()
    assert (STATIC_DIR / "index.html").is_file()
    assert (STATIC_DIR / "js" / "app.js").is_file()
    assert STATIC_DIR.parent.name == "bridge_web"


def test_the_page_references_only_files_that_exist():
    """A renamed module would otherwise 404 silently in the browser."""
    html = (STATIC_DIR / "index.html").read_text()
    referenced = re.findall(r'(?:src|href)="(/static/[^"]+)"', html)

    assert referenced, "index.html should load its stylesheet and entry module"
    for path in referenced:
        assert (STATIC_DIR / path.removeprefix("/static/")).is_file(), f"missing {path}"


def test_module_imports_resolve():
    """Every relative import between the ES modules must point at a real file."""
    js_dir = STATIC_DIR / "js"
    for module in js_dir.glob("*.js"):
        for target in re.findall(r'from\s+"(\./[^"]+)"', module.read_text()):
            resolved = (module.parent / target.removeprefix("./")).resolve()
            assert resolved.is_file(), f"{module.name} imports missing {target}"
