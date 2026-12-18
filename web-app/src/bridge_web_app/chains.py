"""Display facts about the EVM chain the bridge is on. Nothing here touches the network."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from bridge_tool.config import BridgeConfig
from bridge_tool.network import EVM_CHAINS, get_evm_chain_id

#: How long each step on the EVM side usually takes, in seconds, for what the page estimates: a
#: burn into a block (and a mint, which takes as long), final there, and into the Nimiq oracle,
#: and a final lock proven to the chain. The relayers check every few seconds, and a Nimiq block
#: follows within a second.
POLYGON_STEPS = {"burn_include": 15, "burn_final": 15, "burn_relay": 30, "lock_relay": 30}
#: Final after two epochs, about 13 minutes.
ETHEREUM_STEPS = {"burn_include": 30, "burn_final": 900, "burn_relay": 30, "lock_relay": 60}


@dataclass(frozen=True)
class EvmChain:
    """How to show one EVM chain, and how a wallet that does not know it can add it."""

    label: str
    #: The chain's own name, and the network it runs on, apart: "Polygon" and "Amoy".
    short_label: str
    suffix: str
    native_symbol: str
    explorer_url: str
    explorer_name: str
    #: A public endpoint, for the wallet alone. None for the chains every wallet knows.
    wallet_rpc_url: str | None = None
    step_seconds: dict[str, int] = field(default_factory=lambda: ETHEREUM_STEPS)


#: By the names ``network.evm_chain`` takes.
_CHAINS: dict[str, EvmChain] = {
    "polygon-amoy": EvmChain(
        # The name a wallet is asked to add the network under.
        "Amoy",
        "Polygon",
        "Amoy",
        "POL",
        "https://amoy.polygonscan.com",
        "Polygonscan",
        "https://poly-amoy-testnet.api.pocket.network",
        POLYGON_STEPS,
    ),
    "polygon": EvmChain(
        "Polygon",
        "Polygon",
        "",
        "POL",
        "https://polygonscan.com",
        "Polygonscan",
        "https://polygon.drpc.org",
        POLYGON_STEPS,
    ),
    "ethereum-sepolia": EvmChain(
        "Ethereum Sepolia",
        "Ethereum",
        "Sepolia",
        "ETH",
        "https://sepolia.etherscan.io",
        "Etherscan",
    ),
    "ethereum": EvmChain("Ethereum", "Ethereum", "", "ETH", "https://etherscan.io", "Etherscan"),
}

assert set(_CHAINS) == set(EVM_CHAINS), "chains.py is out of sync with bridge_tool's EVM_CHAINS"


def chain_info(config: BridgeConfig) -> dict[str, Any]:
    """Name, id, currency and explorer of the configured EVM chain."""
    chain_id = get_evm_chain_id(config.network_id, config.evm_chain)
    name = next(name for name, known in EVM_CHAINS.items() if known == chain_id)
    chain = _CHAINS[name]
    # The local devnet's EVM node only borrows the testnet's chain id, so nothing public
    # knows its transactions.
    devnet = config.network_id == "devnet"
    return {
        "name": name,
        "chain_id": chain_id,
        "label": f"{chain.label} (devnet)" if devnet else chain.label,
        "short_label": chain.short_label,
        "suffix": f"{chain.suffix} Devnet".strip() if devnet else chain.suffix,
        "native_symbol": chain.native_symbol,
        "explorer_url": None if devnet else chain.explorer_url,
        "explorer_name": None if devnet else chain.explorer_name,
        "wallet_rpc_url": None if devnet else chain.wallet_rpc_url,
        "step_seconds": dict(chain.step_seconds),
    }
