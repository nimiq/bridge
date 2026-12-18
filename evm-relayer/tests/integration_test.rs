use std::{sync::Arc, time::Duration};

use actix_web::web::Path as WebPath;
use ethers::types::Address as EthAddress;
// Import from the library crate
use evm_relayer::{
    contracts::{record_leaf, record_root},
    create_record_tables, extract_tx_hash, get_merkle_proof_impl, get_merkle_root_impl,
    get_relay_status_impl, load_config, oracle_transaction_wait, parse_and_validate_config,
    parse_oracle_verifier_config, store_records, ApiState, AppState, Config, DeepReorgAlarm,
    DeepReorgAlarmTable, EvmBlockCursorTable, EvmFinalityProgress, EvmFinalityProgressTable,
    EvmToNimiqSettings, ForwardedRecord, ForwardedRecordTable, MerkleRootTable, NimiqRelayProgress,
    NimiqRelayProgressTable, NimiqToEvmSettings, OracleVerifierSettings, PublishedRoot,
    RecordPosition, DEFAULT_ORACLE_TRANSACTION_WAIT,
};
use nimiq_database::{
    mdbx::MdbxDatabase,
    traits::{Database, ReadCursor, ReadTransaction, WriteTransaction},
};
use nimiq_hash::{Blake2bHash, Blake2bHasher, HashOutput, Hasher};
use nimiq_keys::{Address, KeyPair};
use nimiq_primitives::networks::NetworkId;
use nimiq_serde::Serialize;
use nimiq_utils::{key_rng::SecureGenerate, merkle::MerklePath, Sensitive};

/// Helper function to create a test database
fn create_test_db() -> MdbxDatabase {
    use tempfile::TempDir;
    let temp_dir = TempDir::new().unwrap();
    let db_config = nimiq_database::mdbx::DatabaseConfig::default();
    let db = MdbxDatabase::new(temp_dir.path(), db_config).unwrap();
    create_record_tables(&db);
    db.create_regular_table(&MerkleRootTable);
    // Keep temp_dir alive by leaking it (tests only)
    std::mem::forget(temp_dir);
    db
}

/// Stores a record forwarded by `tx_hash` at `(block_number, log_index)`.
fn store_record(
    state: &ApiState,
    block_number: u64,
    log_index: u64,
    tx_hash: [u8; 32],
    record: &[u8],
) {
    let position = RecordPosition {
        block_number,
        log_index,
    };
    let record = ForwardedRecord {
        tx_hash,
        record: record.to_vec(),
    };
    store_records(&state.db, &[(position, record)]).unwrap();
}

/// Records `root` over the first `record_count` records as published at `oracle_index`.
fn publish_root(
    state: &ApiState,
    oracle_index: u64,
    record_count: usize,
    overwritten: Blake2bHash,
) {
    let leaves: Vec<Blake2bHash> = {
        let txn = state.db.read_transaction();
        txn.cursor(&ForwardedRecordTable)
            .into_iter_start()
            .take(record_count)
            .map(|(_, stored)| record_leaf(&stored.record))
            .collect()
    };
    let published = PublishedRoot {
        root: record_root(&leaves).unwrap(),
        record_count: record_count as u64,
        overwritten,
    };
    let mut txn = state.db.write_transaction();
    txn.put(&MerkleRootTable, &oracle_index, &published);
    txn.commit();
}

/// A record whose source and data are filled with `byte`.
fn record(byte: u8) -> Vec<u8> {
    vec![byte; 156]
}

/// Helper function to create the API's state
fn create_test_api_state(db: MdbxDatabase) -> ApiState {
    ApiState::new(db)
}

fn valid_test_config() -> Config {
    Config {
        evm_rpc_url: Some("https://polygon-rpc.com".to_string()),
        evm_bridge_address: Some("0x0000000000000000000000000000000000000000".to_string()),
        nimiq_rpc_url: Some("http://localhost:8648".to_string()),
        nimiq_oracle_address: Some(Address::from([1u8; 20])),
        nimiq_oracle_private_key: Some(Sensitive(
            "0000000000000000000000000000000000000000000000000000000000000000".to_string(),
        )),
        network: Some(NetworkId::TestAlbatross),
        start_block: None,
        polling_interval: None,
        database_path: Some("".to_string()),
        api_port: None,
        api_bind_address: None,
        api_username: None,
        api_password: None,
        api_cors_origins: None,
        log_level: None,
        oracle_transaction_retry_count: None,
        oracle_transaction_wait_secs: None,
        evm_to_nimiq: EvmToNimiqSettings {
            enabled: Some(true),
            evm_oracle_address: Some("0x0000000000000000000000000000000000000001".to_string()),
            ..Default::default()
        },
        nimiq_to_evm: NimiqToEvmSettings {
            nimiq_bridge_address: None,
            evm_oracle_address: None,
            ..Default::default()
        },
        oracle_verifier: OracleVerifierSettings::default(),
    }
}

