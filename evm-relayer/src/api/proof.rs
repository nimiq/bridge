//! The burn direction's endpoints: proofs of forwarded records through the record tree and the
//! Nimiq oracle's ring buffer, and the newest published root.

use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    sync::PoisonError,
};

use actix_web::{
    get,
    web::{Data, Json, Path as WebPath, Query},
};
use nimiq_database::traits::{Database, ReadCursor, ReadTransaction};
use nimiq_hash::Blake2bHash;
use serde::{Deserialize as SerdeDeserialize, Serialize as SerdeSerialize};

use super::ApiState;
use crate::{
    evm_to_nimiq::{newest_published_root, sync_record_tree},
    ForwardedRecordTable, RecordLeafTable, TransactionRecord, TransactionRecordTable,
};

/// Most proofs one `GET /proof` answer holds: about 600 KB at the forwarding cap. A full answer
/// may be followed by more, asked for from the log index after its last.
pub const MAX_PROOFS: usize = 64;

/// Where in its transaction an answer starts.
#[derive(Debug, Default, SerdeDeserialize)]
pub struct ProofQuery {
    /// The first log index the answer may hold; 0 by default.
    #[serde(default)]
    pub from_log_index: u64,
}

/// A forwarded record with its proof against the newest published root
#[derive(Debug, SerdeSerialize)]
pub struct MerkleProofResponse {
    /// The forwarded record
    pub record: RecordResponse,
    /// Path from the leaf to the current value of the oracle slot of `oracle_index`: the tree
    /// levels, leaf level first, then the buffer levels
    pub merkle_path: Vec<MerklePathNode>,
    /// Root of the record tree the path passes through
    pub merkle_root: Blake2bHash,
    /// Oracle index the root was written at
    pub oracle_index: u64,
}

/// A forwarded record as committed
#[derive(Debug, SerdeSerialize)]
pub struct RecordResponse {
    /// EVM transaction that emitted the log (hex-encoded)
    pub tx_hash: String,
    /// Block number of the log
    pub block_number: u64,
    /// Log index of the log within its block
    pub log_index: u64,
    /// `source ++ data` (hex-encoded)
    pub record: String,
    /// `blake2b(blake2b(record))`, the leaf in the Merkle tree
    pub leaf: Blake2bHash,
}

/// A node in a Merkle path (proof) representing a sibling hash
#[derive(Debug, SerdeSerialize)]
pub struct MerklePathNode {
    /// The hash of the sibling node (hex-encoded)
    pub hash: Blake2bHash,
    /// Whether the sibling is on the left side of the tree (true) or right side (false)
    pub left: bool,
}

/// The newest published root; `null` root and index before the first one
#[derive(Debug, SerdeSerialize)]
pub struct MerkleRootResponse {
    pub merkle_root: Option<Blake2bHash>,
    /// Records the root commits to, in block-then-log order
    pub record_count: u64,
    pub oracle_index: Option<u64>,
}

/// Helper function to extract and validate tx_hash from path
pub fn extract_tx_hash(path: WebPath<String>) -> Result<[u8; 32], actix_web::Error> {
    let tx_hash_str = path.into_inner();

    // Validate and decode hex
    let tx_hash_bytes = hex::decode(tx_hash_str.trim_start_matches("0x"))
        .map_err(|e| actix_web::error::ErrorBadRequest(format!("Invalid tx_hash format: {}", e)))?;

    <[u8; 32]>::try_from(tx_hash_bytes).map_err(|bytes| {
        actix_web::error::ErrorBadRequest(format!(
            "Invalid tx_hash length: must be 32 bytes, got {}",
            bytes.len()
        ))
    })
}

/// Runs a database read, reporting a panic (likely a schema mismatch) as an internal error.
fn read_db<T>(read: impl FnOnce() -> T) -> Result<T, actix_web::Error> {
    catch_unwind(AssertUnwindSafe(read)).map_err(|_| {
        actix_web::error::ErrorInternalServerError(
            "Failed to read the database (likely schema mismatch).",
        )
    })
}

