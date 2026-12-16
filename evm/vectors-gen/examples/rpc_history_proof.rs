//! A lock proved through core-rs's own RPC handlers: what `getTransactionHistoryProof` and
//! `getRawMacroHeader` serve for a lock to a bridge account, against two checkpoint blocks and the
//! election block of its epoch.
//!
//! The chain runs under core-rs's unit-test policy and network, unlike the other vectors, so it is
//! short enough to produce in full. It is produced with a seeded RNG, so rerunning writes an
//! identical file.

use std::{path::PathBuf, str::FromStr, time::Duration};

use bridge_vectors_gen::{
    evm_address, lock_data, source, write, EVM_BRIDGE, EVM_CHAIN_ID, EVM_DESTINATION,
};
use clap::Parser;
use nimiq_block::Block;
use nimiq_blockchain::Blockchain;
use nimiq_blockchain_interface::{AbstractBlockchain, PushResult};
use nimiq_hash::{Blake2bHash, Hash};
use nimiq_keys::{Address, KeyPair, PrivateKey};
use nimiq_mmr::mmr::proof::Proof;
use nimiq_primitives::{
    account::AccountType,
    coin::Coin,
    networks::NetworkId,
    policy::{upgrades, Policy, TEST_POLICY},
};
use nimiq_rpc_interface::{blockchain::BlockchainInterface, types::HistoryProofData};
use nimiq_rpc_server::dispatchers::BlockchainDispatcher;
use nimiq_serde::{Deserialize, Serialize};
use nimiq_test_utils::{
    block_production::TemporaryBlockProducer,
    blockchain::{sign_macro_block, REWARD_KEY},
    test_rng,
};
use nimiq_transaction::{
    account::htlc_contract::{AnyHash, AnyHash32, HashType},
    bridge_contract::{AddressFormat, ChainConfig, Endianness, ValidationOp, ValidationProgram},
    historic_transaction::HistoricTransaction,
    SignatureProof, Transaction,
};
use nimiq_transaction_builder::TransactionBuilder;
use rand::rngs::StdRng;
use serde_json::json;

const GENERATOR: &str = "evm/vectors-gen/examples/rpc_history_proof.rs";
const NETWORK: NetworkId = NetworkId::UnitAlbatross;
const LOCK_NONCE: u64 = 1;
const LOCK_AMOUNT: u64 = 12_345;
const LOCK_FEE: u64 = 0;

/// Writes rpc-history-proof.json.
#[derive(Parser)]
struct Args {
    /// Directory for rpc-history-proof.json (the EVM bridge's tests).
    bridge_dir: PathBuf,
}

fn funds() -> KeyPair {
    KeyPair::from(PrivateKey::from_str(REWARD_KEY).unwrap())
}

fn chain_config() -> ChainConfig {
    ChainConfig {
        chain_id: 1,
        hash_function: AnyHash::Blake2b(AnyHash32::default()),
        address_format: AddressFormat::Nimiq,
        endianness: Endianness::LittleEndian,
        block_time: Duration::from_secs(60),
        validation_program: ValidationProgram::new(vec![
            ValidationOp::PushConst(0),
            ValidationOp::LoadAddress,
            ValidationOp::Store("target_address".to_string()),
        ]),
        max_proof_depth: 64,
        // The EVM bridge, whose burns this bridge would release.
        source_contract: evm_address(EVM_BRIDGE).to_vec(),
    }
}

fn lock_tx(bridge: &Address, validity_start_height: u32) -> Transaction {
    let sender = funds();
    let mut tx = Transaction::new_extended(
        Address::from(&sender.public),
        AccountType::Basic,
        vec![],
        bridge.clone(),
        AccountType::Bridge,
        lock_data(LOCK_NONCE),
        Coin::from_u64_unchecked(LOCK_AMOUNT),
        Coin::from_u64_unchecked(LOCK_FEE),
        validity_start_height,
        NETWORK,
    );
    tx.proof = SignatureProof::from_ed25519(sender.public, sender.sign(&tx.serialize_content()))
        .serialize_to_vec();
    tx
}

/// Produces and pushes the next block with a seeded RNG.
fn push_block(
    node: &TemporaryBlockProducer,
    transactions: Vec<Transaction>,
    rng: &mut StdRng,
) -> Block {
    let blockchain = node.blockchain.upgradable_read();
    let timestamp = blockchain.timestamp() + Policy::BLOCK_SEPARATION_TIME;
    let block = if Policy::is_macro_block_at(blockchain.block_number() + 1) {
        assert!(
            transactions.is_empty(),
            "macro block: its transactions would be dropped"
        );
        let proposal = node
            .producer
            .next_macro_block_proposal_with_rng(&blockchain, timestamp, 0, vec![], None, rng)
            .unwrap();
        Block::Macro(sign_macro_block(
            &node.producer.voting_key,
            proposal.header,
            proposal.body,
        ))
    } else {
        Block::Micro(
            node.producer
                .next_micro_block_with_rng(
                    &blockchain,
                    timestamp,
                    vec![],
                    transactions,
                    vec![],
                    None,
                    rng,
                )
                .unwrap(),
        )
    };
    assert_eq!(
        Blockchain::push(blockchain, block.clone()),
        Ok(PushResult::Extended)
    );
    block
}

