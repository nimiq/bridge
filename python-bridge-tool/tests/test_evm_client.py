"""Unit tests for EvmClient.

Tests the initialization, connection, and basic functionality of the EvmClient.
"""

from unittest.mock import MagicMock, patch

import pytest
from web3 import Web3
from web3.providers.base import BaseProvider

from bridge_tool.config import BridgeConfig
from bridge_tool.evm_client import EvmClient, EvmClientError


@pytest.fixture
def mock_config():
    """Create a mock BridgeConfig for testing."""
    return BridgeConfig(
        nimiq_rpc_url="http://localhost:8648",
        evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
        bridge_monitor_url="http://localhost:3000",
        network_id="testnet",
        nimiq_private_key="0x" + "a" * 64,
        evm_private_key="0x" + "b" * 64,
    )


class TestEvmClientInitialization:
    """Test EvmClient initialization."""

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def test_initialization_success(self, mock_account, mock_web3_class, mock_config):
        """Test successful EvmClient initialization."""
        # Setup mocks
        mock_web3_instance = MagicMock()
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        mock_account_instance = MagicMock()
        mock_account_instance.address = "0x1234567890123456789012345678901234567890"
        mock_account.from_key.return_value = mock_account_instance

        # Create client
        client = EvmClient(mock_config)

        # Verify Web3 was initialized
        mock_web3_class.assert_called_once()

        # Verify account was loaded
        mock_account.from_key.assert_called_once()
        assert client.account == mock_account_instance
        assert client.address == "0x1234567890123456789012345678901234567890"

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def test_initialization_with_0x_prefix(self, mock_account, mock_web3_class, mock_config):
        """Test that private key with 0x prefix is handled correctly."""
        # Setup mocks
        mock_web3_instance = MagicMock()
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        mock_account_instance = MagicMock()
        mock_account_instance.address = "0x1234567890123456789012345678901234567890"
        mock_account.from_key.return_value = mock_account_instance

        # Create client
        EvmClient(mock_config)

        # Verify account.from_key was called with 0x prefix
        mock_account.from_key.assert_called_once()
        called_key = mock_account.from_key.call_args[0][0]
        assert called_key.startswith("0x")

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def test_initialization_web3_failure(self, mock_account, mock_web3_class, mock_config):
        """Test initialization failure when Web3 setup fails."""
        # Make Web3 initialization raise an exception
        mock_web3_class.side_effect = Exception("Connection failed")

        # Verify exception is raised
        with pytest.raises(EvmClientError) as exc_info:
            EvmClient(mock_config)

        assert "Failed to initialize Web3 connection" in str(exc_info.value)

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def test_initialization_account_failure(self, mock_account, mock_web3_class, mock_config):
        """Test initialization failure when account loading fails."""
        # Setup Web3 mock
        mock_web3_instance = MagicMock()
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        # Make Account.from_key raise an exception
        mock_account.from_key.side_effect = Exception("Invalid private key")

        # Verify exception is raised
        with pytest.raises(EvmClientError) as exc_info:
            EvmClient(mock_config)

        assert "Failed to load account from private key" in str(exc_info.value)


class TestEvmClientConnection:
    """Test EvmClient connection testing."""

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    @pytest.mark.asyncio
    async def test_connection_success(self, mock_account, mock_web3_class, mock_config):
        """Test successful connection test."""
        # Setup mocks
        mock_web3_instance = MagicMock()
        mock_web3_instance.is_connected.return_value = True
        mock_web3_instance.eth.block_number = 12345
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        mock_account_instance = MagicMock()
        mock_account_instance.address = "0x1234567890123456789012345678901234567890"
        mock_account.from_key.return_value = mock_account_instance

        # Create client and test connection
        client = EvmClient(mock_config)
        result = await client.test_connection()

        # Verify connection test succeeded
        assert result is True
        mock_web3_instance.is_connected.assert_called_once()

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    @pytest.mark.asyncio
    async def test_connection_not_connected(self, mock_account, mock_web3_class, mock_config):
        """Test connection test when not connected."""
        # Setup mocks
        mock_web3_instance = MagicMock()
        mock_web3_instance.is_connected.return_value = False
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        mock_account_instance = MagicMock()
        mock_account_instance.address = "0x1234567890123456789012345678901234567890"
        mock_account.from_key.return_value = mock_account_instance

        # Create client and test connection
        client = EvmClient(mock_config)
        result = await client.test_connection()

        # Verify connection test failed
        assert result is False

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    @pytest.mark.asyncio
    async def test_connection_exception(self, mock_account, mock_web3_class, mock_config):
        """Test connection test when an exception occurs."""
        # Setup mocks
        mock_web3_instance = MagicMock()
        mock_web3_instance.is_connected.side_effect = Exception("Network error")
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        mock_account_instance = MagicMock()
        mock_account_instance.address = "0x1234567890123456789012345678901234567890"
        mock_account.from_key.return_value = mock_account_instance

        # Create client and test connection
        client = EvmClient(mock_config)
        result = await client.test_connection()

        # Verify connection test failed
        assert result is False