#[test]
fn test_evm_block_cursor_roundtrip() {
    use tempfile::TempDir;
    let temp_dir = TempDir::new().unwrap();
    let db_config = nimiq_database::mdbx::DatabaseConfig::default();
    let db = MdbxDatabase::new(temp_dir.path(), db_config).unwrap();
    db.create_regular_table(&EvmBlockCursorTable);

    // No cursor persisted yet -> a fresh database has no resume point.
    {
        let txn = db.read_transaction();
        assert_eq!(txn.get(&EvmBlockCursorTable, &()), None);
    }

    // Persist a last-processed block and read it back.
    {
        let mut txn = db.write_transaction();
        txn.put(&EvmBlockCursorTable, &(), &123_456u64);
        txn.commit();
    }
    {
        let txn = db.read_transaction();
        assert_eq!(txn.get(&EvmBlockCursorTable, &()), Some(123_456u64));
    }

    // A later cycle overwrites the cursor with the newer progress.
    {
        let mut txn = db.write_transaction();
        txn.put(&EvmBlockCursorTable, &(), &200_000u64);
        txn.commit();
    }
    {
        let txn = db.read_transaction();
        assert_eq!(txn.get(&EvmBlockCursorTable, &()), Some(200_000u64));
    }

    std::mem::forget(temp_dir);
}

#[test]
fn test_records_table_iterates_in_block_then_log_order() {
    let db = create_test_db();
    let state = create_test_api_state(db);

    // Stored out of order, and across a byte boundary that native-endian keys would misorder.
    let mut txn = state.db.write_transaction();
    for (block_number, log_index) in [(256, 0), (1, 3), (255, 9), (1, 0), (256, 1)] {
        let position = RecordPosition {
            block_number,
            log_index,
        };
        let stored = ForwardedRecord {
            tx_hash: [0u8; 32],
            record: record(1),
        };
        txn.put(&ForwardedRecordTable, &position, &stored);
    }
    txn.commit();

    let txn = state.db.read_transaction();
    let positions: Vec<_> = txn
        .cursor(&ForwardedRecordTable)
        .into_iter_start()
        .map(|(position, _)| (position.block_number, position.log_index))
        .collect();
    assert_eq!(
        positions,
        vec![(1, 0), (1, 3), (255, 9), (256, 0), (256, 1)]
    );
}

