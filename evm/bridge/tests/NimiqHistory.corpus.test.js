/* eslint-disable no-undef */
// The lock parser and the history-tree verifier against core-rs, on mutants of core-rs's own
// locks and proofs: tests/vectors/fuzz-corpus.json, which evm/vectors-gen writes with core-rs's
// verdict on each mutant.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const corpus = require("./vectors/fuzz-corpus.json");

const bytes = (hex) => Buffer.from(hex.replace(/^0x/, ""), "hex");

// Fields the parser reads without the checks core-rs makes when it decodes: a network it does not
// know, a sender account type above Bridge, sender data over 5,000 bytes and an amount above
// 2^53 - 1. core-rs cannot decode bytes with any of them, so no history tree holds them, and the
// bridge requires its own network besides.
const NETWORK_IDS = [1, 2, 3, 4, 5, 6, 7, 24, 42];
const MAX_ACCOUNT_TYPE = 5;
const MAX_SENDER_DATA = 5000n;
const MAX_LUNA = 2n ** 53n - 1n;

// The sender's account type and the length of its data, found as the parser finds them: after the
// network ID, five varints (the block number and time and three tags) and the 20-byte sender.
function senderOf(raw) {
  let at = 1;
  const varint = () => {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const b = raw[at++];
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return v;
    }
  };
  for (let i = 0; i < 5; i++) varint();
  at += 20;
  const type = raw[at++];
  return { type, dataLength: varint() };
}

// The fields of a parsed lock that core-rs would not decode.
function outsideCoreRs(lock, raw) {
  const sender = senderOf(raw);
  const outside = {
    historicNetworkId: !NETWORK_IDS.includes(Number(lock.historicNetworkId)),
    networkId: !NETWORK_IDS.includes(Number(lock.networkId)),
    senderType: sender.type > MAX_ACCOUNT_TYPE,
    senderData: sender.dataLength > MAX_SENDER_DATA,
    value: lock.value > MAX_LUNA,
    fee: lock.fee > MAX_LUNA,
  };
  return Object.keys(outside).filter((field) => outside[field]);
}

// The mutants core-rs cannot decode that the parser reads as locks, by index, and the fields
// outsideCoreRs finds in each. Any other undecodable mutant the parser accepts, or one of these it
// refuses, fails the test. Regenerating the corpus may move them, and then this list is updated by
// hand from the failure.
const ADMITTED = {
  46: ["value"],
  53: ["value"],
  57: ["historicNetworkId"],
  60: ["historicNetworkId"],
  754: ["fee"],
  955: ["historicNetworkId"],
  1074: ["fee"],
};

// A lock mutant's bytes: its base with its edits applied in order, as the generator applies them.
function lockBytes(mutant) {
  let b = bytes(corpus.locks.bases[mutant.base].serialized);
  for (const [op, at, arg] of mutant.edits) {
    if (op === "set") {
      b = Buffer.from(b);
      b[at] = arg;
    } else if (op === "ins") {
      b = Buffer.concat([b.subarray(0, at), bytes(arg), b.subarray(at)]);
    } else if (op === "del") {
      b = Buffer.concat([b.subarray(0, at), b.subarray(at + arg)]);
    } else if (op === "cut") {
      b = b.subarray(0, at);
    } else {
      throw new Error(`unknown edit ${op}`);
    }
  }
  return b;
}

// A proof mutant: its base with its edits applied in order.
function proofOf(mutant) {
  const base = corpus.proofs.bases[mutant.base];
  const p = { tx: base.tx, leafIndex: base.leafIndex, mmrSize: base.mmrSize, nodes: [...base.nodes] };
  for (const [op, a, b] of mutant.edits) {
    if (op === "node") p.nodes[a] = b;
    else if (op === "add") p.nodes.splice(a, 0, b);
    else if (op === "copy") p.nodes[a] = p.nodes[b];
    else if (op === "drop") p.nodes.splice(a, 1);
    else if (op === "swap") [p.nodes[a], p.nodes[b]] = [p.nodes[b], p.nodes[a]];
    else if (op === "size") p.mmrSize = a;
    else if (op === "leaf") p.leafIndex = a;
    else if (op === "tx") p.tx = a;
    else throw new Error(`unknown edit ${op}`);
  }
  return p;
}

