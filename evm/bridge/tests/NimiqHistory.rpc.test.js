const { expect } = require("chai");
const { ethers } = require("hardhat");
const { blake2b } = require("@noble/hashes/blake2b");
const vector = require("./vectors/rpc-history-proof.json");
const { FORMAT, VERSION } = require("./helpers/lock");

// Proofs and headers exactly as a core-rs node serves them over getTransactionHistoryProof and
// getRawMacroHeader, for a lock to a bridge account on a test chain. `historyRoot` and `blockHash`
// are read from the block itself, not from the RPC.
const with0x = (h) => (h.startsWith("0x") ? h : "0x" + h);

describe("History-tree verifier and lock parser (RPC-sourced vector)", function () {
  let t;

  before(async function () {
    t = await (await ethers.getContractFactory("TestNimiqHistory")).deploy();
  });

  it("covers two checkpoint states and the election block of the lock's epoch", function () {
    expect(vector.proofs).to.have.length(3);
    const sizes = vector.proofs.map((p) => p.response.mmrSize);
    expect(sizes[0]).to.be.lessThan(sizes[1]);
    expect(sizes[1]).to.be.lessThan(sizes[2]);
    for (const p of vector.proofs) {
      expect(p.response.historicTransaction).to.equal(vector.proofs[0].response.historicTransaction);
    }
  });

  it("rebuilds each block's history root from the served proof", async function () {
    for (const p of vector.proofs) {
      const r = p.response;
      const root = await t.rootFromLeaf(
        with0x(r.historicTransaction),
        r.mmrSize,
        r.leafIndex,
        r.nodes.map(with0x)
      );
      expect(root, `block ${p.macroBlockNumber}`).to.equal(p.historyRoot);
    }
  });

  it("reads that history root from the served raw header, which hashes to the block hash", async function () {
    for (const p of vector.proofs) {
      const header = Buffer.from(p.rawMacroHeader.slice(2), "hex");
      expect(ethers.hexlify(blake2b(header, { dkLen: 32 }))).to.equal(p.blockHash);

      expect(await t.headerVersion(p.rawMacroHeader)).to.equal(VERSION);
      const [network, blockNumber, historyRoot] = await t.headerFields(p.rawMacroHeader, FORMAT);
      expect(blockNumber).to.equal(p.macroBlockNumber);
      expect(network).to.equal(vector.networkId);
      expect(historyRoot).to.equal(p.historyRoot);
    }
  });

  it("parses the served lock", async function () {
    const e = vector.lock.expected;
    const l = await t.parseLock(with0x(vector.proofs[0].response.historicTransaction), vector.nimiqBridge);
    expect(l.historicNetworkId).to.equal(vector.networkId);
    expect(l.blockNumber).to.equal(e.blockNumber);
    expect(l.blockTime).to.equal(e.blockTime);
    expect(l.sender.toLowerCase()).to.equal(e.sender);
    expect(l.recipient.toLowerCase()).to.equal(e.recipient);
    expect(l.value).to.equal(e.value);
    expect(l.fee).to.equal(e.fee);
    expect(l.validityStartHeight).to.equal(e.validityStartHeight);
    expect(l.networkId).to.equal(e.networkId);
    expect(l.nonce).to.equal(e.nonce);
    expect(l.destination.toLowerCase()).to.equal(e.destination);
    expect(l.evmChainId).to.equal(e.evmChainId);
    expect(l.evmBridge.toLowerCase()).to.equal(e.evmBridge);
  });
});
