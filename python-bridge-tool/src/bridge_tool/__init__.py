"""EVM-Nimiq Bridge Automation Tool.

A Python CLI application that automates cross-chain token transfers
between an EVM chain and Nimiq.
"""

__version__ = "0.1.0"

# Export retry functionality
# Export utilities
from .address import (
    AddressError,
    eth_address_to_bytes,
    format_nimiq_address,
    nimiq_address_to_bytes,
    validate_eth_address,
    validate_nimiq_address,
    verify_address_checksum,
)
from .bridge_monitor_client import (
    BridgeMonitorClient,
    BridgeMonitorError,
    RecordProof,
)

# Export config
from .config import BridgeConfig, ConfigurationError
from .conversion import LUNA_PER_NIM, parse_nim_amount

# Export clients
from .evm_client import EvmClient, EvmClientError
from .nimiq_client import NimiqClient, NimiqClientError

# Export orchestrator
from .orchestrator import (
    BridgeOrchestrator,
    BridgeOrchestratorError,
)

# Export progress reporting
from .progress import (
    BURN_STEPS,
    LOCK_STEPS,
    MINT_STEPS,
    RELEASE_STEPS,
    ProgressFn,
)
from .retry import (
    NetworkError,
    NonTransientError,
    TransientError,
    is_transient_error,
    retry_on_transient,
    retry_with_backoff,
)

__all__ = [
    # Retry
    "retry_with_backoff",
    "retry_on_transient",
    "is_transient_error",
    "NetworkError",
    "TransientError",
    "NonTransientError",
    # Orchestrator
    "BridgeOrchestrator",
    "BridgeOrchestratorError",
    # Progress reporting
    "ProgressFn",
    "LOCK_STEPS",
    "MINT_STEPS",
    "BURN_STEPS",
    "RELEASE_STEPS",
    # Clients
    "EvmClient",
    "EvmClientError",
    "NimiqClient",
    "NimiqClientError",
    "BridgeMonitorClient",
    "BridgeMonitorError",
    "RecordProof",
    # Config
    "BridgeConfig",
    "ConfigurationError",
    # Address utilities
    "validate_nimiq_address",
    "nimiq_address_to_bytes",
    "verify_address_checksum",
    "format_nimiq_address",
    "validate_eth_address",
    "eth_address_to_bytes",
    "AddressError",
    # Amounts
    "LUNA_PER_NIM",
    "parse_nim_amount",
]
