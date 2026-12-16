"""Unit tests for configuration management.

Tests the BridgeConfig dataclass and validation methods.
"""

import os

import pytest

from bridge_tool.config import BridgeConfig, ConfigurationError
from bridge_tool.network import get_evm_chain_id, get_nimiq_network_id


class TestBridgeConfigValidation:
    """Test configuration validation methods."""

    def test_valid_configuration(self):
        """Test that a valid configuration passes validation."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
        )
        # Should not raise any exception
        config.validate()

    def test_missing_required_field(self):
        """Test that missing required fields are detected."""
        # Missing nimiq_rpc_url
        config = BridgeConfig(
            nimiq_rpc_url="",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "nimiq_rpc_url" in str(exc_info.value)
        assert "missing or empty" in str(exc_info.value).lower()

    def test_invalid_url_scheme(self):
        """Test that invalid URL schemes are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="ftp://localhost:8648",  # Invalid scheme
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "nimiq_rpc_url" in str(exc_info.value)
        assert "http or https" in str(exc_info.value).lower()

    def test_invalid_url_missing_host(self):
        """Test that URLs without host are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://",  # Missing host
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "nimiq_rpc_url" in str(exc_info.value)
        assert "host" in str(exc_info.value).lower()

    def test_invalid_private_key_length(self):
        """Test that private keys with wrong length are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 32,  # Too short
            evm_private_key="0x" + "b" * 64,
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "nimiq_private_key" in str(exc_info.value)
        assert "64 hex characters" in str(exc_info.value)

    def test_invalid_private_key_characters(self):
        """Test that private keys with non-hex characters are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "g" * 64,  # Invalid hex character
            evm_private_key="0x" + "b" * 64,
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "nimiq_private_key" in str(exc_info.value)
        assert "hexadecimal" in str(exc_info.value).lower()

    def test_private_key_without_prefix(self):
        """Test that private keys without 0x prefix are accepted."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="a" * 64,  # No 0x prefix
            evm_private_key="b" * 64,
        )
        # Should not raise any exception
        config.validate()

    def test_invalid_network_id(self):
        """Test that invalid network IDs are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="invalid",  # Invalid network ID
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "network_id" in str(exc_info.value)
        assert "testnet" in str(exc_info.value) or "mainnet" in str(exc_info.value)

    def test_valid_nimiq_address(self):
        """Test that valid Nimiq addresses are accepted."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
            nimiq_oracle_address="NQ07" + "0" * 32,  # 36 characters total (NQ + 2 check + 32 data)
        )
        # Should not raise any exception
        config.validate()

    def test_invalid_nimiq_address_prefix(self):
        """Test that Nimiq addresses without NQ prefix are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
            nimiq_oracle_address="XX07 0000 0000 0000 0000 0000 0000 0000 0000",
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "nimiq_oracle_address" in str(exc_info.value)
        assert "NQ" in str(exc_info.value)

    def test_invalid_nimiq_address_length(self):
        """Test that Nimiq addresses with wrong length are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
            nimiq_oracle_address="NQ07 0000",  # Too short
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "nimiq_oracle_address" in str(exc_info.value)
        assert "36 characters" in str(exc_info.value)

    def test_invalid_retry_config_max_retries(self):
        """Test that invalid max_retries is rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
            max_retries=0,  # Invalid
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "max_retries" in str(exc_info.value)

    def test_invalid_retry_config_delays(self):
        """Test that invalid retry delays are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
            initial_retry_delay=10.0,
            max_retry_delay=5.0,  # Less than initial
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "retry" in str(exc_info.value).lower()
        assert "max_retry_delay" in str(exc_info.value)

    def test_invalid_log_level(self):
        """Test that invalid log levels are rejected."""
        config = BridgeConfig(
            nimiq_rpc_url="http://localhost:8648",
            evm_rpc_url="https://polygon-mumbai.g.alchemy.com/v2/test",
            bridge_monitor_url="http://localhost:3000",
            network_id="testnet",
            nimiq_private_key="0x" + "a" * 64,
            evm_private_key="0x" + "b" * 64,
            log_level="INVALID",
        )
        with pytest.raises(ConfigurationError) as exc_info:
            config.validate()
        assert "log_level" in str(exc_info.value)

    def test_from_env_valid_configuration(self, monkeypatch):
        """Test loading valid configuration from environment variables."""
        # Set up environment variables
        monkeypatch.setenv("BRIDGE_NIMIQ_RPC_URL", "http://localhost:8648")
        monkeypatch.setenv("BRIDGE_EVM_RPC_URL", "https://polygon-mumbai.g.alchemy.com/v2/test")
        monkeypatch.setenv("BRIDGE_BRIDGE_MONITOR_URL", "http://localhost:3000")
        monkeypatch.setenv("BRIDGE_NETWORK_ID", "testnet")
        monkeypatch.setenv("BRIDGE_NIMIQ_PRIVATE_KEY", "0x" + "a" * 64)
        monkeypatch.setenv("BRIDGE_EVM_PRIVATE_KEY", "0x" + "b" * 64)

        config = BridgeConfig.from_env()

        assert config.nimiq_rpc_url == "http://localhost:8648"
        assert config.evm_rpc_url == "https://polygon-mumbai.g.alchemy.com/v2/test"
        assert config.bridge_monitor_url == "http://localhost:3000"
        assert config.network_id == "testnet"
        assert config.nimiq_private_key == "0x" + "a" * 64
        assert config.evm_private_key == "0x" + "b" * 64
        # Check defaults
        assert config.max_retries == 5
        assert config.initial_retry_delay == 1.0
        assert config.max_retry_delay == 60.0
        assert config.log_level == "INFO"

    def test_from_env_with_optional_fields(self, monkeypatch):
        """Test loading configuration with optional fields from environment variables."""
        # Set up environment variables
        monkeypatch.setenv("BRIDGE_NIMIQ_RPC_URL", "http://localhost:8648")
        monkeypatch.setenv("BRIDGE_EVM_RPC_URL", "https://polygon-mumbai.g.alchemy.com/v2/test")
        monkeypatch.setenv("BRIDGE_BRIDGE_MONITOR_URL", "http://localhost:3000")
        monkeypatch.setenv("BRIDGE_NETWORK_ID", "testnet")
        monkeypatch.setenv("BRIDGE_NIMIQ_PRIVATE_KEY", "0x" + "a" * 64)
        monkeypatch.setenv("BRIDGE_EVM_PRIVATE_KEY", "0x" + "b" * 64)
        monkeypatch.setenv("BRIDGE_NIMIQ_ORACLE_ADDRESS", "NQ07" + "0" * 32)
        monkeypatch.setenv("BRIDGE_NIMIQ_BRIDGE_ADDRESS", "NQ08" + "0" * 32)
        monkeypatch.setenv("BRIDGE_MAX_RETRIES", "10")
        monkeypatch.setenv("BRIDGE_INITIAL_RETRY_DELAY", "2.0")
        monkeypatch.setenv("BRIDGE_MAX_RETRY_DELAY", "120.0")
        monkeypatch.setenv("BRIDGE_LOG_LEVEL", "DEBUG")

        config = BridgeConfig.from_env()

        assert config.nimiq_oracle_address == "NQ07" + "0" * 32
        assert config.nimiq_bridge_address == "NQ08" + "0" * 32
        assert config.max_retries == 10
        assert config.initial_retry_delay == 2.0
        assert config.max_retry_delay == 120.0
        assert config.log_level == "DEBUG"

    def test_from_env_missing_required_field(self, monkeypatch):
        """Test that missing required environment variables raise ConfigurationError."""
        # Set up incomplete environment variables (missing evm_rpc_url)
        monkeypatch.setenv("BRIDGE_NIMIQ_RPC_URL", "http://localhost:8648")
        monkeypatch.setenv("BRIDGE_BRIDGE_MONITOR_URL", "http://localhost:3000")
        monkeypatch.setenv("BRIDGE_NETWORK_ID", "testnet")
        monkeypatch.setenv("BRIDGE_NIMIQ_PRIVATE_KEY", "0x" + "a" * 64)
        monkeypatch.setenv("BRIDGE_EVM_PRIVATE_KEY", "0x" + "b" * 64)

        with pytest.raises(ConfigurationError) as exc_info:
            BridgeConfig.from_env()
        assert "evm_rpc_url" in str(exc_info.value)
        assert "missing or empty" in str(exc_info.value).lower()

    def test_from_env_invalid_numeric_value(self, monkeypatch):
        """Test that invalid numeric values in environment variables raise ConfigurationError."""
        # Set up environment variables with invalid max_retries
        monkeypatch.setenv("BRIDGE_NIMIQ_RPC_URL", "http://localhost:8648")
        monkeypatch.setenv("BRIDGE_EVM_RPC_URL", "https://polygon-mumbai.g.alchemy.com/v2/test")
        monkeypatch.setenv("BRIDGE_BRIDGE_MONITOR_URL", "http://localhost:3000")
        monkeypatch.setenv("BRIDGE_NETWORK_ID", "testnet")
        monkeypatch.setenv("BRIDGE_NIMIQ_PRIVATE_KEY", "0x" + "a" * 64)
        monkeypatch.setenv("BRIDGE_EVM_PRIVATE_KEY", "0x" + "b" * 64)
        monkeypatch.setenv("BRIDGE_MAX_RETRIES", "not_a_number")

        with pytest.raises(ConfigurationError) as exc_info:
            BridgeConfig.from_env()
        assert "BRIDGE_MAX_RETRIES" in str(exc_info.value)
        assert "integer" in str(exc_info.value).lower()

    def test_from_env_invalid_float_value(self, monkeypatch):
        """Test that invalid float values in environment variables raise ConfigurationError."""
        # Set up environment variables with invalid initial_retry_delay
        monkeypatch.setenv("BRIDGE_NIMIQ_RPC_URL", "http://localhost:8648")
        monkeypatch.setenv("BRIDGE_EVM_RPC_URL", "https://polygon-mumbai.g.alchemy.com/v2/test")
        monkeypatch.setenv("BRIDGE_BRIDGE_MONITOR_URL", "http://localhost:3000")
        monkeypatch.setenv("BRIDGE_NETWORK_ID", "testnet")
        monkeypatch.setenv("BRIDGE_NIMIQ_PRIVATE_KEY", "0x" + "a" * 64)
        monkeypatch.setenv("BRIDGE_EVM_PRIVATE_KEY", "0x" + "b" * 64)
        monkeypatch.setenv("BRIDGE_INITIAL_RETRY_DELAY", "not_a_float")

        with pytest.raises(ConfigurationError) as exc_info:
            BridgeConfig.from_env()
        assert "BRIDGE_INITIAL_RETRY_DELAY" in str(exc_info.value)
        assert "number" in str(exc_info.value).lower()

    def test_from_env_invalid_validation(self, monkeypatch):
        """Test that environment variables that fail validation raise ConfigurationError."""
        # Set up environment variables with invalid network_id
        monkeypatch.setenv("BRIDGE_NIMIQ_RPC_URL", "http://localhost:8648")
        monkeypatch.setenv("BRIDGE_EVM_RPC_URL", "https://polygon-mumbai.g.alchemy.com/v2/test")
        monkeypatch.setenv("BRIDGE_BRIDGE_MONITOR_URL", "http://localhost:3000")
        monkeypatch.setenv("BRIDGE_NETWORK_ID", "invalid_network")
        monkeypatch.setenv("BRIDGE_NIMIQ_PRIVATE_KEY", "0x" + "a" * 64)
        monkeypatch.setenv("BRIDGE_EVM_PRIVATE_KEY", "0x" + "b" * 64)

        with pytest.raises(ConfigurationError) as exc_info:
            BridgeConfig.from_env()
        assert "network_id" in str(exc_info.value)

    @pytest.mark.parametrize("network_id", ["testnet", "invalid_network"])
    def test_from_env_clears_the_private_keys_whether_or_not_it_loads(
        self, monkeypatch, network_id
    ):
        monkeypatch.setenv("BRIDGE_NIMIQ_RPC_URL", "http://localhost:8648")
        monkeypatch.setenv("BRIDGE_EVM_RPC_URL", "http://localhost:8545")
        monkeypatch.setenv("BRIDGE_BRIDGE_MONITOR_URL", "http://localhost:3000")
        monkeypatch.setenv("BRIDGE_NETWORK_ID", network_id)
        monkeypatch.setenv("BRIDGE_NIMIQ_PRIVATE_KEY", "0x" + "a" * 64)
        monkeypatch.setenv("BRIDGE_EVM_PRIVATE_KEY", "0x" + "b" * 64)

        if network_id == "testnet":
            config = BridgeConfig.from_env()
            assert config.nimiq_private_key == "0x" + "a" * 64
            assert config.evm_private_key == "0x" + "b" * 64
        else:
            with pytest.raises(ConfigurationError, match="network_id"):
                BridgeConfig.from_env()
        assert "BRIDGE_NIMIQ_PRIVATE_KEY" not in os.environ
        assert "BRIDGE_EVM_PRIVATE_KEY" not in os.environ
        assert os.environ["BRIDGE_NIMIQ_RPC_URL"] == "http://localhost:8648"


