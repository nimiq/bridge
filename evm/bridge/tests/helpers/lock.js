// Builders for mint tests: Nimiq historic transactions, history-tree proofs, macro headers and
// oracle ring segments, in the encodings core-rs uses. The builders are checked byte for byte
// against the core-rs vectors in EvmBridge.mint.test.js.
const { blake2b } = require("@noble/hashes/blake2b");
const { headerLayout: L, trees, networkId } = require("../vectors/history-proofs.json");

const H = (data) => Buffer.from(blake2b(data, { dkLen: 32 }));
const bytes = (hex) => Buffer.from(hex.replace(/^0x/, ""), "hex");
const hex = (buf) => "0x" + Buffer.from(buf).toString("hex");

const ACCOUNT_TYPE_BASIC = 0;
const ACCOUNT_TYPE_BRIDGE = 5;

// The oracle's HeaderFormat for core-rs's layout, as the vector generator records it, and the
// version of the vectors' headers.
const FORMAT = {
  headerLength: L.length,
  blockNumber: L.blockNumber[0],
  timestamp: L.timestamp[0],
  parentElectionHash: L.parentElectionHash[0],
  stateRoot: L.stateRoot[0],
  historyRoot: L.historyRoot[0],
};
const VERSION = trees[0].header.version;

// EvmOracle's constructor arguments: anchored at the vectors' first header, with epochs of
// `blocksPerEpoch` blocks and a header every `headerInterval` blocks, by default testnet's epoch
// and every macro block. The vectors' headers follow that first one as their election block,
// though it is a checkpoint of testnet, so the genesis given is its height.
const BLOCKS_PER_BATCH = 60;
const evmOracleArgs = (
  blocksPerEpoch = 720 * BLOCKS_PER_BATCH,
  headerInterval = BLOCKS_PER_BATCH
) => [
  trees[0].header.content,
  FORMAT,
  trees[0].header.height,
  blocksPerEpoch,
  headerInterval,
  networkId,
];

function u64be(v) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(v));
  return b;
}

function u32be(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(Number(v));
  return b;
}

// Canonical unsigned LEB128, as postcard writes varints.
function leb128(v) {
  let n = BigInt(v);
  const out = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n) byte |= 0x80;
    out.push(byte);
  } while (n);
  return Buffer.from(out);
}

const withLength = (buf) => Buffer.concat([leb128(buf.length), buf]);

// The 56-byte recipient data of a lock.
function lockData({ nonce, destination, evmChainId, evmBridge }) {
  return Buffer.concat([u64be(nonce), bytes(destination), u64be(evmChainId), bytes(evmBridge)]);
}

// The serialization of HistoricTransaction { network_id, block_number, block_time,
// data: Basic(Ok(tx)) } with `tx` in the Extended format.
function historicTransaction({
  historicNetworkId,
  blockNumber,
  blockTime,
  sender,
  senderType = ACCOUNT_TYPE_BASIC,
  senderData = Buffer.alloc(0),
  recipient,
  recipientType = ACCOUNT_TYPE_BRIDGE,
  recipientData,
  value,
  fee = 0,
  validityStartHeight,
  networkId = historicNetworkId,
  flags = 0,
  proof = Buffer.alloc(0),
}) {
  return Buffer.concat([
    Buffer.from([historicNetworkId]),
    leb128(blockNumber),
    leb128(blockTime),
    leb128(0), // HistoricTransactionData::Basic
    leb128(0), // ExecutedTransaction::Ok
    leb128(1), // Transaction format Extended
    bytes(sender),
    Buffer.from([senderType]),
    withLength(senderData),
    bytes(recipient),
    Buffer.from([recipientType]),
    withLength(recipientData),
    u64be(value),
    u64be(fee),
    u32be(validityStartHeight),
    Buffer.from([networkId]),
    Buffer.from([flags]),
    withLength(proof),
  ]);
}

// blake2b256(u64be(1) ++ historic transaction): the history-tree leaf.
const leafHash = (historicTx) => H(Buffer.concat([u64be(1), historicTx]));

// A proof of leaf 0 in a history tree whose only peak has 2^depth leaves, with the given
// siblings, bottom-up. Returns the proof and the tree's root.
function perfectTreeProof(leaf, siblings) {
  let acc = leaf;
  siblings.forEach((sibling, level) => {
    acc = H(Buffer.concat([u64be(2 ** (level + 1)), acc, sibling]));
  });
  const mmrSize = 2 ** (siblings.length + 1) - 1;
  return { proof: { mmrSize, leafIndex: 0, nodes: siblings.map(hex) }, root: acc };
}

// A copy of a header content in FORMAT with another history root (and network id).
function headerWithRoot(templateHex, root, networkId) {
  const header = Buffer.from(bytes(templateHex));
  Buffer.from(root).copy(header, FORMAT.historyRoot);
  if (networkId !== undefined) header[0] = networkId;
  return header;
}

// Tracks what MockOracle (and EvmOracle) write to each slot, to build ring segments as a user
// would from the oracle's events.
class Ring {
  constructor(window) {
    this.window = window;
    this.writes = []; // block hash per global index
  }

  record(blockHash) {
    this.writes.push(Buffer.from(blockHash));
    return this.writes.length - 1;
  }

  // The slot's value after the write at global index `i`, or zero before any write.
  valueAfter(i) {
    let acc = Buffer.alloc(32);
    for (let j = i % this.window; j <= i; j += this.window) {
      acc = H(Buffer.concat([acc, this.writes[j]]));
    }
    return acc;
  }

  // [slot value before `index`, every block hash written to the slot since].
  segment(index) {
    const before = index < this.window ? Buffer.alloc(32) : this.valueAfter(index - this.window);
    const later = [];
    for (let j = index + this.window; j < this.writes.length; j += this.window) later.push(this.writes[j]);
    return [before, ...later].map(hex);
  }
}

module.exports = {
  H,
  bytes,
  hex,
  u64be,
  leb128,
  lockData,
  historicTransaction,
  leafHash,
  perfectTreeProof,
  headerWithRoot,
  Ring,
  FORMAT,
  VERSION,
  BLOCKS_PER_BATCH,
  evmOracleArgs,
  ACCOUNT_TYPE_BASIC,
  ACCOUNT_TYPE_BRIDGE,
};
