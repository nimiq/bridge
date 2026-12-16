//! Golden vectors for the lock direction (Nimiq -> EVM).
//! Everything is produced by core-rs itself, pinned in Cargo.lock, so the EVM verifier and parser
//! can be checked byte for byte:
//!
//! * macro headers: the 371-byte content serialization whose Blake2b hash is the block hash,
//!   around two testnet election heights;
//! * historic transactions: the leaf preimages of Nimiq's history tree, accepted and rejected;
//! * history-tree (MMR) roots and `HistoryTreeProof`s at several sizes and leaf positions,
//!   including proofs against an earlier (checkpoint) state of the tree;
//! * headers that carry each tree's root as their `history_root`;
//! * a fuzz corpus: mutants of those locks and proofs, each with core-rs's verdict.
//!
//! The output is deterministic: rerunning produces identical files.

mod corpus;

use std::{io::Write, num::NonZeroU8, path::PathBuf};

use base64::prelude::{Engine, BASE64_URL_SAFE_NO_PAD};

use bridge_vectors_gen::{
    evm_address, hex0x, lock_data, source, write, EVM_BRIDGE, EVM_CHAIN_ID, EVM_DESTINATION,
};
use clap::Parser;
use corpus::ProofBase;

use nimiq_block::MacroHeader;
use nimiq_hash::{
    Blake2bHash, Blake2bHasher, Hash, HashOutput, Hasher, SerializeContent, Sha256Hash,
};
use nimiq_keys::{
    multisig::{
        commitment::{CommitmentPair, Nonce},
        CommitmentsBuilder, MUSIG2_PARAMETER_V,
    },
    Address, ES256PublicKey, ES256Signature, KeyPair, PrivateKey, PublicKey, Signature,
};
use nimiq_mmr::{
    hash::Hash as MmrHash,
    mmr::{proof::Proof, MerkleMountainRange},
    store::memory::MemoryStore,
};
use nimiq_primitives::{
    account::AccountType,
    coin::Coin,
    networks::NetworkId,
    policy::{Policy, TESTNET_POLICY},
};
use nimiq_serde::Serialize;
use nimiq_transaction::{
    historic_transaction::{HistoricTransaction, HistoricTransactionData, RewardEvent},
    history_proof::HistoryTreeProof,
    ExecutedTransaction, SignatureProof, Transaction,
};
use nimiq_vrf::VrfSeed;
use nimiq_wallet::MultiSigAccount;
use p256::ecdsa::{signature::Signer, Signature as P256Signature, SigningKey};
use serde_json::{json, Value};

// --- The world the vectors live in -----------------------------------------------------------

// Batch and epoch lengths, the genesis block number and election heights come from core-rs's
// testnet policy, installed at the start of `main`. Testnet's genesis block number is not a
// multiple of the epoch length, so the EVM oracle counts election blocks from its anchor.
const NETWORK: NetworkId = NetworkId::TestAlbatross;
/// The protocol version the bridge requires (v3 activates the bridge and oracle contracts).
const VERSION: u16 = 3;
/// Macro block timestamps advance one batch (60 blocks of 1 s) per header.
const BASE_TIMESTAMP_MS: u64 = 1_790_000_000_000;

const GENERATOR: &str = "evm/vectors-gen";

/// The leaf counts of the bridge vectors' trees. 1: a lone peak. 2, 3, 7, 11: last leaves that are
/// their own peak, and leaves left of several (pre-bagged) peaks. 8, 16: a single perfect peak.
const TREE_SIZES: [usize; 7] = [1, 2, 3, 7, 8, 11, 16];
/// The leaves the 16-leaf tree proves against its 11-leaf state.
const CHECKPOINT_LEAVES: [usize; 3] = [0, 7, 10];

const LOCK_FEE: u64 = 138;
const SENDER_KEY: [u8; 32] = [0x11; 32];
const OTHER_RECIPIENT: [u8; 20] = [0x22; 20];

// --- Helpers -----------------------------------------------------------------------------------

/// An election block on testnet: genesis + 10 epochs.
fn anchor_height() -> u32 {
    Policy::genesis_block_number() + 10 * Policy::blocks_per_epoch()
}

/// A deterministic hash, distinct for each `(label, n)`, for header fields the tests do not
/// interpret (parent hash, state root, diff root, interlink, and the roots of headers that carry
/// no tree). The values only need to be stable across runs and different from each other.
fn placeholder_hash(label: &str, n: u64) -> Blake2bHash {
    let mut hasher = Blake2bHasher::default();
    hasher.write_all(label.as_bytes()).unwrap();
    hasher.write_all(&n.to_be_bytes()).unwrap();
    hasher.finish()
}