#[tokio::test]
async fn test_merkle_proof_api_endpoint() {
    let db = create_test_db();
    let state = create_test_api_state(db);

    // Records from any source, at any length; the last transaction forwarded two.
    let records = [record(1), vec![2u8; 64], record(3), record(4)];
    store_record(&state, 1000, 0, [100u8; 32], &records[0]);
    store_record(&state, 1001, 1, [200u8; 32], &records[1]);
    store_record(&state, 1002, 2, [0x2Cu8; 32], &records[2]);
    store_record(&state, 1002, 5, [0x2Cu8; 32], &records[3]);
    let leaves: Vec<Blake2bHash> = records.iter().map(|r| record_leaf(r)).collect();
    let root = record_root(&leaves).unwrap();

    // Published at index 1003, over a slot that already held a value.
    let overwritten = Blake2bHash::from([0x5Au8; 32]);
    publish_root(&state, 1003, records.len(), overwritten.clone());
    let slot = Blake2bHasher::default().digest(&[overwritten.as_bytes(), root.as_bytes()].concat());

    for (tx_hash, expected) in [
        ([100u8; 32], vec![0]),
        ([200u8; 32], vec![1]),
        ([0x2Cu8; 32], vec![2, 3]),
    ] {
        let proofs = get_merkle_proof_impl(&state, tx_hash, 0).expect("the record is published");
        assert_eq!(proofs.len(), expected.len(), "one entry per log index");

        for (proof, k) in proofs.iter().zip(expected) {
            assert_eq!(proof.record.tx_hash, hex::encode(tx_hash));
            assert_eq!(proof.record.record, hex::encode(&records[k]));
            assert_eq!(proof.record.leaf, leaves[k]);
            assert_eq!(proof.merkle_root, root);
            assert_eq!(proof.oracle_index, 1003);

            // Tree levels, then the overwritten value as the one buffer level, end in the slot.
            let last = proof.merkle_path.last().unwrap();
            assert_eq!((&last.hash, last.left), (&overwritten, true));
            let (hashes, left) = proof
                .merkle_path
                .iter()
                .map(|node| (node.hash.clone(), node.left))
                .unzip();
            let path = MerklePath::from_sibling_hashes(hashes, left);
            assert_eq!(path.compute_root_from_hash(leaves[k].clone()), slot);
        }
    }
    let proofs = get_merkle_proof_impl(&state, [0x2Cu8; 32], 0).unwrap();
    assert_eq!(
        proofs
            .iter()
            .map(|proof| (proof.record.block_number, proof.record.log_index))
            .collect::<Vec<_>>(),
        vec![(1002, 2), (1002, 5)]
    );
}

#[tokio::test]
async fn test_merkle_root_api_endpoint() {
    let db = create_test_db();
    let state = create_test_api_state(db);

    // Nothing published yet, stored records or not.
    let response = get_merkle_root_impl(&state).unwrap();
    assert_eq!(
        (
            response.merkle_root,
            response.record_count,
            response.oracle_index
        ),
        (None, 0, None)
    );
    store_record(&state, 1000, 0, [100u8; 32], &record(1));
    store_record(&state, 1001, 1, [200u8; 32], &record(2));
    assert_eq!(get_merkle_root_impl(&state).unwrap().merkle_root, None);

    publish_root(&state, 6, 1, Blake2bHash::default());
    publish_root(&state, 7, 2, Blake2bHash::default());

    let response = get_merkle_root_impl(&state).unwrap();
    let root = record_root(&[record_leaf(&record(1)), record_leaf(&record(2))]).unwrap();
    assert_eq!(response.merkle_root, Some(root.clone()));
    assert_eq!((response.record_count, response.oracle_index), (2, Some(7)));
    let json = serde_json::to_value(&response).unwrap();
    assert_eq!(json["merkle_root"], hex::encode(root.as_bytes()));
}

#[tokio::test]
async fn test_merkle_proof_nonexistent_tx() {
    let db = create_test_db();
    let state = create_test_api_state(db);
    store_record(&state, 1000, 0, [100u8; 32], &record(1));
    publish_root(&state, 0, 1, Blake2bHash::default());

    let result = get_merkle_proof_impl(&state, [0xE7u8; 32], 0);

    assert!(result.is_err());
    let err = result.unwrap_err();
    assert!(err.to_string().contains("not found") || err.to_string().contains("NotFound"));
}

/// A proof exists only once a root committing to the record is published.
#[tokio::test]
async fn test_merkle_proof_unpublished_record() {
    let db = create_test_db();
    let state = create_test_api_state(db);
    store_record(&state, 1000, 0, [100u8; 32], &record(1));

    let error = get_merkle_proof_impl(&state, [100u8; 32], 0).unwrap_err();
    assert!(error.to_string().contains("not yet published"), "{error}");

    store_record(&state, 1001, 0, [200u8; 32], &record(2));
    publish_root(&state, 0, 1, Blake2bHash::default());
    assert!(get_merkle_proof_impl(&state, [100u8; 32], 0).is_ok());
    let error = get_merkle_proof_impl(&state, [200u8; 32], 0).unwrap_err();
    assert!(error.to_string().contains("not yet published"), "{error}");
}

// Note: Authentication tests are now handled by the HttpAuthentication middleware
// from actix-web-httpauth, which is tested by the library itself.

#[tokio::test]
async fn test_extract_tx_hash_valid() {
    let valid_hash = "0x".to_string() + &"a".repeat(64);
    let path = WebPath::from(valid_hash.clone());
    let result = extract_tx_hash(path);
    assert!(result.is_ok(), "Valid hex hash should be accepted");

    // Test without 0x prefix
    let path = WebPath::from("a".repeat(64));
    let result = extract_tx_hash(path);
    assert!(result.is_ok(), "Hash without 0x prefix should be accepted");
}

