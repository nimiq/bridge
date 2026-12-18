"""EVM chain client for the Bridge Tool.

This module provides the EvmClient class for interacting with the EVM
chain and smart contracts.
"""

import logging
from typing import Any

from eth_account import Account
from eth_account.signers.local import LocalAccount
from web3 import Web3

try:
    # Try newer web3.py import (v6+)
    from web3.middleware import ExtraDataToPOAMiddleware

    geth_poa_middleware = ExtraDataToPOAMiddleware
except ImportError:
    # Fall back to older import
    from web3.middleware import geth_poa_middleware

from .address import bytes_to_nimiq_address
from .config import BridgeConfig
from .errors import BridgeOrchestratorError, EvmClientError
from .evm_burn import EvmBurnMixin
from .evm_mint import EvmMintMixin
from .network import get_evm_chain_id, get_network_config

logger = logging.getLogger(__name__)

# EvmOracle.anchorHeight(), alone so that init does not depend on the oracle ABI file's version.
_ANCHOR_HEIGHT_ABI = [
    {
        "type": "function",
        "name": "anchorHeight",
        "stateMutability": "view",
        "inputs": [],
        "outputs": [{"name": "", "type": "uint32"}],
    }
]

# ERC20.decimals(), alone so that init can read it from any EvmBridge, whatever its version.
_DECIMALS_ABI = [
    {
        "type": "function",
        "name": "decimals",
        "stateMutability": "view",
        "inputs": [],
        "outputs": [{"name": "", "type": "uint8"}],
    }
]


def require_rpc_chain(client: "EvmClient", config: BridgeConfig) -> None:
    """Refuse an EVM RPC that serves another chain than the configured one: a lock names the
    configured chain, and `init` and `deploy` create contracts for it, so on another chain a lock
    could never mint and a Nimiq bridge never release."""
    if client.web3 is None:
        raise BridgeOrchestratorError("The EVM RPC client is not connected")
    served = int(client.web3.eth.chain_id)
    if served != client.chain_id:
        raise BridgeOrchestratorError(
            f"The EVM RPC serves chain {served}, but "
            f"{config.evm_chain or 'network ' + repr(config.network_id)} is chain {client.chain_id}"
        )


async def require_bridge_wiring(
    client: "EvmClient", config: BridgeConfig, evm_bridge: str, nimiq_bridge: bytes, network_id: int
) -> str:
    """Refuse an EVM RPC of another chain, and an EVM bridge wired to another Nimiq bridge than
    `nimiq_bridge`, or to one on another Nimiq network than `network_id`: its locks mint, and its
    burns release, only through the one it names. Returns the oracle the EVM bridge is wired to."""
    require_rpc_chain(client, config)
    bound, network, oracle = await client.get_bridge_binding(evm_bridge)
    if bound != nimiq_bridge:
        raise BridgeOrchestratorError(
            f"The EVM bridge is wired to the Nimiq bridge {bytes_to_nimiq_address(bound)}, not to "
            f"the configured nimiq_bridge_address {config.nimiq_bridge_address}"
        )
    if network != network_id:
        raise BridgeOrchestratorError(
            f"The EVM bridge is wired to Nimiq network {network}, but network "
            f"'{config.network_id}' is {network_id}"
        )
    return oracle