fn sign(tx: &mut Transaction, key: &KeyPair) {
    let signature = key.sign(&tx.serialize_content());
    tx.proof = SignatureProof::from_ed25519(key.public, signature).serialize_to_vec();
}

/// The header's content serialization: the bytes whose Blake2b hash is the block hash, and what
/// the EVM oracle stores (371 bytes from v2 on). It is not `serialize_to_vec`, which is the full
/// encoding of the header and includes the interlink itself rather than its hash.
fn serialized_header_content(header: &MacroHeader) -> Vec<u8> {
    let mut out = Vec::new();
    SerializeContent::serialize_content::<_, Blake2bHash>(header, &mut out).unwrap();
    out
}

/// A synthetic but fully core-rs-serialized macro header.
fn macro_header(
    version: u16,
    height: u32,
    parent_election_hash: Blake2bHash,
    history_root: Blake2bHash,
) -> MacroHeader {
    let batches = Policy::batch_at(height) - Policy::batch_at(anchor_height());
    MacroHeader {
        network: NETWORK,
        version,
        block_number: height,
        round: 0,
        timestamp: BASE_TIMESTAMP_MS + 60_000 * batches as u64,
        parent_hash: placeholder_hash("micro-block", u64::from(height - 1)),
        parent_election_hash,
        interlink: Policy::is_election_block_at(height)
            .then(|| vec![placeholder_hash("interlink", u64::from(height))]),
        seed: VrfSeed::default(),
        extra_data: vec![],
        state_root: placeholder_hash("state-root", u64::from(height)),
        body_root: Default::default(),
        diff_root: placeholder_hash("diff-root", u64::from(height)),
        history_root,
        validators: None,
        next_batch_initial_punished_set: Default::default(),
        cached_hash: None,
    }
}

fn header_json(header: &MacroHeader) -> Value {
    let content = serialized_header_content(header);
    json!({
        "height": header.block_number,
        "version": header.version,
        "timestamp": header.timestamp,
        "isElection": Policy::is_election_block_at(header.block_number),
        "parentElectionHash": format!("0x{}", header.parent_election_hash.to_hex()),
        "historyRoot": format!("0x{}", header.history_root.to_hex()),
        "length": content.len(),
        "content": hex0x(&content),
        "blockHash": format!("0x{}", header.hash().to_hex()),
    })
}

// --- Historic transactions ---------------------------------------------------------------------

struct Case {
    name: &'static str,
    accept: bool,
    reason: &'static str,
    hist: HistoricTransaction,
    expected: Value,
}

fn succeeded(tx: Transaction) -> HistoricTransactionData {
    HistoricTransactionData::Basic(ExecutedTransaction::Ok(tx))
}

/// The fields the EVM parser must extract from an accepted lock.
fn lock_expected(tx: &Transaction, nonce: u64) -> Value {
    json!({
        "sender": format!("0x{}", tx.sender.to_hex()),
        "recipient": format!("0x{}", tx.recipient.to_hex()),
        "value": u64::from(tx.value),
        "fee": u64::from(tx.fee),
        "validityStartHeight": tx.validity_start_height,
        "networkId": tx.network_id as u8,
        "nonce": nonce,
        "destination": format!("0x{EVM_DESTINATION}"),
        "evmChainId": EVM_CHAIN_ID,
        "evmBridge": format!("0x{EVM_BRIDGE}"),
    })
}

fn historic(block_number: u32, data: HistoricTransactionData) -> HistoricTransaction {
    HistoricTransaction {
        network_id: NETWORK,
        block_number,
        block_time: BASE_TIMESTAMP_MS + u64::from(block_number - anchor_height()) * 1_000,
        data,
    }
}

/// An Extended transfer from `sender` to the bridge address, unsigned, with validity start height
/// `height + nonce`.
fn unsigned_lock(
    sender: Address,
    bridge: &Address,
    height: u32,
    nonce: u64,
    value: u64,
    data: Vec<u8>,
    recipient_type: AccountType,
) -> Transaction {
    Transaction::new_extended(
        sender,
        AccountType::Basic,
        vec![],
        bridge.clone(),
        recipient_type,
        data,
        Coin::try_from(value).unwrap(),
        Coin::try_from(LOCK_FEE).unwrap(),
        height + nonce as u32,
        NETWORK,
    )
}

/// [`unsigned_lock`] from `key`, signed with Ed25519.
fn lock(
    key: &KeyPair,
    bridge: &Address,
    height: u32,
    nonce: u64,
    value: u64,
    data: Vec<u8>,
    recipient_type: AccountType,
) -> Transaction {
    let mut tx = unsigned_lock(
        Address::from(&key.public),
        bridge,
        height,
        nonce,
        value,
        data,
        recipient_type,
    );
    sign(&mut tx, key);
    tx
}

