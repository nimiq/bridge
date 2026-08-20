"""Shared fixtures: a valid on-disk config and the objects built from it."""

from pathlib import Path

import pytest

from bridge_web.settings import Settings

NIMIQ_KEY = "0x" + "11" * 32
POLYGON_KEY = "0x" + "22" * 32
ORACLE_ADDRESS = "NQ47 PAXL SU1N R9E5 UKNS X1JQ 4VD2 15HD 89U7"
BRIDGE_ADDRESS = "NQ56 QEK4 75PF DAYC 9G6H RJGQ 4VSQ 6TKF Y69M"
POLYGON_ORACLE_ADDRESS = "0x68C2544C2f5a5eb3cC8aC0898e94ED579eC00933"
POLYGON_BRIDGE_ADDRESS = "0x9414F31e8c9fc7BA4b24851451CE31a28919ce19"

NIMIQ_RPC_URL = "wss://seed.example.test:8648/ws"
POLYGON_RPC_URL = "https://polygon-amoy.example.test/v2/key"
MONITOR_URL = "http://monitor.example.test:8080"

CONFIG_TOML = f"""
[network]
nimiq_rpc_url = "{NIMIQ_RPC_URL}"
polygon_rpc_url = "{POLYGON_RPC_URL}"
bridge_monitor_url = "{MONITOR_URL}"
network_id = "testnet"

[keys]
nimiq_private_key = "{NIMIQ_KEY}"
polygon_private_key = "{POLYGON_KEY}"

[contracts]
nimiq_oracle_address = "{ORACLE_ADDRESS}"
nimiq_bridge_address = "{BRIDGE_ADDRESS}"
polygon_oracle_address = "{POLYGON_ORACLE_ADDRESS}"
polygon_bridge_address = "{POLYGON_BRIDGE_ADDRESS}"
"""


@pytest.fixture
def config_file(tmp_path: Path) -> Path:
    """A valid ``config.toml`` on disk."""
    path = tmp_path / "config.toml"
    path.write_text(CONFIG_TOML)
    return path


@pytest.fixture
def settings(config_file: Path) -> Settings:
    """Settings loaded from :func:`config_file`, with no overrides applied."""
    return Settings(config_file)
