//! Golden vectors for the burn direction (EVM -> Nimiq).
//! Everything is produced by core-rs itself, pinned in Cargo.lock, so the relayer and the tool can
//! be checked byte for byte:
//!
//! * forwarded records (`source ++ data`, 156 bytes for a burn) and their leaves,
//!   `blake2b(blake2b(record))`;
//! * record-tree roots and paths at several sizes, including a single record;
//! * the Nimiq oracle's ring buffer across rotations, and proofs that end in a slot's value;
//! * the Polygon Amoy `ChainConfig` blob, and Ethereum Sepolia's, with which bridge releases which
//!   chain's burns;
//! * one complete release, signed by its target;
//! * the creations of the oracle and the bridges, which `bridge-tool init` builds and signs itself.
//!
//! The oracle, the bridge, every oracle update and the release are transactions committed by
//! core-rs's accounts, and the bridge's own verifier checks every proof while generating.
//! The output is deterministic: rerunning writes byte-identical files.

use std::{env, fs, path::Path, slice, time::Duration};

use nimiq_account::{
    Account, Accounts, BasicAccount, BlockLogger, BlockState, BridgeContract, BurnProofError,
    OperationReceipt, OracleContract, ReservedBalance,
};
use nimiq_database::{
    mdbx::MdbxDatabase,
    traits::{Database, WriteTransaction},
};
use nimiq_hash::{Blake2bHash, Blake2bHasher, Hash, HashOutput, Hasher};
use nimiq_keys::{Address, KeyPair, PrivateKey};
use nimiq_primitives::{
    coin::Coin,
    key_nibbles::KeyNibbles,
    networks::NetworkId,
    policy::{upgrades, Policy},
};
use nimiq_serde::Serialize;
use nimiq_transaction::{
    account::htlc_contract::{AnyHash, AnyHash32, HashType},
    bridge_contract::{
        AddressFormat, AnyMerkleProof, ChainConfig, Endianness, OutgoingBridgeTransactionData,
        OutgoingTransaction, ValidationOp, ValidationProgram,
    },
    SignatureProof, Transaction,
};
use nimiq_transaction_builder::TransactionBuilder;
use nimiq_trie::WriteTransactionProxy;
use nimiq_utils::merkle::{compute_root_from_content, compute_root_from_hashes, MerklePath};
use serde_json::{json, Map, Value};

const NETWORK: NetworkId = NetworkId::TestAlbatross;
/// The protocol version that activates bridge and oracle contracts.
const PROTOCOL_VERSION: u16 = upgrades::v3::BRIDGE_ORACLE_CONTRACTS;
const AMOY_CHAIN_ID: u32 = 80002;
const SEPOLIA_CHAIN_ID: u32 = 11_155_111;
const ETHEREUM_CHAIN_ID: u32 = 1;
/// Stands in for the `EvmBridge`: the `source_contract` of core-rs's pinned Amoy blob.
const EVM_BRIDGE: [u8; 20] = [0xb2; 20];
/// Any other contract that forwards data through the EVM oracle.
const OTHER_CONTRACT: [u8; 20] = [0xc3; 20];
/// A Nimiq bridge other than the one created here.
const OTHER_BRIDGE: [u8; 20] = [0xd4; 20];
const LUNA_PER_NIM: u64 = 100_000;
/// The most data `EvmOracle.forward` takes (`MAX_FORWARD_DATA_LENGTH`).
const MAX_FORWARD_DATA: usize = 3_584;
/// Four slots, so that a few updates rotate the buffer. Amoy's oracle has 1000; the rule is the
/// same.
const HASH_COUNT: u16 = 4;
/// Each tree holds the first `size` records, as the relayer's tree does once it has seen them.
const TREE_SIZES: [usize; 10] = [1, 2, 3, 4, 5, 7, 8, 11, 16, 18];
/// The oracle updates, as the sizes of the trees whose roots each one writes. The fourth is a
/// catch-up at the `hash_count` cap, and wraps around the buffer.
const UPDATES: [&[usize]; 6] = [&[1], &[2], &[3], &[4, 5, 7, 8], &[11], &[16]];
/// core-rs `primitives/transaction/tests/amoy/mod.rs`, `POLYGON_AMOY_CHAIN_CONFIG`.
const AMOY_CHAIN_CONFIG: &str = "82f10401000000000000000000000000000000000000000000000000000000000000000001010200170000041c0f736f757263655f636f6e74726163740048051c06616d6f756e740014041c0e7461726765745f616464726573730028051c0c7461726765745f6e6f6e636500280500ffffffff0f141c116275726e5f626c6f636b5f6865696768740068051c0f7461726765745f636861696e5f6964008801041c0e6272696467655f616464726573732014b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
/// The fields of a burn record: name, start and end offset.
const RECORD_LAYOUT: [(&str, usize, usize); 6] = [
    ("source", 0, 20),
    ("target", 20, 40),
    ("nonce", 40, 72),
    ("amount", 72, 104),
    ("chainId", 104, 136),
    ("nimiqBridge", 136, 156),
];
/// The release's fee in luna, taken from the burned amount.
const RELEASE_FEE: u64 = 1_000;