fn cases(key: &KeyPair) -> (Address, Vec<Case>) {
    let sender = Address::from(&key.public);
    let height = anchor_height() + 7;

    // The bridge's own creation transaction: addressed to the bridge and successful, so only
    // `flags == 0` keeps it from being read as a lock.
    let mut creation = Transaction::new_contract_creation(
        sender.clone(),
        AccountType::Basic,
        vec![],
        AccountType::Bridge,
        vec![0xc0; 48],
        Coin::try_from(1_000).unwrap(),
        Coin::try_from(LOCK_FEE).unwrap(),
        height,
        NETWORK,
    );
    sign(&mut creation, key);
    let bridge = creation.recipient.clone();

    let lock1 = lock(
        key,
        &bridge,
        height,
        1,
        12_345_678,
        lock_data(1),
        AccountType::Bridge,
    );
    let lock2 = lock(
        key,
        &bridge,
        height,
        2,
        100_000,
        lock_data(2),
        AccountType::Bridge,
    );
    let failed_txn = lock(
        key,
        &bridge,
        height,
        3,
        5_000,
        lock_data(3),
        AccountType::Bridge,
    );

    // 28-byte data (nonce ++ destination): the older lock format, which does not name the EVM
    // chain and bridge contract that may mint the lock.
    let mut old_data = 4u64.to_be_bytes().to_vec();
    old_data.extend_from_slice(&evm_address(EVM_DESTINATION));
    let old_format = lock(
        key,
        &bridge,
        height,
        4,
        5_000,
        old_data,
        AccountType::Bridge,
    );

    // Extended, to the bridge address, but with recipient type Basic: a transfer made before the
    // bridge existed. Backed, but not mintable.
    let basic_recipient = lock(
        key,
        &bridge,
        height,
        5,
        5_000,
        lock_data(5),
        AccountType::Basic,
    );

    let mut basic_format = Transaction::new_basic(
        sender.clone(),
        bridge.clone(),
        Coin::try_from(5_000).unwrap(),
        Coin::try_from(LOCK_FEE).unwrap(),
        height + 6,
        NETWORK,
    );
    sign(&mut basic_format, key);

    let mut transfer = Transaction::new_basic(
        sender.clone(),
        Address::from(OTHER_RECIPIENT),
        Coin::try_from(777).unwrap(),
        Coin::try_from(LOCK_FEE).unwrap(),
        height + 8,
        NETWORK,
    );
    sign(&mut transfer, key);

    let reward = HistoricTransactionData::Reward(RewardEvent {
        validator_address: Address::from([0x33; 20]),
        reward_address: bridge.clone(),
        value: Coin::try_from(4_200).unwrap(),
    });

    let cases = vec![
        Case {
            name: "lock",
            accept: true,
            reason: "",
            expected: lock_expected(&lock1, 1),
            hist: historic(height + 1, succeeded(lock1)),
        },
        Case {
            name: "bridge_creation",
            accept: false,
            reason: "flags != 0 (contract creation)",
            expected: json!(null),
            hist: historic(height, succeeded(creation)),
        },
        Case {
            name: "reward_inherent",
            accept: false,
            reason: "not HistoricTransactionData::Basic",
            expected: json!(null),
            hist: historic(height + 2, reward),
        },
        Case {
            name: "basic_format",
            accept: false,
            reason: "transaction format is Basic, not Extended",
            expected: json!(null),
            hist: historic(height + 6, succeeded(basic_format)),
        },
        Case {
            name: "failed_lock",
            accept: false,
            reason: "ExecutedTransaction::Err",
            expected: json!(null),
            hist: historic(
                height + 3,
                HistoricTransactionData::Basic(ExecutedTransaction::Err(failed_txn)),
            ),
        },
        Case {
            name: "lock_28_byte_data",
            accept: false,
            reason: "recipient_data is not exactly 56 bytes",
            expected: json!(null),
            hist: historic(height + 4, succeeded(old_format)),
        },
        Case {
            name: "lock_recipient_type_basic",
            accept: false,
            reason: "recipient_type is not Bridge",
            expected: json!(null),
            hist: historic(height + 5, succeeded(basic_recipient)),
        },
        Case {
            name: "lock_2",
            accept: true,
            reason: "",
            expected: lock_expected(&lock2, 2),
            hist: historic(height + 2, succeeded(lock2)),
        },
        Case {
            name: "transfer_elsewhere",
            accept: false,
            reason: "transaction format is Basic, not Extended",
            expected: json!(null),
            hist: historic(height + 8, succeeded(transfer)),
        },
    ];
    (bridge, cases)
}

