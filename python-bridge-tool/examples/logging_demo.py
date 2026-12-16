#!/usr/bin/env python3
"""Demonstration of the structured logging configuration."""

from bridge_tool.logging_config import get_logger, setup_logging

# Set up logging with INFO level
setup_logging("INFO")

# Get a logger for this module
logger = get_logger(__name__)

# Demonstrate different log levels
logger.debug("This is a DEBUG message (won't show at INFO level)")
logger.info("Bridge tool started successfully")
logger.warning("Oracle sync taking longer than expected")
logger.error("Failed to connect to RPC endpoint")

# Demonstrate contextual logging
tx_hash = "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
block_number = 12345
amount = 100.5

logger.info(f"Transaction submitted: {tx_hash}")
logger.info(f"Transaction confirmed in block {block_number}")
logger.info(f"Amount transferred: {amount} NIM")

# Demonstrate sensitive data filtering
private_key = "0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890"
logger.info(f"Using private key: {private_key}")  # Will be redacted

print("\n--- Switching to DEBUG level ---\n")

# Reconfigure with DEBUG level
setup_logging("DEBUG")
logger = get_logger(__name__)

logger.debug("This DEBUG message will now be visible")
logger.debug("Retry attempt 3, waiting 4.0 seconds")