#[tokio::test]
async fn test_extract_tx_hash_invalid() {
    // Test with invalid hex
    let path = WebPath::from("invalid_hex".to_string());
    let result = extract_tx_hash(path);
    assert!(result.is_err(), "Invalid hex should be rejected");

    // Test with wrong length
    let path = WebPath::from("0x".to_string() + &"a".repeat(32));
    let result = extract_tx_hash(path);
    assert!(result.is_err(), "Wrong length hash should be rejected");
}

#[test]
fn test_validate_config_invalid_nimiq_rpc_url() {
    let mut config = valid_test_config();
    config.nimiq_rpc_url = Some("not-a-valid-url".to_string());

    let result = parse_and_validate_config(config);
    assert!(
        result.is_err(),
        "Config with invalid Nimiq RPC URL should fail validation"
    );
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("Invalid Nimiq RPC URL"));
}

#[test]
fn test_validate_config_missing_network() {
    let mut config = valid_test_config();
    config.network = None;

    let result = parse_and_validate_config(config);
    assert!(
        result.is_err(),
        "Config without network ID should fail validation"
    );
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("network is required"));
}

#[test]
fn test_validate_config_invalid_oracle_address() {
    let mut config = valid_test_config();
    config.evm_to_nimiq.evm_oracle_address = Some("0x1234".to_string()); // Too short

    let error_msg = parse_and_validate_config(config).unwrap_err().to_string();
    assert!(
        error_msg.contains("Invalid EVM oracle address"),
        "Error message should mention the invalid oracle address: {error_msg}"
    );
}

#[test]
fn test_validate_config_evm_to_nimiq_needs_only_the_oracle() {
    // The worker reads the oracle's DataForwarded logs; the bridge address is not its concern.
    let mut config = valid_test_config();
    config.evm_bridge_address = None;
    assert!(parse_and_validate_config(config.clone()).is_ok());

    // The oracle address falls back to the Nimiq->EVM worker's.
    config.evm_to_nimiq.evm_oracle_address = None;
    config.nimiq_to_evm.evm_oracle_address =
        Some("0x0000000000000000000000000000000000000001".to_string());
    assert!(parse_and_validate_config(config.clone()).is_ok());

    config.nimiq_to_evm.evm_oracle_address = None;
    let error_msg = parse_and_validate_config(config).unwrap_err().to_string();
    assert!(error_msg.contains("evm_oracle_address"), "{error_msg}");
}

#[test]
fn test_validate_config_valid() {
    let mut config = valid_test_config();
    config.oracle_transaction_retry_count = Some(3);

    let result = parse_and_validate_config(config);
    assert!(result.is_ok(), "Valid config should pass validation");
}

#[test]
fn test_validate_config_needs_both_api_credentials_or_neither() {
    // The API enforces basic auth only with both, so either alone would leave it open.
    let mut config = valid_test_config();
    config.api_username = Some("relayer".to_string());
    let error = parse_and_validate_config(config.clone())
        .unwrap_err()
        .to_string();
    assert!(error.contains("api_username and api_password"), "{error}");

    config.api_username = None;
    config.api_password = Some(Sensitive("open sesame".to_string()));
    assert!(parse_and_validate_config(config.clone()).is_err());

    config.api_username = Some("relayer".to_string());
    assert!(parse_and_validate_config(config).is_ok());
}

#[test]
fn test_oracle_transaction_retry_count_default() {
    let config = valid_test_config();

    // Test that default is 1
    let retry_count = config.oracle_transaction_retry_count.unwrap_or(1);
    assert_eq!(retry_count, 1, "Retry count should default to 1");
}

#[test]
fn test_oracle_transaction_retry_count_custom() {
    let mut config = valid_test_config();
    config.oracle_transaction_retry_count = Some(5);

    // Test that custom value is used
    let retry_count = config.oracle_transaction_retry_count.unwrap_or(1);
    assert_eq!(retry_count, 5, "Retry count should use custom value");
}