class TestEvmClientBalance:
    """Test EvmClient balance queries."""

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def test_get_balance_success(self, mock_account, mock_web3_class, mock_config):
        """Test successful balance query."""
        # Setup mocks
        mock_web3_instance = MagicMock()
        mock_web3_instance.eth.get_balance.return_value = 1000000000000000000  # 1 MATIC
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        mock_account_instance = MagicMock()
        mock_account_instance.address = "0x1234567890123456789012345678901234567890"
        mock_account.from_key.return_value = mock_account_instance

        # Create client and get balance
        client = EvmClient(mock_config)
        balance = client.get_balance()

        # Verify balance was retrieved
        assert balance == 1000000000000000000
        mock_web3_instance.eth.get_balance.assert_called_once_with(
            "0x1234567890123456789012345678901234567890"
        )

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def test_get_balance_failure(self, mock_account, mock_web3_class, mock_config):
        """Test balance query failure."""
        # Setup mocks
        mock_web3_instance = MagicMock()
        mock_web3_instance.eth.get_balance.side_effect = Exception("RPC error")
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        mock_account_instance = MagicMock()
        mock_account_instance.address = "0x1234567890123456789012345678901234567890"
        mock_account.from_key.return_value = mock_account_instance

        # Create client and attempt to get balance
        client = EvmClient(mock_config)

        with pytest.raises(EvmClientError) as exc_info:
            client.get_balance()

        assert "Failed to get balance" in str(exc_info.value)


class TestEvmClientProperties:
    """Test EvmClient properties."""

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def test_address_property(self, mock_account, mock_web3_class, mock_config):
        """Test address property returns correct address."""
        # Setup mocks
        mock_web3_instance = MagicMock()
        mock_web3_class.return_value = mock_web3_instance
        mock_web3_class.HTTPProvider = MagicMock()

        mock_account_instance = MagicMock()
        mock_account_instance.address = "0x1234567890123456789012345678901234567890"
        mock_account.from_key.return_value = mock_account_instance

        # Create client and check address
        client = EvmClient(mock_config)
        assert client.address == "0x1234567890123456789012345678901234567890"


class _Node(BaseProvider):
    """A node answering every `eth_call` with one word, and recording each call's target and data."""

    def __init__(self, word: int):
        super().__init__()
        self.word = word
        self.calls = []

    def make_request(self, method, params):
        if method == "eth_call":
            self.calls.append((params[0]["to"].lower(), params[0]["data"]))
            result = "0x" + self.word.to_bytes(32, "big").hex()
        else:
            result = hex(80002)
        return {"jsonrpc": "2.0", "id": 1, "result": result}


class TestContractReads:
    """init's reads of the EVM contracts, encoded by web3 and answered by a fake node."""

    TOKEN = "0x" + "4f" * 20
    ORACLE = "0x" + "e0" * 20

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def _client(self, mock_account, mock_web3_class, config, node):
        mock_web3_class.HTTPProvider = MagicMock()
        client = EvmClient(config)
        client.web3 = Web3(node)
        return client

    def test_reads_the_tokens_decimals(self, mock_config):
        node = _Node(5)
        assert self._client(config=mock_config, node=node).get_token_decimals(self.TOKEN) == 5
        assert node.calls == [(self.TOKEN, "0x313ce567")]  # decimals()

    def test_reads_the_oracles_anchor_height(self, mock_config):
        node = _Node(3_075_210)
        client = self._client(config=mock_config, node=node)
        assert client.get_oracle_anchor_height(self.ORACLE) == 3_075_210
        assert node.calls == [(self.ORACLE, "0x71ea8fcd")]  # anchorHeight()

    def test_a_read_without_web3_raises(self, mock_config):
        client = self._client(config=mock_config, node=_Node(5))
        client.web3 = None
        with pytest.raises(EvmClientError, match="token's decimals"):
            client.get_token_decimals(self.TOKEN)


