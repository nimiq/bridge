"""Chain configurations for Nimiq bridge deployment (docs/bridge-architecture.md § 6.2).

These are serialized ChainConfig structs for different networks.
"""

# Polygon Amoy Testnet ChainConfig: chain id 80002, Blake2b (releases prove with Blake2bPath),
# Ethereum addresses, big-endian, 2 s blocks, the 23-op program over the 156-byte record,
# max_proof_depth 32 and source_contract.
# NOTE: byte-identical to core-rs primitives/transaction/tests/amoy/mod.rs, pinned by
# chain_config_golden_test.rs; change both.
# NOTE: its source_contract, 0xb2…b2, stands in for the EvmBridge. Deploy chain_config().
POLYGON_AMOY_CHAIN_CONFIG = "82f10401000000000000000000000000000000000000000000000000000000000000000001010200170000041c0f736f757263655f636f6e74726163740048051c06616d6f756e740014041c0e7461726765745f616464726573730028051c0c7461726765745f6e6f6e636500280500ffffffff0f141c116275726e5f626c6f636b5f6865696768740068051c0f7461726765745f636861696e5f6964008801041c0e6272696467655f616464726573732014b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

# Chain ID constants
POLYGON_AMOY_CHAIN_ID = 80002
POLYGON_MAINNET_CHAIN_ID = 137
ETHEREUM_SEPOLIA_CHAIN_ID = 11_155_111
ETHEREUM_MAINNET_CHAIN_ID = 1

# Ethereum Sepolia ChainConfig: Amoy's but for the chain id, 11155111, and the block time, 12 s.
# NOTE: tests/vectors/burn-vectors.json holds it as core-rs serializes it (`sepoliaChainConfig`).
ETHEREUM_SEPOLIA_CHAIN_CONFIG = "a7eda80501000000000000000000000000000000000000000000000000000000000000000001010c00170000041c0f736f757263655f636f6e74726163740048051c06616d6f756e740014041c0e7461726765745f616464726573730028051c0c7461726765745f6e6f6e636500280500ffffffff0f141c116275726e5f626c6f636b5f6865696768740068051c0f7461726765745f636861696e5f6964008801041c0e6272696467655f616464726573732014b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

# Ethereum mainnet ChainConfig: Sepolia's but for the chain id, 1.
# NOTE: tests/vectors/burn-vectors.json holds it as core-rs serializes it (`ethereumChainConfig`).
ETHEREUM_MAINNET_CHAIN_CONFIG = "0101000000000000000000000000000000000000000000000000000000000000000001010c00170000041c0f736f757263655f636f6e74726163740048051c06616d6f756e740014041c0e7461726765745f616464726573730028051c0c7461726765745f6e6f6e636500280500ffffffff0f141c116275726e5f626c6f636b5f6865696768740068051c0f7461726765745f636861696e5f6964008801041c0e6272696467655f616464726573732014b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

# The blobs by the EVM chain whose burns they release.
CHAIN_CONFIGS = {
    POLYGON_AMOY_CHAIN_ID: POLYGON_AMOY_CHAIN_CONFIG,
    ETHEREUM_SEPOLIA_CHAIN_ID: ETHEREUM_SEPOLIA_CHAIN_CONFIG,
    ETHEREUM_MAINNET_CHAIN_ID: ETHEREUM_MAINNET_CHAIN_CONFIG,
}
# The blobs' max_proof_depth: tree and buffer levels of a release path together.
MAX_PROOF_DEPTH = 32

# The Nimiq oracle's hash algorithm. Consensus requires it to match the chain config's.
NIMIQ_ORACLE_HASH_ALGORITHM = "blake2b"


def chain_config(chain_id: int, evm_bridge: str) -> str:
    """The ChainConfig of a deployment on the EVM chain `chain_id` whose EvmBridge is
    `evm_bridge`.

    source_contract is the blob's last field, a length byte and then the address, so only the
    last 20 bytes differ from the pinned blob.
    """
    if chain_id not in CHAIN_CONFIGS:
        raise ValueError(
            f"no Nimiq chain config for EVM chain {chain_id}: bridge-tool has one for "
            f"{sorted(CHAIN_CONFIGS)}"
        )
    source = bytes.fromhex(evm_bridge.removeprefix("0x"))
    if len(source) != 20:
        raise ValueError(f"EvmBridge address must be 20 bytes, got {len(source)}")
    return CHAIN_CONFIGS[chain_id][:-40] + source.hex()
