"""The server's configuration: read once, without keys, and never changed by a request.

The file is the ``bridge_tool`` ``config.toml``. Its ``[keys]`` are ignored, so a file that has some
can be used, but the server never holds them.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from bridge_tool.address import format_nimiq_address
from bridge_tool.config import BridgeConfig, ConfigurationError

from bridge_web_app.chains import chain_info
from bridge_web_app.validation import RequestValidationError, checksummed

#: The Nimiq Hub that users sign with, by network. It has to know this bridge.
HUB_URLS: dict[str, str] = {
    "mainnet": "https://hub.nimiq.com",
    "testnet": "https://hub.nimiq-testnet.com",
    "bridge-devnet": "https://hub.bridge.nimiq-devnet.com",
    "devnet": "http://localhost:8080",
}

#: What ``bridge-tool`` can go without, but every transfer here needs.
_REQUIRED_CONTRACTS: tuple[str, ...] = (
    "nimiq_bridge_address",
    "nimiq_oracle_address",
    "evm_bridge_address",
    "evm_oracle_address",
    "evm_oracle_start_block",
)

#: Users compare these with what their wallets show.
_EVM_CONTRACTS: tuple[str, ...] = ("evm_bridge_address", "evm_oracle_address")


@dataclass(frozen=True)
class WebConfig:
    """What the server runs on."""

    bridge: BridgeConfig
    hub_url: str


def load_config(path: Path, hub_url: str | None = None) -> WebConfig:
    """Read and check ``path``.

    Raises:
        ConfigurationError: If the file is unusable, leaves out a contract of the bridge, or has an
            EVM one that is no address or looks mistyped.
    """
    bridge = BridgeConfig.from_file(str(path), require_keys=False)
    missing = [name for name in _REQUIRED_CONTRACTS if getattr(bridge, name) in (None, "")]
    if missing:
        raise ConfigurationError(f"The web app needs a deployed bridge: set {', '.join(missing)}")
    for name in _EVM_CONTRACTS:
        try:
            checksummed(getattr(bridge, name))
        except RequestValidationError as error:
            raise ConfigurationError(f"{name}: {error}") from error
    hub_url = (hub_url or HUB_URLS[bridge.network_id]).rstrip("/")
    parsed = urlparse(hub_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ConfigurationError(f"Invalid Hub URL: {hub_url}")
    return WebConfig(bridge, hub_url)


def bridge_scope(config: BridgeConfig) -> str:
    """Names the bridge a transfer goes over. Nonces are counted per bridge, so records of one
    must not be mixed with another's."""
    return ":".join(
        [
            config.network_id,
            str(chain_info(config)["chain_id"]),
            (config.evm_bridge_address or "").lower(),
            (config.nimiq_bridge_address or "").replace(" ", ""),
        ]
    )


#: Where a transaction on Nimiq's mainnet can be looked up. The test networks have no explorer.
NIMIQ_EXPLORER_URL = "https://v2.nimiqwatch.com"
#: The Nimiq Wallet of each network, where released NIM can be seen. The local devnet has none.
NIMIQ_WALLET_URLS: dict[str, str | None] = {
    "mainnet": "https://wallet.nimiq.com",
    "testnet": "https://wallet.nimiq-testnet.com",
    "bridge-devnet": "https://wallet.bridge.nimiq-devnet.com",
    "devnet": None,
}
#: The faucet that each test network's Nimiq Wallet taps, which the page taps for an empty account.
NIMIQ_FAUCET_URLS: dict[str, str | None] = {
    "mainnet": None,
    "testnet": "https://faucet.pos.nimiq-testnet.com",
    "bridge-devnet": "https://faucet.bridge.nimiq-devnet.com",
    "devnet": None,
}
_NIMIQ_SUFFIXES = {
    "mainnet": "",
    "testnet": "Testnet",
    "bridge-devnet": "Devnet",
    "devnet": "Devnet",
}


def nimiq_info(config: BridgeConfig) -> dict[str, Any]:
    """How to show the Nimiq network the bridge is on."""
    mainnet = config.network_id == "mainnet"
    return {
        "suffix": _NIMIQ_SUFFIXES[config.network_id],
        "explorer_url": NIMIQ_EXPLORER_URL if mainnet else None,
        "explorer_name": "Nimiq Watch" if mainnet else None,
        "wallet_url": NIMIQ_WALLET_URLS[config.network_id],
        "faucet_url": NIMIQ_FAUCET_URLS[config.network_id],
    }


def public_config(config: WebConfig) -> dict[str, Any]:
    """What the browser may know. No RPC URL: providers put API keys in them."""
    bridge = config.bridge
    return {
        "network_id": bridge.network_id,
        "hub_url": config.hub_url,
        "scope": bridge_scope(bridge),
        "evm": chain_info(bridge),
        "nimiq": nimiq_info(bridge),
        "contracts": {
            "nimiq_bridge": format_nimiq_address(bridge.nimiq_bridge_address or ""),
            "nimiq_oracle": format_nimiq_address(bridge.nimiq_oracle_address or ""),
            "evm_bridge": checksummed(bridge.evm_bridge_address or ""),
            "evm_oracle": checksummed(bridge.evm_oracle_address or ""),
        },
    }


def scrub(text: str, config: BridgeConfig) -> str:
    """``text`` without any part of the configured endpoints.

    Errors of the HTTP and WebSocket libraries quote the URL they failed on, host and path apart.
    """
    names = {
        config.nimiq_rpc_url: "the Nimiq node",
        config.evm_rpc_url: "the EVM node",
        config.bridge_monitor_url: "the relayer",
    }
    parts: dict[str, str] = {}
    for url, name in names.items():
        parsed = urlparse(url)
        path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        for part in (url, url.rstrip("/"), path, parsed.path, parsed.netloc, parsed.hostname or ""):
            if len(part.strip("/")) > 2:
                parts.setdefault(part, name)
    # The longest first, so that no rest of a URL is left behind.
    for part in sorted(parts, key=len, reverse=True):
        text = text.replace(part, f"[{parts[part]}]")
    return text