class TestFetchForwardedRecords:
    """The oracle's `DataForwarded` logs, scanned in pages, as `source ++ data` records."""

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def _client(self, mock_account, mock_web3_class, config, head):
        mock_web3_class.HTTPProvider = MagicMock()
        web3 = MagicMock()
        web3.eth.block_number = head
        mock_web3_class.return_value = web3
        client = EvmClient(config)
        client.web3 = web3
        return client, web3

    @staticmethod
    def _event(web3):
        return web3.eth.contract.return_value.events.DataForwarded.return_value

    @pytest.mark.asyncio
    async def test_scans_from_start_block_in_chunks(self, mock_config):
        mock_config.evm_bridge_start_block = 1000
        client, web3 = self._client(config=mock_config, head=3499)
        self._event(web3).get_logs.return_value = []

        assert await client.fetch_forwarded_records("0x" + "1" * 40) == []
        ranges = [
            (c.kwargs["from_block"], c.kwargs["to_block"])
            for c in self._event(web3).get_logs.call_args_list
        ]
        assert ranges == [(1000, 1999), (2000, 2999), (3000, 3499)]

    @pytest.mark.asyncio
    async def test_records_are_source_then_data(self, mock_config):
        client, web3 = self._client(config=mock_config, head=1)

        def log(block, source, data):
            entry = MagicMock()
            entry.args.source = source
            entry.args.data = data
            entry.transactionHash = bytes([block]) * 32
            entry.blockNumber = block
            entry.logIndex = 3
            return entry

        source = "0x" + "B2" * 20
        self._event(web3).get_logs.side_effect = [[log(0, source, b"\x01")], [log(1, source, b"")]]

        records = await client.fetch_forwarded_records("0x" + "1" * 40, chunk_size=1)

        assert [r.record for r in records] == [bytes([0xB2]) * 20 + b"\x01", bytes([0xB2]) * 20]
        assert [r.tx_hash for r in records] == ["00" * 32, "01" * 32]
        assert [(r.block_number, r.log_index) for r in records] == [(0, 3), (1, 3)]


class TestSendBurn:
    """A burn is signed for the configured chain and sent without waiting for its receipt."""

    @patch("bridge_tool.evm_client.Web3")
    @patch("bridge_tool.evm_client.Account")
    def _client(self, mock_account, mock_web3_class, config):
        mock_web3_class.HTTPProvider = MagicMock()
        web3 = MagicMock()
        mock_web3_class.return_value = web3
        client = EvmClient(config)
        client.web3 = web3
        client.account = MagicMock(address="0xAcc")
        client.account.sign_transaction.return_value = MagicMock(
            hash=bytes([0xAB]) * 32, raw_transaction=b"\x02signed"
        )
        contract = web3.eth.contract.return_value
        contract.functions.balanceOf.return_value.call.return_value = 100_000
        return client, web3, contract

    @pytest.mark.asyncio
    async def test_the_burn_is_signed_for_the_chain_and_sent(self, mock_config):
        client, web3, contract = self._client(config=mock_config)
        web3.eth.get_transaction_count.return_value = 7
        web3.eth.gas_price = 30
        burn = contract.functions.burn.return_value
        burn.build_transaction.return_value = {"tx": 1}

        tx_hash = await client.send_burn("0x" + "b2" * 20, [], bytes(20), 3, 1)

        contract.functions.burn.assert_called_once_with(bytes(20), 3, 1)
        options = burn.build_transaction.call_args.args[0]
        assert (options["nonce"], options["chainId"]) == (7, 80002)
        web3.eth.send_raw_transaction.assert_called_once_with(b"\x02signed")
        web3.eth.wait_for_transaction_receipt.assert_not_called()
        assert tx_hash == "0x" + "ab" * 32

    @pytest.mark.asyncio
    async def test_an_insufficient_balance_sends_nothing(self, mock_config):
        client, web3, _ = self._client(config=mock_config)
        with pytest.raises(EvmClientError, match="Insufficient wNIM"):
            await client.send_burn("0x" + "b2" * 20, [], bytes(20), 3, 200_000)
        web3.eth.send_raw_transaction.assert_not_called()

    @pytest.mark.asyncio
    async def test_send_errors_raise(self, mock_config):
        client, web3, _ = self._client(config=mock_config)
        web3.eth.send_raw_transaction.side_effect = ValueError("insufficient funds")
        with pytest.raises(EvmClientError, match="insufficient funds"):
            await client.send_burn("0x" + "b2" * 20, [], bytes(20), 3, 1)
