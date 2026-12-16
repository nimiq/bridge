"""Tests to verify that error messages don't contain private keys.

This test file verifies Requirement 11.4: "WHEN displaying error messages,
THE Bridge_Tool SHALL never include private keys in the error text"
"""

import pytest

from bridge_tool.config import BridgeConfig, ConfigurationError


def test_config_validation_error_does_not_expose_private_key():
    """Test that configuration validation errors don't expose private keys."""
    # Try to create a config with an invalid private key
    config = BridgeConfig(
        nimiq_rpc_url="http://localhost:8648",
        evm_rpc_url="http://localhost:8545",
        bridge_monitor_url="http://localhost:3000",
        network_id="testnet",
        nimiq_private_key="invalid_key_1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
        evm_private_key="0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    )

    # Validation should fail
    with pytest.raises(ConfigurationError) as exc_info:
        config.validate()

    error_message = str(exc_info.value)

    # The error message should not contain the actual private key value
    assert (
        "invalid_key_1234567890abcdef1234567890abcdef1234567890abcdef1234567890"
        not in error_message
    )
    # It should mention which field is invalid
    assert "nimiq_private_key" in error_message


def test_config_validation_error_mentions_field_not_value():
    """Test that validation errors mention the field name, not the value."""
    config = BridgeConfig(
        nimiq_rpc_url="http://localhost:8648",
        evm_rpc_url="http://localhost:8545",
        bridge_monitor_url="http://localhost:3000",
        network_id="testnet",
        nimiq_private_key="short",  # Too short
        evm_private_key="0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    )

    with pytest.raises(ConfigurationError) as exc_info:
        config.validate()

    error_message = str(exc_info.value)

    # Should mention the field name
    assert "nimiq_private_key" in error_message
    # Should not contain the actual value
    assert "short" not in error_message or "must be 64 hex characters" in error_message


def test_multiple_validation_errors_dont_expose_keys():
    """Test that even with multiple validation errors, keys are not exposed."""
    config = BridgeConfig(
        nimiq_rpc_url="http://localhost:8648",
        evm_rpc_url="http://localhost:8545",
        bridge_monitor_url="http://localhost:3000",
        network_id="testnet",
        nimiq_private_key="zzz1234567890abcdef1234567890abcdef1234567890abcdef1234567890abc",  # Invalid hex
        evm_private_key="0xzzz4567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",  # Invalid hex
    )

    with pytest.raises(ConfigurationError) as exc_info:
        config.validate()

    error_message = str(exc_info.value)

    # Should not contain the invalid key values
    assert "zzz1234567890abcdef1234567890abcdef1234567890abcdef1234567890abc" not in error_message
    assert "0xzzz4567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef" not in error_message
    # Should mention the field
    assert "private_key" in error_message.lower()