// --- Locks from every kind of wallet -----------------------------------------------------------

// Every lock in `cases` is signed with Ed25519: a 98-byte proof whose length takes one LEB128
// byte. These are signed by the other wallets Nimiq has, and core-rs verifies each one.

const ES256_KEY: [u8; 32] = [0x44; 32];
const WEBAUTHN_KEY: [u8; 32] = [0x55; 32];
const MULTISIG_KEYS: [[u8; 32]; 3] = [[0x66; 32], [0x77; 32], [0x88; 32]];
/// The host whose passkey signs the WebAuthn lock: its SHA-256 is the RP ID.
const WEBAUTHN_HOST: &str = "hub.nimiq.com";

fn es256_key(secret: &[u8; 32]) -> (SigningKey, ES256PublicKey) {
    let key = SigningKey::from_slice(secret).unwrap();
    let public =
        ES256PublicKey::from_bytes(key.verifying_key().to_sec1_point(true).as_bytes()).unwrap();
    (key, public)
}

/// The deterministic (RFC 6979) ES256 signature of `data`, which p256 hashes with SHA-256.
fn es256_sign(key: &SigningKey, data: &[u8]) -> Signature {
    let signature: P256Signature = key.sign(data);
    Signature::ES256(ES256Signature::from_bytes(signature.to_bytes().as_slice()).unwrap())
}

/// The lock `unsigned` builds for a sender, signed by one kind of wallet.
type SignLock = fn(&dyn Fn(Address) -> Transaction) -> Transaction;

/// An ES256 signature of the transaction itself, without WebAuthn: 99 bytes.
fn es256_lock(unsigned: &dyn Fn(Address) -> Transaction) -> Transaction {
    let (key, public) = es256_key(&ES256_KEY);
    let mut tx = unsigned(Address::from(&public));
    let signature = es256_sign(&key, &tx.serialize_content());
    tx.proof = SignatureProof::from(PublicKey::ES256(public), signature, None).serialize_to_vec();
    tx
}

/// A passkey's signature, as a browser makes it: the authenticator signs authenticatorData ++
/// SHA-256(clientDataJSON), whose challenge is the transaction's Blake2b hash.
fn webauthn_lock(unsigned: &dyn Fn(Address) -> Transaction) -> Transaction {
    let (key, public) = es256_key(&WEBAUTHN_KEY);
    let mut tx = unsigned(Address::from(&public));
    let content = tx.serialize_content();
    let challenge: Blake2bHash = content.as_slice().hash();
    let client_data_json = format!(
        r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://{WEBAUTHN_HOST}","crossOrigin":false}}"#,
        BASE64_URL_SAFE_NO_PAD.encode(challenge.as_slice())
    );
    let rp_id: Sha256Hash = WEBAUTHN_HOST.hash();
    let mut authenticator_data = rp_id.as_slice().to_vec();
    // Flags: user present and verified. Then the signature counter, 0.
    authenticator_data.extend_from_slice(&[0x05, 0, 0, 0, 0]);
    let client_data_hash: Sha256Hash = client_data_json.hash();
    let mut signed = authenticator_data.clone();
    signed.extend_from_slice(client_data_hash.as_slice());
    tx.proof = SignatureProof::try_from_webauthn(
        PublicKey::ES256(public),
        None,
        es256_sign(&key, &signed),
        &authenticator_data,
        &client_data_json,
    )
    .unwrap()
    .serialize_to_vec();
    tx
}

