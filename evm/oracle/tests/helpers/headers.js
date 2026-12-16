// Builds Nimiq macro-header content serializations (371 bytes, v2+) exactly as evm/vectors-gen
// does, so oracle tests can create gap-free chains of any length. The first oracle test checks this
// builder against the core-rs vectors byte for byte; nothing else should be trusted before that.
// With `extra` it also builds headers of a made-up later version whose fields sit elsewhere.
const { blake2b } = require("@noble/hashes/blake2b");
const vectors = require("../vectors/macro-headers.json");

const H = (bytes) => Buffer.from(blake2b(Buffer.from(bytes), { dkLen: 32 }));
const hex = (buf) => "0x" + Buffer.from(buf).toString("hex");
const fromHex = (s) => Buffer.from(s.replace(/^0x/, ""), "hex");

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };

// The generator's placeholder hashes: blake2b256(label ++ u64be(n)).
const tag = (label, n) => H(Buffer.concat([Buffer.from(label), u64(n)]));

const L = vectors.layout;
const template = fromHex(vectors.anchor.content);
// Fields that are the same in every generated header (no validators, empty body and extra data).
const SEED = template.subarray(...L.seed);
const EXTRA_DATA_HASH = template.subarray(...L.extraDataHash);
const PAYLOAD_ROOT = template.subarray(...L.payloadCommitmentRoot);

const ANCHOR_HEIGHT = vectors.anchor.height;
const GENESIS = vectors.testnetGenesis;
const BATCH = vectors.blocksPerBatch;
const EPOCH = vectors.blocksPerEpoch;
const BASE_TIMESTAMP_MS = 1_790_000_000_000n;

const isElection = (height) => (height - GENESIS) % EPOCH === 0;

/** The oracle's `HeaderFormat` for a layout in the vectors' form, `{ field: [start, end] }`. */
function formatOf(layout) {
  return {
    headerLength: layout.length,
    blockNumber: layout.blockNumber[0],
    timestamp: layout.timestamp[0],
    parentElectionHash: layout.parentElectionHash[0],
    stateRoot: layout.stateRoot[0],
    historyRoot: layout.historyRoot[0],
  };
}

// core-rs's header layout from version 2 on, as the vector generator records it.
const FORMAT = formatOf(L);

/** The format of headers built with `extra` of this length: they grow by it, and every field moves by it. */
function formatWithExtra(length) {
  return Object.fromEntries(Object.entries(FORMAT).map(([field, at]) => [field, at + length]));
}

// postcard(Option<Vec<Blake2bHash>>): None = 0x00, Some(vec) = 0x01 ++ len ++ hashes.
function interlinkHash(height) {
  if (!isElection(height)) return H(Buffer.from([0x00]));
  return H(Buffer.concat([Buffer.from([0x01, 0x01]), tag("interlink", height)]));
}

/**
 * Header content for `height`. Options override fields to build invalid headers; `extra` is
 * inserted right after the version, which moves every later field.
 * parentElectionHash and historyRoot are 0x-hex strings or Buffers.
 */
function buildHeader(height, parentElectionHash, historyRoot, opts = {}) {
  const network = opts.network ?? vectors.networkId;
  const version = opts.version ?? 3;
  const batches = BigInt(Math.floor((height - ANCHOR_HEIGHT) / BATCH));
  const timestamp = opts.timestamp ?? BASE_TIMESTAMP_MS + 60_000n * batches;
  const parts = [
    Buffer.from([network]),
    u16(version),
    opts.extra ?? Buffer.alloc(0),
    u32(height),
    u32(0),
    u64(timestamp),
    tag("micro-block", height - 1),
    Buffer.isBuffer(parentElectionHash) ? parentElectionHash : fromHex(parentElectionHash),
    interlinkHash(height),
    SEED,
    EXTRA_DATA_HASH,
    tag("state-root", height),
    PAYLOAD_ROOT,
    Buffer.isBuffer(historyRoot) ? historyRoot : fromHex(historyRoot),
  ];
  if (version >= 2) parts.push(tag("diff-root", height));
  return Buffer.concat(parts);
}

const blockHash = (content) => H(content);

/**
 * A gap-free chain of `count` headers after `fromHeight`, starting with parent election hash
 * `electionHash`. Each election header becomes the parent election of the headers after it.
 */
function buildChain(fromHeight, electionHash, count) {
  const headers = [];
  let election = Buffer.isBuffer(electionHash) ? electionHash : fromHex(electionHash);
  for (let i = 1; i <= count; i++) {
    const height = fromHeight + i * BATCH;
    const content = buildHeader(height, election, tag("history", height));
    headers.push({ height, content, hash: blockHash(content) });
    if (isElection(height)) election = blockHash(content);
  }
  return headers;
}

module.exports = {
  vectors, H, hex, fromHex, tag, buildHeader, buildChain, blockHash, isElection, formatOf,
  formatWithExtra, FORMAT, ANCHOR_HEIGHT, GENESIS, BATCH, EPOCH,
};
