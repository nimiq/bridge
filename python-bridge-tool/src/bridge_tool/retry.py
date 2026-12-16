"""Retry logic with exponential backoff for network operations.

This module provides retry functionality for handling transient network errors
with exponential backoff. It distinguishes between transient errors (which should
be retried) and non-transient errors (which should fail immediately).
"""

import asyncio
import logging
from collections.abc import Callable
from functools import wraps
from typing import Any, TypeVar

logger = logging.getLogger(__name__)

T = TypeVar("T")


class NetworkError(Exception):
    """Base exception for network-related errors that may be transient.

    Error messages are automatically sanitized to prevent private key exposure.
    """

    def __init__(self, message: str):
        """Initialize exception with sanitized message.

        Args:
            message: The error message (will be sanitized)
        """
        from bridge_tool.security import sanitize_error_message

        sanitized_message = sanitize_error_message(message)
        super().__init__(sanitized_message)


class TransientError(NetworkError):
    """Exception for transient errors that should be retried."""

    pass


class NonTransientError(Exception):
    """Base exception for non-transient errors that should not be retried.

    Error messages are automatically sanitized to prevent private key exposure.
    """

    def __init__(self, message: str):
        """Initialize exception with sanitized message.

        Args:
            message: The error message (will be sanitized)
        """
        from bridge_tool.security import sanitize_error_message

        sanitized_message = sanitize_error_message(message)
        super().__init__(sanitized_message)


# Default set of transient error types
DEFAULT_TRANSIENT_ERRORS: set[type[Exception]] = {
    TransientError,
    NetworkError,
    TimeoutError,
    ConnectionError,
    ConnectionRefusedError,
    ConnectionResetError,
    asyncio.TimeoutError,
}


def is_transient_error(
    error: Exception, transient_errors: set[type[Exception]] | None = None
) -> bool:
    """Determine if an error is transient and should be retried.

    Args:
        error: The exception to check
        transient_errors: Optional set of exception types to consider transient.
            If None, uses DEFAULT_TRANSIENT_ERRORS.

    Returns:
        True if the error is transient, False otherwise
    """
    if transient_errors is None:
        transient_errors = DEFAULT_TRANSIENT_ERRORS

    # Check if error is an instance of any transient error type
    for error_type in transient_errors:
        if isinstance(error, error_type):
            return True

    # Check for specific error messages that indicate transient issues
    error_msg = str(error).lower()
    transient_keywords = [
        "timeout",
        "connection refused",
        "connection reset",
        "temporary",
        "unavailable",
        "try again",
        "network",
    ]

    for keyword in transient_keywords:
        if keyword in error_msg:
            return True

    return False


async def retry_with_backoff(
    operation: Callable[..., T],
    *args: Any,
    max_attempts: int = 5,
    initial_delay: float = 1.0,
    max_delay: float = 60.0,
    backoff_factor: float = 2.0,
    transient_errors: set[type[Exception]] | None = None,
    operation_name: str | None = None,
    **kwargs: Any,
) -> T:
    """Retry an async operation with exponential backoff.

    This function retries an operation that may fail due to transient errors.
    It uses exponential backoff to increase the delay between retry attempts.
    Non-transient errors cause immediate failure without retry.

    Args:
        operation: The async function to retry
        *args: Positional arguments to pass to the operation
        max_attempts: Maximum number of attempts (default: 5)
        initial_delay: Initial delay between retries in seconds (default: 1.0)
        max_delay: Maximum delay between retries in seconds (default: 60.0)
        backoff_factor: Factor to multiply delay by after each attempt (default: 2.0)
        transient_errors: Optional set of exception types to consider transient
        operation_name: Optional name for the operation (for logging)
        **kwargs: Keyword arguments to pass to the operation

    Returns:
        The result of the operation if successful

    Raises:
        NonTransientError: If a non-transient error occurs
        Exception: If all retry attempts are exhausted, raises the last error
            with details about the number of attempts

    Example:
        >>> async def fetch_data():
        ...     # Some network operation
        ...     return data
        >>> result = await retry_with_backoff(fetch_data, max_attempts=3)
    """
    if max_attempts < 1:
        raise ValueError("max_attempts must be at least 1")

    if initial_delay <= 0:
        raise ValueError("initial_delay must be positive")

    if max_delay <= 0:
        raise ValueError("max_delay must be positive")

    if backoff_factor <= 0:
        raise ValueError("backoff_factor must be positive")

    delay = initial_delay
    last_error: Exception | None = None
    op_name = operation_name or operation.__name__

    for attempt in range(1, max_attempts + 1):
        try:
            logger.debug(f"Attempting operation '{op_name}' (attempt {attempt}/{max_attempts})")
            result = await operation(*args, **kwargs)

            # Log success if this wasn't the first attempt
            if attempt > 1:
                logger.info(f"Operation '{op_name}' succeeded on attempt {attempt}/{max_attempts}")

            return result

        except Exception as e:
            last_error = e

            # Check if this is a non-transient error
            if not is_transient_error(e, transient_errors):
                logger.error(
                    f"Non-transient error in operation '{op_name}': {type(e).__name__}: {str(e)}"
                )
                raise

            # If this was the last attempt, don't log retry info
            if attempt == max_attempts:
                logger.error(
                    f"Operation '{op_name}' failed after {max_attempts} attempts. "
                    f"Last error: {type(e).__name__}: {str(e)}"
                )
                break

            # Log the retry attempt
            logger.debug(
                f"Attempt {attempt}/{max_attempts} failed for operation '{op_name}': "
                f"{type(e).__name__}: {str(e)}. Retrying in {delay:.2f}s..."
            )

            # Wait before retrying
            await asyncio.sleep(delay)

            # Calculate next delay with exponential backoff
            delay = min(delay * backoff_factor, max_delay)

    # All attempts exhausted
    error_msg = (
        f"Operation '{op_name}' failed after {max_attempts} attempts. "
        f"Last error: {type(last_error).__name__}: {str(last_error)}"
    )

    # Create a new exception with details about retry exhaustion
    if last_error:
        raise type(last_error)(error_msg) from last_error
    else:
        raise NetworkError(error_msg)


def retry_on_transient(
    max_attempts: int = 5,
    initial_delay: float = 1.0,
    max_delay: float = 60.0,
    backoff_factor: float = 2.0,
    transient_errors: set[type[Exception]] | None = None,
):
    """Decorator for retrying async functions with exponential backoff.

    This decorator wraps an async function to automatically retry it on transient
    errors using exponential backoff.

    Args:
        max_attempts: Maximum number of attempts (default: 5)
        initial_delay: Initial delay between retries in seconds (default: 1.0)
        max_delay: Maximum delay between retries in seconds (default: 60.0)
        backoff_factor: Factor to multiply delay by after each attempt (default: 2.0)
        transient_errors: Optional set of exception types to consider transient

    Returns:
        Decorator function

    Example:
        >>> @retry_on_transient(max_attempts=3, initial_delay=2.0)
        ... async def fetch_data():
        ...     # Some network operation
        ...     return data
    """

    def decorator(func: Callable[..., T]) -> Callable[..., T]:
        @wraps(func)
        async def wrapper(*args: Any, **kwargs: Any) -> T:
            return await retry_with_backoff(
                func,
                *args,
                max_attempts=max_attempts,
                initial_delay=initial_delay,
                max_delay=max_delay,
                backoff_factor=backoff_factor,
                transient_errors=transient_errors,
                operation_name=func.__name__,
                **kwargs,
            )

        return wrapper

    return decorator