/// A 2-of-3 multisig wallet's lock, signed by its first two owners with core-rs's MuSig2 wallet.
/// The proof carries the aggregate key's path in the tree of every pair's key. Each owner's
/// nonces are derived from its key and the message, so the output is reproducible.
///
/// Test vectors only: this is safe because the generator holds every key. A real signer that
/// derives its nonces from its key and the message alone can be made to sign two different
/// challenges with the same nonce, which reveals its key.
fn multisig_lock(unsigned: &dyn Fn(Address) -> Transaction) -> Transaction {
    let keys: Vec<KeyPair> = MULTISIG_KEYS
        .iter()
        .map(|k| KeyPair::from(PrivateKey::from_bytes(k).unwrap()))
        .collect();
    let owners: Vec<_> = keys.iter().map(|k| k.public).collect();
    let min = NonZeroU8::new(2).unwrap();
    let signers: Vec<MultiSigAccount> = keys[..2]
        .iter()
        .map(|k| MultiSigAccount::from_public_keys(k, min, &owners).unwrap())
        .collect();
    let mut tx = unsigned(signers[0].address.clone());
    let content = tx.serialize_content();
    let pairs: Vec<[CommitmentPair; MUSIG2_PARAMETER_V]> = keys[..2]
        .iter()
        .map(|k| {
            std::array::from_fn(|i| {
                let mut hasher = Blake2bHasher::default();
                hasher.write_all(k.private.as_bytes()).unwrap();
                hasher.write_all(&content).unwrap();
                hasher.write_all(&[i as u8]).unwrap();
                let secret: [u8; 32] = hasher.finish().as_bytes().try_into().unwrap();
                let secret = Nonce::from(secret);
                CommitmentPair::new(secret, secret.commit())
            })
        })
        .collect();
    let data: Vec<_> = (0..2)
        .map(|i| {
            CommitmentsBuilder::with_private_commitments(keys[i].public, pairs[i])
                .with_signer(
                    keys[1 - i].public,
                    CommitmentPair::to_commitments(&pairs[1 - i]),
                )
                .build(&content)
                .unwrap()
        })
        .collect();
    let partials: Vec<_> = (0..2)
        .map(|i| {
            signers[i]
                .partially_sign_transaction(&tx, &data[i])
                .unwrap()
        })
        .collect();
    tx = signers[0]
        .sign_transaction(
            &tx,
            &data[0].aggregate_public_key,
            &data[0].aggregate_commitment,
            &partials,
        )
        .unwrap();
    tx
}

/// How many bytes `n` takes as LEB128.
fn leb128_len(n: usize) -> usize {
    (usize::BITS - n.leading_zeros()).max(1).div_ceil(7) as usize
}

struct WalletLock {
    name: &'static str,
    wallet: &'static str,
    hist: HistoricTransaction,
    expected: Value,
}

/// The wallet locks, to one destination with nonces 1, 2, 3, each verified by core-rs. The last
/// field of each wallet is how many LEB128 bytes its proof's length takes.
fn wallet_locks(bridge: &Address) -> Vec<WalletLock> {
    let height = anchor_height() + 40;
    let wallets: [(&str, &str, SignLock, usize); 3] = [
        ("lock_es256", "ES256", es256_lock, 1),
        (
            "lock_webauthn",
            "WebAuthn (ES256 passkey)",
            webauthn_lock,
            2,
        ),
        (
            "lock_multisig",
            "2-of-3 multisig (MuSig2, Ed25519)",
            multisig_lock,
            2,
        ),
    ];
    wallets
        .into_iter()
        .zip(1u64..)
        .map(|((name, wallet, sign, length_bytes), nonce)| {
            let tx = sign(&|sender| {
                unsigned_lock(
                    sender,
                    bridge,
                    height,
                    nonce,
                    1_111_111 * nonce,
                    lock_data(nonce),
                    AccountType::Bridge,
                )
            });
            tx.verify(NETWORK, VERSION)
                .unwrap_or_else(|e| panic!("core-rs rejects {name}: {e:?}"));
            assert_eq!(
                leb128_len(tx.proof.len()),
                length_bytes,
                "{name}'s proof length"
            );
            WalletLock {
                name,
                wallet,
                expected: lock_expected(&tx, nonce),
                hist: historic(height + nonce as u32 + 1, succeeded(tx)),
            }
        })
        .collect()
}

/// The proof of a historic transaction that is a signed transaction.
fn proof_of(hist: &HistoricTransaction) -> &[u8] {
    match &hist.data {
        HistoricTransactionData::Basic(ExecutedTransaction::Ok(tx)) => &tx.proof,
        _ => unreachable!("a lock is a successful transaction"),
    }
}

/// The history-tree leaf of a historic transaction, computed by core-rs's MMR hashing:
/// blake2b256(u64be(1) ++ serialized transaction), where 1 is the number of leaves under a leaf.
/// Recorded next to each transaction so the EVM `leafHash` can be checked against core-rs.
fn leaf_hash(hist: &HistoricTransaction) -> Blake2bHash {
    MmrHash::<Blake2bHash>::hash(hist, 1)
}

fn proof_json(proof: &Proof<Blake2bHash>) -> Value {
    json!({
        "mmrSize": proof.mmr_size,
        "nodes": proof.nodes.iter().map(|node| format!("0x{}", node.to_hex())).collect::<Vec<_>>(),
    })
}

type Mmr = MerkleMountainRange<Blake2bHash, MemoryStore<Blake2bHash>>;

