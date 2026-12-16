"""Tests for logging configuration."""

import logging

import hypothesis.strategies as st
from hypothesis import given, settings

from bridge_tool.logging_config import SensitiveDataFilter, get_logger, setup_logging


def test_sensitive_data_filter_redacts_private_keys():
    """Test that private keys with 0x prefix are redacted from log messages."""
    filter_obj = SensitiveDataFilter()

    # Create a log record with a private key
    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="Private key: 0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
        args=(),
        exc_info=None,
    )

    # Apply filter
    filter_obj.filter(record)

    # Verify the private key is redacted
    assert "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef" not in record.msg
    assert "0x1234..." in record.msg
    assert "cdef" in record.msg


def test_sensitive_data_filter_redacts_private_keys_without_prefix():
    """Test that private keys without 0x prefix are redacted."""
    filter_obj = SensitiveDataFilter()

    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="Private key: 1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
        args=(),
        exc_info=None,
    )

    filter_obj.filter(record)

    # Verify the private key is redacted
    assert "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef" not in record.msg
    assert "1234..." in record.msg
    assert "cdef" in record.msg


def test_sensitive_data_filter_redacts_long_hex_strings():
    """Test that long hex strings are redacted."""
    filter_obj = SensitiveDataFilter()

    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="Transaction hash: 0x123456789abcdef123456789",
        args=(),
        exc_info=None,
    )

    filter_obj.filter(record)

    # Verify long hex is redacted
    assert "0x123456789abcdef123456789" not in record.msg
    assert "..." in record.msg


def test_sensitive_data_filter_preserves_short_hex():
    """Test that short hex strings are not redacted."""
    filter_obj = SensitiveDataFilter()

    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="Short hex: 0x1234",
        args=(),
        exc_info=None,
    )

    filter_obj.filter(record)

    # Short hex should be preserved
    assert "0x1234" in record.msg


def test_sensitive_data_filter_redacts_args():
    """Test that sensitive data in log args is also redacted."""
    filter_obj = SensitiveDataFilter()

    private_key = "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="Using key: %s",
        args=(private_key,),
        exc_info=None,
    )

    filter_obj.filter(record)

    # Verify the private key in args is redacted
    assert private_key not in str(record.args)
    assert "0x1234..." in str(record.args)


def test_sensitive_data_filter_multiple_keys_in_message():
    """Test that multiple private keys in one message are all redacted."""
    filter_obj = SensitiveDataFilter()

    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg="Key1: 0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa Key2: 0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        args=(),
        exc_info=None,
    )

    filter_obj.filter(record)

    # Verify both keys are redacted
    assert "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" not in record.msg
    assert "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" not in record.msg
    assert "0xaaaa..." in record.msg
    assert "0xbbbb..." in record.msg


def test_setup_logging():
    """Test that logging setup works correctly."""
    setup_logging("DEBUG")

    logger = get_logger("test")
    assert logger.level == logging.DEBUG or logger.getEffectiveLevel() == logging.DEBUG


def test_get_logger():
    """Test that get_logger returns a logger instance."""
    logger = get_logger("test_module")
    assert isinstance(logger, logging.Logger)
    assert logger.name == "test_module"


# Property-Based Tests


@given(private_key=st.text(alphabet="0123456789abcdefABCDEF", min_size=64, max_size=64))
@settings(max_examples=100)
def test_property_private_key_never_in_logs(private_key):
    """Property: For any private key, log output should not contain the full key."""
    filter_obj = SensitiveDataFilter()

    # Test with 0x prefix
    msg_with_prefix = f"Private key: 0x{private_key}"
    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg=msg_with_prefix,
        args=(),
        exc_info=None,
    )

    filter_obj.filter(record)

    # The full private key should not be in the message
    assert f"0x{private_key}" not in record.msg

    # Test without 0x prefix
    msg_without_prefix = f"Private key: {private_key}"
    record2 = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname="",
        lineno=0,
        msg=msg_without_prefix,
        args=(),
        exc_info=None,
    )

    filter_obj.filter(record2)

    # The full private key should not be in the message
    # We need to be careful here - the key might be split by word boundaries
    # So we check that no substring longer than 8 chars appears
    for i in range(len(private_key) - 8):
        substring = private_key[i : i + 9]
        assert substring not in record2.msg, f"Found substring '{substring}' in redacted message"


@given(private_key=st.text(alphabet="0123456789abcdef", min_size=64, max_size=64))
@settings(max_examples=100)
def test_property_private_key_substrings_not_in_logs(private_key):
    """Property: For any private key, no substring longer than 8 characters should appear in logs.

    This is a stricter test that ensures even parts of the private key are not exposed.
    """
    filter_obj = SensitiveDataFilter()

    msg = f"Key: 0x{private_key}"
    record = logging.LogRecord(
        name="test", level=logging.INFO, pathname="", lineno=0, msg=msg, args=(), exc_info=None
    )

    filter_obj.filter(record)

    # Check that no substring longer than 8 chars from the middle of the key appears
    # (we allow the first 4 and last 4 to appear as part of the redaction format)
    middle_part = private_key[4:-4]  # Exclude first 4 and last 4
    for i in range(len(middle_part) - 8):
        substring = middle_part[i : i + 9]
        assert (
            substring not in record.msg
        ), f"Found middle substring '{substring}' in redacted message"
