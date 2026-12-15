"""Tests for runtime configuration: base file, overrides, and redaction."""

from pathlib import Path

import pytest
from bridge_tool.config import ConfigurationError

from bridge_web.settings import UNCHANGED, Settings, redact_secret

from .conftest import (
    EVM_KEY,
    EVM_RPC_URL,
    MONITOR_URL,
    NIMIQ_KEY,
    NIMIQ_RPC_URL,
    ORACLE_ADDRESS,
    OWN_EVM,
    OWN_NIMIQ,
)


def test_redact_secret_shows_only_the_ends():
    redacted = redact_secret(NIMIQ_KEY)

    assert redacted == "0x1111...1111"
    assert NIMIQ_KEY not in redacted


def test_redact_secret_handles_empty_and_short_values():
    assert redact_secret("") is None
    assert redact_secret(None) is None
    assert redact_secret("abc") == "***"


def test_loads_and_validates_the_base_config(settings: Settings):
    config = settings.current()

    assert config.network_id == "testnet"
    assert config.nimiq_rpc_url == NIMIQ_RPC_URL
    # validate() normalizes Nimiq addresses by stripping the grouping spaces.
    assert config.nimiq_oracle_address == ORACLE_ADDRESS.replace(" ", "")


def test_rejects_an_invalid_config_file_at_construction(tmp_path: Path):
    bad = tmp_path / "config.toml"
    bad.write_text('[network]\nnimiq_rpc_url = "not-a-url"\n')

    with pytest.raises(ConfigurationError):
        Settings(bad)


def test_starts_unconfigured_without_a_file():
    settings = Settings(None)

    assert settings.is_valid() is False
    snapshot = settings.snapshot()
    assert snapshot["config_path"] is None
    assert snapshot["valid"] is False
    assert snapshot["error"]


def test_snapshot_never_exposes_a_private_key(settings: Settings):
    snapshot = settings.snapshot()

    assert snapshot["values"]["nimiq_private_key"] == "0x1111...1111"
    assert snapshot["values"]["evm_private_key"] == "0x2222...2222"
    serialized = str(snapshot)
    assert NIMIQ_KEY not in serialized
    assert EVM_KEY not in serialized


def test_snapshot_reports_which_fields_are_overridden(settings: Settings):
    assert settings.snapshot()["overridden"] == []

    settings.apply({"evm_rpc_url": "https://other.example.test"})

    assert settings.snapshot()["overridden"] == ["evm_rpc_url"]


def test_apply_overrides_a_value(settings: Settings):
    config = settings.apply({"evm_rpc_url": "https://other.example.test"})

    assert config.evm_rpc_url == "https://other.example.test"
    assert settings.current().evm_rpc_url == "https://other.example.test"


def test_apply_trims_whitespace(settings: Settings):
    config = settings.apply({"evm_rpc_url": "  https://other.example.test  "})

    assert config.evm_rpc_url == "https://other.example.test"


def test_omitted_fields_are_left_alone(settings: Settings):
    settings.apply({"evm_rpc_url": "https://other.example.test"})

    assert settings.current().nimiq_private_key == NIMIQ_KEY


def test_unchanged_sentinel_leaves_a_secret_alone(settings: Settings):
    config = settings.apply({"nimiq_private_key": UNCHANGED})

    assert config.nimiq_private_key == NIMIQ_KEY


def test_submitting_a_redacted_secret_does_not_overwrite_it(settings: Settings):
    # A UI that echoes its own form back must not destroy the real key.
    redacted = settings.snapshot()["values"]["nimiq_private_key"]

    config = settings.apply({"nimiq_private_key": redacted})

    assert config.nimiq_private_key == NIMIQ_KEY


def test_a_real_secret_can_still_be_replaced(settings: Settings):
    replacement = "0x" + "33" * 32

    config = settings.apply({"nimiq_private_key": replacement})

    assert config.nimiq_private_key == replacement


