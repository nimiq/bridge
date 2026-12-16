"""Example script demonstrating how to use the Bridge Orchestrator.

This example shows how to:
1. Load configuration
2. Initialize the orchestrator
3. Execute a burn transaction from the EVM chain to Nimiq
4. Query bridge status
"""

import asyncio
import logging

from bridge_tool import BridgeConfig, BridgeOrchestrator

# Configure logging
logging.basicConfig(
    level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s"
)

logger = logging.getLogger(__name__)


async def main():
    """Main example function."""

    # Load configuration from file
    # You can also use BridgeConfig.from_env() to load from environment variables
    try:
        config = BridgeConfig.from_file("config.toml")
        logger.info("Configuration loaded successfully")
    except Exception as e:
        logger.error(f"Failed to load configuration: {e}")
        return

    # Create orchestrator using context manager (handles cleanup automatically)
    async with BridgeOrchestrator(config) as orchestrator:

        # Example 1: Get bridge status
        logger.info("=== Getting Bridge Status ===")
        try:
            status = await orchestrator.get_status()
            logger.info(f"Network: {status['network_id']}")
            logger.info(f"Oracle Address: {status['oracle_address']}")
            logger.info(f"Bridge Address: {status['bridge_address']}")
            logger.info(f"EVM Account: {status['evm_account']}")
            logger.info(f"Connections: {status['connections']}")
        except Exception as e:
            logger.error(f"Failed to get status: {e}")

        # Example 2: Initialize bridge (deploy contracts)
        # Uncomment to deploy contracts
        # logger.info("=== Initializing Bridge ===")
        # try:
        #     result = await orchestrator.initialize_bridge()
        #     logger.info(f"Oracle deployed at: {result['oracle_address']}")
        #     logger.info(f"Bridge deployed at: {result['bridge_address']}")
        # except BridgeOrchestratorError as e:
        #     logger.error(f"Failed to initialize bridge: {e}")
        #     return

        # Example 3: Execute burn flow
        # Uncomment to execute a burn transaction
        # logger.info("=== Executing Burn Flow ===")
        # try:
        #     # Target Nimiq address
        #     nimiq_address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000 0000"
        #
        #     # Amount in luna, wNIM's base unit: 1 NIM
        #     amount_luna = 100_000
        #
        #     logger.info(f"Burning {amount_luna} luna to {nimiq_address}")
        #
        #     result = await orchestrator.execute_complete_burn_flow(
        #         nimiq_address=nimiq_address,
        #         amount_luna=amount_luna,
        #     )
        #
        #     logger.info("=== Burn Flow Completed Successfully ===")
        #     logger.info(f"EVM TX: {result['evm_tx_hash']}")
        #     logger.info(f"EVM Block: {result['evm_block_number']}")
        #     logger.info(f"Nimiq TX: {result['nimiq_tx_hash']}")
        #     logger.info(f"Nimiq Block: {result['nimiq_block_number']}")
        #     logger.info(f"Amount: {result['amount_luna']} luna")
        #
        # except BridgeOrchestratorError as e:
        #     logger.error(f"Burn flow failed: {e}")
        # except Exception as e:
        #     logger.error(f"Unexpected error: {e}", exc_info=True)


if __name__ == "__main__":
    asyncio.run(main())
