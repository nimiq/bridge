"""Bridge Orchestrator for coordinating the complete bridge workflow.

This module provides the BridgeOrchestrator class that coordinates all bridge operations
including contract initialization, burn flow execution, and status queries.
"""

import logging
from typing import Any

from .bridge_monitor_client import BridgeMonitorClient
from .burn_flow import BurnFlow
from .config import BridgeConfig
from .errors import BridgeOrchestratorError
from .evm_client import EvmClient
from .lock_flow import LockFlow
from .nimiq_client import NimiqClient

logger = logging.getLogger(__name__)


class BridgeOrchestrator(BurnFlow, LockFlow):
    """Orchestrator for coordinating the complete bridge workflow.

    This class coordinates all bridge operations by managing the EVM client,
    Nimiq client, and Bridge Monitor client. It implements the complete burn flow
    from the EVM chain to Nimiq, including contract initialization and status queries.

    Attributes:
        config: Bridge configuration
        evm_client: Client for EVM chain interactions
        nimiq_client: Client for Nimiq blockchain interactions
        monitor_client: Client for bridge monitor API interactions
    """

    def __init__(self, config: BridgeConfig):
        """Initialize the Bridge Orchestrator.

        Args:
            config: BridgeConfig instance with all required configuration
        """
        self.config = config
        self.evm_client = EvmClient(config)
        self.nimiq_client = NimiqClient(config)
        self.monitor_client = BridgeMonitorClient(config)

        logger.info("BridgeOrchestrator initialized")

    async def initialize(self) -> None:
        """Initialize connections to all services.

        Raises:
            BridgeOrchestratorError: If initialization fails
        """
        try:
            # Connect to Nimiq RPC
            await self.nimiq_client.connect()
            logger.info("Connected to Nimiq RPC")

            # Test EVM connection
            evm_connected = await self.evm_client.test_connection()
            if not evm_connected:
                raise BridgeOrchestratorError("Failed to connect to EVM RPC")
            logger.info("Connected to EVM RPC")

        except Exception as e:
            logger.error(f"Failed to initialize orchestrator: {e}")
            raise BridgeOrchestratorError(f"Initialization failed: {e}") from e

    async def cleanup(self) -> None:
        """Clean up resources and close connections.

        This should be called when the orchestrator is no longer needed.
        """
        try:
            await self.nimiq_client.disconnect()
            await self.monitor_client.close()
            logger.info("BridgeOrchestrator cleanup completed")
        except Exception as e:
            logger.warning(f"Error during cleanup: {e}")

    async def __aenter__(self):
        """Async context manager entry."""
        await self.initialize()
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb):
        """Async context manager exit."""
        await self.cleanup()

    def _load_abi(self, filename: str) -> list:
        """Load a JSON ABI from the project's `abis/` directory."""
        from .abi import load_abi

        return load_abi(filename)

    async def get_status(self) -> dict[str, Any]:
        """Get bridge status and configuration information.

        Returns:
            Dictionary with bridge status:
            {
                "network_id": "testnet",
                "nimiq_rpc_url": "wss://...",
                "evm_rpc_url": "https://...",
                "bridge_monitor_url": "http://...",
                "oracle_address": "NQ..." or None,
                "bridge_address": "NQ..." or None,
                "evm_account": "0x...",
                "evm_balance": 1000000000000000000,
                "connections": {
                    "nimiq": True,
                    "evm": True,
                    "monitor": True
                }
            }
        """
        logger.info("Querying bridge status")

        status = {
            "network_id": self.config.network_id,
            "nimiq_rpc_url": self.config.nimiq_rpc_url,
            "evm_rpc_url": self.config.evm_rpc_url,
            "bridge_monitor_url": self.config.bridge_monitor_url,
            "oracle_address": self.config.nimiq_oracle_address,
            "bridge_address": self.config.nimiq_bridge_address,
            "evm_account": self.evm_client.address,
        }

        # Test connections
        connections = {"nimiq": False, "evm": False, "monitor": False}

        try:
            # Test Nimiq connection
            if self.nimiq_client.ws:
                await self.nimiq_client._rpc_call("getBlockNumber", [])
                connections["nimiq"] = True
        except Exception as e:
            logger.debug(f"Nimiq connection test failed: {e}")

        try:
            # Test EVM connection
            connections["evm"] = await self.evm_client.test_connection()
        except Exception as e:
            logger.debug(f"EVM connection test failed: {e}")

        try:
            # Test monitor connection (simple check if session exists)
            connections["monitor"] = self.monitor_client.session is not None
        except Exception as e:
            logger.debug(f"Monitor connection test failed: {e}")

        status["connections"] = connections

        # Get EVM balance
        try:
            evm_balance = self.evm_client.get_balance()
            status["evm_balance"] = evm_balance
        except Exception as e:
            logger.debug(f"Failed to get EVM balance: {e}")
            status["evm_balance"] = None

        logger.info("Bridge status retrieved successfully")
        return status
