"""Unit tests for retry logic with exponential backoff.

Tests the retry_with_backoff function and retry_on_transient decorator
to ensure they handle transient and non-transient errors correctly.
"""

from unittest.mock import AsyncMock, patch

import pytest

from bridge_tool.retry import (
    NetworkError,
    NonTransientError,
    TransientError,
    is_transient_error,
    retry_on_transient,
    retry_with_backoff,
)


class TestIsTransientError:
    """Tests for is_transient_error function."""

    def test_transient_error_type(self):
        """Test that TransientError is recognized as transient."""
        error = TransientError("test error")
        assert is_transient_error(error) is True

    def test_network_error_type(self):
        """Test that NetworkError is recognized as transient."""
        error = NetworkError("test error")
        assert is_transient_error(error) is True

    def test_timeout_error_type(self):
        """Test that TimeoutError is recognized as transient."""
        error = TimeoutError("test error")
        assert is_transient_error(error) is True

    def test_connection_error_type(self):
        """Test that ConnectionError is recognized as transient."""
        error = ConnectionError("test error")
        assert is_transient_error(error) is True

    def test_non_transient_error_type(self):
        """Test that NonTransientError is not recognized as transient."""
        error = NonTransientError("test error")
        assert is_transient_error(error) is False

    def test_value_error_type(self):
        """Test that ValueError is not recognized as transient."""
        error = ValueError("test error")
        assert is_transient_error(error) is False

    def test_transient_keyword_in_message(self):
        """Test that errors with transient keywords are recognized."""
        error = Exception("Connection timeout occurred")
        assert is_transient_error(error) is True

        error = Exception("Connection refused by server")
        assert is_transient_error(error) is True

        error = Exception("Service temporarily unavailable")
        assert is_transient_error(error) is True

    def test_non_transient_message(self):
        """Test that errors without transient keywords are not recognized."""
        error = Exception("Invalid input format")
        assert is_transient_error(error) is False


