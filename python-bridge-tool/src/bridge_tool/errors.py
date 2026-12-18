"""Errors shared by the clients and orchestrator and their per-direction parts."""


class NimiqClientError(Exception):
    """Base exception for Nimiq client errors.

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


class TransactionRefusedError(NimiqClientError):
    """The Nimiq node did not take a transaction, so it was not sent. The message is the reason."""


class EvmClientError(Exception):
    """Base exception for EVM client errors.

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


class BridgeOrchestratorError(Exception):
    """Base exception for bridge orchestrator errors.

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


class TransferFailedError(BridgeOrchestratorError):
    """A lock or burn that was included but failed on its chain, so it moved nothing and its nonce
    is still free."""