def test_optional_fields_can_be_cleared(settings: Settings):
    config = settings.apply({"evm_bridge_address": ""})

    assert config.evm_bridge_address is None


def test_unknown_fields_are_rejected(settings: Settings):
    with pytest.raises(ConfigurationError, match="Unknown configuration field"):
        settings.apply({"not_a_field": "x"})


def test_non_string_values_are_rejected(settings: Settings):
    with pytest.raises(ConfigurationError, match="must be a string"):
        settings.apply({"evm_rpc_url": 1234})


def test_a_rejected_update_leaves_previous_overrides_intact(settings: Settings):
    settings.apply({"evm_rpc_url": "https://good.example.test"})

    with pytest.raises(ConfigurationError):
        settings.apply({"evm_rpc_url": "not-a-url"})

    # The failed update must not have been partially committed.
    assert settings.current().evm_rpc_url == "https://good.example.test"
    assert settings.snapshot()["overridden"] == ["evm_rpc_url"]


def test_a_rejected_update_does_not_commit_its_valid_siblings(settings: Settings):
    with pytest.raises(ConfigurationError):
        settings.apply(
            {
                "bridge_monitor_url": "http://fresh.example.test",
                "evm_rpc_url": "not-a-url",
            }
        )

    assert settings.snapshot()["overridden"] == []
    assert settings.current().bridge_monitor_url == MONITOR_URL


def test_reset_restores_the_file_values(settings: Settings):
    settings.apply({"evm_rpc_url": "https://other.example.test"})

    settings.reset()

    assert settings.current().evm_rpc_url == EVM_RPC_URL
    assert settings.snapshot()["overridden"] == []


def test_overrides_can_complete_an_unconfigured_server():
    settings = Settings(None)

    settings.apply(
        {
            "nimiq_rpc_url": "wss://seed.example.test:8648/ws",
            "evm_rpc_url": "https://evm.example.test",
            "bridge_monitor_url": "http://monitor.example.test:8080",
            "network_id": "testnet",
            "nimiq_private_key": NIMIQ_KEY,
            "evm_private_key": EVM_KEY,
        }
    )

    assert settings.is_valid() is True


def test_snapshot_names_the_accounts_and_the_chain(settings: Settings):
    snapshot = settings.snapshot()

    assert snapshot["accounts"] == {"evm": OWN_EVM, "nimiq": OWN_NIMIQ}
    assert snapshot["evm"]["label"] == "Polygon Amoy"
    assert snapshot["evm"]["chain_id"] == 80002


def test_the_evm_chain_can_be_changed_and_cleared(settings: Settings):
    settings.apply({"evm_chain": "ethereum-sepolia"})
    evm = settings.snapshot()["evm"]
    assert (evm["label"], evm["native_symbol"]) == ("Ethereum Sepolia", "ETH")

    assert settings.apply({"evm_chain": ""}).evm_chain is None


def test_a_devnet_links_to_no_explorer(settings: Settings):
    settings.apply({"network_id": "devnet"})

    assert settings.snapshot()["evm"]["explorer_url"] is None


def test_start_blocks_are_numbers(settings: Settings):
    assert settings.snapshot()["values"]["evm_oracle_start_block"] == "1234"

    config = settings.apply({"evm_oracle_start_block": " 77 ", "evm_bridge_start_block": "5"})
    assert (config.evm_oracle_start_block, config.evm_bridge_start_block) == (77, 5)

    config = settings.apply({"evm_oracle_start_block": "", "evm_bridge_start_block": ""})
    assert (config.evm_oracle_start_block, config.evm_bridge_start_block) == (None, 0)


@pytest.mark.parametrize("value", ["-1", "1.5", "latest"])
def test_a_start_block_that_is_no_number_is_rejected(settings: Settings, value: str):
    with pytest.raises(ConfigurationError, match="must be a block number"):
        settings.apply({"evm_oracle_start_block": value})
