"""
Nimiq blockchain client module.

Handles interactions with the Nimiq blockchain using WebSocket RPC.
"""

import asyncio
import json
import logging
from typing import Any

import websockets

from .config import BridgeConfig
from .errors import NimiqClientError
from .network import get_network_config, get_nimiq_network_id
from .nimiq_lock import NimiqLockMixin
from .nimiq_release import NimiqReleaseMixin
from .retry import TransientError

logger = logging.getLogger(__name__)


class NimiqClient(NimiqReleaseMixin, NimiqLockMixin):
    """
    Client for interacting with Nimiq blockchain and contracts.

    This client handles:
    - Connection to Nimiq RPC endpoint via WebSocket
    - Contract deployment (Oracle and Bridge)
    - Oracle queries (latest height, data for height)
    - Bridge transaction submission
    - Transaction verification
    """

    def __init__(self, config: BridgeConfig):
        """
        Initialize Nimiq client.

        Args:
            config: Bridge configuration containing RPC URL and private key
        """
        from bridge_tool.nimiq_rpc_wallet_ws import NimiqWalletRPC

        self.config = config
        self.rpc_url = config.nimiq_rpc_url
        self.private_key = config.nimiq_private_key
        self.ws: Any | None = None
        self.request_id = 0
        self.oracle_contract = config.nimiq_oracle_address
        self.bridge_contract = config.nimiq_bridge_address

        # Every transaction is signed here and sent raw: the key never goes to the node.
        self.rpc_wallet = NimiqWalletRPC(self.rpc_url)

        # Get network configuration
        self.network_config = get_network_config(config.network_id)
        self.nimiq_network_id = get_nimiq_network_id(config.network_id)

        logger.debug(
            "Initializing Nimiq client",
            extra={
                "rpc_url": self.rpc_url,
                "network_id": self.network_config.network_id,
                "nimiq_network_id": self.nimiq_network_id,
            },
        )

    async def connect(self) -> None:
        """
        Initialize connection to Nimiq RPC endpoint via WebSocket.

        Raises:
            NimiqClientError: If connection fails
        """
        logger.debug("Connecting to Nimiq RPC endpoint")

        try:
            self.ws = await websockets.connect(self.rpc_url)
            logger.info("Successfully connected to Nimiq RPC endpoint")

            # Test connection by getting block number
            block_number = await self._rpc_call("getBlockNumber", [])
            logger.info("Connection verified", extra={"current_block": block_number})
        except Exception as e:
            logger.error("Failed to connect to Nimiq RPC", extra={"error": str(e)}, exc_info=True)
            raise NimiqClientError(f"Failed to connect to Nimiq RPC: {e}") from e

    async def disconnect(self) -> None:
        """Close the WebSocket connection."""
        if self.ws:
            await self.ws.close()
            self.ws = None
            logger.info("Disconnected from Nimiq RPC endpoint")

    async def _rpc_call(self, method: str, params: list[Any]) -> Any:
        """
        Make an RPC call to the Nimiq node.

        Args:
            method: RPC method name
            params: List of parameters

        Returns:
            Result from RPC call

        Raises:
            NimiqClientError: If RPC call fails
        """
        if not self.ws:
            raise NimiqClientError("Not connected to Nimiq RPC endpoint")

        self.request_id += 1
        request = {"jsonrpc": "2.0", "id": self.request_id, "method": method, "params": params}

        logger.debug("Making RPC call", extra={"method": method, "request_id": self.request_id})

        try:
            await self.ws.send(json.dumps(request))
            response_str = await self.ws.recv()
            response = json.loads(response_str)

            if "error" in response:
                error = response["error"]
                error_msg = error.get("message", "Unknown error")
                if error.get("data"):
                    error_msg += f" ({error['data']})"

                # Use debug logging for expected "Internal error" when polling
                if "Internal error" in error_msg and method == "getTransactionByHash":
                    logger.debug(
                        "Transaction not found yet (expected during polling)",
                        extra={"method": method, "error": error_msg},
                    )
                else:
                    logger.error("RPC error", extra={"method": method, "error": error_msg})

                raise NimiqClientError(f"RPC error: {error_msg}")

            return response.get("result")
        except websockets.exceptions.WebSocketException as e:
            logger.error(
                "WebSocket error during RPC call",
                extra={"method": method, "error": str(e)},
                exc_info=True,
            )
            raise TransientError(f"WebSocket error: {e}") from e
        except NimiqClientError:
            # Re-raise NimiqClientError without additional logging
            raise
        except Exception as e:
            logger.error(
                "Failed to make RPC call", extra={"method": method, "error": str(e)}, exc_info=True
            )
            raise NimiqClientError(f"RPC call failed: {e}") from e

    async def wait_for_transaction(self, tx_hash: str, timeout: int = 300) -> dict:
        """
        Wait for transaction to be included in a block.

        Args:
            tx_hash: Transaction hash to wait for
            timeout: Maximum time to wait in seconds (default: 300)

        Returns:
            Transaction details as dict

        Raises:
            NimiqClientError: If transaction is not included within timeout
        """
        logger.info(
            "Waiting for transaction inclusion", extra={"tx_hash": tx_hash, "timeout": timeout}
        )

        start_time = asyncio.get_event_loop().time()

        while True:
            try:
                # Query transaction by hash. Nimiq RPC wraps results as
                # {"data": <tx>, "metadata": <blockchain state>}; unwrap to
                # get the transaction object before reading `blockNumber`.
                raw = await self._rpc_call("getTransactionByHash", [tx_hash])
                tx_data = raw.get("data", raw) if isinstance(raw, dict) else raw

                if tx_data and tx_data.get("blockNumber"):
                    logger.info(
                        "Transaction included in block",
                        extra={"tx_hash": tx_hash, "block_number": tx_data["blockNumber"]},
                    )
                    return tx_data

                # Check timeout
                elapsed = asyncio.get_event_loop().time() - start_time
                if elapsed >= timeout:
                    logger.error(
                        "Transaction not included within timeout",
                        extra={"tx_hash": tx_hash, "timeout": timeout},
                    )
                    raise NimiqClientError(f"Transaction {tx_hash} not included within {timeout}s")

                # Wait before retrying
                await asyncio.sleep(2)
            except NimiqClientError as e:
                # If it's an "Internal error" or transaction not found, keep waiting
                if "Internal error" in str(e) or "not found" in str(e).lower():
                    elapsed = asyncio.get_event_loop().time() - start_time
                    if elapsed >= timeout:
                        logger.error(
                            "Transaction not included within timeout",
                            extra={"tx_hash": tx_hash, "timeout": timeout},
                        )
                        raise NimiqClientError(
                            f"Transaction {tx_hash} not included within {timeout}s"
                        ) from e
                    # Wait before retrying
                    await asyncio.sleep(2)
                else:
                    # Other errors should be raised immediately
                    raise
            except Exception as e:
                elapsed = asyncio.get_event_loop().time() - start_time
                if elapsed >= timeout:
                    logger.error(
                        "Transaction not included within timeout",
                        extra={"tx_hash": tx_hash, "timeout": timeout},
                    )
                    raise NimiqClientError(
                        f"Transaction {tx_hash} not included within {timeout}s"
                    ) from e

                # Wait before retrying
                await asyncio.sleep(2)

    async def get_transaction_status(self, tx_hash: str) -> dict:
        """
        Get transaction status and verify it wasn't reverted.

        Args:
            tx_hash: Transaction hash to check

        Returns:
            Transaction status as dict with keys:
            - included: bool
            - block_number: int (if included)
            - reverted: bool

        Raises:
            NimiqClientError: If query fails
        """
        logger.debug("Querying transaction status", extra={"tx_hash": tx_hash})

        try:
            # Query transaction by hash. Nimiq RPC wraps results as
            # {"data": <tx>, "metadata": <blockchain state>}; unwrap to get
            # the transaction object.
            raw = await self._rpc_call("getTransactionByHash", [tx_hash])
            tx_data = raw.get("data", raw) if isinstance(raw, dict) else raw

            if not tx_data:
                return {"included": False, "block_number": None, "reverted": False}

            # Check if transaction is included in a block
            block_number = tx_data.get("blockNumber")
            included = block_number is not None

            # Check if transaction was reverted. The Nimiq RPC exposes this as
            # `executionResult` (bool); false means the tx executed-and-failed.
            execution_result = tx_data.get("executionResult")
            reverted = execution_result is False

            status = {"included": included, "block_number": block_number, "reverted": reverted}

            logger.debug(
                "Retrieved transaction status", extra={"tx_hash": tx_hash, "status": status}
            )

            return status
        except Exception as e:
            logger.error(
                "Failed to query transaction status",
                extra={"error": str(e), "tx_hash": tx_hash},
                exc_info=True,
            )
            raise NimiqClientError(f"Failed to query transaction status: {e}") from e

    def validate_address(self, address: str) -> bool:
        """
        Validate Nimiq address format.

        Args:
            address: Nimiq address to validate

        Returns:
            True if address is valid, False otherwise
        """
        # TODO: Implement Nimiq address validation
        # Nimiq addresses are in user-friendly format: "NQ..." (36 characters with spaces)
        # or hex format (40 hex characters)

        if not address:
            return False

        # Remove spaces for validation
        address_no_spaces = address.replace(" ", "")

        # Check user-friendly format (NQ prefix + 34 characters)
        if address_no_spaces.startswith("NQ"):
            return len(address_no_spaces) == 36

        # Check hex format (40 hex characters)
        if len(address_no_spaces) == 40:
            try:
                int(address_no_spaces, 16)
                return True
            except ValueError:
                return False

        return False

    def address_to_bytes(self, address: str) -> bytes:
        """
        Convert Nimiq user-friendly address to 20 bytes.

        Args:
            address: Nimiq address in user-friendly or hex format

        Returns:
            20-byte address

        Raises:
            NimiqClientError: If address is invalid
        """
        if not self.validate_address(address):
            raise NimiqClientError(f"Invalid Nimiq address: {address}")

        # TODO: Implement proper Nimiq address decoding
        # This requires the Nimiq address encoding/decoding logic
        # For now, we'll provide a placeholder

        # Remove spaces
        address_no_spaces = address.replace(" ", "")

        # If hex format, decode directly
        if not address_no_spaces.startswith("NQ"):
            try:
                return bytes.fromhex(address_no_spaces)
            except ValueError as e:
                raise NimiqClientError(f"Invalid hex address: {address}") from e

        # For user-friendly format, we need proper decoding
        raise NotImplementedError("Nimiq user-friendly address decoding not yet implemented")