class TestRetryWithBackoff:
    """Tests for retry_with_backoff function."""

    @pytest.mark.asyncio
    async def test_successful_first_attempt(self):
        """Test that successful operation on first attempt returns immediately."""
        mock_operation = AsyncMock(return_value="success")

        result = await retry_with_backoff(mock_operation, max_attempts=3, initial_delay=0.1)

        assert result == "success"
        assert mock_operation.call_count == 1

    @pytest.mark.asyncio
    async def test_successful_after_transient_failure(self):
        """Test that operation succeeds after transient failure."""
        mock_operation = AsyncMock(side_effect=[TransientError("temporary failure"), "success"])

        result = await retry_with_backoff(mock_operation, max_attempts=3, initial_delay=0.01)

        assert result == "success"
        assert mock_operation.call_count == 2

    @pytest.mark.asyncio
    async def test_non_transient_error_immediate_failure(self):
        """Test that non-transient errors fail immediately without retry."""
        mock_operation = AsyncMock(side_effect=ValueError("invalid input"))

        with pytest.raises(ValueError, match="invalid input"):
            await retry_with_backoff(mock_operation, max_attempts=3, initial_delay=0.01)

        # Should only be called once (no retries)
        assert mock_operation.call_count == 1

    @pytest.mark.asyncio
    async def test_max_attempts_exhausted(self):
        """Test that operation fails after max attempts are exhausted."""
        mock_operation = AsyncMock(side_effect=TransientError("persistent failure"))

        with pytest.raises(TransientError) as exc_info:
            await retry_with_backoff(mock_operation, max_attempts=3, initial_delay=0.01)

        # Should be called exactly max_attempts times
        assert mock_operation.call_count == 3

        # Error message should mention the number of attempts
        assert "3 attempts" in str(exc_info.value)

    @pytest.mark.asyncio
    async def test_exponential_backoff_delays(self):
        """Test that delays follow exponential backoff pattern."""
        mock_operation = AsyncMock(
            side_effect=[TransientError("fail 1"), TransientError("fail 2"), "success"]
        )

        delays = []

        async def mock_sleep(delay):
            delays.append(delay)

        with patch("asyncio.sleep", side_effect=mock_sleep):
            result = await retry_with_backoff(
                mock_operation,
                max_attempts=5,
                initial_delay=1.0,
                max_delay=60.0,
                backoff_factor=2.0,
            )

        assert result == "success"
        assert len(delays) == 2
        # First delay should be initial_delay
        assert delays[0] == 1.0
        # Second delay should be initial_delay * backoff_factor
        assert delays[1] == 2.0

    @pytest.mark.asyncio
    async def test_max_delay_cap(self):
        """Test that delay is capped at max_delay."""
        mock_operation = AsyncMock(
            side_effect=[
                TransientError("fail 1"),
                TransientError("fail 2"),
                TransientError("fail 3"),
                "success",
            ]
        )

        delays = []

        async def mock_sleep(delay):
            delays.append(delay)

        with patch("asyncio.sleep", side_effect=mock_sleep):
            result = await retry_with_backoff(
                mock_operation,
                max_attempts=5,
                initial_delay=10.0,
                max_delay=15.0,
                backoff_factor=2.0,
            )

        assert result == "success"
        assert len(delays) == 3
        # Delays should be: 10.0, 15.0 (capped), 15.0 (capped)
        assert delays[0] == 10.0
        assert delays[1] == 15.0
        assert delays[2] == 15.0

    @pytest.mark.asyncio
    async def test_operation_with_args_and_kwargs(self):
        """Test that operation receives correct args and kwargs."""
        mock_operation = AsyncMock(return_value="success")

        result = await retry_with_backoff(
            mock_operation, "arg1", "arg2", kwarg1="value1", kwarg2="value2", max_attempts=3
        )

        assert result == "success"
        mock_operation.assert_called_once_with("arg1", "arg2", kwarg1="value1", kwarg2="value2")

    @pytest.mark.asyncio
    async def test_custom_transient_errors(self):
        """Test that custom transient error types are recognized."""

        class CustomError(Exception):
            pass

        mock_operation = AsyncMock(side_effect=[CustomError("custom failure"), "success"])

        result = await retry_with_backoff(
            mock_operation, max_attempts=3, initial_delay=0.01, transient_errors={CustomError}
        )

        assert result == "success"
        assert mock_operation.call_count == 2

    @pytest.mark.asyncio
    async def test_invalid_max_attempts(self):
        """Test that invalid max_attempts raises ValueError."""
        mock_operation = AsyncMock(return_value="success")

        with pytest.raises(ValueError, match="max_attempts must be at least 1"):
            await retry_with_backoff(mock_operation, max_attempts=0)

    @pytest.mark.asyncio
    async def test_invalid_initial_delay(self):
        """Test that invalid initial_delay raises ValueError."""
        mock_operation = AsyncMock(return_value="success")

        with pytest.raises(ValueError, match="initial_delay must be positive"):
            await retry_with_backoff(mock_operation, initial_delay=0)

    @pytest.mark.asyncio
    async def test_invalid_max_delay(self):
        """Test that invalid max_delay raises ValueError."""
        mock_operation = AsyncMock(return_value="success")

        with pytest.raises(ValueError, match="max_delay must be positive"):
            await retry_with_backoff(mock_operation, max_delay=-1)


class TestRetryOnTransientDecorator:
    """Tests for retry_on_transient decorator."""

    @pytest.mark.asyncio
    async def test_decorator_successful_operation(self):
        """Test that decorator works with successful operation."""

        @retry_on_transient(max_attempts=3, initial_delay=0.01)
        async def test_operation():
            return "success"

        result = await test_operation()
        assert result == "success"

    @pytest.mark.asyncio
    async def test_decorator_with_transient_failure(self):
        """Test that decorator retries on transient failure."""
        call_count = 0

        @retry_on_transient(max_attempts=3, initial_delay=0.01)
        async def test_operation():
            nonlocal call_count
            call_count += 1
            if call_count < 2:
                raise TransientError("temporary failure")
            return "success"

        result = await test_operation()
        assert result == "success"
        assert call_count == 2

    @pytest.mark.asyncio
    async def test_decorator_with_non_transient_failure(self):
        """Test that decorator doesn't retry on non-transient failure."""
        call_count = 0

        @retry_on_transient(max_attempts=3, initial_delay=0.01)
        async def test_operation():
            nonlocal call_count
            call_count += 1
            raise ValueError("invalid input")

        with pytest.raises(ValueError, match="invalid input"):
            await test_operation()

        assert call_count == 1

    @pytest.mark.asyncio
    async def test_decorator_with_args_and_kwargs(self):
        """Test that decorator preserves function arguments."""

        @retry_on_transient(max_attempts=3, initial_delay=0.01)
        async def test_operation(arg1, arg2, kwarg1=None):
            return f"{arg1}-{arg2}-{kwarg1}"

        result = await test_operation("a", "b", kwarg1="c")
        assert result == "a-b-c"
