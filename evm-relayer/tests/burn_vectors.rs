//! The burn-direction golden vectors (`vectors-gen/`), checked with the relayer's core-rs:
//! double-hashed record leaves, the record tree, the Nimiq oracle's ring rule, and proofs through
//! the tree and the buffer to a slot's value.

use std::fs;

use nimiq_hash::{Blake2bHash, Blake2bHasher, Hash, HashOutput, Hasher};
use nimiq_primitives::{networks::NetworkId, policy::upgrades};
use nimiq_serde::{Deserialize, Serialize};
use nimiq_transaction::{
    bridge_contract::{AnyMerkleProof, OutgoingBridgeTransactionData},
    Transaction,
};
use nimiq_utils::merkle::{compute_root_from_hashes, MerklePath};
use serde_json::Value;

const VECTORS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/vectors/burn-vectors.json"
);
const TOOL_VECTORS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../python-bridge-tool/tests/vectors/burn-vectors.json"
);

fn vectors() -> Value {
    serde_json::from_str(&fs::read_to_string(VECTORS).unwrap()).unwrap()
}

fn bytes(value: &Value) -> Vec<u8> {
    hex::decode(value.as_str().unwrap().strip_prefix("0x").unwrap()).unwrap()
}

fn hash(value: &Value) -> Blake2bHash {
    Blake2bHash::from(<[u8; 32]>::try_from(bytes(value)).unwrap())
}

fn index(value: &Value) -> usize {
    value.as_u64().unwrap() as usize
}

fn blake2b(data: &[u8]) -> Blake2bHash {
    Blake2bHasher::default().digest(data)
}

fn leaf(record: &[u8]) -> Blake2bHash {
    blake2b(blake2b(record).as_bytes())
}

fn path(nodes: &Value) -> MerklePath<Blake2bHash> {
    let (hashes, left) = nodes
        .as_array()
        .unwrap()
        .iter()
        .map(|node| (hash(&node["hash"]), node["left"].as_bool().unwrap()))
        .unzip();
    MerklePath::from_sibling_hashes(hashes, left)
}

fn records(vectors: &Value) -> Vec<Vec<u8>> {
    let records = vectors["records"].as_array().unwrap();
    records
        .iter()
        .map(|record| bytes(&record["record"]))
        .collect()
}

/// The oracle slot a proof ends in, as it was after the proof's update.
fn slot(vectors: &Value, proof: &Value) -> Blake2bHash {
    let hash_count = index(&vectors["oracle"]["hashCount"]);
    let update = &vectors["oracle"]["updates"][index(&proof["afterUpdate"])];
    hash(&update["slots"][index(&proof["oracleIndex"]) % hash_count])
}

#[test]
fn the_tool_has_the_same_vectors() {
    assert_eq!(fs::read(VECTORS).unwrap(), fs::read(TOOL_VECTORS).unwrap());
}

#[test]
fn leaves_hash_the_record_twice() {
    let vectors = vectors();
    for entry in vectors["records"].as_array().unwrap() {
        let record = bytes(&entry["record"]);
        assert_eq!(record.len(), index(&entry["length"]));
        assert_eq!(blake2b(&record), hash(&entry["inner"]));
        assert_eq!(leaf(&record), hash(&entry["leaf"]));
    }
}

#[test]
fn trees_are_nimiq_merkle_trees_over_the_leaves() {
    let vectors = vectors();
    let leaves: Vec<Blake2bHash> = records(&vectors).iter().map(|r| leaf(r)).collect();
    for tree in vectors["trees"].as_array().unwrap() {
        let size = index(&tree["size"]);
        let root = hash(&tree["root"]);
        assert_eq!(*compute_root_from_hashes(&leaves[..size]), root);
        for (k, nodes) in tree["paths"].as_array().unwrap().iter().enumerate() {
            assert_eq!(path(nodes).compute_root_from_hash(leaves[k].clone()), root);
        }
    }
}