/// The records `tx_hash` forwarded, by their index in the tree, in log order.
fn transaction_records(state: &ApiState, tx_hash: [u8; 32]) -> Result<Vec<u64>, actix_web::Error> {
    read_db(|| {
        let txn = state.db.read_transaction();
        let cursor = txn.cursor(&TransactionRecordTable);
        cursor
            .into_iter_from(&TransactionRecord { tx_hash, index: 0 })
            .take_while(|(key, _)| key.tx_hash == tx_hash)
            .map(|(key, _)| key.index)
            .collect()
    })
}

/// Core logic for getting Merkle proofs (extracted for testing): one per record the transaction
/// forwarded at or after log index `from_log_index`, at most `MAX_PROOFS`, in log order, against
/// the newest published root, whose slot stays unchanged the longest.
///
/// The transaction's records are looked up by its hash, and the newest root's tree is built once
/// and kept, so a proof costs a few lookups however many records are stored.
pub fn get_merkle_proof_impl(
    state: &ApiState,
    tx_hash: [u8; 32],
    from_log_index: u64,
) -> Result<Vec<MerkleProofResponse>, actix_web::Error> {
    let forwarded = transaction_records(state, tx_hash)?;
    if forwarded.is_empty() {
        return Err(actix_web::error::ErrorNotFound(
            "Forwarded record not found",
        ));
    }

    let not_published =
        || actix_web::error::ErrorNotFound("Forwarded record not yet published to the oracle");
    let (oracle_index, published) =
        read_db(|| newest_published_root(&state.db))?.ok_or_else(not_published)?;
    let size = published.record_count as usize;
    let covered: Vec<u64> = forwarded
        .into_iter()
        .filter(|&k| k < published.record_count)
        .collect();
    if covered.is_empty() {
        return Err(not_published());
    }

    let mismatch = || {
        actix_web::error::ErrorInternalServerError("Stored records do not match the published root")
    };
    let mut tree = state.records.lock().unwrap_or_else(PoisonError::into_inner);
    read_db(|| sync_record_tree(&state.db, &mut tree))?;
    if tree.len() < size || tree.root(size).as_ref() != Some(&published.root) {
        return Err(mismatch());
    }

    // A transaction's records are in log order, so the answer starts at a binary search.
    let start = read_db(|| {
        let txn = state.db.read_transaction();
        covered.partition_point(|k| {
            txn.get(&RecordLeafTable, k)
                .is_some_and(|leaf| leaf.log_index < from_log_index)
        })
    })?;
    covered[start..]
        .iter()
        .take(MAX_PROOFS)
        .map(|&k| {
            let (leaf, stored) = read_db(|| {
                let txn = state.db.read_transaction();
                let leaf = txn.get(&RecordLeafTable, &k)?;
                let stored = txn.get(&ForwardedRecordTable, &leaf.position())?;
                Some((leaf, stored))
            })?
            .ok_or_else(mismatch)?;
            // The slot's value before the write is the one buffer level, on the left.
            let merkle_path = tree
                .path_nodes(size, k as usize)
                .into_iter()
                .chain([(published.overwritten.clone(), true)])
                .map(|(hash, left)| MerklePathNode { hash, left })
                .collect();
            Ok(MerkleProofResponse {
                record: RecordResponse {
                    tx_hash: hex::encode(stored.tx_hash),
                    block_number: leaf.block_number,
                    log_index: leaf.log_index,
                    record: hex::encode(&stored.record),
                    leaf: leaf.leaf,
                },
                merkle_path,
                merkle_root: published.root.clone(),
                oracle_index,
            })
        })
        .collect()
}