fn mmr_of<'a>(leaves: impl IntoIterator<Item = &'a HistoricTransaction>) -> Mmr {
    let mut mmr = Mmr::new(MemoryStore::new());
    for leaf in leaves {
        mmr.push(leaf).unwrap();
    }
    mmr
}

/// core-rs's proof of leaf `i`, which is `leaf`, against `mmr`'s root, checked by
/// `HistoryTreeProof::verify`.
fn verified_proof(mmr: &Mmr, i: usize, leaf: &HistoricTransaction) -> Value {
    let proof = proof_of_leaf(mmr, i, leaf, None, &mmr.get_root().unwrap());
    json!({ "leafIndex": i, "proof": proof_json(&proof) })
}

/// core-rs's proof of leaf `i`, which is `leaf`, against `root`: `mmr`'s, or with `state` the
/// root `mmr` had at that many nodes. Checked by `HistoryTreeProof::verify`.
fn proof_of_leaf(
    mmr: &Mmr,
    i: usize,
    leaf: &HistoricTransaction,
    state: Option<usize>,
    root: &Blake2bHash,
) -> Proof<Blake2bHash> {
    let proof = mmr.prove(&[i], state).unwrap();
    let hp = HistoryTreeProof {
        proof: proof.clone(),
        positions: vec![i],
        history: vec![leaf.clone()],
    };
    assert_eq!(hp.verify(root.clone()), Some(true), "proof must verify");
    proof
}

/// [`proof_of_leaf`] against `mmr`'s root as a fuzz-corpus base, whose leaf is `txs[tx]`.
fn proof_base(mmr: &Mmr, i: usize, leaf: &HistoricTransaction, tx: usize) -> ProofBase {
    let root = mmr.get_root().unwrap();
    ProofBase {
        tx,
        leaf_index: i,
        proof: proof_of_leaf(mmr, i, leaf, None, &root),
        root,
    }
}

// --- Main --------------------------------------------------------------------------------------

/// Writes the lock-direction golden vectors.
#[derive(Parser)]
struct Args {
    /// Directory for macro-headers.json (the EVM oracle's tests).
    oracle_dir: PathBuf,
    /// Directory for history-proofs.json (the EVM bridge's tests).
    bridge_dir: PathBuf,
}

