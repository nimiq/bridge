"""Logging configuration for the bridge tool.

This module sets up structured logging with:
- Configurable log levels (DEBUG, INFO, WARNING, ERROR)
- Timestamp formatting
- Contextual information (transaction hashes, block numbers, amounts)
- Sanitization of sensitive data (private keys)
"""

import logging
import re
import sys


class SensitiveDataFilter(logging.Filter):
    """Filter to redact sensitive data from log messages.

    This filter ensures that private keys and other sensitive credentials
    are never exposed in log output.

    The filter redacts:
    - Private keys (64 hex characters with or without 0x prefix)
    - Long hex strings (>8 characters) that might be sensitive

    Redacted values show only the first 4 and last 4 characters to aid
    in debugging while protecting sensitive data.
    """

    # Pattern to match hex strings that might be private keys (64 hex chars)
    # Matches both with and without 0x prefix
    PRIVATE_KEY_PATTERN = re.compile(r"0x[0-9a-fA-F]{64}\b")
    PRIVATE_KEY_NO_PREFIX_PATTERN = re.compile(r"\b[0-9a-fA-F]{64}\b")

    # Pattern to match any long hex string (>8 chars) to be safe
    # This catches transaction hashes and other potentially sensitive data
    HEX_PATTERN = re.compile(r"0x[0-9a-fA-F]{9,}")

    def filter(self, record: logging.LogRecord) -> bool:
        """Redact sensitive data from log record.

        Args:
            record: The log record to filter

        Returns:
            True (always allows the record to be logged after sanitization)
        """
        if isinstance(record.msg, str):
            record.msg = self._redact_sensitive_data(record.msg)

        # Also sanitize args if present
        if record.args:
            record.args = tuple(
                self._redact_sensitive_data(str(arg)) if isinstance(arg, str) else arg
                for arg in record.args
            )

        return True

    def _redact_sensitive_data(self, message: str) -> str:
        """Redact private keys and other sensitive hex strings from message.

        Args:
            message: The message string to sanitize

        Returns:
            Sanitized message with sensitive data redacted
        """
        # Redact private keys with 0x prefix (keep first 4 and last 4 chars)
        message = self.PRIVATE_KEY_PATTERN.sub(
            lambda m: m.group(0)[:6] + "..." + m.group(0)[-4:], message
        )

        # Redact private keys without 0x prefix
        message = self.PRIVATE_KEY_NO_PREFIX_PATTERN.sub(
            lambda m: m.group(0)[:4] + "..." + m.group(0)[-4:], message
        )

        # Redact other long hex strings (keep first 6 and last 4 chars for 0x-prefixed)
        message = self.HEX_PATTERN.sub(lambda m: m.group(0)[:6] + "..." + m.group(0)[-4:], message)

        return message


def setup_logging(log_level: str = "INFO") -> None:
    """Set up logging configuration.

    Args:
        log_level: Logging level (DEBUG, INFO, WARNING, ERROR)
    """
    # Convert string level to logging constant
    numeric_level = getattr(logging, log_level.upper(), logging.INFO)

    # Create formatter with timestamp
    formatter = logging.Formatter(
        fmt="%(asctime)s - %(name)s - %(levelname)s - %(message)s", datefmt="%Y-%m-%d %H:%M:%S"
    )

    # Set up console handler
    console_handler = logging.StreamHandler(sys.stdout)
    console_handler.setLevel(numeric_level)
    console_handler.setFormatter(formatter)
    console_handler.addFilter(SensitiveDataFilter())

    # Configure root logger
    root_logger = logging.getLogger()
    root_logger.setLevel(numeric_level)
    root_logger.addHandler(console_handler)

    # Reduce noise from third-party libraries
    logging.getLogger("web3").setLevel(logging.WARNING)
    logging.getLogger("aiohttp").setLevel(logging.WARNING)
    logging.getLogger("urllib3").setLevel(logging.WARNING)


def get_logger(name: str) -> logging.Logger:
    """Get a logger instance for a module.

    Args:
        name: Logger name (typically __name__)

    Returns:
        Logger instance
    """
    return logging.getLogger(name)
