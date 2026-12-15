"""Display facts about the EVM chain the bridge is on, and the operator's own accounts.

Everything here is derived from the configuration; nothing touches the network.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from bridge_tool.address import bytes_to_nimiq_address, format_nimiq_address
from bridge_tool.config import BridgeConfig
from bridge_tool.network import EVM_CHAINS, get_evm_chain_id
from bridge_tool.nimiq_transaction import private_key_to_public_key, public_key_to_address
from eth_account import Account


@dataclass(frozen=True)
class EvmChain:
    """How to show one EVM chain."""

    label: str
    native_symbol: str
    explorer_url: str


#: By the names ``network.evm_chain`` takes.
_CHAINS: dict[str, EvmChain] = {
    "polygon-amoy": EvmChain("Polygon Amoy", "POL", "https://amoy.polygonscan.com"),
    "polygon": EvmChain("Polygon", "POL", "https://polygonscan.com"),
    "ethereum-sepolia": EvmChain("Ethereum Sepolia", "ETH", "https://sepolia.etherscan.io"),
    "ethereum": EvmChain("Ethereum", "ETH", "https://etherscan.io"),
}

assert set(_CHAINS) == set(EVM_CHAINS), "chains.py is out of sync with bridge_tool's EVM_CHAINS"

#: Shown while the configuration does not name a chain yet.
UNKNOWN_CHAIN_LABEL = "the EVM chain"


def chain_info(config: BridgeConfig) -> dict[str, Any]:
    """Name, id, currency and explorer of the configured EVM chain."""
    chain_id = get_evm_chain_id(config.network_id, config.evm_chain)
    name = next(name for name, known in EVM_CHAINS.items() if known == chain_id)
    chain = _CHAINS[name]
    # A devnet runs on a local node that only borrows the testnet's chain id.
    devnet = config.network_id == "devnet"
    return {
        "name": name,
        "chain_id": chain_id,
        "label": f"{chain.label} (devnet)" if devnet else chain.label,
        "native_symbol": chain.native_symbol,
        "explorer_url": None if devnet else chain.explorer_url,
    }


def own_accounts(config: BridgeConfig) -> dict[str, str]:
    """The addresses of the configured keys: the only ones this server can redeem to."""
    evm = Account.from_key("0x" + config.evm_private_key.removeprefix("0x")).address
    public_key = private_key_to_public_key(config.nimiq_private_key)
    nimiq = bytes_to_nimiq_address(public_key_to_address(public_key))
    return {"evm": evm, "nimiq": format_nimiq_address(nimiq)}


def bridge_scope(config: BridgeConfig) -> dict[str, Any]:
    """What identifies the bridge a transfer went over.

    Nonces are counted per bridge, so an unfinished transfer only matters while the server is
    configured for the bridge it was made on.
    """
    return {
        "network_id": config.network_id,
        "evm_chain_id": get_evm_chain_id(config.network_id, config.evm_chain),
        "evm_bridge": (config.evm_bridge_address or "").lower(),
        "nimiq_bridge": (config.nimiq_bridge_address or "").replace(" ", ""),
    }