#[get("/proof/{tx_hash}")]
pub async fn get_merkle_proof(
    state: Data<ApiState>,
    path: WebPath<String>,
    query: Query<ProofQuery>,
) -> Result<Json<Vec<MerkleProofResponse>>, actix_web::Error> {
    let tx_hash = extract_tx_hash(path)?;
    get_merkle_proof_impl(&state, tx_hash, query.from_log_index).map(Json)
}

/// Core logic for getting the newest published root (extracted for testing)
pub fn get_merkle_root_impl(state: &ApiState) -> Result<MerkleRootResponse, actix_web::Error> {
    Ok(match read_db(|| newest_published_root(&state.db))? {
        Some((oracle_index, published)) => MerkleRootResponse {
            merkle_root: Some(published.root),
            record_count: published.record_count,
            oracle_index: Some(oracle_index),
        },
        None => MerkleRootResponse {
            merkle_root: None,
            record_count: 0,
            oracle_index: None,
        },
    })
}

#[get("/root")]
pub async fn get_merkle_root(
    state: Data<ApiState>,
) -> Result<Json<MerkleRootResponse>, actix_web::Error> {
    get_merkle_root_impl(&state).map(Json)
}

#[cfg(test)]
mod tests {
    use nimiq_database::{mdbx::MdbxDatabase, traits::WriteTransaction};
    use serde_json::Value;

    use super::*;
    use crate::{
        contracts::{record_leaf, record_root, vectors},
        create_record_tables, store_records, ForwardedRecord, MerkleRootTable, PublishedRoot,
        RecordPosition,
    };

    fn index(value: &Value) -> u64 {
        value.as_u64().unwrap()
    }

    /// The vectors' records, record `k` forwarded by transaction `[k; 32]`, and the oracle's
    /// writes through `last_update`, recorded as the relayer records its own.
    fn state_after(vectors: &Value, last_update: usize) -> ApiState {
        let temp_dir = tempfile::TempDir::new().unwrap();
        let db = MdbxDatabase::new(temp_dir.path(), Default::default()).unwrap();
        create_record_tables(&db);
        db.create_regular_table(&MerkleRootTable);
        std::mem::forget(temp_dir);

        let records: Vec<_> = (0u64..)
            .zip(vectors::records(vectors))
            .map(|(k, record)| {
                let position = RecordPosition {
                    block_number: k,
                    log_index: 0,
                };
                let tx_hash = [k as u8; 32];
                (position, ForwardedRecord { tx_hash, record })
            })
            .collect();
        store_records(&db, &records).unwrap();
        let mut txn = db.write_transaction();
        let updates = vectors["oracle"]["updates"].as_array().unwrap();
        for update in &updates[..=last_update] {
            for write in update["writes"].as_array().unwrap() {
                let published = PublishedRoot {
                    root: vectors::hash(&write["value"]),
                    record_count: index(&write["treeSize"]),
                    overwritten: vectors::hash(&write["before"]),
                };
                txn.put(&MerkleRootTable, &index(&write["index"]), &published);
            }
        }
        txn.commit();

        ApiState::new(db)
    }

    /// Every vector proof against a newest index, its slot not written again since, is what
    /// the relayer serves after that index's update.
    #[test]
    fn proofs_agree_with_the_vectors() {
        let vectors = vectors::load();
        let hash_count = index(&vectors["oracle"]["hashCount"]);
        let updates = vectors["oracle"]["updates"].as_array().unwrap();
        let candidates = vectors["proofs"].as_array().unwrap().iter();

        let mut checked = 0;
        for proof in candidates.chain([&vectors["release"]]) {
            let oracle_index = index(&proof["oracleIndex"]);
            let latest = index(&updates[index(&proof["afterUpdate"]) as usize]["latestIndex"]);
            let newest_after = updates
                .iter()
                .position(|update| index(&update["latestIndex"]) == oracle_index);
            let (Some(update), true) = (newest_after, (latest - oracle_index) < hash_count) else {
                continue;
            };

            let state = state_after(&vectors, update);
            let record = index(&proof["record"]) as u8;
            let served = get_merkle_proof_impl(&state, [record; 32], 0).unwrap();
            assert_eq!(served.len(), 1);
            let path: Vec<_> = served[0]
                .merkle_path
                .iter()
                .map(|node| (node.hash.clone(), node.left))
                .collect();
            let expected: Vec<_> = proof["path"]
                .as_array()
                .unwrap()
                .iter()
                .map(|node| {
                    (
                        vectors::hash(&node["hash"]),
                        node["left"].as_bool().unwrap(),
                    )
                })
                .collect();
            assert_eq!(path, expected, "{}", proof["description"]);
            assert_eq!(served[0].oracle_index, oracle_index);
            checked += 1;
        }
        assert_eq!(
            checked, 4,
            "a single record, a slot's second write, the newest root and the release"
        );
    }