class TestBridgeConfigFromFile:
    """Test configuration loading from TOML file."""

    def test_load_valid_config_file(self):
        """Test loading a valid TOML configuration file."""
        config = BridgeConfig.from_file("tests/test_config.toml")

        assert config.nimiq_rpc_url == "http://localhost:8648"
        assert config.evm_rpc_url == "https://polygon-mumbai.g.alchemy.com/v2/test"
        assert config.bridge_monitor_url == "http://localhost:3000"
        assert config.network_id == "testnet"
        assert (
            config.nimiq_private_key
            == "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        )
        assert (
            config.evm_private_key
            == "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        )
        assert config.nimiq_oracle_address == "NQ0700000000000000000000000000000000"
        assert config.nimiq_bridge_address == "NQ0800000000000000000000000000000000"
        assert config.max_retries == 5
        assert config.initial_retry_delay == 1.0
        assert config.max_retry_delay == 60.0
        assert config.log_level == "INFO"

    def test_load_config_file_not_found(self):
        """Test that loading a non-existent file raises ConfigurationError."""
        with pytest.raises(ConfigurationError) as exc_info:
            BridgeConfig.from_file("nonexistent.toml")
        assert "not found" in str(exc_info.value).lower()

    def test_load_config_file_invalid_toml(self, tmp_path):
        """Test that loading an invalid TOML file raises ConfigurationError."""
        invalid_toml = tmp_path / "invalid.toml"
        invalid_toml.write_text("this is not valid TOML [[[")

        with pytest.raises(ConfigurationError) as exc_info:
            BridgeConfig.from_file(str(invalid_toml))
        assert "parse" in str(exc_info.value).lower()

    def test_load_config_file_missing_required_fields(self, tmp_path):
        """Test that loading a TOML file with missing required fields raises ConfigurationError."""
        incomplete_toml = tmp_path / "incomplete.toml"
        incomplete_toml.write_text("""
[network]
nimiq_rpc_url = "http://localhost:8648"
# Missing other required fields
""")

        with pytest.raises(ConfigurationError) as exc_info:
            BridgeConfig.from_file(str(incomplete_toml))
        assert "missing or empty" in str(exc_info.value).lower()

    def test_load_config_file_with_defaults(self, tmp_path):
        """Test that loading a TOML file with only required fields uses defaults."""
        minimal_toml = tmp_path / "minimal.toml"
        minimal_toml.write_text("""
[network]
nimiq_rpc_url = "http://localhost:8648"
evm_rpc_url = "https://polygon-mumbai.g.alchemy.com/v2/test"
bridge_monitor_url = "http://localhost:3000"
network_id = "testnet"

[keys]
nimiq_private_key = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
evm_private_key = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
""")

        config = BridgeConfig.from_file(str(minimal_toml))

        # Check defaults are applied
        assert config.max_retries == 5
        assert config.initial_retry_delay == 1.0
        assert config.max_retry_delay == 60.0
        assert config.log_level == "INFO"
        assert config.nimiq_oracle_address is None
        assert config.nimiq_bridge_address is None
        assert config.evm_bridge_start_block == 0

    def test_load_config_file_invalid_values(self, tmp_path):
        """Test that loading a TOML file with invalid values raises ConfigurationError."""
        invalid_values_toml = tmp_path / "invalid_values.toml"
        invalid_values_toml.write_text("""
[network]
nimiq_rpc_url = "http://localhost:8648"
evm_rpc_url = "https://polygon-mumbai.g.alchemy.com/v2/test"
bridge_monitor_url = "http://localhost:3000"
network_id = "invalid_network"

[keys]
nimiq_private_key = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
evm_private_key = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
""")

        with pytest.raises(ConfigurationError) as exc_info:
            BridgeConfig.from_file(str(invalid_values_toml))
        assert "network_id" in str(exc_info.value)

    def test_load_config_file_bridge_start_block(self, tmp_path):
        toml = tmp_path / "start.toml"
        toml.write_text("""
[network]
nimiq_rpc_url = "http://localhost:8648"
evm_rpc_url = "https://polygon-mumbai.g.alchemy.com/v2/test"
bridge_monitor_url = "http://localhost:3000"
network_id = "testnet"

[keys]
nimiq_private_key = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
evm_private_key = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

[contracts]
evm_bridge_start_block = 46745250
""")

        config = BridgeConfig.from_file(str(toml))

        assert config.evm_bridge_start_block == 46745250

    @pytest.mark.parametrize(
        "evm_chain, network_id, chain_id",
        [
            (None, "testnet", 80002),
            (None, "devnet", 80002),
            (None, "bridge-devnet", 80002),
            (None, "mainnet", 137),
            ("ethereum-sepolia", "testnet", 11_155_111),
            ("ethereum-sepolia", "devnet", 11_155_111),
            ("ethereum-sepolia", "bridge-devnet", 11_155_111),
            ("polygon-amoy", "testnet", 80002),
            ("polygon", "mainnet", 137),
            ("ethereum", "mainnet", 1),
        ],
    )
    def test_the_evm_chain_defaults_to_the_networks_polygon_chain(
        self, tmp_path, evm_chain, network_id, chain_id
    ):
        toml = tmp_path / "chain.toml"
        chain = f'evm_chain = "{evm_chain}"' if evm_chain else ""
        toml.write_text(f"""
[network]
nimiq_rpc_url = "http://localhost:8648"
evm_rpc_url = "http://localhost:8545"
bridge_monitor_url = "http://localhost:3000"
network_id = "{network_id}"
{chain}

[keys]
nimiq_private_key = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
evm_private_key = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
""")

        config = BridgeConfig.from_file(str(toml))

        assert config.evm_chain == evm_chain
        assert get_evm_chain_id(config.network_id, config.evm_chain) == chain_id

    @pytest.mark.parametrize(
        "evm_chain, network_id, refusal",
        [
            ("ethereum-holesky", "testnet", "Invalid evm_chain"),
            # A testnet's wNIM backed by mainnet NIM, and the reverse.
            ("ethereum-sepolia", "mainnet", "not 'mainnet'"),
            ("polygon-amoy", "mainnet", "not 'mainnet'"),
            ("polygon", "testnet", "not 'testnet'"),
            ("polygon", "devnet", "not 'devnet'"),
            ("polygon", "bridge-devnet", "not 'bridge-devnet'"),
            ("polygon-amoy", "bridgenet", "Invalid network_id"),
            ("ethereum", "testnet", "not 'testnet'"),
        ],
    )
    def test_an_evm_chain_runs_only_with_its_nimiq_networks(
        self, tmp_path, evm_chain, network_id, refusal
    ):
        toml = tmp_path / "chain.toml"
        toml.write_text(f"""
[network]
nimiq_rpc_url = "http://localhost:8648"
evm_rpc_url = "http://localhost:8545"
bridge_monitor_url = "http://localhost:3000"
network_id = "{network_id}"
evm_chain = "{evm_chain}"

[keys]
nimiq_private_key = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
evm_private_key = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
""")

        with pytest.raises(ConfigurationError, match=refusal):
            BridgeConfig.from_file(str(toml))

    @pytest.mark.parametrize(
        "network_id, number",
        [("testnet", 5), ("bridge-devnet", 6), ("devnet", 7), ("mainnet", 24)],
    )
    def test_each_network_has_its_nimiq_network_id(self, network_id, number):
        assert get_nimiq_network_id(network_id) == number

    def test_from_env_reads_the_evm_chain(self, monkeypatch):
        for key, value in {
            "NIMIQ_RPC_URL": "http://localhost:8648",
            "EVM_RPC_URL": "http://localhost:8545",
            "BRIDGE_MONITOR_URL": "http://localhost:3000",
            "NETWORK_ID": "testnet",
            "EVM_CHAIN": "ethereum-sepolia",
            "NIMIQ_PRIVATE_KEY": "a" * 64,
            "EVM_PRIVATE_KEY": "b" * 64,
        }.items():
            monkeypatch.setenv(f"BRIDGE_{key}", value)

        assert BridgeConfig.from_env().evm_chain == "ethereum-sepolia"