#[test]
fn test_oracle_transaction_wait() {
    let mut config = valid_test_config();
    assert_eq!(
        oracle_transaction_wait(&config).unwrap(),
        DEFAULT_ORACLE_TRANSACTION_WAIT,
        "unset, the wait is the default"
    );
    config.evm_to_nimiq.oracle_transaction_wait_secs = Some(90);
    assert_eq!(
        oracle_transaction_wait(&config).unwrap(),
        Duration::from_secs(90)
    );
    config.oracle_transaction_wait_secs = Some(60);
    assert_eq!(
        oracle_transaction_wait(&config).unwrap(),
        Duration::from_secs(60),
        "the top-level setting wins, and a minute is allowed"
    );
    config.oracle_transaction_wait_secs = Some(86_400);
    assert_eq!(
        oracle_transaction_wait(&config).unwrap(),
        Duration::from_secs(86_400),
        "and so is a day"
    );

    for refused in [0, 59, 86_401] {
        config.oracle_transaction_wait_secs = Some(refused);
        let error = parse_and_validate_config(config.clone())
            .expect_err("a wait under a minute or over a day is refused");
        assert!(
            error.to_string().contains("oracle_transaction_wait_secs"),
            "{error}"
        );
    }
}

#[test]
fn test_app_state_retry_count_default() {
    let db = create_test_db();
    let key_pair = KeyPair::generate_default_csprng();
    let private_key = key_pair.private.clone();
    let oracle_address = Address::from([1u8; 20]);
    let mut config = valid_test_config();
    config.nimiq_oracle_address = Some(oracle_address);
    config.nimiq_oracle_private_key = Some(Sensitive(hex::encode(private_key.serialize_to_vec())));
    config.oracle_transaction_retry_count = None; // Not set

    let app_state = Arc::new(AppState {
        db,
        evm_rpc_url: config.evm_rpc_url.clone().unwrap(),
        nimiq_rpc_url: config.nimiq_rpc_url.clone().unwrap().parse().unwrap(),
        nimiq_oracle_private_key: Sensitive(private_key),
        nimiq_oracle_address: config.nimiq_oracle_address.unwrap(),
        network_id: NetworkId::UnitAlbatross,
        oracle_transaction_retry_count: config.oracle_transaction_retry_count.unwrap_or(1),
        oracle_transaction_wait: DEFAULT_ORACLE_TRANSACTION_WAIT,
        records: Default::default(),
        reconciled_deep_reorgs: Default::default(),
    });

    assert_eq!(
        app_state.oracle_transaction_retry_count, 1,
        "AppState should default retry count to 1"
    );
}

#[test]
fn test_app_state_retry_count_custom() {
    let db = create_test_db();
    let key_pair = KeyPair::generate_default_csprng();
    let private_key = key_pair.private.clone();
    let oracle_address = Address::from([1u8; 20]);
    let mut config = valid_test_config();
    config.nimiq_oracle_address = Some(oracle_address);
    config.nimiq_oracle_private_key = Some(Sensitive(hex::encode(private_key.serialize_to_vec())));
    config.oracle_transaction_retry_count = Some(7); // Custom value

    let app_state = Arc::new(AppState {
        db,
        evm_rpc_url: config.evm_rpc_url.clone().unwrap(),
        nimiq_rpc_url: config.nimiq_rpc_url.clone().unwrap().parse().unwrap(),
        nimiq_oracle_private_key: Sensitive(private_key),
        nimiq_oracle_address: config.nimiq_oracle_address.unwrap(),
        network_id: NetworkId::UnitAlbatross,
        oracle_transaction_retry_count: config.oracle_transaction_retry_count.unwrap_or(1),
        oracle_transaction_wait: DEFAULT_ORACLE_TRANSACTION_WAIT,
        records: Default::default(),
        reconciled_deep_reorgs: Default::default(),
    });

    assert_eq!(
        app_state.oracle_transaction_retry_count, 7,
        "AppState should use custom retry count"
    );
}

#[test]
fn test_validate_config_nimiq_to_evm_missing_fields() {
    let mut config = valid_test_config();
    config.evm_to_nimiq.enabled = Some(false);
    config.nimiq_to_evm = NimiqToEvmSettings {
        enabled: Some(true),
        ..Default::default()
    };

    let result = parse_and_validate_config(config);
    assert!(
        result.is_err(),
        "Nimiq->EVM config should fail when fields are missing"
    );
}

