"""Network configuration for multi-network support.

This module defines network configurations for the devnets, testnet and mainnet,
including RPC endpoints and network-specific parameters.
"""

from dataclasses import dataclass

from .chain_config import (
    ETHEREUM_MAINNET_CHAIN_ID,
    ETHEREUM_SEPOLIA_CHAIN_ID,
    POLYGON_AMOY_CHAIN_ID,
    POLYGON_MAINNET_CHAIN_ID,
)


@dataclass
class NetworkConfig:
    """Configuration for a specific network.

    Attributes:
        network_id: Network identifier, a key of `NETWORKS`
        nimiq_network_id: Nimiq network ID for transactions
        default_evm_chain_id: ID of the EVM chain the network runs with unless
            `network.evm_chain` names another. It is always a Polygon chain.
        default_nimiq_rpc: Default Nimiq RPC endpoint (can be overridden)
    """

    network_id: str
    nimiq_network_id: int
    default_evm_chain_id: int
    default_nimiq_rpc: str


# Network configurations
NETWORKS: dict[str, NetworkConfig] = {
    "devnet": NetworkConfig(
        network_id="devnet",
        nimiq_network_id=7,  # UnitAlbatross network ID
        default_evm_chain_id=POLYGON_AMOY_CHAIN_ID,  # local EVM node; chain_config pins Amoy's chain ID
        default_nimiq_rpc="ws://localhost:8648",
    ),
    # The public devnet of the bridge, nimiq-devnet.com. "devnet" is the local one of tests/e2e.
    "bridge-devnet": NetworkConfig(
        network_id="bridge-devnet",
        nimiq_network_id=6,  # DevAlbatross network ID
        default_evm_chain_id=POLYGON_AMOY_CHAIN_ID,  # Amoy testnet
        default_nimiq_rpc="ws://localhost:8648",
    ),
    "testnet": NetworkConfig(
        network_id="testnet",
        nimiq_network_id=5,  # TestAlbatross network ID
        default_evm_chain_id=POLYGON_AMOY_CHAIN_ID,  # Amoy testnet
        default_nimiq_rpc="ws://localhost:8648",
    ),
    "mainnet": NetworkConfig(
        network_id="mainnet",
        nimiq_network_id=24,  # Albatross mainnet network ID
        default_evm_chain_id=POLYGON_MAINNET_CHAIN_ID,  # Polygon mainnet
        default_nimiq_rpc="ws://localhost:8648",
    ),
}


def get_network_config(network_id: str) -> NetworkConfig:
    """Get network configuration for a given network ID.

    Args:
        network_id: Network identifier, a key of `NETWORKS`

    Returns:
        NetworkConfig for the specified network

    Raises:
        ValueError: If network_id is not recognized
    """
    if network_id not in NETWORKS:
        raise ValueError(
            f"Invalid network_id: '{network_id}'. " f"Must be one of: {list(NETWORKS.keys())}"
        )
    return NETWORKS[network_id]


def get_nimiq_network_id(network_id: str) -> int:
    """Get Nimiq network ID for a given network.

    Args:
        network_id: Network identifier, a key of `NETWORKS`

    Returns:
        Nimiq network ID as integer
    """
    config = get_network_config(network_id)
    return config.nimiq_network_id


# The EVM chains an EvmBridge can be deployed on, by the name `network.evm_chain` takes.
EVM_CHAINS: dict[str, int] = {
    "polygon-amoy": POLYGON_AMOY_CHAIN_ID,
    "polygon": POLYGON_MAINNET_CHAIN_ID,
    "ethereum-sepolia": ETHEREUM_SEPOLIA_CHAIN_ID,
    "ethereum": ETHEREUM_MAINNET_CHAIN_ID,
}


# The EVM chains whose EvmOracle `deploy` makes store only the Nimiq election blocks, two headers
# a day instead of one a minute, because gas costs most there. A lock mints once the election block
# that closes its epoch is stored, up to 12 hours later on mainnet.
ELECTION_BLOCK_CHAIN_IDS: frozenset[int] = frozenset(
    {ETHEREUM_MAINNET_CHAIN_ID, ETHEREUM_SEPOLIA_CHAIN_ID}
)


# The Nimiq networks a bridge on each EVM chain may run with, so that a testnet's wNIM is never
# backed by mainnet NIM, nor mainnet's wNIM by test NIM.
EVM_CHAIN_NETWORKS: dict[str, set[str]] = {
    "polygon-amoy": {"devnet", "bridge-devnet", "testnet"},
    "ethereum-sepolia": {"devnet", "bridge-devnet", "testnet"},
    "polygon": {"mainnet"},
    "ethereum": {"mainnet"},
}


def get_evm_chain_id(network_id: str, evm_chain: str | None = None) -> int:
    """The id of the EVM chain the bridge is on: `evm_chain`'s, or by default the network's
    Polygon chain.

    Raises:
        ValueError: If `network_id` or `evm_chain` is not known
    """
    if evm_chain is None:
        return get_network_config(network_id).default_evm_chain_id
    if evm_chain not in EVM_CHAINS:
        raise ValueError(f"Invalid evm_chain: '{evm_chain}'. Must be one of: {list(EVM_CHAINS)}")
    return EVM_CHAINS[evm_chain]
