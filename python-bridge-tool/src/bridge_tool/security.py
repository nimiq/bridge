"""Security utilities for the bridge tool.

This module provides security-related utilities including:
- Error message sanitization to prevent private key leakage
- Environment variable clearing for sensitive data
"""

import os
import re


def sanitize_error_message(message: str) -> str:
    """Sanitize error messages to remove private keys and sensitive data.

    This function ensures that private keys and other sensitive credentials
    are never exposed in error messages, satisfying Requirement 11.4.

    The function redacts:
    - Private keys (64 hex characters with or without 0x prefix)
    - Long hex strings (>8 characters) that might be sensitive

    Redacted values show only the first 4 and last 4 characters to aid
    in debugging while protecting sensitive data.

    Args:
        message: The error message string to sanitize

    Returns:
        Sanitized message with sensitive data redacted

    Example:
        >>> sanitize_error_message("Failed with key: 0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef")
        'Failed with key: 0x1234...cdef'
    """
    if not isinstance(message, str):
        message = str(message)

    # Pattern to match hex strings that might be private keys (64 hex chars)
    # Matches both with and without 0x prefix
    private_key_pattern = re.compile(r"0x[0-9a-fA-F]{64}\b")
    private_key_no_prefix_pattern = re.compile(r"\b[0-9a-fA-F]{64}\b")

    # Pattern to match any long hex string (>8 chars) to be safe
    hex_pattern = re.compile(r"0x[0-9a-fA-F]{9,}")

    # Redact private keys with 0x prefix (keep first 4 and last 4 chars)
    message = private_key_pattern.sub(lambda m: m.group(0)[:6] + "..." + m.group(0)[-4:], message)

    # Redact private keys without 0x prefix
    message = private_key_no_prefix_pattern.sub(
        lambda m: m.group(0)[:4] + "..." + m.group(0)[-4:], message
    )

    # Redact other long hex strings (keep first 6 and last 4 chars for 0x-prefixed)
    message = hex_pattern.sub(lambda m: m.group(0)[:6] + "..." + m.group(0)[-4:], message)

    return message


def clear_sensitive_env_vars() -> None:
    """Clear sensitive environment variables from memory.

    This function removes private key environment variables after they have been
    loaded into the configuration, satisfying Requirement 11.2.

    The following environment variables are cleared:
    - BRIDGE_NIMIQ_PRIVATE_KEY
    - BRIDGE_EVM_PRIVATE_KEY

    Example:
        >>> os.environ['BRIDGE_NIMIQ_PRIVATE_KEY'] = 'test_key'
        >>> clear_sensitive_env_vars()
        >>> 'BRIDGE_NIMIQ_PRIVATE_KEY' in os.environ
        False
    """
    sensitive_vars = [
        "BRIDGE_NIMIQ_PRIVATE_KEY",
        "BRIDGE_EVM_PRIVATE_KEY",
    ]

    for var in sensitive_vars:
        if var in os.environ:
            del os.environ[var]


class SanitizingException(Exception):
    """Base exception class that automatically sanitizes error messages.

    This exception class ensures that any error message is sanitized before
    being displayed or logged, preventing accidental exposure of private keys.
    """

    def __init__(self, message: str):
        """Initialize exception with sanitized message.

        Args:
            message: The error message (will be sanitized)
        """
        sanitized_message = sanitize_error_message(message)
        super().__init__(sanitized_message)
        self._original_message = message
        self._sanitized_message = sanitized_message

    def __str__(self) -> str:
        """Return sanitized error message."""
        return self._sanitized_message

    def __repr__(self) -> str:
        """Return sanitized error message representation."""
        return f"{self.__class__.__name__}('{self._sanitized_message}')"
