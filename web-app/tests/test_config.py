"""The configuration: what is read, what the browser sees, and what errors give away."""

import json

import pytest
from bridge_tool.config import ConfigurationError
from bridge_tool.network import NETWORKS

from bridge_web_app.config import (
    HUB_URLS,
    bridge_scope,
    load_config,
    load_configs,
    public_config,
    scrub,
)

from .conftest import (
    BRIDGE_ADDRESS,
    CONFIG_TOML,
    EVM_BRIDGE_ADDRESS,
    EVM_KEY,
    EVM_ORACLE_ADDRESS,
    EVM_RPC_URL,
    MONITOR_URL,
    NIMIQ_KEY,
    NIMIQ_RPC_URL,
    SEPOLIA_TOML,
)


def test_keys_in_the_file_are_not_kept(web_config):
    held = repr(web_config)
    assert NIMIQ_KEY[2:] not in held and EVM_KEY[2:] not in held


def test_a_file_without_keys_will_do(config_file):
    config_file.write_text(
        CONFIG_TOML.split("[keys]")[0] + "[contracts]" + CONFIG_TOML.split("[contracts]")[1]
    )
    assert load_config(config_file).bridge.evm_bridge_address == EVM_BRIDGE_ADDRESS


@pytest.mark.parametrize(
    "name", ["nimiq_bridge_address", "nimiq_oracle_address", "evm_oracle_start_block"]
)
def test_a_bridge_that_is_not_all_there_fails_at_startup(config_file, name):
    lines = [line for line in CONFIG_TOML.splitlines() if not line.startswith(name)]
    config_file.write_text("\n".join(lines))
    with pytest.raises(ConfigurationError, match=name):
        load_config(config_file)


def test_the_hub_follows_the_network_unless_told(config_file):
    assert load_config(config_file).hub_url == "https://hub.nimiq-testnet.com"
    assert load_config(config_file, "http://localhost:8080/").hub_url == "http://localhost:8080"
    with pytest.raises(ConfigurationError, match="Invalid Hub URL"):
        load_config(config_file, "javascript:alert(1)")


def test_every_network_has_a_hub(config_file):
    for network in NETWORKS:
        config_file.write_text(
            CONFIG_TOML.replace('network_id = "testnet"', f'network_id = "{network}"')
        )
        assert load_config(config_file).hub_url == HUB_URLS[network]


def test_the_browser_learns_the_bridge_but_no_endpoint(web_config):
    public = public_config(web_config)
    assert public["contracts"]["nimiq_bridge"] == BRIDGE_ADDRESS
    assert public["evm"]["chain_id"] == 80002
    sent = json.dumps(public)
    for secret in ("example.test", "secret-api-key", '_rpc_url": "wss', NIMIQ_KEY[2:]):
        assert secret not in sent


def test_the_browser_gets_evm_contracts_as_wallets_show_them(config_file):
    """With their checksum, however the file spells them: users compare them."""
    lower = CONFIG_TOML.replace(EVM_BRIDGE_ADDRESS, EVM_BRIDGE_ADDRESS.lower())
    config_file.write_text(lower.replace(EVM_ORACLE_ADDRESS, EVM_ORACLE_ADDRESS.lower()))
    contracts = public_config(load_config(config_file))["contracts"]
    assert contracts["evm_bridge"] == EVM_BRIDGE_ADDRESS
    assert contracts["evm_oracle"] == EVM_ORACLE_ADDRESS


@pytest.mark.parametrize("name", ["evm_bridge_address", "evm_oracle_address"])
def test_an_evm_contract_has_to_be_an_address(config_file, name):
    """Users compare it with what their wallets show, so a typo must not get that far."""
    right = {
        "evm_bridge_address": EVM_BRIDGE_ADDRESS,
        "evm_oracle_address": EVM_ORACLE_ADDRESS,
    }[name]
    digits = right[2:]
    for wrong in (
        "0x1234",
        digits,
        f"{right}00",
        "0x" + "g" * 40,
        BRIDGE_ADDRESS,
        # One digit is another one, and one letter has the wrong case.
        right[:-1] + ("8" if right[-1] != "8" else "7"),
        "0x" + digits.swapcase(),
    ):
        config_file.write_text(CONFIG_TOML.replace(right, wrong))
        with pytest.raises(ConfigurationError, match=name):
            load_config(config_file)
    for spelled in (right, "0x" + digits.lower(), "0x" + digits.upper()):
        config_file.write_text(CONFIG_TOML.replace(right, spelled))
        contracts = public_config(load_config(config_file))["contracts"]
        assert contracts[name.removesuffix("_address")] == right


def test_the_scope_tells_bridges_apart(config):
    before = bridge_scope(config)
    config.evm_bridge_address = EVM_ORACLE_ADDRESS
    assert bridge_scope(config) != before


@pytest.mark.parametrize(
    "error",
    [
        f"401 Client Error: Unauthorized for url: {EVM_RPC_URL}",
        "HTTPSConnectionPool(host='evm.example.test', port=443): Max retries exceeded with url: "
        "/v2/secret-api-key (Caused by NameResolutionError)",
        f"Failed to connect to {NIMIQ_RPC_URL}",
        f"Cannot connect to host monitor.example.test:8080, {MONITOR_URL}/proof/0x12",
    ],
)
def test_an_error_gives_no_endpoint_away(config, error):
    cleaned = scrub(error, config)
    assert "example.test" not in cleaned and "secret-api-key" not in cleaned
    assert "[the " in cleaned


