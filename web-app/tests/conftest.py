"""Shared fixtures: a valid on-disk config and the objects built from it."""

from pathlib import Path

import pytest
from bridge_tool.config import BridgeConfig

from bridge_web_app.config import WebConfig, load_config, load_configs

NIMIQ_KEY = "0x" + "11" * 32
EVM_KEY = "0x" + "22" * 32
ORACLE_ADDRESS = "NQ47 PAXL SU1N R9E5 UKNS X1JQ 4VD2 15HD 89U7"
BRIDGE_ADDRESS = "NQ56 QEK4 75PF DAYC 9G6H RJGQ 4VSQ 6TKF Y69M"
EVM_ORACLE_ADDRESS = "0x68C2544C2f5a5eb3cC8aC0898e94ED579eC00933"
EVM_BRIDGE_ADDRESS = "0x9414F31e8c9fc7BA4b24851451CE31a28919ce19"
EVM_ORACLE_START_BLOCK = 1234

# A user's accounts, and somebody else's.
USER_EVM = "0x1563915e194D8CfBA1943570603F7606A3115508"
USER_NIMIQ = "NQ21 SEXP BY6P CVJG 8RQX UVFR BQFD FBD6 S5LD"
OTHER_EVM = "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0"
OTHER_NIMIQ = ORACLE_ADDRESS

NIMIQ_RPC_URL = "wss://seed.example.test:8648/ws"
EVM_RPC_URL = "https://evm.example.test/v2/secret-api-key"
MONITOR_URL = "http://monitor.example.test:8080"

CONFIG_TOML = f"""
[network]
nimiq_rpc_url = "{NIMIQ_RPC_URL}"
evm_rpc_url = "{EVM_RPC_URL}"
bridge_monitor_url = "{MONITOR_URL}"
network_id = "testnet"

[keys]
nimiq_private_key = "{NIMIQ_KEY}"
evm_private_key = "{EVM_KEY}"

[contracts]
nimiq_oracle_address = "{ORACLE_ADDRESS}"
nimiq_bridge_address = "{BRIDGE_ADDRESS}"
evm_oracle_address = "{EVM_ORACLE_ADDRESS}"
evm_bridge_address = "{EVM_BRIDGE_ADDRESS}"
evm_oracle_start_block = {EVM_ORACLE_START_BLOCK}
"""

# A second bridge of the same network, on Ethereum Sepolia.
SEPOLIA_BRIDGE_ADDRESS = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
SEPOLIA_EVM_BRIDGE_ADDRESS = "0x742D35CC6634c0532925A3b844BC9E7595F0BEb0"
SEPOLIA_TOML = (
    CONFIG_TOML.replace(
        'network_id = "testnet"', 'network_id = "testnet"\nevm_chain = "ethereum-sepolia"'
    )
    .replace(BRIDGE_ADDRESS, SEPOLIA_BRIDGE_ADDRESS)
    .replace(EVM_BRIDGE_ADDRESS, SEPOLIA_EVM_BRIDGE_ADDRESS)
)


@pytest.fixture
def config_file(tmp_path: Path) -> Path:
    """A valid ``config.toml`` on disk, with keys in it."""
    path = tmp_path / "config.toml"
    path.write_text(CONFIG_TOML)
    return path


@pytest.fixture
def sepolia_file(tmp_path: Path) -> Path:
    """The configuration of a second bridge, on Ethereum Sepolia."""
    path = tmp_path / "sepolia.toml"
    path.write_text(SEPOLIA_TOML)
    return path


@pytest.fixture
def web_configs(config_file: Path, sepolia_file: Path) -> list[WebConfig]:
    """Two bridges of one network, the one on Amoy first."""
    return load_configs([config_file, sepolia_file])


@pytest.fixture
def web_config(config_file: Path) -> WebConfig:
    return load_config(config_file)


@pytest.fixture
def config(web_config: WebConfig) -> BridgeConfig:
    """The bridge's part of the configuration."""
    return web_config.bridge


@pytest.fixture
def page(tmp_path: Path) -> Path:
    """A directory with a small page, for tests that need an app but not the real one."""
    directory = tmp_path / "static"
    (directory / "assets").mkdir(parents=True)
    (directory / "index.html").write_text(
        '<!doctype html><title>Page</title><script type="module" src="/static/assets/app.js">'
        "</script>"
    )
    (directory / "assets" / "app.js").write_text("export {};")
    return directory