/// A path node: the sibling, and whether it is the left operand.
type Node = (Blake2bHash, bool);

fn hex(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

fn blake2b(data: &[u8]) -> Blake2bHash {
    Blake2bHasher::default().digest(data)
}

fn to_blake2b(hash: &AnyHash) -> Blake2bHash {
    Blake2bHash::from(<[u8; 32]>::try_from(hash.as_bytes()).unwrap())
}

/// A key derived from a label, so that addresses and signatures are reproducible.
fn key(label: &str) -> KeyPair {
    let seed: [u8; 32] = blake2b(label.as_bytes()).into();
    KeyPair::from(PrivateKey::from(seed))
}

/// A creation's parameters (`fields`), then the transaction as signed by `sender`, its hash and
/// the address it creates.
fn creation_json(tx: &Transaction, sender: &KeyPair, fields: Value) -> Value {
    assert_eq!(
        tx.recipient,
        tx.contract_creation_address(),
        "a creation pays its new account"
    );
    let signed = json!({
        "privateKey": hex(sender.private.as_bytes()),
        "value": u64::from(tx.value),
        "fee": u64::from(tx.fee),
        "validityStartHeight": tx.validity_start_height,
        "networkId": tx.network_id as u8,
        "recipientData": hex(&tx.recipient_data),
        "transaction": hex(&tx.serialize_to_vec()),
        "hash": hex(tx.hash::<Blake2bHash>().as_bytes()),
        "contract": hex(tx.recipient.as_bytes()),
    });
    let (Value::Object(mut map), Value::Object(signed)) = (fields, signed) else {
        unreachable!()
    };
    map.extend(signed);
    Value::Object(map)
}

fn bridge_creation_json(
    tx: &Transaction,
    sender: &KeyPair,
    oracle: &Address,
    chain_id: u32,
    config: &ChainConfig,
) -> Value {
    creation_json(
        tx,
        sender,
        json!({
            "kind": "bridge",
            "owner": hex(Address::from(&sender.public).as_bytes()),
            "oracle": hex(oracle.as_bytes()),
            "sourceChainId": chain_id,
            "chainConfig": hex(&config.serialize_to_vec()),
        }),
    )
}

fn evm_word(value: u128) -> [u8; 32] {
    let mut word = [0u8; 32];
    word[16..].copy_from_slice(&value.to_be_bytes());
    word
}

/// The record a burn forwards: `source ++ target ++ nonce ++ amount ++ chain id ++ bridge`.
fn burn(
    source: [u8; 20],
    target: &Address,
    nonce: u64,
    luna: u64,
    chain_id: u32,
    bridge: &[u8],
) -> Vec<u8> {
    let mut record = source.to_vec();
    record.extend_from_slice(target.as_bytes());
    record.extend_from_slice(&evm_word(nonce.into()));
    record.extend_from_slice(&evm_word(luna.into()));
    record.extend_from_slice(&evm_word(chain_id.into()));
    record.extend_from_slice(bridge);
    assert_eq!(record.len(), 156);
    record
}

/// The `ChainConfig` of a bridge for the `EvmBridge` on the EVM chain `chain_id`, built from its
/// fields. One EVM chain's differs from another's only in its id and block time.
fn evm_chain_config(chain_id: u32, block_time: Duration) -> ChainConfig {
    use ValidationOp::*;
    let store = |name: &str| Store(name.to_owned());
    let program = vec![
        PushConst(0),
        LoadAddress,
        store("source_contract"),
        PushConst(72),
        LoadEvmU64,
        store("amount"),
        PushConst(20),
        LoadAddress,
        store("target_address"),
        PushConst(40),
        LoadEvmU64,
        store("target_nonce"),
        PushConst(40),
        LoadEvmU64,
        PushConst(u32::MAX.into()),
        And,
        store("burn_block_height"),
        PushConst(104),
        LoadEvmU64,
        store("target_chain_id"),
        PushConst(136),
        LoadAddress,
        store("bridge_address"),
    ];
    ChainConfig {
        chain_id,
        hash_function: AnyHash::Blake2b(AnyHash32::default()),
        address_format: AddressFormat::Ethereum,
        endianness: Endianness::BigEndian,
        block_time,
        validation_program: ValidationProgram::new(program),
        max_proof_depth: 32,
        source_contract: EVM_BRIDGE.to_vec(),
    }
}

fn chain_config_json(config: &ChainConfig) -> Value {
    json!({
        "blob": hex(&config.serialize_to_vec()),
        "chainId": config.chain_id,
        "hashFunction": "Blake2b",
        "addressFormat": format!("{:?}", config.address_format),
        "endianness": format!("{:?}", config.endianness),
        "blockTimeSeconds": config.block_time.as_secs(),
        "maxProofDepth": config.max_proof_depth,
        "sourceContract": hex(&config.source_contract),
        "program": config
            .validation_program
            .operations
            .iter()
            .map(|op| format!("{op:?}"))
            .collect::<Vec<_>>(),
    })
}

/// A Nimiq chain reduced to its accounts: each block is a list of transactions that must all
/// succeed.
struct Chain {
    accounts: Accounts,
    height: u32,
}

impl Chain {
    fn new(funded: &[(Address, u64)]) -> Self {
        let accounts = Accounts::new(MdbxDatabase::new_volatile(Default::default()).unwrap());
        let mut raw_txn = accounts.env.write_transaction();
        let mut txn: WriteTransactionProxy = (&mut raw_txn).into();
        for (address, balance) in funded {
            let account = Account::Basic(BasicAccount {
                balance: Coin::from_u64_unchecked(*balance),
            });
            accounts
                .tree
                .put(&mut txn, &KeyNibbles::from(address), account)
                .unwrap();
        }
        accounts.tree.update_root(&mut txn).unwrap();
        raw_txn.commit();
        Chain {
            accounts,
            height: 1,
        }
    }

    fn block_state(&self) -> BlockState {
        BlockState::new(
            self.height,
            u64::from(self.height) * 60_000,
            PROTOCOL_VERSION,
        )
    }

    /// Verifies `transactions` and commits them as the next block.
    fn apply(&mut self, transactions: &[Transaction]) {
        for transaction in transactions {
            transaction
                .verify(NETWORK, PROTOCOL_VERSION)
                .expect("transaction must verify");
        }
        let mut raw_txn = self.accounts.env.write_transaction();
        let mut txn: WriteTransactionProxy = (&mut raw_txn).into();
        let receipts = self
            .accounts
            .commit(
                &mut txn,
                transactions,
                &[],
                &self.block_state(),
                &mut BlockLogger::empty(),
            )
            .expect("block must apply");
        assert!(
            receipts
                .transactions
                .iter()
                .all(|receipt| matches!(receipt, OperationReceipt::Ok(_))),
            "every transaction must succeed"
        );
        raw_txn.commit();
        self.height += 1;
    }

    fn account(&self, address: &Address) -> Account {
        self.accounts.get_complete(address, None)
    }

    fn oracle(&self, address: &Address) -> OracleContract {
        match self.account(address) {
            Account::Oracle(oracle) => oracle,
            account => panic!("not an oracle: {account:?}"),
        }
    }

    /// The current value of every slot of the oracle at `address`.
    fn slots(&self, address: &Address) -> Vec<AnyHash> {
        let oracle = self.oracle(address);
        let txn = self.accounts.env.read_transaction();
        let store = self.accounts.data_store(address);
        let store = store.read(&txn);
        (0..oracle.hash_count)
            .map(|slot| oracle.slot(&store, slot).expect("complete tree"))
            .collect()
    }

    fn bridge(&self, address: &Address) -> BridgeContract {
        match self.account(address) {
            Account::Bridge(bridge) => bridge,
            account => panic!("not a bridge: {account:?}"),
        }
    }
}

/// The oracle after an update, with its slots.
struct OracleState {
    contract: OracleContract,
    slots: Vec<AnyHash>,
}

impl OracleState {
    /// The current value of the slot that `index` was written to.
    fn slot_value(&self, index: u64) -> &AnyHash {
        let slot = self.contract.slot_of_index(index).expect("a written index");
        &self.slots[usize::from(slot)]
    }

    /// The bridge's check of `proof` against this state.
    fn verify(
        &self,
        bridge: &BridgeContract,
        proof: &OutgoingTransaction,
    ) -> Result<(), BurnProofError> {
        bridge.verify_burn_proof(
            &self.contract,
            self.slot_value(proof.oracle_state_index),
            proof,
        )
    }
}

/// The relayer's record tree over the first records, split as `nimiq_utils::merkle` splits.
struct Tree {
    root: Blake2bHash,
    paths: Vec<MerklePath<Blake2bHash>>,
}

impl Tree {
    /// `inner` holds `blake2b(record)`; `MerklePath` hashes each once more into its leaf.
    fn new(inner: &[Blake2bHash], leaves: &[Blake2bHash]) -> Self {
        let root = compute_root_from_content::<Blake2bHasher, _>(inner);
        assert_eq!(root, *compute_root_from_hashes(leaves));
        let paths = inner
            .iter()
            .zip(leaves)
            .map(|(value, leaf)| {
                let path = MerklePath::new::<Blake2bHasher, _>(inner, value);
                assert_eq!(path.compute_root_from_hash(leaf.clone()), root);
                path
            })
            .collect();
        Tree { root, paths }
    }
}

/// A path's nodes, read from its serialization: the node count, the left bits behind their
/// length, then the siblings.
fn nodes(path: &MerklePath<Blake2bHash>) -> Vec<Node> {
    let hashes = path.hashes();
    if hashes.is_empty() {
        return vec![];
    }
    let serialized = path.serialize_to_vec();
    let bits = &serialized[2..2 + serialized[1] as usize];
    let nodes: Vec<Node> = hashes
        .into_iter()
        .enumerate()
        .map(|(i, hash)| (hash, bits[i / 8] & (0x80 >> (i % 8)) != 0))
        .collect();
    assert_eq!(&path_of(&nodes), path);
    nodes
}

fn path_of(nodes: &[Node]) -> MerklePath<Blake2bHash> {
    let (hashes, left) = nodes.iter().cloned().unzip();
    MerklePath::from_sibling_hashes(hashes, left)
}

fn nodes_json(nodes: &[Node]) -> Value {
    nodes
        .iter()
        .map(|(hash, left)| json!({ "hash": hex(hash.as_bytes()), "left": left }))
        .collect()
}

fn burn_proof(record: &[u8], nodes: &[Node], index: usize) -> OutgoingTransaction {
    OutgoingTransaction {
        burn_transaction_data: record.to_vec(),
        merkle_proof: AnyMerkleProof::Blake2bPath(path_of(nodes)),
        oracle_state_index: index as u64,
    }
}

/// The buffer levels of a proof for `index` once the oracle holds `written`: the slot's value
/// before `index` on the left, then each value written to the slot since on the right. Computed
/// from the written values alone, independently of the oracle.
fn buffer_levels(written: &[AnyHash], index: usize) -> Vec<Node> {
    let n = HASH_COUNT as usize;
    let before = (index % n..index)
        .step_by(n)
        .fold(HashType::Blake2b.zero(), |slot, i| slot.digest(&written[i]));
    let mut levels = vec![(to_blake2b(&before), true)];
    levels.extend(
        written
            .iter()
            .skip(index + n)
            .step_by(n)
            .map(|value| (to_blake2b(value), false)),
    );
    levels
}

/// Where the vectors come from: the core-rs commit Cargo.lock pins.
fn source() -> String {
    let commit = include_str!("../Cargo.lock")
        .lines()
        .find_map(|line| {
            line.strip_prefix("source = \"git+https://github.com/nimiq/core-rs-albatross.git")?
                .split_once('#')
                .map(|(_, commit)| commit.trim_end_matches('"').to_owned())
        })
        .expect("Cargo.lock pins core-rs-albatross");
    format!("core-rs-albatross @ {commit}, generated by evm-relayer/vectors-gen")
}

fn main() {
    let dirs: Vec<String> = env::args().skip(1).collect();
    assert!(!dirs.is_empty(), "usage: burn-vectors-gen <output dir>...");

    let deployer = key("burn vectors: deployer");
    let owner = key("burn vectors: oracle owner");
    let signers: Vec<KeyPair> = (0..5)
        .map(|i| key(&format!("burn vectors: target {i}")))
        .collect();
    let target: Vec<Address> = signers.iter().map(|k| Address::from(&k.public)).collect();
    let attacker = Address::from(&key("burn vectors: attacker").public);
    let mut chain = Chain::new(&[
        // Enough for the deposit of `init`'s oracle, created last.
        (Address::from(&deployer.public), 1_000_000 * LUNA_PER_NIM),
        (Address::from(&owner.public), LUNA_PER_NIM),
    ]);

    // The oracle and the bridge, created as `bridge-tool init` creates them.
    let create_oracle = TransactionBuilder::new_create_oracle(
        &deployer,
        Address::from(&owner.public),
        HASH_COUNT,
        HashType::Blake2b,
        Coin::from_u64_unchecked(u64::from(HASH_COUNT) * Policy::ORACLE_SLOT_DEPOSIT),
        Coin::ZERO,
        chain.height,
        NETWORK,
    )
    .unwrap();
    let oracle_address = create_oracle.contract_creation_address();
    let mut creations = vec![creation_json(
        &create_oracle,
        &deployer,
        json!({
            "kind": "oracle",
            "owner": hex(Address::from(&owner.public).as_bytes()),
            "hashCount": HASH_COUNT,
            "hashAlgorithm": "blake2b",
        }),
    )];
    chain.apply(&[create_oracle]);

    let chain_config = evm_chain_config(AMOY_CHAIN_ID, Duration::from_secs(2));
    assert_eq!(
        hex::encode(chain_config.serialize_to_vec()),
        AMOY_CHAIN_CONFIG,
        "the Amoy ChainConfig must be core-rs's pinned blob"
    );
    let create_bridge = TransactionBuilder::new_create_bridge(
        &deployer,
        Address::from(&deployer.public),
        oracle_address.clone(),
        AMOY_CHAIN_ID,
        chain_config.clone(),
        Coin::from_u64_unchecked(10_000 * LUNA_PER_NIM),
        Coin::ZERO,
        chain.height,
        NETWORK,
    )
    .unwrap();
    let bridge_address = create_bridge.contract_creation_address();
    creations.push(bridge_creation_json(
        &create_bridge,
        &deployer,
        &oracle_address,
        AMOY_CHAIN_ID,
        &chain_config,
    ));
    chain.apply(&[create_bridge]);
    let bridge = chain.bridge(&bridge_address);

    // Records in the order the relayer sees them. Any contract can forward data, so the tree also
    // commits records that can never be released.
    let nimiq_bridge = bridge_address.as_bytes();
    let amoy = |target: &Address, nonce, luna| {
        burn(EVM_BRIDGE, target, nonce, luna, AMOY_CHAIN_ID, nimiq_bridge)
    };
    // K1: forwarded by any contract, its second half the hash of a forged burn. With single-hashed
    // leaves it would be an inner node over that burn.
    let forged = amoy(&attacker, 1, 1_000_000 * LUNA_PER_NIM);
    let mut k1 = OTHER_CONTRACT.to_vec();
    k1.extend_from_slice(&[0xee; 12]);
    k1.extend_from_slice(blake2b(&forged).as_bytes());
    let mut short = OTHER_CONTRACT.to_vec();
    short.push(0x01);
    let mut longest = OTHER_CONTRACT.to_vec();
    longest.extend((0..MAX_FORWARD_DATA).map(|i| (i % 251) as u8));
    let records: Vec<(&str, Vec<u8>)> = vec![
        ("burn", amoy(&target[0], 1, 25 * LUNA_PER_NIM)),
        ("burn", amoy(&target[1], 1, 250_000)),
        (
            "burn-shaped record forwarded by another contract",
            burn(
                OTHER_CONTRACT,
                &target[0],
                2,
                50 * LUNA_PER_NIM,
                AMOY_CHAIN_ID,
                nimiq_bridge,
            ),
        ),
        (
            "64-byte record whose second half hashes a forged burn (K1)",
            k1,
        ),
        ("burn", amoy(&target[0], 2, 1_000 * LUNA_PER_NIM)),
        (
            "burn naming another Nimiq bridge",
            burn(
                EVM_BRIDGE,
                &target[1],
                2,
                7 * LUNA_PER_NIM,
                AMOY_CHAIN_ID,
                &OTHER_BRIDGE,
            ),
        ),
        (
            "burn on another chain",
            burn(
                EVM_BRIDGE,
                &target[2],
                1,
                3 * LUNA_PER_NIM,
                137,
                nimiq_bridge,
            ),
        ),
        ("burn of one luna", amoy(&target[2], 1, 1)),
        ("burn", amoy(&target[3], 1, 12_345)),
        ("burn", amoy(&target[0], 3, 100 * LUNA_PER_NIM)),
        ("one byte forwarded by another contract", short),
        ("burn", amoy(&target[1], 2, 4 * LUNA_PER_NIM)),
        ("burn", amoy(&target[3], 2, 50_000)),
        ("burn", amoy(&target[4], 1, 21 * LUNA_PER_NIM)),
        ("burn", amoy(&target[0], 4, 999_999)),
        ("burn", amoy(&target[4], 2, LUNA_PER_NIM)),
        (
            "no data forwarded by another contract",
            OTHER_CONTRACT.to_vec(),
        ),
        (
            "data at the forwarding cap, 3,584 bytes, forwarded by another contract",
            longest,
        ),
    ];
    assert_eq!(records.len(), TREE_SIZES[TREE_SIZES.len() - 1]);

    let inner: Vec<Blake2bHash> = records.iter().map(|(_, record)| blake2b(record)).collect();
    let leaves: Vec<Blake2bHash> = inner.iter().map(|hash| blake2b(hash.as_bytes())).collect();
    let records_json: Vec<Value> = records
        .iter()
        .zip(&inner)
        .zip(&leaves)
        .map(|(((note, record), inner), leaf)| {
            let proof = burn_proof(record, &[], 0);
            assert_eq!(
                proof
                    .extract_burn_transaction_hash(&chain_config.hash_function)
                    .unwrap(),
                AnyHash::from(leaf.clone()),
                "the leaf must be the one consensus derives"
            );
            let (parsed, verdict) = match proof.parse_burn_data(&chain_config) {
                Ok(burn) => (
                    json!({
                        "sourceContract": hex(&burn.source_contract),
                        "target": hex(burn.target_address.as_bytes()),
                        "nonce": burn.target_nonce,
                        "amount": u64::from(burn.amount),
                        "chainId": burn.target_chain_id,
                        "bridgeAddress": hex(burn.bridge_address.as_bytes()),
                        "burnBlockHeight": burn.burn_block_height,
                    }),
                    bridge
                        .verify_burn_record(&bridge_address, &burn)
                        .map_err(|error| error.to_string()),
                ),
                Err(error) => (
                    Value::Null,
                    Err(format!("the validation program rejects it: {error}")),
                ),
            };
            json!({
                "note": note,
                "record": hex(record),
                "length": record.len(),
                "inner": hex(inner.as_bytes()),
                "leaf": hex(leaf.as_bytes()),
                "parsed": parsed,
                "releasable": verdict.is_ok(),
                "reason": verdict.err(),
            })
        })
        .collect();

    let trees: Vec<Tree> = TREE_SIZES
        .iter()
        .map(|&size| Tree::new(&inner[..size], &leaves[..size]))
        .collect();
    let tree = |size: usize| &trees[TREE_SIZES.iter().position(|&s| s == size).unwrap()];

    // The relayer publishes the roots as owner-signed updates. After each one, the ring rule
    // applied by hand must give the oracle's slots, and every record of every written root must
    // prove through its tree and the slot's levels to the slot's current value.
    let mut written: Vec<AnyHash> = vec![];
    let mut written_sizes: Vec<usize> = vec![];
    let mut states: Vec<OracleState> = vec![];
    let mut updates_json = vec![];
    for sizes in UPDATES {
        let values: Vec<AnyHash> = sizes
            .iter()
            .map(|&size| AnyHash::from(tree(size).root.clone()))
            .collect();
        let first_index = written.len();
        let mut slots = chain.slots(&oracle_address);
        chain.apply(&[TransactionBuilder::new_update_oracle(
            &owner,
            &owner,
            oracle_address.clone(),
            values.clone(),
            Coin::ZERO,
            chain.height,
            NETWORK,
        )]);
        let oracle = chain.oracle(&oracle_address);

        let writes: Vec<Value> = values
            .iter()
            .zip(sizes.iter())
            .enumerate()
            .map(|(offset, (value, size))| {
                let index = first_index + offset;
                let slot = index % HASH_COUNT as usize;
                let before = slots[slot].clone();
                slots[slot] = before.digest(value);
                json!({
                    "index": index,
                    "slot": slot,
                    "treeSize": size,
                    "value": hex(value.as_bytes()),
                    "before": hex(before.as_bytes()),
                    "after": hex(slots[slot].as_bytes()),
                })
            })
            .collect();
        assert_eq!(
            chain.slots(&oracle_address),
            slots,
            "the oracle must follow the ring rule"
        );
        let state = OracleState {
            contract: oracle,
            slots,
        };
        written.extend(values);
        written_sizes.extend(sizes.iter().copied());
        assert_eq!(state.contract.latest_index, Some(written.len() as u64 - 1));

        let segments: Vec<Value> = (0..written.len())
            .map(|index| {
                let levels = buffer_levels(&written, index);
                assert_eq!(
                    state.contract.slot_rewrites_since(index as u64),
                    Some(levels.len() as u64 - 1)
                );
                for (k, path) in tree(written_sizes[index]).paths.iter().enumerate() {
                    let mut path = nodes(path);
                    path.extend(levels.iter().cloned());
                    state
                        .verify(&bridge, &burn_proof(&records[k].1, &path, index))
                        .expect("every committed record must prove to its slot");
                }
                json!({ "index": index, "levels": nodes_json(&levels) })
            })
            .collect();

        updates_json.push(json!({
            "firstIndex": first_index,
            "latestIndex": written.len() - 1,
            "writes": writes,
            "slots": state.slots.iter().map(|hash| hex(hash.as_bytes())).collect::<Vec<_>>(),
            "segments": segments,
        }));
        states.push(state);
    }
    let written_after = |update: usize| {
        let count: usize = UPDATES[..=update].iter().map(|sizes| sizes.len()).sum();
        &written[..count]
    };

    // Complete proofs, each checked against the oracle as it was after `update`.
    let full_path = |record: usize, size: usize, index: usize, update: usize| {
        assert_eq!(written_sizes[index], size);
        let mut path = nodes(&tree(size).paths[record]);
        path.extend(buffer_levels(written_after(update), index));
        path
    };
    let examples = [
        (
            0,
            1,
            0,
            0,
            "a single record: the root is its leaf, so the path holds only buffer levels",
        ),
        (
            0,
            1,
            0,
            5,
            "the same proof two rotations later, one node longer per later write to the slot",
        ),
        (
            1,
            2,
            1,
            3,
            "one rotation later, by a catch-up update that wrapped around the buffer",
        ),
        (
            10,
            11,
            7,
            5,
            "a slot's second write: the value it overwrote is the left sibling",
        ),
        (
            15,
            16,
            8,
            5,
            "the newest root, which the tool proves against",
        ),
    ];
    let proofs_json: Vec<Value> = examples
        .iter()
        .map(|&(record, size, index, update, description)| {
            let path = full_path(record, size, index, update);
            let proof = burn_proof(&records[record].1, &path, index);
            states[update]
                .verify(&bridge, &proof)
                .expect("the example must prove");
            json!({
                "description": description,
                "record": record,
                "treeSize": size,
                "oracleIndex": index,
                "afterUpdate": update,
                "path": nodes_json(&path),
                "slotValue": hex(states[update].slot_value(index as u64).as_bytes()),
                "merkleProof": hex(&proof.merkle_proof.serialize_to_vec()),
            })
        })
        .collect();

    // Proofs consensus refuses: one that missed a rotation, and the K1 forgery, which passes the
    // forged burn off through the K1 record as if that record were an inner node.
    let k1_record = &records[3].1;
    assert_eq!(
        blake2b(&[&k1_record[..32], blake2b(&forged).as_bytes()].concat()),
        inner[3],
        "the K1 record must hash like an inner node over the forged burn"
    );
    let mut forged_path = vec![(
        Blake2bHash::from(<[u8; 32]>::try_from(&k1_record[..32]).unwrap()),
        true,
    )];
    forged_path.extend(full_path(3, 16, 8, 5));
    let rejected = [
        (
            "missed a rotation: built when its root landed, checked after the slot was written again",
            records[0].1.clone(),
            full_path(0, 1, 0, 0),
            0,
            3,
        ),
        (
            "K1: a forged burn, with the K1 record's first half as its sibling and then the K1 record's path",
            forged.clone(),
            forged_path,
            8,
            5,
        ),
    ];
    let rejected_json: Vec<Value> = rejected
        .iter()
        .map(|(description, record, path, index, update)| {
            let error = states[*update]
                .verify(&bridge, &burn_proof(record, path, *index))
                .expect_err("consensus must refuse the proof");
            assert!(matches!(error, BurnProofError::SlotMismatch(_)));
            json!({
                "description": description,
                "record": hex(record),
                "oracleIndex": index,
                "afterUpdate": update,
                "path": nodes_json(path),
                "error": error.to_string(),
            })
        })
        .collect();

    // The release of record 0 against the newest root, signed by its target. The mempool admits
    // it, and the next block applies it: the bridge pays exactly the burned amount.
    let signer = &signers[0];
    let (record, size, index, update) = (0, 16, 8, UPDATES.len() - 1);
    let path = full_path(record, size, index, update);
    let proof = burn_proof(&records[record].1, &path, index);
    let amount = proof.parse_burn_data(&chain_config).unwrap().amount;
    let fee = Coin::from_u64_unchecked(RELEASE_FEE);
    let value = Coin::from_u64_unchecked(u64::from(amount) - RELEASE_FEE);
    let release = TransactionBuilder::new_bridge_release(
        signer,
        bridge_address.clone(),
        proof,
        value,
        fee,
        chain.height,
        NETWORK,
    )
    .unwrap();
    chain
        .accounts
        .reserve_balance(
            &chain.account(&bridge_address),
            &release,
            &mut ReservedBalance::new(bridge_address.clone()),
            &chain.block_state(),
            None,
        )
        .expect("the mempool must admit the release");
    let bridge_balance = chain.bridge(&bridge_address).balance;
    chain.apply(slice::from_ref(&release));
    assert_eq!(
        chain.bridge(&bridge_address).balance + amount,
        bridge_balance
    );
    assert_eq!(chain.account(&target[0]).balance(), value);
    {
        let txn = chain.accounts.env.read_transaction();
        let store = chain.accounts.data_store(&bridge_address);
        assert_eq!(
            chain
                .bridge(&bridge_address)
                .get_nonce(&store.read(&txn), &target[0]),
            Ok(1)
        );
    }

    // The signature covers the transaction with an empty signature proof in its sender data.
    let mut unsigned = release.clone();
    unsigned.sender_data = OutgoingBridgeTransactionData::set_signature_on_data(
        &release.sender_data,
        SignatureProof::default(),
    )
    .unwrap();
    let message = unsigned.serialize_content();
    let signature = signer.sign(&message);
    assert_eq!(
        SignatureProof::from_ed25519(signer.public, signature.clone()).serialize_to_vec(),
        OutgoingBridgeTransactionData::parse(&release)
            .unwrap()
            .proof
            .serialize_to_vec()
    );
    // The same bridge for Ethereum Sepolia, created last so that nothing above changes. Each bridge
    // releases a burn only if it names the bridge's chain and the bridge itself.
    let sepolia_config = evm_chain_config(SEPOLIA_CHAIN_ID, Duration::from_secs(12));
    let create_sepolia_bridge = TransactionBuilder::new_create_bridge(
        &deployer,
        Address::from(&deployer.public),
        oracle_address.clone(),
        SEPOLIA_CHAIN_ID,
        sepolia_config.clone(),
        Coin::from_u64_unchecked(10_000 * LUNA_PER_NIM),
        Coin::ZERO,
        chain.height,
        NETWORK,
    )
    .unwrap();
    let sepolia_address = create_sepolia_bridge.contract_creation_address();
    creations.push(bridge_creation_json(
        &create_sepolia_bridge,
        &deployer,
        &oracle_address,
        SEPOLIA_CHAIN_ID,
        &sepolia_config,
    ));
    chain.apply(&[create_sepolia_bridge]);
    let bridges = [
        ("amoy", &chain_config, &bridge_address),
        ("sepolia", &sepolia_config, &sepolia_address),
    ];
    let cross_target = Address::from(&key("burn vectors: cross-chain target").public);
    let cross_chain_json: Vec<Value> = [
        ("Amoy burn", AMOY_CHAIN_ID, &bridge_address, "amoy"),
        (
            "Sepolia burn",
            SEPOLIA_CHAIN_ID,
            &sepolia_address,
            "sepolia",
        ),
        (
            "Sepolia burn naming the Amoy bridge",
            SEPOLIA_CHAIN_ID,
            &bridge_address,
            "",
        ),
        (
            "Amoy burn naming the Sepolia bridge",
            AMOY_CHAIN_ID,
            &sepolia_address,
            "",
        ),
    ]
    .into_iter()
    .map(|(note, chain_id, nimiq_bridge, released_by)| {
        let record = burn(
            EVM_BRIDGE,
            &cross_target,
            1,
            5 * LUNA_PER_NIM,
            chain_id,
            nimiq_bridge.as_bytes(),
        );
        let verdicts: Map<_, _> = bridges
            .iter()
            .map(|(name, config, address)| {
                let burn = burn_proof(&record, &[], 0)
                    .parse_burn_data(config)
                    .expect("every EVM chain's program reads a burn");
                let verdict = chain.bridge(address).verify_burn_record(address, &burn);
                assert_eq!(
                    verdict.is_ok(),
                    *name == released_by,
                    "{note}: the {name} bridge's verdict"
                );
                let verdict = json!({
                    "releasable": verdict.is_ok(),
                    "reason": verdict.err().map(|error| error.to_string()),
                });
                (name.to_string(), verdict)
            })
            .collect();
        json!({"note": note, "record": hex(&record), "bridges": verdicts})
    })
    .collect();

    let release_json = json!({
        "description": "record 0 released against the newest root, signed by its target, with the fee taken from the amount",
        "privateKey": hex(signer.private.as_bytes()),
        "publicKey": hex(signer.public.as_bytes()),
        "target": hex(target[0].as_bytes()),
        "targetUserFriendly": target[0].to_user_friendly_address(),
        "record": record,
        "treeSize": size,
        "oracleIndex": index,
        "afterUpdate": update,
        "path": nodes_json(&path),
        "amount": u64::from(amount),
        "value": u64::from(value),
        "fee": RELEASE_FEE,
        "validityStartHeight": release.validity_start_height,
        "networkId": NETWORK as u8,
        "signedMessage": hex(&message),
        "signature": hex(&signature.to_bytes()),
        "senderData": hex(&release.sender_data),
        "transaction": hex(&release.serialize_to_vec()),
        "hash": hex(release.hash::<Blake2bHash>().as_bytes()),
    });

    // An oracle with `bridge-tool init`'s parameters: core's most slots, a count that takes two
    // bytes, their deposit and a fee. Created last, so that nothing above changes.
    let init_hash_count = Policy::ORACLE_MAX_HASH_COUNT;
    let create_init_oracle = TransactionBuilder::new_create_oracle(
        &deployer,
        Address::from(&deployer.public),
        init_hash_count,
        HashType::Blake2b,
        Coin::from_u64_unchecked(u64::from(init_hash_count) * Policy::ORACLE_SLOT_DEPOSIT),
        Coin::from_u64_unchecked(1),
        chain.height,
        NETWORK,
    )
    .unwrap();
    creations.push(creation_json(
        &create_init_oracle,
        &deployer,
        json!({
            "kind": "oracle",
            "owner": hex(Address::from(&deployer.public).as_bytes()),
            "hashCount": init_hash_count,
            "hashAlgorithm": "blake2b",
        }),
    ));
    chain.apply(&[create_init_oracle]);

    let doc = json!({
        "source": source(),
        "networkId": NETWORK as u8,
        "addresses": {
            "evmBridge": hex(&EVM_BRIDGE),
            "otherContract": hex(&OTHER_CONTRACT),
            "nimiqBridge": hex(bridge_address.as_bytes()),
            "nimiqBridgeUserFriendly": bridge_address.to_user_friendly_address(),
            "otherNimiqBridge": hex(&OTHER_BRIDGE),
            "oracle": hex(oracle_address.as_bytes()),
            "oracleOwner": hex(Address::from(&owner.public).as_bytes()),
            "targets": target.iter().map(|address| hex(address.as_bytes())).collect::<Vec<_>>(),
        },
        "recordLayout": RECORD_LAYOUT
            .iter()
            .map(|(name, start, end)| (name.to_string(), json!([start, end])))
            .collect::<Map<_, _>>(),
        "records": records_json,
        "trees": TREE_SIZES
            .iter()
            .zip(&trees)
            .map(|(size, tree)| json!({
                "size": size,
                "root": hex(tree.root.as_bytes()),
                "paths": tree.paths.iter().map(|path| nodes_json(&nodes(path))).collect::<Vec<_>>(),
            }))
            .collect::<Vec<_>>(),
        "chainConfig": chain_config_json(&chain_config),
        "sepoliaChainConfig": chain_config_json(&sepolia_config),
        "ethereumChainConfig": chain_config_json(&evm_chain_config(
            ETHEREUM_CHAIN_ID,
            Duration::from_secs(12)
        )),
        "crossChain": {
            "description": "burns naming each chain and each Nimiq bridge, and the verdict of each chain's bridge",
            "nimiqBridges": {
                "amoy": hex(bridge_address.as_bytes()),
                "sepolia": hex(sepolia_address.as_bytes()),
            },
            "records": cross_chain_json,
        },
        "oracle": {
            "hashCount": HASH_COUNT,
            "hashAlgorithm": "Blake2b",
            "updates": updates_json,
        },
        "proofs": proofs_json,
        "rejectedProofs": rejected_json,
        "release": release_json,
        "creations": {
            "description": "the oracle and the bridges created above, then an oracle with bridge-tool init's parameters, as core-rs builds and signs them",
            "transactions": creations,
        },
    });

    let json = serde_json::to_string_pretty(&doc).unwrap() + "\n";
    for dir in &dirs {
        fs::create_dir_all(dir).unwrap();
        let path = Path::new(dir).join("burn-vectors.json");
        fs::write(&path, &json).unwrap();
        println!("wrote {}", path.display());
    }
}