fn main() {
    let args = Args::parse();
    let policy = Policy::get_or_init(TESTNET_POLICY);
    assert_eq!(
        policy.genesis_block_number,
        TESTNET_POLICY.genesis_block_number
    );

    let layout = json!({
        "length": 371,
        "network": [0, 1],
        "version": [1, 3],
        "blockNumber": [3, 7],
        "round": [7, 11],
        "timestamp": [11, 19],
        "parentHash": [19, 51],
        "parentElectionHash": [51, 83],
        "interlinkHash": [83, 115],
        "seed": [115, 211],
        "extraDataHash": [211, 243],
        "stateRoot": [243, 275],
        "payloadCommitmentRoot": [275, 307],
        "historyRoot": [307, 339],
        "diffRoot": [339, 371],
    });

    // ---- Oracle: headers around two testnet election heights -----------------------------
    let anchor_height = anchor_height();
    let batch = Policy::blocks_per_batch();
    let epoch = Policy::blocks_per_epoch();
    assert!(
        Policy::is_election_block_at(anchor_height),
        "the anchor is an election block"
    );
    assert!(
        !anchor_height.is_multiple_of(epoch),
        "testnet elections are offset from the epoch grid"
    );

    let pre_anchor_election = placeholder_hash("election", u64::from(anchor_height - epoch));
    let anchor = macro_header(
        VERSION,
        anchor_height,
        pre_anchor_election,
        placeholder_hash("history", 0),
    );
    let anchor_hash = anchor.hash();
    let next_election = Policy::election_block_after(anchor_height);

    let mut macro_chain = vec![];
    for height in [
        anchor_height + batch,
        anchor_height + 2 * batch,
        anchor_height + 3 * batch,
        next_election - batch,
        next_election,
    ] {
        macro_chain.push(macro_header(
            VERSION,
            height,
            anchor_hash.clone(),
            placeholder_hash("history", u64::from(height)),
        ));
    }
    let election_hash = macro_chain.last().unwrap().hash();
    let after = next_election + batch;
    macro_chain.push(macro_header(
        VERSION,
        after,
        election_hash,
        placeholder_hash("history", u64::from(after)),
    ));

    for header in std::iter::once(&anchor).chain(macro_chain.iter()) {
        assert_eq!(
            serialized_header_content(header).len(),
            371,
            "v2+ headers are 371 bytes"
        );
    }

    // Version check: the same header as v1, which has no diff_root (339 bytes) and must be
    // rejected, and as v2, which has the 371-byte layout the oracle accepts.
    let v1 = macro_header(
        1,
        anchor_height + batch,
        anchor_hash.clone(),
        placeholder_hash("history", 1),
    );
    let v2 = macro_header(
        2,
        anchor_height + batch,
        anchor_hash.clone(),
        placeholder_hash("history", 1),
    );
    assert_eq!(serialized_header_content(&v1).len(), 339);
    assert_eq!(serialized_header_content(&v2).len(), 371);

    let oracle_doc = json!({
        "source": source(GENERATOR),
        "note": "Headers are synthetic (placeholder roots, no validators) but serialized and hashed by core-rs. Every header between two listed ones is omitted; tests that need a full chain build it with a JS builder checked against these bytes.",
        "networkId": NETWORK as u8,
        "testnetGenesis": Policy::genesis_block_number(),
        "blocksPerBatch": batch,
        "blocksPerEpoch": epoch,
        "layout": layout,
        "anchor": header_json(&anchor),
        "macroChain": macro_chain.iter().map(header_json).collect::<Vec<_>>(),
        "versionCheck": {
            "v1": header_json(&v1),
            "v2": header_json(&v2),
        },
    });

    // ---- Bridge: historic transactions, trees, proofs, headers ------------------------------
    let key = KeyPair::from(PrivateKey::from_bytes(&SENDER_KEY).unwrap());
    let (bridge, cases) = cases(&key);

    let leaves: Vec<HistoricTransaction> = {
        let mut v: Vec<HistoricTransaction> = cases.iter().map(|c| c.hist.clone()).collect();
        // Filler transfers so trees reach 16 leaves.
        let mut i = 0u64;
        while v.len() < 16 {
            let mut filler = Transaction::new_basic(
                Address::from(&key.public),
                Address::from(OTHER_RECIPIENT),
                Coin::try_from(1_000 + i).unwrap(),
                Coin::try_from(LOCK_FEE).unwrap(),
                anchor_height + 20 + i as u32,
                NETWORK,
            );
            sign(&mut filler, &key);
            v.push(historic(
                anchor_height + 20 + i as u32,
                HistoricTransactionData::Basic(ExecutedTransaction::Ok(filler)),
            ));
            i += 1;
        }
        v
    };

    let build = |n: usize| mmr_of(&leaves[..n]);

    let mut trees = vec![];
    // Every proof below, as a base of the fuzz corpus. Leaf i of every tree but the wallets' is
    // `leaves[i % 16]`; the wallet locks follow them in the corpus's transactions.
    let mut proof_bases = vec![];
    for (k, n) in TREE_SIZES.into_iter().enumerate() {
        let mmr = build(n);
        let root = mmr.get_root().unwrap();
        let height = anchor_height + (k as u32 + 1) * batch;
        let header = macro_header(VERSION, height, anchor_hash.clone(), root.clone());

        let proofs: Vec<Value> = (0..n)
            .map(|i| verified_proof(&mmr, i, &leaves[i]))
            .collect();
        proof_bases.extend((0..n).map(|i| proof_base(&mmr, i, &leaves[i], i)));

        trees.push(json!({
            "numLeaves": n,
            "mmrSize": mmr.len(),
            "root": format!("0x{}", root.to_hex()),
            "header": header_json(&header),
            "proofs": proofs,
        }));
    }

    // Proofs against an earlier (checkpoint) state: the 16-leaf tree proves leaves that already
    // existed at 11 leaves, against the 11-leaf root, using that state's size.
    let full = build(16);
    let at11 = build(11);
    let root11 = at11.get_root().unwrap();
    let checkpoint_proofs: Vec<Value> = CHECKPOINT_LEAVES
        .into_iter()
        .map(|i| {
            let proof = proof_of_leaf(&full, i, &leaves[i], Some(at11.len()), &root11);
            proof_bases.push(ProofBase {
                tx: i,
                leaf_index: i,
                proof: proof.clone(),
                root: root11.clone(),
            });
            json!({
                "leafIndex": i,
                "verifierState": at11.len(),
                "root": format!("0x{}", root11.to_hex()),
                "proof": proof_json(&proof),
            })
        })
        .collect();

    // A larger tree, with peaks up to 9 levels high: 1000 leaves, leaf i being leaves[i % 16].
    // Proofs for the first and last leaf under each peak, and one leaf inside the first.
    let large_n = 1000usize;
    let large = mmr_of((0..large_n).map(|i| &leaves[i % leaves.len()]));
    let large_root = large.get_root().unwrap();
    let mut large_picks = vec![large_n / 3];
    let mut peak_start = 0;
    for bit in (0..usize::BITS).rev().filter(|bit| large_n >> bit & 1 == 1) {
        let peak_end = peak_start + (1 << bit);
        large_picks.extend([peak_start, peak_end - 1]);
        peak_start = peak_end;
    }
    large_picks.sort_unstable();
    large_picks.dedup();
    let large_proofs: Vec<Value> = large_picks
        .iter()
        .map(|&i| verified_proof(&large, i, &leaves[i % leaves.len()]))
        .collect();
    proof_bases.extend(
        large_picks
            .iter()
            .map(|&i| proof_base(&large, i, &leaves[i % leaves.len()], i % leaves.len())),
    );

    // Locks from the other wallets, in a tree of their own: the trees above hold `leaves` only.
    let wallet = wallet_locks(&bridge);
    let wallet_mmr = mmr_of(wallet.iter().map(|w| &w.hist));
    let wallet_root = wallet_mmr.get_root().unwrap();
    let wallet_header = macro_header(
        VERSION,
        anchor_height + (trees.len() as u32 + 1) * batch,
        anchor_hash.clone(),
        wallet_root.clone(),
    );
    let wallet_json: Vec<Value> = wallet
        .iter()
        .map(|w| {
            json!({
                "name": w.name,
                "wallet": w.wallet,
                "proofLength": proof_of(&w.hist).len(),
                "serialized": hex0x(&w.hist.serialize_to_vec()),
                "leafHash": format!("0x{}", leaf_hash(&w.hist).to_hex()),
                "expected": w.expected,
            })
        })
        .collect();

    let historic_txs: Vec<Value> = cases
        .iter()
        .chain(std::iter::empty())
        .map(|c| {
            json!({
                "name": c.name,
                "accept": c.accept,
                "reason": c.reason,
                "serialized": hex0x(&c.hist.serialize_to_vec()),
                "leafHash": format!("0x{}", leaf_hash(&c.hist).to_hex()),
                "expected": c.expected,
            })
        })
        .collect();

    let leaf_list: Vec<Value> = leaves
        .iter()
        .map(|l| {
            json!({
                "serialized": hex0x(&l.serialize_to_vec()),
                "leafHash": format!("0x{}", leaf_hash(l).to_hex()),
            })
        })
        .collect();

    let bridge_doc = json!({
        "source": source(GENERATOR),
        "networkId": NETWORK as u8,
        "nimiqBridge": format!("0x{}", bridge.to_hex()),
        "evmChainId": EVM_CHAIN_ID,
        "evmBridge": format!("0x{EVM_BRIDGE}"),
        "evmDestination": format!("0x{EVM_DESTINATION}"),
        "headerLayout": oracle_doc["layout"].clone(),
        "historicTransactions": historic_txs,
        "leaves": leaf_list,
        "trees": trees,
        "checkpointProofs": checkpoint_proofs,
        "largeTree": {
            "numLeaves": large_n,
            "mmrSize": large.len(),
            "root": format!("0x{}", large_root.to_hex()),
            "proofs": large_proofs,
        },
        "walletLocks": {
            "locks": wallet_json,
            "tree": {
                "numLeaves": wallet.len(),
                "mmrSize": wallet_mmr.len(),
                "root": format!("0x{}", wallet_root.to_hex()),
                "header": header_json(&wallet_header),
                "proofs": wallet
                    .iter()
                    .enumerate()
                    .map(|(i, w)| verified_proof(&wallet_mmr, i, &w.hist))
                    .collect::<Vec<_>>(),
            },
        },
    });

    // ---- Fuzz corpus: mutants of the locks and proofs above, with core-rs's verdicts ---------
    let mut txs = leaves.clone();
    txs.extend(wallet.iter().map(|w| w.hist.clone()));
    proof_bases.extend(
        wallet
            .iter()
            .enumerate()
            .map(|(i, w)| proof_base(&wallet_mmr, i, &w.hist, leaves.len() + i)),
    );
    let lock_bases: Vec<(&str, HistoricTransaction)> = cases
        .iter()
        .map(|c| (c.name, c.hist.clone()))
        .chain(wallet.iter().map(|w| (w.name, w.hist.clone())))
        .collect();
    let corpus_doc = corpus::corpus(source(GENERATOR), &lock_bases, &bridge, &txs, &proof_bases);

    write(&args.oracle_dir, "macro-headers.json", &oracle_doc);
    write(&args.bridge_dir, "history-proofs.json", &bridge_doc);
    let path = args.bridge_dir.join("fuzz-corpus.json");
    std::fs::write(&path, corpus::to_lines(&corpus_doc, 3)).unwrap();
    println!("wrote {}", path.display());
}
