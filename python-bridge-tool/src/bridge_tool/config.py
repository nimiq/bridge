"""Configuration management for the EVM-Nimiq Bridge Tool.

This module provides the BridgeConfig dataclass and validation methods
for loading and validating configuration from TOML files or environment variables.
"""

from dataclasses import dataclass
from urllib.parse import urlparse

from .chain_config import (  # noqa: F401
    POLYGON_AMOY_CHAIN_CONFIG,
    POLYGON_AMOY_CHAIN_ID,
    POLYGON_MAINNET_CHAIN_ID,
)
from .network import EVM_CHAIN_NETWORKS, EVM_CHAINS


class ConfigurationError(Exception):
    """Raised when configuration validation fails.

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


@dataclass
class BridgeConfig:
    """Configuration for the EVM-Nimiq Bridge Tool.

    This dataclass holds all configuration parameters required for bridge operations,
    including network endpoints, private keys, contract addresses, and retry settings.

    Attributes:
        nimiq_rpc_url: URL of the Nimiq RPC endpoint
        evm_rpc_url: URL of the EVM RPC endpoint
        bridge_monitor_url: URL of the evm-relayer API
        network_id: Network identifier ("devnet", "testnet" or "mainnet")
        evm_chain: The EVM chain the bridge is on, one of `network.EVM_CHAINS`; by default the
            network's Polygon chain
        nimiq_private_key: Private key for Nimiq transactions (hex string)
        evm_private_key: Private key for EVM transactions (hex string)
        nimiq_oracle_address: Optional address of deployed Oracle contract
        nimiq_bridge_address: Optional address of deployed Bridge contract
        max_retries: Maximum number of retry attempts for network operations
        initial_retry_delay: Initial delay between retries in seconds
        max_retry_delay: Maximum delay between retries in seconds
        log_level: Logging level (DEBUG, INFO, WARNING, ERROR)
    """

    # Network configuration
    nimiq_rpc_url: str
    evm_rpc_url: str
    bridge_monitor_url: str
    network_id: str

    # Private keys
    nimiq_private_key: str
    evm_private_key: str

    # Wallet RPC configuration (optional - for using node wallet)
    use_wallet_rpc: bool = False
    wallet_rpc_username: str | None = None
    wallet_rpc_password: str | None = None
    wallet_passphrase: str | None = None  # For unlocking imported keys

    # Contract addresses (optional)
    nimiq_oracle_address: str | None = None
    nimiq_bridge_address: str | None = None
    evm_oracle_address: str | None = None
    evm_bridge_address: str | None = None
    # First EVM block the burn scan reads; the bridge's deployment block.
    evm_bridge_start_block: int = 0
    # First EVM block the oracle's events can be in; the oracle's deployment block. `mint`
    # refuses to scan while it is unset.
    evm_oracle_start_block: int | None = None

    # Retry configuration
    max_retries: int = 5
    initial_retry_delay: float = 1.0
    max_retry_delay: float = 60.0

    # Logging
    log_level: str = "INFO"

    # The EVM chain the bridge is on; by default the network's Polygon chain.
    evm_chain: str | None = None

    def validate(self, require_keys: bool = True) -> None:
        """Validate all configuration fields.

        Validates that all required fields are present and have valid values.
        Checks URL formats, private key formats, network IDs, and contract addresses.

        Args:
            require_keys: Whether the private keys are needed. Without them the clients only
                read the chains, and somebody else signs (`wallet_flow`).

        Raises:
            ConfigurationError: If any validation check fails, with a message
                indicating which field is invalid and why.
        """
        # Validate required fields are present
        self._validate_required_fields(require_keys)

        # Validate URLs
        self._validate_url(self.nimiq_rpc_url, "nimiq_rpc_url")
        self._validate_url(self.evm_rpc_url, "evm_rpc_url")
        self._validate_url(self.bridge_monitor_url, "bridge_monitor_url")

        # Validate private keys
        if require_keys:
            self._validate_private_key(self.nimiq_private_key, "nimiq_private_key")
            self._validate_private_key(self.evm_private_key, "evm_private_key")

        # Validate network ID
        self._validate_network_id()
        if self.evm_chain is not None:
            if self.evm_chain not in EVM_CHAINS:
                raise ConfigurationError(
                    f"Invalid evm_chain: must be one of {list(EVM_CHAINS)}, got '{self.evm_chain}'"
                )
            networks = EVM_CHAIN_NETWORKS[self.evm_chain]
            if self.network_id not in networks:
                raise ConfigurationError(
                    f"evm_chain '{self.evm_chain}' runs with the Nimiq networks "
                    f"{sorted(networks)}, not '{self.network_id}'"
                )

        # Validate contract addresses if provided. Accept human-friendly Nimiq
        # addresses with or without the conventional 4-char-group spacing
        # ("NQ12 ABCD ..." or "NQ12ABCD..."), and store them in compact form so
        # downstream code that does string-equality on the address sees a
        # canonical value regardless of how the user typed it in config.toml.
        if self.nimiq_oracle_address is not None:
            self._validate_nimiq_address(self.nimiq_oracle_address, "nimiq_oracle_address")
            self.nimiq_oracle_address = self.nimiq_oracle_address.replace(" ", "")
        if self.nimiq_bridge_address is not None:
            self._validate_nimiq_address(self.nimiq_bridge_address, "nimiq_bridge_address")
            self.nimiq_bridge_address = self.nimiq_bridge_address.replace(" ", "")

        # Validate retry configuration
        self._validate_retry_config()

        # Validate log level
        self._validate_log_level()

    def _validate_required_fields(self, require_keys: bool = True) -> None:
        """Validate that all required fields are present and non-empty."""
        required_fields = [
            ("nimiq_rpc_url", self.nimiq_rpc_url),
            ("evm_rpc_url", self.evm_rpc_url),
            ("bridge_monitor_url", self.bridge_monitor_url),
            ("network_id", self.network_id),
        ]
        if require_keys:
            required_fields += [
                ("nimiq_private_key", self.nimiq_private_key),
                ("evm_private_key", self.evm_private_key),
            ]

        for field_name, field_value in required_fields:
            if not field_value or (isinstance(field_value, str) and not field_value.strip()):
                raise ConfigurationError(f"Required field '{field_name}' is missing or empty")

    def _validate_url(self, url: str, field_name: str) -> None:
        """Validate that a URL is properly formatted.

        Args:
            url: The URL string to validate
            field_name: Name of the configuration field (for error messages)

        Raises:
            ConfigurationError: If the URL is invalid
        """
        try:
            parsed = urlparse(url)
            # Check that scheme is valid (http/https for most, ws/wss for Nimiq RPC)
            valid_schemes = ("http", "https")
            if field_name == "nimiq_rpc_url":
                valid_schemes = ("http", "https", "ws", "wss")

            if parsed.scheme not in valid_schemes:
                raise ConfigurationError(
                    f"Invalid URL for '{field_name}': must use {' or '.join(valid_schemes)} scheme"
                )
            # Check that netloc (domain/host) is present
            if not parsed.netloc:
                raise ConfigurationError(f"Invalid URL for '{field_name}': missing host/domain")
        except Exception as e:
            if isinstance(e, ConfigurationError):
                raise
            raise ConfigurationError(f"Invalid URL for '{field_name}': {str(e)}") from e

    def _validate_private_key(self, key: str, field_name: str) -> None:
        """Validate that a private key is a valid hex string.

        Private keys should be 64 hex characters (32 bytes) with optional 0x prefix.

        Args:
            key: The private key string to validate
            field_name: Name of the configuration field (for error messages)

        Raises:
            ConfigurationError: If the private key format is invalid
        """
        # Remove 0x prefix if present
        key_clean = key.lower()
        if key_clean.startswith("0x"):
            key_clean = key_clean[2:]

        # Check length (should be 64 hex characters = 32 bytes)
        if len(key_clean) != 64:
            raise ConfigurationError(
                f"Invalid private key for '{field_name}': must be 64 hex characters (32 bytes), got {len(key_clean)}"
            )

        # Check that all characters are valid hex
        try:
            int(key_clean, 16)
        except ValueError:
            raise ConfigurationError(
                f"Invalid private key for '{field_name}': must contain only hexadecimal characters (0-9, a-f)"
            ) from None

    def _validate_network_id(self) -> None:
        """Validate that the network ID is valid.

        Valid network IDs are "devnet", "testnet" and "mainnet".

        Raises:
            ConfigurationError: If the network ID is invalid
        """
        valid_networks = ["devnet", "testnet", "mainnet"]
        if self.network_id not in valid_networks:
            raise ConfigurationError(
                f"Invalid network_id: must be one of {valid_networks}, got '{self.network_id}'"
            )

    def _validate_nimiq_address(self, address: str, field_name: str) -> None:
        """Validate that a Nimiq address has the correct format.

        Nimiq addresses should start with "NQ" and be 36 characters without spaces
        or 44 characters with spaces (9 groups of 4 characters).

        Args:
            address: The Nimiq address to validate
            field_name: Name of the configuration field (for error messages)

        Raises:
            ConfigurationError: If the address format is invalid
        """
        # Remove spaces for validation
        address_clean = address.replace(" ", "")

        # Check that it starts with NQ
        if not address_clean.startswith("NQ"):
            raise ConfigurationError(
                f"Invalid Nimiq address for '{field_name}': must start with 'NQ'"
            )

        # Check length (should be 36 characters without spaces: NQ + 2 check digits + 32 data chars)
        if len(address_clean) != 36:
            raise ConfigurationError(
                f"Invalid Nimiq address for '{field_name}': must be 36 characters (without spaces), got {len(address_clean)}"
            )

    def _validate_retry_config(self) -> None:
        """Validate retry configuration parameters.

        Raises:
            ConfigurationError: If retry parameters are invalid
        """
        if self.max_retries < 1:
            raise ConfigurationError(
                f"Invalid max_retries: must be at least 1, got {self.max_retries}"
            )

        if self.initial_retry_delay <= 0:
            raise ConfigurationError(
                f"Invalid initial_retry_delay: must be positive, got {self.initial_retry_delay}"
            )

        if self.max_retry_delay <= 0:
            raise ConfigurationError(
                f"Invalid max_retry_delay: must be positive, got {self.max_retry_delay}"
            )

        if self.max_retry_delay < self.initial_retry_delay:
            raise ConfigurationError(
                f"Invalid retry configuration: max_retry_delay ({self.max_retry_delay}) must be >= initial_retry_delay ({self.initial_retry_delay})"
            )

    def _validate_log_level(self) -> None:
        """Validate that the log level is valid.

        Raises:
            ConfigurationError: If the log level is invalid
        """
        valid_levels = ["DEBUG", "INFO", "WARNING", "ERROR"]
        if self.log_level.upper() not in valid_levels:
            raise ConfigurationError(
                f"Invalid log_level: must be one of {valid_levels}, got '{self.log_level}'"
            )

    @classmethod
    def from_file(cls, path: str, require_keys: bool = True) -> "BridgeConfig":
        """Load configuration from a TOML file.

        Args:
            path: Path to the TOML configuration file
            require_keys: Whether to read the private keys. If not, keys in the file are
                ignored, so the caller never holds them.

        Returns:
            BridgeConfig instance with loaded configuration

        Raises:
            ConfigurationError: If the file cannot be read or parsed,
                or if validation fails
        """
        try:
            # Python 3.11+ has tomllib built-in
            try:
                import tomllib
            except ImportError:
                # Fall back to tomli for Python < 3.11
                import tomli as tomllib
        except ImportError:
            raise ConfigurationError(
                "tomli library is required for TOML parsing. Install it with: pip install tomli"
            ) from None

        try:
            with open(path, "rb") as f:
                data = tomllib.load(f)
        except FileNotFoundError:
            raise ConfigurationError(f"Configuration file not found: {path}") from None
        except tomllib.TOMLDecodeError as e:
            raise ConfigurationError(f"Failed to parse TOML file: {str(e)}") from e
        except Exception as e:
            raise ConfigurationError(f"Failed to read configuration file: {str(e)}") from e

        # Extract configuration from TOML structure
        try:
            # Network configuration
            network = data.get("network", {})
            nimiq_rpc_url = network.get("nimiq_rpc_url", "")
            evm_rpc_url = network.get("evm_rpc_url", "")
            bridge_monitor_url = network.get("bridge_monitor_url", "")
            network_id = network.get("network_id", "")
            evm_chain = network.get("evm_chain") or None

            # Private keys
            keys = data.get("keys", {}) if require_keys else {}
            nimiq_private_key = keys.get("nimiq_private_key", "")
            evm_private_key = keys.get("evm_private_key", "")

            # Contract addresses (optional)
            contracts = data.get("contracts", {})
            nimiq_oracle_address = contracts.get("nimiq_oracle_address")
            nimiq_bridge_address = contracts.get("nimiq_bridge_address")
            evm_oracle_address = contracts.get("evm_oracle_address")
            evm_bridge_address = contracts.get("evm_bridge_address")
            evm_bridge_start_block = contracts.get("evm_bridge_start_block", 0)
            evm_oracle_start_block = contracts.get("evm_oracle_start_block")

            # Convert empty strings to None for optional addresses
            if nimiq_oracle_address == "":
                nimiq_oracle_address = None
            if nimiq_bridge_address == "":
                nimiq_bridge_address = None
            if evm_oracle_address == "":
                evm_oracle_address = None
            if evm_bridge_address == "":
                evm_bridge_address = None

            # Retry configuration (optional with defaults)
            retry = data.get("retry", {})
            max_retries = retry.get("max_retries", 5)
            initial_retry_delay = retry.get("initial_retry_delay", 1.0)
            max_retry_delay = retry.get("max_retry_delay", 60.0)

            # Logging (optional with defaults)
            logging = data.get("logging", {})
            log_level = logging.get("log_level", "INFO")

            # Create BridgeConfig instance
            config = cls(
                nimiq_rpc_url=nimiq_rpc_url,
                evm_rpc_url=evm_rpc_url,
                bridge_monitor_url=bridge_monitor_url,
                network_id=network_id,
                nimiq_private_key=nimiq_private_key,
                evm_private_key=evm_private_key,
                nimiq_oracle_address=nimiq_oracle_address,
                nimiq_bridge_address=nimiq_bridge_address,
                evm_oracle_address=evm_oracle_address,
                evm_bridge_address=evm_bridge_address,
                evm_bridge_start_block=evm_bridge_start_block,
                evm_oracle_start_block=evm_oracle_start_block,
                max_retries=max_retries,
                initial_retry_delay=initial_retry_delay,
                max_retry_delay=max_retry_delay,
                log_level=log_level,
                evm_chain=evm_chain,
            )

            # Validate the configuration
            config.validate(require_keys)

            return config

        except ConfigurationError:
            # Re-raise configuration errors as-is
            raise
        except Exception as e:
            raise ConfigurationError(f"Failed to extract configuration from TOML: {str(e)}") from e

    @classmethod
    def from_env(cls) -> "BridgeConfig":
        """Load configuration from environment variables.

        Environment variables should be prefixed with BRIDGE_ and use uppercase
        with underscores. For example: BRIDGE_NIMIQ_RPC_URL

        After loading private keys, this method clears them from the environment
        to prevent accidental exposure.

        Returns:
            BridgeConfig instance with loaded configuration

        Raises:
            ConfigurationError: If required environment variables are missing
                or if validation fails
        """
        import os

        from bridge_tool.security import clear_sensitive_env_vars

        # Helper function to get environment variable with BRIDGE_ prefix
        def get_env(key: str, default: str | None = None) -> str:
            """Get environment variable with BRIDGE_ prefix."""
            env_key = f"BRIDGE_{key.upper()}"
            value = os.environ.get(env_key, default)
            if value is None:
                return ""
            return value

        # Load required fields
        nimiq_rpc_url = get_env("nimiq_rpc_url")
        evm_rpc_url = get_env("evm_rpc_url")
        bridge_monitor_url = get_env("bridge_monitor_url")
        network_id = get_env("network_id")
        evm_chain = get_env("evm_chain") or None
        nimiq_private_key = get_env("nimiq_private_key")
        evm_private_key = get_env("evm_private_key")

        # Clear sensitive environment variables immediately after loading
        clear_sensitive_env_vars()

        # Load optional contract addresses
        nimiq_oracle_address = get_env("nimiq_oracle_address")
        nimiq_bridge_address = get_env("nimiq_bridge_address")

        # Convert empty strings to None for optional fields
        if not nimiq_oracle_address:
            nimiq_oracle_address = None
        if not nimiq_bridge_address:
            nimiq_bridge_address = None

        # Load optional retry configuration with defaults
        max_retries_str = get_env("max_retries", "5")
        initial_retry_delay_str = get_env("initial_retry_delay", "1.0")
        max_retry_delay_str = get_env("max_retry_delay", "60.0")

        # Load optional logging configuration with defaults
        log_level = get_env("log_level", "INFO")

        # Convert numeric values
        try:
            max_retries = int(max_retries_str)
        except ValueError:
            raise ConfigurationError(
                f"Invalid value for BRIDGE_MAX_RETRIES: must be an integer, got '{max_retries_str}'"
            ) from None

        try:
            initial_retry_delay = float(initial_retry_delay_str)
        except ValueError:
            raise ConfigurationError(
                f"Invalid value for BRIDGE_INITIAL_RETRY_DELAY: must be a number, got '{initial_retry_delay_str}'"
            ) from None

        try:
            max_retry_delay = float(max_retry_delay_str)
        except ValueError:
            raise ConfigurationError(
                f"Invalid value for BRIDGE_MAX_RETRY_DELAY: must be a number, got '{max_retry_delay_str}'"
            ) from None

        # Create BridgeConfig instance
        config = cls(
            nimiq_rpc_url=nimiq_rpc_url,
            evm_rpc_url=evm_rpc_url,
            bridge_monitor_url=bridge_monitor_url,
            network_id=network_id,
            nimiq_private_key=nimiq_private_key,
            evm_private_key=evm_private_key,
            nimiq_oracle_address=nimiq_oracle_address,
            nimiq_bridge_address=nimiq_bridge_address,
            max_retries=max_retries,
            initial_retry_delay=initial_retry_delay,
            max_retry_delay=max_retry_delay,
            log_level=log_level,
            evm_chain=evm_chain,
        )

        # Validate the configuration
        config.validate()

        return config
