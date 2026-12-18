"""Nimiq RPC client using node wallet - WebSocket version.

Simplified version that works with WebSocket RPC endpoints.
"""

import asyncio
import json
import logging

import websockets

from .nimiq_push import PUSH_METHOD, refusal_of

logger = logging.getLogger(__name__)

#: The node answers pings even when a request hangs, so the connection alone does not tell.
ANSWER_TIMEOUT_SECONDS = 30.0

#: A list of 500 transactions with long proofs is past the library's default of 1 MiB.
MAX_ANSWER_BYTES = 32 * 1024 * 1024


class NimiqWalletRPCError(Exception):
    """Exception raised for Nimiq wallet RPC errors."""

    pass


class NimiqWalletRPC:
    """Nimiq RPC client for WebSocket endpoints. It has no call that sends a key to the node: the
    tool signs every transaction itself."""

    def __init__(self, rpc_url: str):
        """Initialize Nimiq wallet RPC client.

        Args:
            rpc_url: WebSocket URL (e.g., "ws://localhost:8648/ws")
        """
        self.rpc_url = rpc_url
        self.request_id = 0
        logger.debug(f"Initialized Nimiq wallet RPC client: {rpc_url}")

    def _format_validity_height(self, validity_height: int) -> str:
        """Format validity height for RPC calls.

        Args:
            validity_height: Block number (absolute) or relative offset

        Returns:
            Formatted string for RPC

        Note:
            - Integers are treated as absolute block numbers: 12345 -> "12345"
            - Strings starting with "+" are relative: "+0" means current block
        """
        if isinstance(validity_height, int):
            return str(validity_height)
        else:
            return str(validity_height)

    async def list_accounts(self) -> list:
        """List all accounts in the node wallet."""
        logger.debug("Listing wallet accounts")
        result = await self._call("listAccounts", [])

        accounts = result.get("data", []) if isinstance(result, dict) else result

        logger.info(f"Found {len(accounts)} accounts in wallet")
        return accounts

    async def create_basic_transaction(
        self, sender: str, recipient: str, value: int, fee: int, validity_height: int
    ) -> str:
        """Create a basic transaction.

        Note: Prefer send_basic_transaction() which is more reliable.
        """
        logger.info(f"Creating basic transaction: {sender} -> {recipient}")
        logger.debug(f"Parameters: value={value}, fee={fee}, validity_height={validity_height}")

        validity_str = self._format_validity_height(validity_height)

        result = await self._call(
            "createBasicTransaction", [sender, recipient, value, fee, validity_str]
        )

        # Extract hex from result if wrapped
        if isinstance(result, dict):
            tx_hex = result.get("data", result)
        else:
            tx_hex = result

        logger.debug(f"Transaction created: {len(tx_hex) // 2} bytes")
        return tx_hex

    async def send_basic_transaction(
        self,
        sender: str,
        recipient: str,
        value: int,
        fee: int,
        validity_height: int,
        wait_for_confirmation: bool = False,
    ) -> str:
        """Create and send a basic transaction in one call.

        This is the recommended method - it creates and broadcasts the transaction.

        Args:
            sender: Sender address
            recipient: Recipient address
            value: Amount to send
            fee: Transaction fee
            validity_height: Validity start height
            wait_for_confirmation: If True, wait for macro block confirmation

        Returns:
            Transaction hash
        """
        logger.info(f"Sending basic transaction: {sender} -> {recipient}")
        logger.debug(f"Parameters: value={value}, fee={fee}, validity_height={validity_height}")

        validity_str = self._format_validity_height(validity_height)

        result = await self._call(
            "sendBasicTransaction", [sender, recipient, value, fee, validity_str]
        )

        # Extract hash from result if wrapped
        if isinstance(result, dict):
            tx_hash = result.get("data", result)
        else:
            tx_hash = result

        logger.info(f"Transaction sent successfully: {tx_hash}")

        if wait_for_confirmation:
            logger.info("Waiting for transaction confirmation...")
            macro_block = await self.wait_for_transaction_confirmation(tx_hash)
            logger.info(f"Transaction confirmed at macro block {macro_block.get('number')}")

        return tx_hash

    async def send_basic_transaction_with_data(
        self,
        sender: str,
        recipient: str,
        data: str,
        value: int,
        fee: int,
        validity_height: int,
        wait_for_confirmation: bool = False,
    ) -> str:
        """Create and send a basic transaction with data field.

        This is used for bridge operations where the data field contains
        the nonce and Ethereum destination address.

        Args:
            sender: Sender address
            recipient: Recipient address (bridge contract)
            data: Extra data (nonce + ETH address)
            value: Amount to send
            fee: Transaction fee
            validity_height: Validity start height
            wait_for_confirmation: If True, wait for macro block confirmation

        Returns:
            Transaction hash
        """
        data = data.lower().replace("0x", "")

        logger.info(f"Sending transaction with data: {sender} -> {recipient}")
        logger.debug(
            f"Parameters: data={data}, value={value}, fee={fee}, validity_height={validity_height}"
        )

        validity_str = self._format_validity_height(validity_height)

        result = await self._call(
            "sendBasicTransactionWithData", [sender, recipient, data, value, fee, validity_str]
        )

        # Extract hash from result if wrapped
        if isinstance(result, dict):
            tx_hash = result.get("data", result)
        else:
            tx_hash = result

        logger.info(f"Transaction with data sent successfully: {tx_hash}")

        if wait_for_confirmation:
            logger.info("Waiting for transaction confirmation...")
            macro_block = await self.wait_for_transaction_confirmation(tx_hash)
            logger.info(f"Transaction confirmed at macro block {macro_block.get('number')}")

        return tx_hash

    async def create_basic_transaction_with_data(
        self, sender: str, recipient: str, data: str, value: int, fee: int, validity_height: int
    ) -> str:
        """Create a basic transaction with data field.

        Note: Prefer send_basic_transaction_with_data() which is more reliable.
        """
        data = data.lower().replace("0x", "")

        logger.info(f"Creating transaction with data: {sender} -> {recipient}")
        logger.debug(
            f"Parameters: data={data}, value={value}, fee={fee}, validity_height={validity_height}"
        )

        validity_str = self._format_validity_height(validity_height)

        result = await self._call(
            "createBasicTransactionWithData", [sender, recipient, data, value, fee, validity_str]
        )

        # Extract hex from result if wrapped
        if isinstance(result, dict):
            tx_hex = result.get("data", result)
        else:
            tx_hex = result

        logger.debug(f"Transaction with data created: {len(tx_hex) // 2} bytes")
        return tx_hex

    async def send_raw_transaction(self, tx_hex: str) -> str:
        """Send a raw transaction to the network."""
        tx_hex = tx_hex.lower().replace("0x", "")

        logger.info(f"Sending raw transaction ({len(tx_hex) // 2} bytes)")

        result = await self._call("sendRawTransaction", [tx_hex])

        # Extract hash from result if wrapped
        if isinstance(result, dict):
            tx_hash = result.get("data", result)
        else:
            tx_hash = result

        logger.info(f"Transaction sent successfully: {tx_hash}")
        return tx_hash

    async def push_transaction(self, tx_hex: str) -> str:
        """Put a raw transaction into the node's mempool and broadcast it; returns its hash.

        Raises `TransactionRefusedError` if the node refused it, so that it was not sent.
        """
        try:
            result = await self._call(PUSH_METHOD, [tx_hex.lower().removeprefix("0x")])
        except NimiqWalletRPCError as e:
            if refused := refusal_of(e):
                raise refused from e
            raise
        return str(result.get("data", result) if isinstance(result, dict) else result)

    async def get_block_number(self) -> int:
        """Get current block number."""
        result = await self._call("getBlockNumber", [])

        if isinstance(result, dict):
            height = result.get("data", result)
        else:
            height = result

        return int(height)

    async def get_policy_constants(self) -> dict:
        """The node's policy: batch and epoch lengths and the genesis height, camelCase keys."""
        result = await self._call("getPolicyConstants", [])
        return dict(result.get("data", result))

    async def get_account(self, address: str) -> dict:
        """Get account information including balance.

        Args:
            address: Account address

        Returns:
            Account data including balance
        """
        logger.debug(f"Getting account info for: {address}")

        # The Nimiq RPC exposes this as `getAccountByAddress`. The legacy
        # `getAccount` name does not exist on current nodes — calling it
        # silently fails (handled as a generic exception by callers).
        result = await self._call("getAccountByAddress", [address])

        # Extract account data from result
        if isinstance(result, dict):
            account_data = result.get("data", result)
        else:
            account_data = result

        return account_data

    async def get_bridge_nonce(self, bridge_address: str, target_address: str) -> int:
        """Return the current highest replay-protection nonce for `target_address`
        on the bridge contract at `bridge_address`, or 0 if no burns have been
        processed yet for that target. The next valid burn for that target must
        use `nonce = result + 1`.
        """
        result = await self._call("getBridgeNonce", [bridge_address, target_address])
        if isinstance(result, dict):
            result = result.get("data", result)
        return int(result)

    async def get_oracle_latest_index(self, oracle_address: str) -> int:
        """Return the global index of the oracle's newest hash-chain entry.

        The oracle stores its hashes in a fixed-size ring buffer; entries are
        addressed by a monotonically increasing *global* index, of which only
        the last `hashCount` are retained. Raises if the oracle has no entries.
        """
        result = await self._call("getLatestIndex", [oracle_address])
        if isinstance(result, dict):
            result = result.get("data", result)
        return int(result)

    async def get_oracle_entry(self, oracle_address: str, index: int):
        """The current value of the slot `index` was written to, as an `AnyHash`."""
        result = await self._call("getEntry", [oracle_address, index])
        if isinstance(result, dict) and "data" in result:
            result = result["data"]
        return result

    async def get_oracle_slots(self, oracle_address: str, start: int, count: int) -> list:
        """The current values of slots `start..start + count`, as `AnyHash`es; at most 1000."""
        result = await self._call("getSlots", [oracle_address, start, count])
        if isinstance(result, dict) and "data" in result:
            result = result["data"]
        return list(result or [])

    async def get_transactions_by_address(
        self, address: str, max_txs: int, start_at: str | None = None
    ) -> list[dict]:
        """Transactions of `address` older than `start_at`, newest first; needs `index_history`."""
        result = await self._call("getTransactionsByAddress", [address, max_txs, start_at])
        if isinstance(result, dict) and "data" in result:
            result = result["data"]
        return list(result or [])

    async def get_mempool_content(self) -> list:
        """Get transactions in the mempool.

        Returns:
            List of transaction hashes in mempool
        """
        logger.debug("Getting mempool content")

        try:
            result = await self._call("mempoolContent", [])

            # Extract mempool data from result
            if isinstance(result, dict):
                mempool_data = result.get("data", result)
            else:
                mempool_data = result

            return mempool_data if mempool_data else []
        except NimiqWalletRPCError as e:
            # Method might not be available on all nodes
            logger.debug(f"Could not get mempool content: {e}")
            return []

    async def get_transaction_by_hash(self, tx_hash: str) -> dict | None:
        """Get transaction details by hash.

        Returns:
            Transaction data including block_number and executionResult if included in a block,
            or None if not found
        """
        tx_hash = tx_hash.lower().replace("0x", "")

        logger.debug(f"Getting transaction by hash: {tx_hash}")

        try:
            result = await self._call("getTransactionByHash", [tx_hash])

            # Extract transaction data from result
            if isinstance(result, dict):
                tx_data = result.get("data", result)
            else:
                tx_data = result

            return tx_data
        except NimiqWalletRPCError as e:
            # Transaction not found yet - this is normal when polling
            if "not found" in str(e).lower():
                logger.debug(f"Transaction {tx_hash} not found yet (still pending or not included)")
                return None
            # Other errors should be raised
            logger.error(f"Error getting transaction {tx_hash}: {e}")
            raise

    async def get_transaction_receipt(self, tx_hash: str) -> dict | None:
        """Get transaction receipt with execution details.

        This provides more detailed information about transaction execution
        than getTransactionByHash.

        Returns:
            Transaction receipt including execution status, or None if not found
        """
        tx_hash = tx_hash.lower().replace("0x", "")

        logger.debug(f"Getting transaction receipt: {tx_hash}")

        try:
            result = await self._call("getTransactionReceipt", [tx_hash])

            # Extract receipt data from result
            if isinstance(result, dict):
                receipt_data = result.get("data", result)
            else:
                receipt_data = result

            return receipt_data
        except NimiqWalletRPCError as e:
            # Receipt not found yet
            if "not found" in str(e).lower():
                logger.debug(f"Transaction receipt {tx_hash} not found yet")
                return None
            # Method might not be available
            logger.debug(f"Could not get transaction receipt: {e}")
            return None

    async def get_block_by_number(
        self, block_number: int, include_transactions: bool = False
    ) -> dict:
        """Get block by number.

        Args:
            block_number: Block height
            include_transactions: Whether to include full transaction data

        Returns:
            Block data
        """
        logger.debug(f"Getting block by number: {block_number}")

        result = await self._call("getBlockByNumber", [block_number, include_transactions])

        # Extract block data from result
        if isinstance(result, dict):
            block_data = result.get("data", result)
        else:
            block_data = result

        return block_data

    async def wait_for_transaction_confirmation(
        self, tx_hash: str, timeout_seconds: int = 300, poll_interval: float = 2.0
    ) -> dict:
        """Wait for a transaction to be confirmed by a macro block.

        Approach:
        1. Get the block the transaction was included in
        2. Wait for the next macro block after that block
        3. Re-check that the transaction still exists (not reverted)

        Args:
            tx_hash: Transaction hash to wait for
            timeout_seconds: Maximum time to wait (default: 300 seconds = 5 minutes)
            poll_interval: Time between polls in seconds (default: 2 seconds)

        Returns:
            The macro block that finalized the transaction

        Raises:
            NimiqWalletRPCError: If transaction is not confirmed within timeout
        """
        import asyncio
        import time

        tx_hash = tx_hash.lower().replace("0x", "")

        logger.info(f"Waiting for transaction {tx_hash} to be confirmed by macro block")

        start_time = time.time()

        # Step 1: Wait for transaction to be included in a block
        logger.info("Step 1: Waiting for transaction to be included in a block...")
        tx_block_number = None

        # Track how many times we've checked
        check_count = 0
        last_diagnostic_time = start_time

        while tx_block_number is None:
            check_count += 1

            # Check timeout
            elapsed = time.time() - start_time
            if elapsed > timeout_seconds:
                logger.error(
                    f"Transaction {tx_hash} was never included in a block after {check_count} checks over {elapsed:.1f} seconds. "
                    f"This suggests the transaction was rejected or invalid."
                )

                # Try to get account balance to help diagnose
                try:
                    # Extract wallet address from somewhere - we don't have it here
                    # Just provide helpful error message
                    logger.error(
                        "Possible reasons: "
                        "1) Insufficient balance in wallet, "
                        "2) Invalid transaction parameters, "
                        "3) Validity height already passed, "
                        "4) Node rejected the transaction"
                    )
                except Exception:
                    pass

                raise NimiqWalletRPCError(
                    f"Transaction {tx_hash} not included in a block within {timeout_seconds} seconds. "
                    f"The transaction may have been rejected by the network."
                )

            tx_data = await self.get_transaction_by_hash(tx_hash)
            if tx_data is not None:
                tx_block_number = tx_data.get("blockNumber")
                if tx_block_number is not None:
                    logger.info(
                        f"Transaction included in block {tx_block_number} after {check_count} checks"
                    )
                    break

            # Log diagnostic info every 30 seconds
            if elapsed - last_diagnostic_time > 30:
                logger.warning(
                    f"Still waiting for transaction inclusion after {elapsed:.1f}s ({check_count} checks). "
                    f"Transaction may have been rejected by the network."
                )
                last_diagnostic_time = elapsed

            # Transaction not yet included, wait and retry
            await asyncio.sleep(poll_interval)

        # Step 2: Wait for the next macro block after the transaction block
        logger.info(f"Step 2: Waiting for macro block after block {tx_block_number}...")

        # We need to wait until we're past where the macro block should be
        # Macro blocks occur at regular intervals, so we just need to wait
        # until current_block is high enough that a macro block must have occurred

        while True:
            # Check timeout
            elapsed = time.time() - start_time
            if elapsed > timeout_seconds:
                raise NimiqWalletRPCError(
                    f"Transaction {tx_hash} not confirmed within {timeout_seconds} seconds"
                )

            # Get current block number
            current_block = await self.get_block_number()

            # If we're past the transaction block, a macro block should have occurred
            # We don't need to check if current block IS a macro block
            # We just need to be far enough ahead that a macro block must have passed
            if current_block > tx_block_number:
                logger.info(f"Current block {current_block} is after tx block {tx_block_number}")

                # Step 3: Re-check that transaction still exists and wasn't reverted
                logger.info("Step 3: Re-checking transaction and verifying execution...")
                tx_data = await self.get_transaction_by_hash(tx_hash)

                if tx_data is not None:
                    final_block_number = tx_data.get("blockNumber")

                    if final_block_number is not None:
                        # Transaction still exists and is in a block
                        # Now check execution status
                        execution_result = tx_data.get("executionResult")

                        # Check if transaction failed
                        if execution_result is not None:
                            # executionResult might be a boolean or an object
                            if isinstance(execution_result, bool):
                                if not execution_result:
                                    logger.error(f"Transaction {tx_hash} FAILED execution")
                                    raise NimiqWalletRPCError(
                                        f"Transaction {tx_hash} was included but execution FAILED"
                                    )
                            elif isinstance(execution_result, dict):
                                # Check for failure indicators in the result object
                                failed = (
                                    execution_result.get("failed")
                                    or execution_result.get("error")
                                    or execution_result.get("reverted")
                                )
                                if failed:
                                    error_msg = execution_result.get("error", "Unknown error")
                                    logger.error(
                                        f"Transaction {tx_hash} FAILED execution: {error_msg}"
                                    )
                                    raise NimiqWalletRPCError(
                                        f"Transaction {tx_hash} execution FAILED: {error_msg}"
                                    )

                        # Also check for explicit "failed" field at top level
                        if tx_data.get("failed") or tx_data.get("error"):
                            error_msg = tx_data.get("error", "Transaction marked as failed")
                            logger.error(f"Transaction {tx_hash} FAILED: {error_msg}")
                            raise NimiqWalletRPCError(f"Transaction {tx_hash} FAILED: {error_msg}")

                        # Transaction confirmed and execution succeeded!
                        logger.info(
                            f"✓ Transaction {tx_hash} confirmed and executed successfully "
                            f"(tx block: {final_block_number}, current: {current_block})"
                        )

                        # Return the current block data (may or may not be a macro block)
                        try:
                            block_data = await self.get_block_by_number(current_block, False)
                            return block_data
                        except NimiqWalletRPCError:
                            # If we can't get current block, just return a simple dict
                            return {"number": current_block, "type": "confirmed"}
                    else:
                        logger.warning(
                            f"Transaction found but has no block number after block {current_block}"
                        )
                else:
                    logger.warning(
                        f"Transaction {tx_hash} not found after block {current_block}. "
                        f"May have been reverted."
                    )
                    # Transaction was reverted, need to wait for it to be re-included
                    # Reset and go back to step 1
                    logger.info("Transaction may have been reverted, waiting for re-inclusion...")
                    tx_block_number = None
                    while tx_block_number is None:
                        elapsed = time.time() - start_time
                        if elapsed > timeout_seconds:
                            raise NimiqWalletRPCError(
                                f"Transaction {tx_hash} not re-included within timeout"
                            )
                        tx_data = await self.get_transaction_by_hash(tx_hash)
                        if tx_data and tx_data.get("blockNumber"):
                            tx_block_number = tx_data["blockNumber"]
                            logger.info(f"Transaction re-included in block {tx_block_number}")
                            break
                        await asyncio.sleep(poll_interval)

            # Wait before next poll
            await asyncio.sleep(poll_interval)

    async def get_raw_transaction_by_hash(self, tx_hash: str) -> bytes:
        """Return the wire-format bytes for the transaction with `tx_hash`.

        Note: this is the FULL Extended-transaction bytes, NOT
        `serialize_content()` — callers must extract / reconstruct the content
        themselves before computing the merkle leaf hash.
        """
        tx_hash_clean = tx_hash.lower().removeprefix("0x")
        result = await self._call("getRawTransactionByHash", [tx_hash_clean])
        raw_hex = result.get("data", result) if isinstance(result, dict) else result
        return bytes.fromhex(str(raw_hex).removeprefix("0x"))

    async def wait_for_transaction_in_macro_block(
        self,
        tx_hash: str,
        timeout_seconds: int = 600,
        poll_interval: float = 2.0,
    ) -> int:
        """Wait until `tx_hash` is finalized by a macro block, return its height.

        Polls in three stages:
          1. Wait for `getTransactionByHash` to report a `blockNumber`.
          2. From that height forward, walk block-by-block looking for the
             first macro block (`type == "macro"`). Macro blocks happen at
             batch boundaries (default every 60 blocks in PoS-Albatross), so
             at most ~60 iterations.
          3. Confirm the tx survived the macro block (wasn't reverted) by
             re-reading the tx status.

        Raises:
            NimiqWalletRPCError: if `timeout_seconds` elapses before finalization.
        """
        import asyncio
        import time

        start = time.time()
        tx_hash_clean = tx_hash.lower().removeprefix("0x")

        # Stage 1: wait for inclusion.
        tx_block_number = None
        while tx_block_number is None:
            if time.time() - start > timeout_seconds:
                raise NimiqWalletRPCError(
                    f"Transaction {tx_hash} not included within {timeout_seconds}s"
                )
            tx_data = await self.get_transaction_by_hash(tx_hash_clean)
            if tx_data:
                tx_block_number = tx_data.get("blockNumber")
                if tx_block_number is not None:
                    logger.info(f"Transaction {tx_hash} included in block {tx_block_number}")
                    break
            await asyncio.sleep(poll_interval)

        # Stage 2: walk forward looking for the macro block that finalizes it.
        # We sample by `getBlockNumber` first to avoid spamming the node for
        # blocks that don't exist yet, then inspect each candidate.
        next_height = tx_block_number
        while True:
            if time.time() - start > timeout_seconds:
                raise NimiqWalletRPCError(
                    f"Transaction {tx_hash} not finalized by a macro block within {timeout_seconds}s"
                )

            current_head = await self.get_block_number()
            if current_head < next_height:
                await asyncio.sleep(poll_interval)
                continue

            while next_height <= current_head:
                try:
                    block = await self.get_block_by_number(next_height, False)
                except NimiqWalletRPCError as e:
                    logger.debug(f"Block {next_height} not retrievable yet: {e}")
                    break
                block_type = block.get("type") if isinstance(block, dict) else None
                if block_type == "macro":
                    # Stage 3: confirm the tx still exists and wasn't reverted.
                    refreshed = await self.get_transaction_by_hash(tx_hash_clean)
                    if not refreshed or refreshed.get("blockNumber") is None:
                        logger.warning(
                            f"Transaction {tx_hash} disappeared before macro block {next_height}; will keep waiting"
                        )
                        # Restart stage 1 — the tx may be re-included later.
                        return await self.wait_for_transaction_in_macro_block(
                            tx_hash,
                            timeout_seconds=max(1, int(timeout_seconds - (time.time() - start))),
                            poll_interval=poll_interval,
                        )
                    execution_result = refreshed.get("executionResult")
                    if execution_result is False:
                        raise NimiqWalletRPCError(
                            f"Transaction {tx_hash} was reverted (executionResult=false)"
                        )
                    logger.info(f"Transaction {tx_hash} finalized by macro block {next_height}")
                    return int(next_height)
                next_height += 1

            await asyncio.sleep(poll_interval)

    async def _call(self, method: str, params: list):
        """Make RPC call via WebSocket."""
        self.request_id += 1

        try:
            async with websockets.connect(self.rpc_url, max_size=MAX_ANSWER_BYTES) as ws:
                request = {
                    "jsonrpc": "2.0",
                    "method": method,
                    "params": params,
                    "id": self.request_id,
                }

                await ws.send(json.dumps(request))
                try:
                    response = await asyncio.wait_for(ws.recv(), ANSWER_TIMEOUT_SECONDS)
                except asyncio.TimeoutError:
                    raise NimiqWalletRPCError(
                        f"RPC method '{method}' got no answer in {ANSWER_TIMEOUT_SECONDS:g} s"
                    ) from None
                data = json.loads(response)

                if "error" in data:
                    error = data["error"]
                    error_msg = error.get("message", "Unknown error")
                    error_data = error.get("data", "")

                    # Don't log "not found" errors as ERROR - they're expected during polling
                    # Check both message and data fields for "not found"
                    error_text = f"{error_msg} {error_data}".lower()
                    if "not found" in error_text or "transaction not found" in error_text:
                        logger.debug(
                            f"RPC call returned not found: {error_msg} ({error_data})",
                            extra={"method": method},
                        )
                    else:
                        logger.error(
                            f"RPC error: {error_msg}", extra={"method": method, "error": error}
                        )

                    raise NimiqWalletRPCError(
                        f"RPC method '{method}' failed: {error_msg}"
                        + (f" ({error_data})" if error_data else "")
                    )

                return data["result"]

        except websockets.exceptions.WebSocketException as e:
            logger.error(
                f"WebSocket error calling RPC method '{method}': {e}",
                extra={"method": method, "error": str(e)},
            )
            raise NimiqWalletRPCError(f"Failed to connect to Nimiq node: {e}") from e
        except NimiqWalletRPCError:
            # Re-raise our own errors without additional logging
            raise
        except Exception as e:
            logger.error(
                f"Unexpected error calling RPC method '{method}': {e}",
                extra={"method": method, "error": str(e)},
            )
            raise NimiqWalletRPCError(f"Unexpected error in RPC call: {e}") from e
