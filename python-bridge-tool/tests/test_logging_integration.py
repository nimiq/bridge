"""Integration tests for log sanitization across the entire application.

This test file verifies that sensitive data sanitization works correctly
when logging is used throughout the application.
"""

import io
import logging

from bridge_tool.logging_config import get_logger, setup_logging


def test_end_to_end_log_sanitization():
    """Test that private keys are sanitized in a realistic logging scenario."""
    # Set up logging with a string buffer to capture output
    log_stream = io.StringIO()
    handler = logging.StreamHandler(log_stream)
    handler.setLevel(logging.INFO)

    # Import and apply the filter
    from bridge_tool.logging_config import SensitiveDataFilter

    handler.addFilter(SensitiveDataFilter())

    # Create a logger and add our handler
    logger = logging.getLogger("test_integration")
    logger.setLevel(logging.INFO)
    logger.addHandler(handler)

    # Simulate realistic logging scenarios
    private_key = "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
    tx_hash = "0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890"

    logger.info(f"Initializing bridge with key: {private_key}")
    logger.info(f"Transaction submitted: {tx_hash}")
    logger.info(f"Config loaded: nimiq_key={private_key}, evm_key={private_key}")
    logger.error(f"Failed to sign transaction with key {private_key}")

    # Get the logged output
    log_output = log_stream.getvalue()

    # Verify private key is not in the output
    assert private_key not in log_output, "Private key should be redacted"

    # Verify transaction hash is redacted (it's also a long hex string)
    assert tx_hash not in log_output, "Transaction hash should be redacted"

    # Verify that redacted versions are present
    assert "0x1234..." in log_output, "Redacted private key should be present"
    assert "cdef" in log_output, "Last 4 chars of private key should be present"

    # Clean up
    logger.removeHandler(handler)


def test_log_sanitization_with_multiple_formats():
    """Test that private keys in various formats are all sanitized."""
    log_stream = io.StringIO()
    handler = logging.StreamHandler(log_stream)
    handler.setLevel(logging.DEBUG)

    from bridge_tool.logging_config import SensitiveDataFilter

    handler.addFilter(SensitiveDataFilter())

    logger = logging.getLogger("test_formats")
    logger.setLevel(logging.DEBUG)
    logger.addHandler(handler)

    # Various formats
    key_with_prefix = "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
    key_without_prefix = "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
    key_uppercase = "0x1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF"

    logger.debug(f"Key with prefix: {key_with_prefix}")
    logger.debug(f"Key without prefix: {key_without_prefix}")
    logger.debug(f"Key uppercase: {key_uppercase}")
    logger.debug(f"Multiple keys: {key_with_prefix} and {key_without_prefix}")

    log_output = log_stream.getvalue()

    # None of the full keys should be in the output
    assert key_with_prefix not in log_output
    assert key_without_prefix not in log_output
    assert key_uppercase not in log_output

    # Redacted versions should be present
    assert "..." in log_output

    # Clean up
    logger.removeHandler(handler)


def test_log_sanitization_preserves_context():
    """Test that sanitization preserves useful context while removing sensitive data."""
    log_stream = io.StringIO()
    handler = logging.StreamHandler(log_stream)
    handler.setLevel(logging.INFO)

    from bridge_tool.logging_config import SensitiveDataFilter

    handler.addFilter(SensitiveDataFilter())

    logger = logging.getLogger("test_context")
    logger.setLevel(logging.INFO)
    logger.addHandler(handler)

    private_key = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    logger.info("Loading configuration from file")
    logger.info(f"Nimiq private key: {private_key}")
    logger.info("Connecting to RPC endpoint")
    logger.info("Transaction signed successfully")

    log_output = log_stream.getvalue()

    # Context should be preserved
    assert "Loading configuration from file" in log_output
    assert "Nimiq private key:" in log_output
    assert "Connecting to RPC endpoint" in log_output
    assert "Transaction signed successfully" in log_output

    # But the actual key should be redacted
    assert private_key not in log_output
    assert "0xaaaa..." in log_output

    # Clean up
    logger.removeHandler(handler)


def test_setup_logging_applies_filter_globally():
    """Test that setup_logging applies the filter to all loggers."""
    # Set up logging
    setup_logging("INFO")

    # Create a logger
    logger = get_logger("test_global")

    # Create a string buffer to capture output
    log_stream = io.StringIO()
    handler = logging.StreamHandler(log_stream)
    handler.setLevel(logging.INFO)

    # Add handler to root logger (where setup_logging configures things)
    root_logger = logging.getLogger()
    root_logger.addHandler(handler)

    private_key = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    logger.info(f"Testing with key: {private_key}")

    log_output = log_stream.getvalue()

    # The filter should have been applied
    assert private_key not in log_output

    # Clean up
    root_logger.removeHandler(handler)
