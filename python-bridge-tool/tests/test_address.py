"""Unit tests for address validation and conversion functions."""

import pytest

from bridge_tool.address import (
    AddressError,
    format_nimiq_address,
    nimiq_address_to_bytes,
    validate_nimiq_address,
    verify_address_checksum,
)


class TestValidateNimiqAddress:
    """Tests for validate_nimiq_address function."""

    def test_valid_address_with_spaces(self):
        """Test that valid addresses with spaces are accepted."""
        # This is a valid test address with correct checksum
        address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
        assert validate_nimiq_address(address) is True

    def test_valid_address_without_spaces(self):
        """Test that valid addresses without spaces are accepted."""
        address = "NQ0700000000000000000000000000000000"
        assert validate_nimiq_address(address) is True

    def test_invalid_prefix(self):
        """Test that addresses without NQ prefix are rejected."""
        address = "XX07 0000 0000 0000 0000 0000 0000 0000 0000"
        assert validate_nimiq_address(address) is False

    def test_invalid_length_too_short(self):
        """Test that addresses that are too short are rejected."""
        address = "NQ07 0000"
        assert validate_nimiq_address(address) is False

    def test_invalid_length_too_long(self):
        """Test that addresses that are too long are rejected."""
        address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000 0000"
        assert validate_nimiq_address(address) is False

    def test_invalid_characters(self):
        """Test that addresses with invalid base32 characters are rejected."""
        # 'I' and 'O' are not in Nimiq's base32 alphabet
        address = "NQ07 IOIO IOIO IOIO IOIO IOIO IOIO IOIO IOIO IOIO IOIO"
        assert validate_nimiq_address(address) is False

    def test_invalid_checksum(self):
        """Test that addresses with invalid checksums are rejected."""
        # Change check digits from 07 to 99 (invalid)
        address = "NQ99 0000 0000 0000 0000 0000 0000 0000 0000"
        assert validate_nimiq_address(address) is False

    def test_non_string_input(self):
        """Test that non-string inputs are rejected."""
        assert validate_nimiq_address(None) is False
        assert validate_nimiq_address(123) is False
        assert validate_nimiq_address([]) is False


class TestVerifyAddressChecksum:
    """Tests for verify_address_checksum function."""

    def test_valid_checksum(self):
        """Test that valid checksums pass verification."""
        address = "NQ0700000000000000000000000000000000"
        assert verify_address_checksum(address) is True

    def test_valid_checksum_with_spaces(self):
        """Test that checksums work with spaces."""
        address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
        assert verify_address_checksum(address) is True

    def test_invalid_checksum(self):
        """Test that invalid checksums fail verification."""
        address = "NQ9900000000000000000000000000000000"
        assert verify_address_checksum(address) is False

    def test_wrong_prefix(self):
        """Test that wrong prefix fails verification."""
        address = "XX0700000000000000000000000000000000"
        assert verify_address_checksum(address) is False

    def test_wrong_length(self):
        """Test that wrong length fails verification."""
        address = "NQ07000000"
        assert verify_address_checksum(address) is False

    def test_non_string_input(self):
        """Test that non-string inputs fail verification."""
        assert verify_address_checksum(None) is False
        assert verify_address_checksum(123) is False


class TestNimiqAddressToBytes:
    """Tests for nimiq_address_to_bytes function."""

    def test_conversion_produces_20_bytes(self):
        """Test that conversion produces exactly 20 bytes."""
        address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
        result = nimiq_address_to_bytes(address)
        assert isinstance(result, bytes)
        assert len(result) == 20

    def test_conversion_without_spaces(self):
        """Test that conversion works without spaces."""
        address = "NQ0700000000000000000000000000000000"
        result = nimiq_address_to_bytes(address)
        assert len(result) == 20

    def test_all_zeros_address(self):
        """Test conversion of all-zeros address."""
        address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
        result = nimiq_address_to_bytes(address)
        # All zeros in base32 should decode to all zero bytes
        assert result == b"\x00" * 20

    def test_invalid_address_raises_error(self):
        """Test that invalid addresses raise AddressError."""
        invalid_address = "XX07 0000 0000 0000 0000 0000 0000 0000 0000"
        with pytest.raises(AddressError) as exc_info:
            nimiq_address_to_bytes(invalid_address)
        assert "Invalid Nimiq address" in str(exc_info.value)

    def test_invalid_checksum_raises_error(self):
        """Test that invalid checksum raises AddressError."""
        invalid_address = "NQ99 0000 0000 0000 0000 0000 0000 0000 0000"
        with pytest.raises(AddressError) as exc_info:
            nimiq_address_to_bytes(invalid_address)
        assert "Invalid Nimiq address" in str(exc_info.value)

    def test_conversion_is_deterministic(self):
        """Test that same address always produces same bytes."""
        address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
        result1 = nimiq_address_to_bytes(address)
        result2 = nimiq_address_to_bytes(address)
        assert result1 == result2


class TestFormatNimiqAddress:
    """Tests for format_nimiq_address function."""

    def test_format_address_without_spaces(self):
        """Test formatting an address without spaces."""
        address = "NQ0700000000000000000000000000000000"
        formatted = format_nimiq_address(address)
        assert formatted == "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"

    def test_format_address_with_spaces(self):
        """Test formatting an address that already has spaces."""
        address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
        formatted = format_nimiq_address(address)
        assert formatted == "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"

    def test_format_invalid_address_raises_error(self):
        """Test that formatting invalid address raises error."""
        invalid_address = "XX0700000000000000000000000000000000"
        with pytest.raises(AddressError):
            format_nimiq_address(invalid_address)

    def test_formatted_address_has_correct_structure(self):
        """Test that formatted address has spaces every 4 characters."""
        address = "NQ0700000000000000000000000000000000"
        formatted = format_nimiq_address(address)
        parts = formatted.split(" ")
        assert len(parts) == 9  # NQ07 + 8 groups of 4
        assert all(len(part) == 4 for part in parts)


class TestAddressIntegration:
    """Integration tests for address functions."""

    def test_validate_and_convert_workflow(self):
        """Test the typical workflow of validating and converting an address."""
        address = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"

        # Validate
        assert validate_nimiq_address(address) is True

        # Verify checksum
        assert verify_address_checksum(address) is True

        # Convert to bytes
        address_bytes = nimiq_address_to_bytes(address)
        assert len(address_bytes) == 20

    def test_format_and_validate_roundtrip(self):
        """Test that formatting and validating work together."""
        address_no_spaces = "NQ0700000000000000000000000000000000"

        # Format
        formatted = format_nimiq_address(address_no_spaces)

        # Validate formatted address
        assert validate_nimiq_address(formatted) is True

        # Both should convert to same bytes
        bytes1 = nimiq_address_to_bytes(address_no_spaces)
        bytes2 = nimiq_address_to_bytes(formatted)
        assert bytes1 == bytes2