    /// A stored record the newest root does not commit to yet has no proof.
    #[test]
    fn a_record_the_newest_root_does_not_cover_is_not_yet_published() {
        let vectors = vectors::load();
        let state = state_after(&vectors, 0);

        assert_eq!(get_merkle_proof_impl(&state, [0; 32], 0).unwrap().len(), 1);
        let error = get_merkle_proof_impl(&state, [1; 32], 0).unwrap_err();
        assert!(error.to_string().contains("not yet published"), "{error}");
    }

    /// F-01: an answer holds at most `MAX_PROOFS` of its transaction's records, from the log index
    /// asked for on, so a transaction of many is read in pages.
    #[test]
    fn a_transaction_of_many_records_is_answered_in_pages() {
        let temp_dir = tempfile::TempDir::new().unwrap();
        let db = MdbxDatabase::new(temp_dir.path(), Default::default()).unwrap();
        create_record_tables(&db);
        db.create_regular_table(&MerkleRootTable);
        std::mem::forget(temp_dir);

        // One transaction forwarding 150 records, at every other log index of its block.
        let tx_hash = [7u8; 32];
        let records: Vec<_> = (0..150u64)
            .map(|k| {
                let position = RecordPosition {
                    block_number: 10,
                    log_index: 2 * k,
                };
                let record = [&[0xB2; 20][..], &k.to_be_bytes()].concat();
                (position, ForwardedRecord { tx_hash, record })
            })
            .collect();
        store_records(&db, &records).unwrap();
        let leaves: Vec<_> = records
            .iter()
            .map(|(_, stored)| record_leaf(&stored.record))
            .collect();
        let mut txn = db.write_transaction();
        let published = PublishedRoot {
            root: record_root(&leaves).unwrap(),
            record_count: 150,
            overwritten: Blake2bHash::default(),
        };
        txn.put(&MerkleRootTable, &0, &published);
        txn.commit();
        let state = ApiState::new(db);

        let page = |from: u64| -> Vec<u64> {
            get_merkle_proof_impl(&state, tx_hash, from)
                .unwrap()
                .iter()
                .map(|proof| proof.record.log_index)
                .collect()
        };
        let expected = |range: std::ops::Range<u64>| -> Vec<u64> { range.map(|k| 2 * k).collect() };
        assert_eq!(page(0), expected(0..64));
        assert_eq!(page(127), expected(64..128));
        assert_eq!(page(255), expected(128..150));
        assert_eq!(page(3), expected(2..66));
        assert!(page(299).is_empty());
    }

    #[test]
    fn the_root_is_the_newest_published() {
        let vectors = vectors::load();
        let state = state_after(&vectors, 5);
        let newest = &vectors["oracle"]["updates"][5]["writes"][0];

        let root = get_merkle_root_impl(&state).unwrap();
        assert_eq!(root.merkle_root, Some(vectors::hash(&newest["value"])));
        assert_eq!(root.record_count, index(&newest["treeSize"]));
        assert_eq!(root.oracle_index, Some(index(&newest["index"])));
    }
}