// What a call returns, or the reason it reverted with. A panic or a revert without a reason is
// a failure of the contract, not a refusal.
async function outcome(call) {
  try {
    return { value: await call() };
  } catch (e) {
    const reason = /reverted with reason string '(.*)'$/s.exec(e.message);
    if (reason) return { reason: reason[1] };
    throw new Error(`not a refusal: ${e.message}`);
  }
}

// Runs `check` on every item, a few calls at a time.
async function each(items, check) {
  for (let i = 0; i < items.length; i += 50) {
    await Promise.all(items.slice(i, i + 50).map((item, j) => check(item, i + j)));
  }
}

describe("Lock parser and history-tree verifier against core-rs's corpus", function () {
  let harness;

  before(async function () {
    harness = await (await ethers.getContractFactory("TestNimiqHistory")).deploy();
  });

  it("reads every lock core-rs reads, as core-rs reads it, and refuses every other transaction", async function () {
    // Of the bytes core-rs cannot decode, only the mutants in ADMITTED parse, each for the fields
    // core-rs checks and the parser does not.
    const { mutants } = corpus.locks;
    const verdicts = { lock: 0, other: 0, undecodable: 0 };
    const admitted = {};
    await each(mutants, async (mutant, i) => {
      verdicts[mutant.verdict]++;
      const raw = lockBytes(mutant);
      const what = `mutant ${i} of ${corpus.locks.bases[mutant.base].name}: ${JSON.stringify(mutant.edits)}`;
      const result = await outcome(() => harness.parseLock.staticCall(raw, corpus.nimiqBridge));
      if (mutant.verdict === "lock") {
        expect(result.reason, what).to.equal(undefined);
        const lock = result.value;
        const want = mutant.lock;
        for (const field of [
          "historicNetworkId", "blockNumber", "blockTime", "value", "fee", "validityStartHeight",
          "networkId", "nonce", "evmChainId",
        ]) {
          expect(lock[field].toString(), `${what}: ${field}`).to.equal(String(want[field]));
        }
        for (const field of ["sender", "recipient", "destination", "evmBridge"]) {
          expect(lock[field].toLowerCase(), `${what}: ${field}`).to.equal(want[field]);
        }
      } else if (mutant.verdict === "other") {
        expect(result.reason, what).to.match(/^NimiqUtils: /);
      } else if (result.reason !== undefined) {
        expect(result.reason, what).to.match(/^NimiqUtils: /);
      } else {
        admitted[i] = outsideCoreRs(result.value, raw);
      }
    });
    expect(admitted).to.deep.equal(ADMITTED);
    // Every verdict is represented, so none of the three checks passes vacuously.
    expect(Object.values(verdicts).every((n) => n > 0), JSON.stringify(verdicts)).to.equal(true);
  });

  it("verifies exactly the proofs core-rs verifies", async function () {
    const { txs, bases, mutants } = corpus.proofs;
    let accepted = 0;
    await each(mutants, async (mutant, i) => {
      const p = proofOf(mutant);
      const what = `mutant ${i} of proof ${mutant.base}: ${JSON.stringify(mutant.edits)}`;
      const result = await outcome(() =>
        harness.rootFromLeaf.staticCall(txs[p.tx], p.mmrSize, p.leafIndex, p.nodes)
      );
      if (result.reason !== undefined) expect(result.reason, what).to.match(/^MmrVerifier: /);
      const verifies = result.value === bases[mutant.base].root;
      // core-rs reads a one-node tree's root as its leaf and never looks at the nodes. A proof of
      // a lone leaf has none, so the verifier refuses one that carries any.
      const loneLeafWithNodes = p.mmrSize === 1 && p.nodes.length > 0;
      expect(verifies, what).to.equal(mutant.accept && !loneLeafWithNodes);
      if (verifies) accepted++;
    });
    expect(accepted, "some mutants still verify").to.be.greaterThan(0);
  });
});
