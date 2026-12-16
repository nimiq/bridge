"""
Unit tests for Nimiq client module.
"""

from unittest.mock import Mock

import pytest

from bridge_tool.config import BridgeConfig
from bridge_tool.nimiq_client import NimiqClient, NimiqClientError


@pytest.fixture
def mock_config():
    """Create a mock configuration for testing."""
    config = Mock(spec=BridgeConfig)
    config.nimiq_rpc_url = "http://localhost:8648"
    config.nimiq_private_key = "0x" + "a" * 64
    config.nimiq_oracle_address = None
    config.nimiq_bridge_address = None
    config.network_id = "testnet"
    return config


@pytest.fixture
def nimiq_client(mock_config):
    """Create a Nimiq client instance for testing."""
    return NimiqClient(mock_config)


class TestNimiqClientInitialization:
    """Test Nimiq client initialization."""

    def test_client_initialization(self, mock_config):
        """Test that client initializes with correct configuration."""
        client = NimiqClient(mock_config)

        assert client.config == mock_config
        assert client.rpc_url == "http://localhost:8648"
        assert client.private_key == "0x" + "a" * 64
        assert client.ws is None
        assert client.oracle_contract is None
        assert client.bridge_contract is None

    def test_client_stores_config(self, nimiq_client, mock_config):
        """Test that client stores configuration."""
        assert nimiq_client.config == mock_config


class TestAddressValidation:
    """Test Nimiq address validation."""

    def test_validate_empty_address(self, nimiq_client):
        """Test that empty address is invalid."""
        assert not nimiq_client.validate_address("")

    def test_validate_none_address(self, nimiq_client):
        """Test that None address is invalid."""
        assert not nimiq_client.validate_address(None)

    def test_validate_user_friendly_address_format(self, nimiq_client):
        """Test user-friendly address format validation."""
        # Valid user-friendly address (NQ + 34 characters)
        valid_address = "NQ" + "0" * 34
        assert nimiq_client.validate_address(valid_address)

    def test_validate_user_friendly_address_with_spaces(self, nimiq_client):
        """Test user-friendly address with spaces."""
        # Nimiq addresses can have spaces
        address_with_spaces = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
        assert nimiq_client.validate_address(address_with_spaces)

    def test_validate_hex_address_format(self, nimiq_client):
        """Test hex address format validation."""
        # Valid hex address (40 hex characters)
        valid_hex = "a" * 40
        assert nimiq_client.validate_address(valid_hex)

    def test_validate_invalid_hex_address(self, nimiq_client):
        """Test invalid hex address."""
        # Invalid hex (contains non-hex characters)
        invalid_hex = "g" * 40
        assert not nimiq_client.validate_address(invalid_hex)

    def test_validate_wrong_length_address(self, nimiq_client):
        """Test address with wrong length."""
        # Too short
        assert not nimiq_client.validate_address("NQ" + "0" * 10)
        # Too long
        assert not nimiq_client.validate_address("NQ" + "0" * 50)


class TestAddressConversion:
    """Test Nimiq address conversion."""

    def test_address_to_bytes_invalid_address(self, nimiq_client):
        """Test that invalid address raises error."""
        with pytest.raises(NimiqClientError, match="Invalid Nimiq address"):
            nimiq_client.address_to_bytes("invalid")

    def test_address_to_bytes_hex_format(self, nimiq_client):
        """Test conversion of hex address to bytes."""
        hex_address = "a" * 40
        result = nimiq_client.address_to_bytes(hex_address)

        assert isinstance(result, bytes)
        assert len(result) == 20

    def test_address_to_bytes_user_friendly_not_implemented(self, nimiq_client):
        """Test that user-friendly address conversion is not yet implemented."""
        user_friendly = "NQ" + "0" * 34

        with pytest.raises(NotImplementedError, match="user-friendly address decoding"):
            nimiq_client.address_to_bytes(user_friendly)


class TestConnectionMethods:
    """Test connection-related methods."""

    @pytest.mark.asyncio
    async def test_connect_not_implemented(self, nimiq_client):
        """Test that connect method requires WebSocket URL."""
        # The test config uses http:// which is not a valid WebSocket URL
        with pytest.raises(NimiqClientError, match="Failed to connect"):
            await nimiq_client.connect()


class TestTransactionVerification:
    """Test transaction verification methods."""

    @pytest.mark.asyncio
    async def test_wait_for_transaction_not_implemented(self, nimiq_client):
        """Test that transaction waiting requires connection."""
        with pytest.raises(NimiqClientError, match="Not connected"):
            await nimiq_client.wait_for_transaction("0x" + "a" * 64)

    @pytest.mark.asyncio
    async def test_get_transaction_status_not_implemented(self, nimiq_client):
        """Test that transaction status query requires connection."""
        with pytest.raises(NimiqClientError, match="Not connected"):
            await nimiq_client.get_transaction_status("0x" + "a" * 64)