class EvmClient(EvmBurnMixin, EvmMintMixin):
    """Client for interacting with the EVM chain.

    This client handles web3 connection initialization, account management,
    and provides methods for interacting with EVM smart contracts.

    Attributes:
        config: Bridge configuration containing RPC URL and private key
        web3: Web3 instance for blockchain interaction
        account: LocalAccount instance for signing transactions
    """

    def __init__(self, config: BridgeConfig):
        """Initialize the EVM client.

        Args:
            config: BridgeConfig instance with EVM RPC URL and private key

        Raises:
            EvmClientError: If initialization fails
        """
        self.config = config
        self.web3: Web3 | None = None
        self.account: LocalAccount | None = None

        # Get network configuration
        self.network_config = get_network_config(config.network_id)
        self.chain_id = get_evm_chain_id(config.network_id, config.evm_chain)

        # Initialize connection and account
        self._initialize_web3()
        if config.evm_private_key:
            self._load_account()

        logger.debug(
            f"EvmClient initialized for account {self.account.address if self.account else 'none'} "
            f"on {self.network_config.network_id} (chain_id: {self.chain_id})"
        )

    def _initialize_web3(self) -> None:
        """Initialize Web3 connection to EVM RPC endpoint.

        Sets up the Web3 instance with the configured RPC URL and adds
        the Geth PoA middleware for Polygon compatibility.

        Raises:
            EvmClientError: If Web3 initialization fails
        """
        try:
            # Create Web3 instance with HTTP provider
            self.web3 = Web3(Web3.HTTPProvider(self.config.evm_rpc_url))

            # Add Geth PoA middleware for Polygon compatibility
            # Polygon uses Proof of Authority consensus which requires this middleware
            self.web3.middleware_onion.inject(geth_poa_middleware, layer=0)

            logger.debug(f"Web3 connection initialized to {self.config.evm_rpc_url}")

        except Exception as e:
            raise EvmClientError(f"Failed to initialize Web3 connection: {str(e)}") from e

    def _load_account(self) -> None:
        """Load account from private key.

        Creates a LocalAccount instance from the configured private key
        for signing transactions.

        Raises:
            EvmClientError: If account loading fails
        """
        try:
            # Remove 0x prefix if present for consistency
            private_key = self.config.evm_private_key
            if private_key.startswith("0x"):
                private_key = private_key[2:]

            # Add 0x prefix for eth_account
            private_key = "0x" + private_key

            # Create LocalAccount from private key
            self.account = Account.from_key(private_key)

            logger.debug(f"Account loaded: {self.account.address}")

        except Exception as e:
            raise EvmClientError(f"Failed to load account from private key: {str(e)}") from e

    async def test_connection(self) -> bool:
        """Test the connection to the EVM RPC endpoint.

        Attempts to retrieve the latest block number to verify connectivity.

        Returns:
            True if connection is successful, False otherwise
        """
        try:
            if self.web3 is None:
                logger.error("Web3 instance is not initialized")
                return False

            # Check if connected
            if not self.web3.is_connected():
                logger.error("Web3 is not connected to EVM RPC")
                return False

            # Try to get the latest block number as a connectivity test
            block_number = self.web3.eth.block_number
            logger.info(f"Connection test successful. Latest block: {block_number}")
            return True

        except Exception as e:
            logger.error(f"Connection test failed: {str(e)}")
            return False

    @property
    def address(self) -> str:
        """Get the address of the loaded account.

        Returns:
            Ethereum address as a checksummed string

        Raises:
            EvmClientError: If account is not loaded
        """
        if self.account is None:
            raise EvmClientError("Account is not loaded")
        return self.account.address

    def get_balance(self) -> int:
        """Get the native token balance (MATIC) for the loaded account.

        Returns:
            Balance in wei

        Raises:
            EvmClientError: If balance query fails
        """
        try:
            if self.web3 is None:
                raise EvmClientError("Web3 instance is not initialized")
            if self.account is None:
                raise EvmClientError("Account is not loaded")

            balance = self.web3.eth.get_balance(self.account.address)
            logger.debug(f"Account balance: {balance} wei")
            return balance

        except Exception as e:
            raise EvmClientError(f"Failed to get balance: {str(e)}") from e

    def get_oracle_anchor_height(self, oracle_address: str) -> int:
        """The EVM oracle's anchor election block: the Nimiq height it starts from.

        Raises:
            EvmClientError: If the query fails
        """
        try:
            return int(self._call(oracle_address, _ANCHOR_HEIGHT_ABI, "anchorHeight"))
        except Exception as e:
            raise EvmClientError(f"Failed to read the oracle's anchor height: {e}") from e

    def get_token_decimals(self, token_address: str) -> int:
        """The ERC-20 token's decimals.

        Raises:
            EvmClientError: If the query fails
        """
        try:
            return int(self._call(token_address, _DECIMALS_ABI, "decimals"))
        except Exception as e:
            raise EvmClientError(f"Failed to read the token's decimals: {e}") from e

    def _call(self, address: str, abi: list, function: str) -> Any:
        """Call a contract's argumentless view function."""
        if self.web3 is None:
            raise EvmClientError("Web3 instance is not initialized")
        contract = self.web3.eth.contract(address=self.web3.to_checksum_address(address), abi=abi)
        return contract.functions[function]().call()

    async def deploy_bridge_contract(self, contract_abi: list, contract_bytecode: str) -> str:
        """Deploy the Bridge contract to the EVM chain.

        Args:
            contract_abi: Contract ABI as a list
            contract_bytecode: Contract bytecode as hex string

        Returns:
            Deployed contract address

        Raises:
            EvmClientError: If deployment fails
        """
        try:
            if self.web3 is None:
                raise EvmClientError("Web3 instance is not initialized")
            if self.account is None:
                raise EvmClientError("Account is not loaded")

            logger.info("Deploying Bridge contract to the EVM chain...")

            # Create contract instance
            contract = self.web3.eth.contract(abi=contract_abi, bytecode=contract_bytecode)

            # Build deployment transaction
            constructor_txn = contract.constructor().build_transaction(
                {
                    "from": self.account.address,
                    "nonce": self.web3.eth.get_transaction_count(self.account.address),
                    "gas": 5000000,  # Estimate with buffer
                    "gasPrice": self.web3.eth.gas_price,
                }
            )

            # Sign transaction
            signed_txn = self.account.sign_transaction(constructor_txn)

            # Send transaction
            tx_hash = self.web3.eth.send_raw_transaction(signed_txn.raw_transaction)
            logger.info(f"Deployment transaction sent: {tx_hash.hex()}")

            # Wait for transaction receipt
            tx_receipt = self.web3.eth.wait_for_transaction_receipt(tx_hash)

            if tx_receipt.status != 1:
                raise EvmClientError("Contract deployment transaction failed")

            contract_address = tx_receipt.contractAddress
            logger.info(f"Bridge contract deployed at: {contract_address}")

            return contract_address

        except Exception as e:
            raise EvmClientError(f"Failed to deploy Bridge contract: {str(e)}") from e