fn nimiq_to_evm_only_config() -> Config {
    let mut config = valid_test_config();
    config.evm_to_nimiq.enabled = Some(false);
    config.nimiq_to_evm = NimiqToEvmSettings {
        enabled: Some(true),
        nimiq_bridge_address: None,
        evm_oracle_address: Some("0x0000000000000000000000000000000000000001".to_string()),
        evm_private_key: Some(Sensitive(
            "0000000000000000000000000000000000000000000000000000000000000001".to_string(),
        )),
        polling_interval: Some(5),
        max_headers_per_submit: Some(16),
        ..Default::default()
    };
    config
}

#[test]
fn test_validate_config_nimiq_to_evm_only_valid() {
    // The worker only submits headers, so the oracle address and its owner key are all it needs.
    let result = parse_and_validate_config(nimiq_to_evm_only_config());
    assert!(result.is_ok(), "Nimiq->EVM only config should validate");
}

#[test]
fn test_validate_config_nimiq_to_evm_needs_a_header_per_submission() {
    let mut config = nimiq_to_evm_only_config();
    config.nimiq_to_evm.max_headers_per_submit = Some(0);

    let result = parse_and_validate_config(config);
    assert!(
        result.is_err(),
        "Nimiq->EVM config should fail when a submission may carry no header"
    );

    // A submitMany of more than 128 headers would not fit in a Polygon block.
    let mut config = nimiq_to_evm_only_config();
    config.nimiq_to_evm.max_headers_per_submit = Some(129);
    assert!(parse_and_validate_config(config).is_err());
}

#[test]
fn test_config_still_loads_with_the_removed_nimiq_to_evm_keys() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("config.toml");
    std::fs::write(
        &path,
        "[nimiq_to_evm]\n\
         enabled = false\n\
         start_block = 100\n\
         oracle_retry_count = 3\n\
         oracle_retry_delay_secs = 5\n",
    )
    .unwrap();
    let config = load_config(&path).expect("the removed keys are accepted");
    assert!(config.nimiq_to_evm.start_block.is_some());

    // Any other unknown key is still an error.
    std::fs::write(&path, "[nimiq_to_evm]\nenabled = false\nstart_blok = 100\n").unwrap();
    assert!(load_config(&path).is_err());
}

#[test]
fn test_confirmation_blocks_is_refused_whichever_worker_runs() {
    let mut config = nimiq_to_evm_only_config();
    config.evm_to_nimiq.confirmation_blocks = Some(serde::de::IgnoredAny);
    let error = parse_and_validate_config(config).unwrap_err();
    assert!(error.to_string().contains("no longer read"), "{error}");

    let mut config = valid_test_config();
    config.nimiq_to_evm.nimiq_bridge_address = Some(Address::from([2u8; 20]));
    config.evm_to_nimiq.confirmation_blocks = Some(serde::de::IgnoredAny);
    let error = parse_oracle_verifier_config(config).unwrap_err();
    assert!(error.to_string().contains("no longer read"), "{error}");
}

#[test]
fn test_oracle_verifier_config_reuses_the_relay_settings() {
    // Everything the verifier needs is already in the file for the relay workers; only the block
    // to start scanning burns from is its own.
    let mut config = valid_test_config();
    config.nimiq_to_evm.nimiq_bridge_address = Some(Address::from([2u8; 20]));
    config.nimiq_to_evm.evm_oracle_address =
        Some("0x0000000000000000000000000000000000000001".to_string());
    config.oracle_verifier.burns_from_block = Some(50_000_000);
    config.oracle_verifier.watch_interval = Some(300);
    config.oracle_verifier.reviewed_nimiq_oracle_indices = vec![13, 12, 13];
    config.oracle_verifier.reviewed_evm_configuration_block = Some(50_000_100);
    config.oracle_verifier.reviewed_nimiq_configuration_block = Some(7_000);

    let verifier_config = parse_oracle_verifier_config(config).expect("config should validate");

    assert_eq!(
        verifier_config.nimiq_bridge_address,
        Address::from([2u8; 20])
    );
    assert_eq!(
        verifier_config.evm_oracle_address,
        "0x0000000000000000000000000000000000000001"
            .parse::<EthAddress>()
            .unwrap()
    );
    assert_eq!(verifier_config.burns_from_block, 50_000_000);
    assert_eq!(
        verifier_config.watch_interval,
        Some(std::time::Duration::from_secs(300))
    );
    assert_eq!(
        verifier_config.reviewed_nimiq_oracle_indices,
        [12, 13].into()
    );
    assert_eq!(
        verifier_config.reviewed_evm_configuration_block,
        Some(50_000_100)
    );
    assert_eq!(
        verifier_config.reviewed_nimiq_configuration_block,
        Some(7_000)
    );
}