/// Each write turns slot `i mod n` into `H(slot ++ value)`, so a value written at `i` reaches the
/// slot through the slot's value before `i` (left), then each value written to it since (right).
#[test]
fn the_oracle_follows_the_ring_rule() {
    let vectors = vectors();
    let hash_count = index(&vectors["oracle"]["hashCount"]);
    let mut slots = vec![Blake2bHash::from([0u8; 32]); hash_count];
    let mut written = vec![];
    for update in vectors["oracle"]["updates"].as_array().unwrap() {
        for write in update["writes"].as_array().unwrap() {
            let slot = written.len() % hash_count;
            assert_eq!(index(&write["index"]), written.len());
            assert_eq!(hash(&write["before"]), slots[slot]);
            let value = hash(&write["value"]);
            slots[slot] = blake2b(&[slots[slot].as_bytes(), value.as_bytes()].concat());
            assert_eq!(hash(&write["after"]), slots[slot]);
            written.push(value);
        }
        let expected: Vec<Blake2bHash> = update["slots"]
            .as_array()
            .unwrap()
            .iter()
            .map(hash)
            .collect();
        assert_eq!(slots, expected);

        let latest = index(&update["latestIndex"]);
        for segment in update["segments"].as_array().unwrap() {
            let i = index(&segment["index"]);
            let levels = path(&segment["levels"]);
            assert_eq!(levels.len(), 1 + (latest - i) / hash_count);
            assert_eq!(
                levels.compute_root_from_hash(written[i].clone()),
                slots[i % hash_count]
            );
        }
    }
}

#[test]
fn proofs_end_in_the_slot_value() {
    let vectors = vectors();
    let records = records(&vectors);
    for proof in vectors["proofs"].as_array().unwrap() {
        let merkle_path = path(&proof["path"]);
        let record = &records[index(&proof["record"])];
        assert_eq!(hash(&proof["slotValue"]), slot(&vectors, proof));
        assert_eq!(
            merkle_path.compute_root_from_hash(leaf(record)),
            slot(&vectors, proof)
        );
        assert_eq!(
            AnyMerkleProof::Blake2bPath(merkle_path).serialize_to_vec(),
            bytes(&proof["merkleProof"])
        );
    }
    for proof in vectors["rejectedProofs"].as_array().unwrap() {
        let record = bytes(&proof["record"]);
        assert_ne!(
            path(&proof["path"]).compute_root_from_hash(leaf(&record)),
            slot(&vectors, proof)
        );
    }
}

#[test]
fn the_release_carries_its_proof_and_verifies() {
    let vectors = vectors();
    let release = &vectors["release"];
    let tx = Transaction::deserialize_from_vec(&bytes(&release["transaction"])).unwrap();
    tx.verify(
        NetworkId::TestAlbatross,
        upgrades::v3::BRIDGE_ORACLE_CONTRACTS,
    )
    .expect("the release must verify, signature included");
    assert_eq!(tx.hash::<Blake2bHash>(), hash(&release["hash"]));
    assert_eq!(
        tx.sender.as_bytes(),
        bytes(&vectors["addresses"]["nimiqBridge"])
    );
    assert_eq!(tx.recipient.as_bytes(), bytes(&release["target"]));
    assert_eq!(u64::from(tx.value), release["value"].as_u64().unwrap());
    assert_eq!(u64::from(tx.fee), release["fee"].as_u64().unwrap());

    let data = OutgoingBridgeTransactionData::parse(&tx).unwrap();
    let record = &records(&vectors)[index(&release["record"])];
    assert_eq!(&data.burn_proof.burn_transaction_data, record);
    assert_eq!(
        data.burn_proof.merkle_proof,
        AnyMerkleProof::Blake2bPath(path(&release["path"]))
    );
    assert_eq!(
        data.burn_proof.oracle_state_index,
        release["oracleIndex"].as_u64().unwrap()
    );
    assert_eq!(
        path(&release["path"]).compute_root_from_hash(leaf(record)),
        slot(&vectors, release)
    );
}