def test_an_error_without_an_endpoint_stays_as_it_is(config):
    message = "NQ12 holds 5 luna, less than the 6 to lock"
    assert scrub(message, config) == message


@pytest.mark.parametrize(
    ("network", "chain", "evm", "nimiq"),
    [
        (
            "mainnet",
            "polygon",
            ("Polygon", "", "Polygonscan"),
            ("", "https://v2.nimiqwatch.com", "https://wallet.nimiq.com"),
        ),
        (
            "testnet",
            "polygon-amoy",
            ("Polygon", "Amoy", "Polygonscan"),
            ("Testnet", None, "https://wallet.nimiq-testnet.com"),
        ),
        (
            "testnet",
            "ethereum-sepolia",
            ("Ethereum", "Sepolia", "Etherscan"),
            ("Testnet", None, "https://wallet.nimiq-testnet.com"),
        ),
        (
            "devnet",
            "ethereum-sepolia",
            ("Ethereum", "Sepolia Devnet", None),
            ("Devnet", None, None),
        ),
        # Its EVM side is the public testnet, unlike the local devnet's.
        (
            "bridge-devnet",
            "polygon-amoy",
            ("Polygon", "Amoy", "Polygonscan"),
            ("Devnet", None, "https://wallet.bridge.nimiq-devnet.com"),
        ),
    ],
)
def test_the_chains_are_named_in_two_parts(web_config, network, chain, evm, nimiq):
    web_config.bridge.network_id, web_config.bridge.evm_chain = network, chain
    public = public_config(web_config)
    assert tuple(public["evm"][k] for k in ("short_label", "suffix", "explorer_name")) == evm
    assert tuple(public["nimiq"][k] for k in ("suffix", "explorer_url", "wallet_url")) == nimiq
    # How long each step usually takes: Polygon is final within seconds, Ethereum after two epochs.
    polygon = {"burn_include": 15, "burn_final": 15, "burn_relay": 30, "lock_relay": 30}
    ethereum = {"burn_include": 30, "burn_final": 900, "burn_relay": 30, "lock_relay": 60}
    expected = polygon if chain.startswith("polygon") else ethereum
    assert public["evm"]["step_seconds"] == expected


@pytest.mark.parametrize(
    ("network", "faucet"),
    [
        ("mainnet", None),
        ("testnet", "https://faucet.pos.nimiq-testnet.com"),
        ("bridge-devnet", "https://faucet.bridge.nimiq-devnet.com"),
        ("devnet", None),
    ],
)
def test_the_test_networks_name_their_faucet(web_config, network, faucet):
    web_config.bridge.network_id = network
    assert public_config(web_config)["nimiq"]["faucet_url"] == faucet


# -- several bridges ---------------------------------------------------------


def test_bridges_are_named_after_their_evm_chains_in_the_order_given(config_file, sepolia_file):
    assert [c.name for c in load_configs([sepolia_file, config_file])] == [
        "ethereum-sepolia",
        "polygon-amoy",
    ]


def test_a_directory_stands_for_its_toml_files_in_the_order_of_their_names(tmp_path):
    directory = tmp_path / "bridges"
    directory.mkdir()
    (directory / "20-amoy.toml").write_text(CONFIG_TOML)
    (directory / "10-sepolia.toml").write_text(SEPOLIA_TOML)
    (directory / "notes.txt").write_text("not a configuration")
    assert [c.name for c in load_configs([directory])] == ["ethereum-sepolia", "polygon-amoy"]


def test_a_directory_without_a_configuration_is_refused(tmp_path):
    with pytest.raises(ConfigurationError, match="no .toml"):
        load_configs([tmp_path])


def test_bridges_of_two_nimiq_networks_are_refused(config_file, sepolia_file):
    sepolia_file.write_text(SEPOLIA_TOML.replace('"testnet"', '"bridge-devnet"'))
    with pytest.raises(ConfigurationError, match="one Nimiq network"):
        load_configs([config_file, sepolia_file])


def test_two_bridges_on_one_evm_chain_are_refused(config_file, sepolia_file):
    sepolia_file.write_text(SEPOLIA_TOML.replace('evm_chain = "ethereum-sepolia"', ""))
    with pytest.raises(ConfigurationError, match="polygon-amoy"):
        load_configs([config_file, sepolia_file])


def test_every_bridge_has_the_one_hub(config_file, sepolia_file):
    configs = load_configs([config_file, sepolia_file], "http://localhost:8080")
    assert [c.hub_url for c in configs] == ["http://localhost:8080"] * 2


def test_the_browser_learns_which_bridges_there_are(web_configs):
    public = public_config(web_configs[1], web_configs)
    assert public["evm"]["name"] == "ethereum-sepolia"
    assert public["bridges"] == [
        {
            "name": "polygon-amoy",
            "short_label": "Polygon",
            "suffix": "Amoy",
            "scope": "testnet:80002:0x9414f31e8c9fc7ba4b24851451ce31a28919ce19:"
            "NQ56QEK475PFDAYC9G6HRJGQ4VSQ6TKFY69M",
        },
        {
            "name": "ethereum-sepolia",
            "short_label": "Ethereum",
            "suffix": "Sepolia",
            "scope": "testnet:11155111:0x742d35cc6634c0532925a3b844bc9e7595f0beb0:"
            "NQ0700000000000000000000000000000000",
        },
    ]