#[test]
fn test_oracle_verifier_serves_metrics_only_where_it_is_told_to_and_while_watching() {
    let metrics_address = |port, bind_address: Option<&str>, watch_interval| {
        let mut config = valid_test_config();
        config.nimiq_to_evm.nimiq_bridge_address = Some(Address::from([2u8; 20]));
        config.nimiq_to_evm.evm_oracle_address =
            Some("0x0000000000000000000000000000000000000001".to_string());
        config.oracle_verifier.burns_from_block = Some(1);
        config.oracle_verifier.watch_interval = watch_interval;
        config.oracle_verifier.metrics_port = port;
        config.oracle_verifier.metrics_bind_address = bind_address.map(str::to_string);
        parse_oracle_verifier_config(config).map(|config| config.metrics_address)
    };

    assert_eq!(metrics_address(None, None, Some(300)).unwrap(), None);
    // Unauthenticated, so on this machine only unless told otherwise.
    assert_eq!(
        metrics_address(Some(9464), None, Some(300)).unwrap(),
        Some("127.0.0.1:9464".parse().unwrap())
    );
    assert_eq!(
        metrics_address(Some(9464), Some("::1"), Some(300)).unwrap(),
        Some("[::1]:9464".parse().unwrap())
    );

    let error = metrics_address(Some(9464), Some("localhost"), Some(300)).unwrap_err();
    assert!(
        error.to_string().contains("metrics_bind_address"),
        "{error}"
    );
    // A single run exits before anything could read them.
    let error = metrics_address(Some(9464), None, None).unwrap_err();
    assert!(error.to_string().contains("watch_interval"), "{error}");
}

#[test]
fn test_oracle_verifier_config_falls_back_to_the_relay_start_block() {
    let mut config = valid_test_config();
    config.nimiq_to_evm.nimiq_bridge_address = Some(Address::from([2u8; 20]));
    config.nimiq_to_evm.evm_oracle_address =
        Some("0x0000000000000000000000000000000000000001".to_string());
    config.evm_to_nimiq.start_block = Some(1_234);

    let verifier_config = parse_oracle_verifier_config(config).expect("config should validate");

    assert_eq!(verifier_config.burns_from_block, 1_234);
    assert_eq!(
        verifier_config.watch_interval, None,
        "without watch_interval the verifier runs a single round and exits"
    );
    assert!(verifier_config.reviewed_nimiq_oracle_indices.is_empty());
    // Until someone says so, no configuration change has been reviewed.
    assert_eq!(verifier_config.reviewed_evm_configuration_block, None);
    assert_eq!(verifier_config.reviewed_nimiq_configuration_block, None);
}

#[test]
fn test_oracle_verifier_config_requires_a_start_block() {
    // Scanning from an arbitrary block would miss burns an early attested root commits to and
    // report honest entries as unexplained, so the verifier refuses to guess.
    let mut config = valid_test_config();
    config.nimiq_to_evm.nimiq_bridge_address = Some(Address::from([2u8; 20]));
    config.nimiq_to_evm.evm_oracle_address =
        Some("0x0000000000000000000000000000000000000001".to_string());

    assert!(
        parse_oracle_verifier_config(config).is_err(),
        "verifier config without any start block should fail validation"
    );
}

#[test]
fn test_oracle_verifier_config_requires_the_bridge_and_oracle_addresses() {
    let mut config = valid_test_config();
    config.oracle_verifier.burns_from_block = Some(1);

    assert!(
        parse_oracle_verifier_config(config).is_err(),
        "verifier config without the Nimiq bridge and EVM oracle addresses should fail validation"
    );
}

