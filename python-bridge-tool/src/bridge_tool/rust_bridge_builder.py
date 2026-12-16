"""
Wrapper to call Rust bridge tool for building transactions.

This module provides a Python interface to the Rust bridge tool,
which handles the complex transaction serialization correctly.
"""

import json
import os
import subprocess
import tempfile
from pathlib import Path


class RustBridgeBuilderError(Exception):
    """Error calling Rust bridge builder."""

    pass


class RustBridgeBuilder:
    """Wrapper for Rust bridge transaction builder."""

    def __init__(self, rust_tool_path: str | None = None):
        """
        Initialize the Rust bridge builder.

        Args:
            rust_tool_path: Path to the Rust bridge tool binary.
                           If None, looks for it in ../nimiq/oracle-demo/target/release/
        """
        if rust_tool_path is None:
            # Try to find the Rust tool
            possible_paths = [
                Path(__file__).parent.parent.parent.parent
                / "nimiq"
                / "oracle-demo"
                / "target"
                / "release"
                / "nimiq-bridge-tool",
                Path(__file__).parent.parent.parent.parent
                / "nimiq"
                / "oracle-demo"
                / "target"
                / "debug"
                / "nimiq-bridge-tool",
            ]

            for path in possible_paths:
                if path.exists():
                    rust_tool_path = str(path)
                    break

            if rust_tool_path is None:
                raise RustBridgeBuilderError(
                    "Could not find Rust bridge tool. Please build it first:\n"
                    "  cd nimiq/oracle-demo && cargo build --release"
                )

        self.rust_tool_path = rust_tool_path

        # Verify the tool exists
        if not os.path.exists(self.rust_tool_path):
            raise RustBridgeBuilderError(f"Rust bridge tool not found at: {self.rust_tool_path}")

    def build_bridge_transaction(
        self,
        bridge_address: str,
        recipient_address: str,
        burn_tx_hex: str,
        proof_hashes: list[str],
        oracle_index: int,
        value: int,
        validity_start_height: int,
        network_id: int = 5,
    ) -> str:
        """
        Build a bridge burn transaction using the Rust tool.

        Args:
            bridge_address: Bridge contract address (hex or NQ format)
            recipient_address: Recipient address (hex or NQ format)
            burn_tx_hex: Burn transaction hex from the EVM chain
            proof_hashes: List of Merkle proof hash hex strings
            oracle_index: Oracle state index
            value: Amount in Luna
            validity_start_height: Block height
            network_id: Network ID (5 = TestAlbatross)

        Returns:
            Hex string of the serialized transaction

        Raises:
            RustBridgeBuilderError: If the Rust tool fails
        """
        # Create a temporary config file with the parameters
        config_data = {
            "bridge_address": bridge_address,
            "recipient_address": recipient_address,
            "burn_tx_hex": burn_tx_hex,
            "proof_hashes": proof_hashes,
            "oracle_index": oracle_index,
            "value": value,
            "validity_start_height": validity_start_height,
            "network_id": network_id,
        }

        # Write to temp file
        with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as f:
            json.dump(config_data, f)
            temp_file = f.name

        try:
            # Call the Rust tool
            result = subprocess.run(
                [self.rust_tool_path, "build-tx", "--config", temp_file],
                capture_output=True,
                text=True,
                timeout=30,
            )

            if result.returncode != 0:
                raise RustBridgeBuilderError(
                    f"Rust bridge tool failed:\n"
                    f"stdout: {result.stdout}\n"
                    f"stderr: {result.stderr}"
                )

            # Parse the output to get the hex string
            # Expected format: "Transaction hex: <hex_string>"
            output = result.stdout.strip()
            if "Transaction hex:" in output:
                hex_str = output.split("Transaction hex:")[-1].strip()
                return hex_str
            else:
                # Try to parse as JSON
                try:
                    data = json.loads(output)
                    if "tx_hex" in data:
                        return data["tx_hex"]
                except json.JSONDecodeError:
                    pass

                # Just return the output as-is
                return output.strip()

        finally:
            # Clean up temp file
            try:
                os.unlink(temp_file)
            except OSError:
                pass

    def build_bridge_transaction_direct(
        self,
        bridge_address_hex: bytes,
        recipient_address_hex: bytes,
        burn_tx_hex: str,
        proof_hashes: list[str],
        oracle_index: int,
        value: int,
        validity_start_height: int,
        network_id: int = 5,
    ) -> str:
        """
        Build a bridge transaction with hex addresses.

        Args:
            bridge_address_hex: Bridge address as 20 bytes
            recipient_address_hex: Recipient address as 20 bytes
            burn_tx_hex: Burn transaction hex
            proof_hashes: List of proof hash hex strings
            oracle_index: Oracle state index
            value: Amount in Luna
            validity_start_height: Block height
            network_id: Network ID

        Returns:
            Hex string of the serialized transaction
        """
        return self.build_bridge_transaction(
            bridge_address=bridge_address_hex.hex(),
            recipient_address=recipient_address_hex.hex(),
            burn_tx_hex=burn_tx_hex,
            proof_hashes=proof_hashes,
            oracle_index=oracle_index,
            value=value,
            validity_start_height=validity_start_height,
            network_id=network_id,
        )