/// Checks a served proof the way the EVM verifier does: from the served bytes and the block's
/// `history_root` only.
fn assert_proof_verifies(proof: &HistoryProofData, tx_hash: &Blake2bHash, block: &Block) {
    let hist_tx = HistoricTransaction::deserialize_from_vec(
        &hex::decode(&proof.historic_transaction).unwrap(),
    )
    .unwrap();
    assert_eq!(&Blake2bHash::from(hist_tx.tx_hash()), tx_hash);

    let mmr_proof = Proof {
        mmr_size: proof.mmr_size as usize,
        nodes: proof.nodes.clone(),
    };
    assert_eq!(
        mmr_proof.verify(
            block.history_root(),
            &[(proof.leaf_index as usize, &hist_tx)]
        ),
        Ok(true)
    );
}

// Nothing here runs concurrently: blocks are produced synchronously and each RPC handler is
// awaited in turn, so one thread is enough.
#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args = Args::parse();
    let policy = Policy::get_or_init(TEST_POLICY);
    assert_eq!(
        policy.genesis_block_number,
        TEST_POLICY.genesis_block_number
    );

    let node =
        TemporaryBlockProducer::new_with_protocol_version(upgrades::v3::BRIDGE_ORACLE_CONTRACTS);
    let dispatcher = BlockchainDispatcher::new(node.blockchain.clone().into());
    let height = || node.blockchain.read().block_number();
    let mut rng = test_rng(true);

    let owner = funds();
    let create_oracle = TransactionBuilder::new_create_oracle(
        &funds(),
        Address::from(&owner.public),
        4,
        HashType::Blake2b,
        Coin::from_u64_unchecked(4 * Policy::ORACLE_SLOT_DEPOSIT),
        Coin::ZERO,
        height(),
        NETWORK,
    )
    .unwrap();
    let create_bridge = TransactionBuilder::new_create_bridge(
        &funds(),
        Address::from(&owner.public),
        create_oracle.recipient.clone(),
        1,
        chain_config(),
        Coin::from_u64_unchecked(10_000),
        Coin::ZERO,
        height(),
        NETWORK,
    )
    .unwrap();
    let bridge = create_bridge.recipient.clone();
    push_block(&node, vec![create_oracle], &mut rng);
    push_block(&node, vec![create_bridge], &mut rng);

    let lock = lock_tx(&bridge, height());
    let lock_hash: Blake2bHash = lock.hash();
    let lock_block = push_block(&node, vec![lock.clone()], &mut rng);

    let election = Policy::election_block_after(lock_block.block_number());
    while height() < election {
        push_block(&node, vec![], &mut rng);
    }

    let first_checkpoint = Policy::macro_block_after(lock_block.block_number());
    let mut proofs = vec![];
    for macro_number in [
        first_checkpoint,
        first_checkpoint + Policy::blocks_per_batch(),
        election,
    ] {
        let block = node
            .blockchain
            .read()
            .chain_store
            .get_block_at(macro_number, false, None)
            .unwrap();
        let proof = dispatcher
            .get_transaction_history_proof(lock_hash.clone(), macro_number)
            .await
            .unwrap()
            .data;
        assert_proof_verifies(&proof, &lock_hash, &block);

        let raw_header = dispatcher
            .get_raw_macro_header(macro_number)
            .await
            .unwrap()
            .data;
        assert_eq!(
            hex::decode(&raw_header).unwrap().hash::<Blake2bHash>(),
            block.hash()
        );

        proofs.push(json!({
            "macroBlockNumber": macro_number,
            "blockHash": format!("0x{}", block.hash().to_hex()),
            "historyRoot": format!("0x{}", block.history_root().to_hex()),
            "rawMacroHeader": format!("0x{raw_header}"),
            "response": serde_json::to_value(&proof).unwrap(),
        }));
    }

    let vector = json!({
        "source": source(GENERATOR),
        "networkId": NETWORK as u8,
        "nimiqBridge": format!("0x{}", bridge.to_hex()),
        "lock": {
            "transactionHash": format!("0x{}", lock_hash.to_hex()),
            "expected": {
                "blockNumber": lock_block.block_number(),
                "blockTime": lock_block.timestamp(),
                "sender": format!("0x{}", lock.sender.to_hex()),
                "recipient": format!("0x{}", bridge.to_hex()),
                "value": LOCK_AMOUNT,
                "fee": LOCK_FEE,
                "validityStartHeight": lock.validity_start_height,
                "networkId": NETWORK as u8,
                "nonce": LOCK_NONCE,
                "destination": format!("0x{EVM_DESTINATION}"),
                "evmChainId": EVM_CHAIN_ID,
                "evmBridge": format!("0x{EVM_BRIDGE}"),
            },
        },
        "proofs": proofs,
    });
    write(&args.bridge_dir, "rpc-history-proof.json", &vector);
}