#[test]
fn test_get_relay_status_impl() {
    let db = create_test_db();
    db.create_regular_table(&NimiqRelayProgressTable);
    db.create_regular_table(&DeepReorgAlarmTable);
    db.create_regular_table(&EvmBlockCursorTable);
    db.create_regular_table(&EvmFinalityProgressTable);

    let state = ApiState::new(db);

    // Before the worker's first check there is nothing to report.
    let status = get_relay_status_impl(&state).unwrap();
    assert!(status["submitted_height"].is_null());
    assert!(status["nimiq_macro_height"].is_null());
    assert!(status["backlog"].is_null());
    assert!(status["header_interval"].is_null());
    for key in [
        "evm_scanned_block",
        "evm_finality_read_at",
        "evm_latest_block",
        "evm_final_block",
        "evm_finality_lag",
        "evm_finality_stalled",
    ] {
        assert!(status[key].is_null(), "{key}");
    }
    assert_eq!(status["deep_reorg_alarms"], serde_json::json!([]));

    {
        let mut txn = state.db.write_transaction();
        txn.put(
            &NimiqRelayProgressTable,
            &(),
            &NimiqRelayProgress {
                oracle: [1; 20],
                network_id: 24,
                header_interval: 60,
                submitted_height: 3_456_210,
                nimiq_macro_height: 3_456_390,
            },
        );
        txn.put(&EvmBlockCursorTable, &(), &9_870_000u64);
        txn.put(
            &EvmFinalityProgressTable,
            &(),
            &EvmFinalityProgress {
                read_at: 1_764_892_800,
                latest_block: 9_870_420,
                final_block: 9_870_100,
                stalled: true,
            },
        );
        txn.commit();
    }

    let status = get_relay_status_impl(&state).unwrap();
    assert_eq!(status["submitted_height"], 3_456_210);
    assert_eq!(status["nimiq_macro_height"], 3_456_390);
    assert_eq!(status["backlog"], 3);
    assert_eq!(status["header_interval"], 60);
    assert_eq!(status["evm_scanned_block"], 9_870_000);
    assert_eq!(status["evm_finality_read_at"], 1_764_892_800);
    assert_eq!(status["evm_latest_block"], 9_870_420);
    assert_eq!(status["evm_final_block"], 9_870_100);
    assert_eq!(status["evm_finality_lag"], 320);
    assert_eq!(status["evm_finality_stalled"], true);
}

#[test]
fn test_relay_status_reports_every_deep_reorg_alarm() {
    let db = create_test_db();
    db.create_regular_table(&NimiqRelayProgressTable);
    db.create_regular_table(&DeepReorgAlarmTable);
    db.create_regular_table(&EvmBlockCursorTable);
    db.create_regular_table(&EvmFinalityProgressTable);
    let state = ApiState::new(db);
    {
        let mut txn = state.db.write_transaction();
        for (block, byte) in [(1_072u64, 0xb0), (998, 0xa0)] {
            txn.put(
                &DeepReorgAlarmTable,
                &block,
                &DeepReorgAlarm {
                    processed_hash: [byte; 32],
                    current_hash: [byte + 1; 32],
                },
            );
        }
        txn.commit();
    }

    let status = get_relay_status_impl(&state).unwrap();
    assert_eq!(
        status["deep_reorg_alarms"],
        serde_json::json!([
            {
                "block": 998,
                "processed_hash": format!("0x{}", "a0".repeat(32)),
                "current_hash": format!("0x{}", "a1".repeat(32)),
            },
            {
                "block": 1_072,
                "processed_hash": format!("0x{}", "b0".repeat(32)),
                "current_hash": format!("0x{}", "b1".repeat(32)),
            },
        ])
    );
}

#[test]
fn test_validate_config_needs_reconciled_deep_reorgs_to_be_hashes() {
    let mut config = valid_test_config();
    config.evm_to_nimiq.reconciled_deep_reorgs =
        vec![format!("0x{}", "ab".repeat(32)), "cd".repeat(32)];
    assert!(parse_and_validate_config(config.clone()).is_ok());

    for wrong in [
        "1072".to_string(),
        format!("0x{}", "ab".repeat(31)),
        "0xzz".into(),
    ] {
        config.evm_to_nimiq.reconciled_deep_reorgs = vec![wrong.clone()];
        let error = parse_and_validate_config(config.clone())
            .unwrap_err()
            .to_string();
        assert!(error.contains("reconciled_deep_reorgs"), "{wrong}: {error}");
    }
}
