//! What forwarder spam costs the relayer, the proof API and the verifier (test plan F-01).
//!
//! Stores `--records` records of `--data` bytes each, `--per-tx` per transaction and one
//! transaction per block, then times a relayer cycle that adds `--batch` more, `GET /proof` and,
//! with `--verifier`, a verifier round over every record. The database is durable, as the
//! relayer's is, in a temporary directory under `--dir` (default: the system's).
//!
//! ```text
//! cargo run --release --example forwarder_spam -- --records 1000000 --data 0 --per-tx 1
//! ```

use std::time::Instant;

use evm_relayer::{
    contracts::RecordTree,
    create_record_tables, get_merkle_proof_impl, store_records, sync_record_tree,
    verifier::{verify_nimiq_oracle, NimiqOracleSnapshot, ObservedRecord, PrefixRoots},
    ApiState, ForwardedRecord, MerkleRootTable, PublishedRoot, RecordPosition,
};
use nimiq_database::{
    mdbx::MdbxDatabase,
    traits::{Database, WriteTransaction},
};
use nimiq_hash::Blake2bHash;

fn arg(name: &str, default: usize) -> usize {
    let args: Vec<String> = std::env::args().collect();
    args.iter()
        .position(|a| a == name)
        .map(|i| args[i + 1].parse().expect("a number"))
        .unwrap_or(default)
}

/// Record `k`: a contract's address, then `data` bytes.
fn record(k: usize, data: usize) -> Vec<u8> {
    let mut record = vec![0xc3; 20];
    record.extend((0..data).map(|i| (i + k) as u8));
    record
}

fn main() {
    let records = arg("--records", 100_000);
    let data = arg("--data", 0);
    let per_tx = arg("--per-tx", 1);
    let batch = arg("--batch", 100);
    let verifier = arg("--verifier", 0) == 1;
    let dir = std::env::args()
        .skip_while(|a| a != "--dir")
        .nth(1)
        .unwrap_or_else(|| std::env::temp_dir().display().to_string());

    let tx_hash = |k: usize| {
        let mut hash = [0u8; 32];
        hash[..8].copy_from_slice(&(k / per_tx + 1).to_be_bytes());
        hash
    };
    let forwarded = |k: usize| {
        let position = RecordPosition {
            block_number: (k / per_tx) as u64,
            log_index: (k % per_tx) as u64,
        };
        let stored = ForwardedRecord {
            tx_hash: tx_hash(k),
            record: record(k, data),
        };
        (position, stored)
    };

    let temp = tempfile::TempDir::new_in(dir).unwrap();
    let db = MdbxDatabase::new(temp.path(), Default::default()).unwrap();
    create_record_tables(&db);
    db.create_regular_table(&MerkleRootTable);
    println!("{records} records of {data} data bytes, {per_tx} per transaction");

    let start = Instant::now();
    for chunk in (0..records).collect::<Vec<_>>().chunks(100_000) {
        let range: Vec<_> = chunk.iter().map(|&k| forwarded(k)).collect();
        store_records(&db, &range).unwrap();
    }
    println!("  setup: {:?}", start.elapsed());

    // The relayer at start-up, then one cycle that stores `batch` records.
    let mut tree = RecordTree::default();
    let start = Instant::now();
    sync_record_tree(&db, &mut tree);
    tree.root(tree.len());
    println!(
        "  relayer start-up (leaves and root): {:?}",
        start.elapsed()
    );
    let range: Vec<_> = (records..records + batch).map(forwarded).collect();
    let start = Instant::now();
    store_records(&db, &range).unwrap();
    let stored = start.elapsed();
    let start = Instant::now();
    sync_record_tree(&db, &mut tree);
    let root = tree.root(tree.len()).unwrap();
    println!(
        "  relayer cycle of {batch}: store {stored:?}, root {:?}",
        start.elapsed()
    );

    let total = records + batch;
    let published = PublishedRoot {
        root,
        record_count: total as u64,
        overwritten: Blake2bHash::default(),
    };
    let mut txn = db.write_transaction();
    txn.put(&MerkleRootTable, &0u64, &published);
    txn.commit();
    let api = ApiState::new(db.clone());
    let time = |what: &str, tx_hash: [u8; 32]| {
        let start = Instant::now();
        let served = get_merkle_proof_impl(&api, tx_hash, 0);
        let elapsed = start.elapsed();
        let size = served
            .as_ref()
            .map_or(0, |p| serde_json::to_vec(p).unwrap().len());
        let count = served.map_or(0, |p| p.len());
        println!("  GET /proof {what}: {elapsed:?}, {count} proofs, {size} bytes");
    };
    time("unknown hash", [0xee; 32]);
    time("after a new root", tx_hash(0));
    time("again", tx_hash(total / 2));

    if verifier {
        let mut observed: Vec<_> = (0..total)
            .map(|k| {
                let (position, stored) = forwarded(k);
                ObservedRecord::new(position.block_number, position.log_index, stored.record)
            })
            .collect();
        let snapshot = NimiqOracleSnapshot {
            hash_count: 1000,
            hashes: vec![],
            latest_index: None,
        };
        let mut roots = PrefixRoots::default();
        let start = Instant::now();
        roots.update(&observed);
        verify_nimiq_oracle(&snapshot, &[], &roots).unwrap();
        println!(
            "  verifier round over {} blocks: {:?}",
            total.div_ceil(per_tx),
            start.elapsed()
        );
        // The next round, once `batch` more records are forwarded.
        observed.extend((total..total + batch).map(|k| {
            let (position, stored) = forwarded(k);
            ObservedRecord::new(position.block_number, position.log_index, stored.record)
        }));
        let start = Instant::now();
        roots.update(&observed);
        verify_nimiq_oracle(&snapshot, &[], &roots).unwrap();
        println!(
            "  verifier's next round, {batch} records later: {:?}",
            start.elapsed()
        );
    }
}
