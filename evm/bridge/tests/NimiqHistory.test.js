const { expect } = require("chai");
const { ethers } = require("hardhat");
const { hex, bytes, leb128, FORMAT } = require("./helpers/lock");
const vectors = require("./vectors/history-proofs.json");

// History commitments and the lock parser, against the core-rs vectors from evm/vectors-gen.
const BRIDGE = vectors.nimiqBridge;
const byName = Object.fromEntries(vectors.historicTransactions.map((t) => [t.name, t]));

// LEB128 helpers to locate and rewrite the leading fields of a historic transaction:
// network_id (1 byte) ++ block_number (LEB128) ++ block_time (LEB128) ++ tags ...
function readLeb(buf, at) {
  let v = 0n, shift = 0n, i = at;
  for (;;) {
    const b = buf[i++];
    v |= BigInt(b & 0x7f) << shift;
    shift += 7n;
    if ((b & 0x80) === 0) return [v, i];
  }
}
function lebLength(buf, at) {
  return readLeb(buf, at)[1] - at;
}

// Offset of the sender in an Extended historic transaction: it follows network(1) ++ block_number
// ++ block_time ++ the data, executed and format tags (one byte each).
function senderOffset(raw) {
  let at = 1;
  at += lebLength(raw, at); // block_number
  at += lebLength(raw, at); // block_time
  return at + 3;
}

// Offset of the flags byte in an Extended historic transaction, walking its serialized layout.
function flagsOffset(raw) {
  let at = senderOffset(raw);
  at += 20 + 1; // sender, sender_type
  let n;
  [n, at] = readLeb(raw, at); // sender_data
  at += Number(n);
  at += 20 + 1; // recipient, recipient_type
  [n, at] = readLeb(raw, at); // recipient_data
  at += Number(n);
  return at + 8 + 8 + 4 + 1; // value, fee, validity_start_height, network_id
}

describe("History-tree verifier and lock parser (core-rs vectors)", function () {
  let t;

  before(async function () {
    t = await (await ethers.getContractFactory("TestNimiqHistory")).deploy();
  });

  describe("leaf hash", function () {
    it("is blake2b256(u64be(1) ++ historic transaction) for every vector", async function () {
      for (const leaf of [...vectors.historicTransactions, ...vectors.leaves, ...vectors.walletLocks.locks]) {
        expect(await t.leafHash(leaf.serialized)).to.equal(leaf.leafHash);
      }
    });
  });

  describe("MMR verifier", function () {
    it("reproduces the root of every tree from every leaf", async function () {
      for (const tree of vectors.trees) {
        for (const p of tree.proofs) {
          const leaf = vectors.leaves[p.leafIndex].serialized;
          const root = await t.rootFromLeaf(leaf, p.proof.mmrSize, p.leafIndex, p.proof.nodes);
          expect(root, `tree ${tree.numLeaves}, leaf ${p.leafIndex}`).to.equal(tree.root);
        }
      }
    });

    it("reproduces the root of a 1000-leaf tree from the first and last leaf of each peak", async function () {
      const large = vectors.largeTree;
      for (const p of large.proofs) {
        const leaf = vectors.leaves[p.leafIndex % vectors.leaves.length].serialized;
        const root = await t.rootFromLeaf(leaf, p.proof.mmrSize, p.leafIndex, p.proof.nodes);
        expect(root, `leaf ${p.leafIndex}`).to.equal(large.root);
      }
    });

    it("covers a lone peak, the last leaf, and leaves left of bagged peaks", function () {
      const sizes = vectors.trees.map((tr) => tr.numLeaves);
      expect(sizes).to.include.members([1, 7, 11, 16]);
      // In the 7-leaf tree (peaks of 4, 2 and 1), leaf 0 is left of two peaks that its proof
      // carries pre-bagged as one node: 2 levels inside its peak + 1 bagged node.
      const seven = vectors.trees.find((tr) => tr.numLeaves === 7);
      expect(seven.proofs[0].proof.nodes.length).to.equal(3);
    });

    it("matches the history_root of the header carrying each tree", async function () {
      for (const tree of vectors.trees) {
        expect(await t.headerVersion(tree.header.content)).to.equal(tree.header.version);
        const [network, blockNumber, historyRoot] = await t.headerFields(tree.header.content, FORMAT);
        expect(blockNumber).to.equal(tree.header.height);
        expect(network).to.equal(vectors.networkId);
        expect(historyRoot).to.equal(tree.root);
      }
    });

    it("verifies proofs against an earlier checkpoint state", async function () {
      for (const p of vectors.checkpointProofs) {
        const leaf = vectors.leaves[p.leafIndex].serialized;
        expect(await t.rootFromLeaf(leaf, p.proof.mmrSize, p.leafIndex, p.proof.nodes)).to.equal(p.root);
      }
    });

    describe("rejects what core-rs rejects", function () {
      const tree = () => vectors.trees.find((tr) => tr.numLeaves === 11);
      const proofFor = (i) => tree().proofs[i];
      const leaf = (i) => vectors.leaves[i].serialized;

      it("a tampered node gives a different root", async function () {
        const p = proofFor(4);
        const nodes = [...p.proof.nodes];
        nodes[0] = ethers.ZeroHash;
        expect(await t.rootFromLeaf(leaf(4), p.proof.mmrSize, 4, nodes)).to.not.equal(tree().root);
      });

      it("an extra node after the bagged peaks is taken as the next peak, giving another root", async function () {
        // As in core-rs: leaf 4's peaks to the right arrive pre-bagged as one node; a second node
        // is consumed as the last peak's hash rather than left over, so the root changes.
        const p = proofFor(4);
        expect(
          await t.rootFromLeaf(leaf(4), p.proof.mmrSize, 4, [...p.proof.nodes, ethers.ZeroHash])
        ).to.not.equal(tree().root);
      });

      it("a node left over after the last peak reverts", async function () {
        // Leaf 10 is the lone last peak of the 11-leaf tree, so nothing can consume a further node.
        const p = proofFor(10);
        expect(await t.rootFromLeaf(leaf(10), p.proof.mmrSize, 10, p.proof.nodes)).to.equal(tree().root);
        await expect(
          t.rootFromLeaf(leaf(10), p.proof.mmrSize, 10, [...p.proof.nodes, ethers.ZeroHash])
        ).to.be.revertedWith("MmrVerifier: invalid proof");
      });

      it("a missing node reverts", async function () {
        const p = proofFor(4);
        await expect(
          t.rootFromLeaf(leaf(4), p.proof.mmrSize, 4, p.proof.nodes.slice(0, 1))
        ).to.be.revertedWith("MmrVerifier: invalid proof");
      });

      it("a leaf index outside the tree reverts", async function () {
        const p = proofFor(4);
        await expect(
          t.rootFromLeaf(leaf(4), p.proof.mmrSize, p.proof.mmrSize, p.proof.nodes)
        ).to.be.revertedWith("MmrVerifier: invalid leaf");
        // Leaf 11 is a valid number below mmrSize 19, but its position (19) is outside the tree.
        await expect(t.rootFromLeaf(leaf(4), p.proof.mmrSize, 11, p.proof.nodes)).to.be.revertedWith(
          "MmrVerifier: invalid leaf"
        );
      });

      it("an oversized mmrSize reverts", async function () {
        await expect(t.rootFromLeaf(leaf(0), 2n ** 63n, 0, [])).to.be.revertedWith(
          "MmrVerifier: invalid proof"
        );
      });

      it("another leaf with this leaf's proof gives a different root", async function () {
        const p = proofFor(4);
        expect(await t.rootFromLeaf(leaf(5), p.proof.mmrSize, 4, p.proof.nodes)).to.not.equal(tree().root);
      });

      it("a proof for another position gives a different root", async function () {
        // Leaf 5 sits under the same 8-leaf peak as leaf 4 and takes as many nodes, so the proof
        // is consumed in full and only the root differs.
        const p = proofFor(4);
        const root = await t.rootFromLeaf(leaf(4), p.proof.mmrSize, 5, p.proof.nodes);
        expect(root).to.not.equal(tree().root);
      });

      it("mirrors core-rs's size-1 shortcut: the leaf is the root", async function () {
        const one = vectors.trees.find((tr) => tr.numLeaves === 1);
        expect(await t.rootFromLeaf(leaf(0), 1, 0, [])).to.equal(one.root);
        expect(one.root).to.equal(vectors.leaves[0].leafHash);
      });

      it("a node in a proof of a one-node tree reverts, though core-rs ignores it", async function () {
        await expect(t.rootFromLeaf(leaf(0), 1, 0, [ethers.ZeroHash])).to.be.revertedWith(
          "MmrVerifier: invalid proof"
        );
      });
    });
  });

  describe("strict lock parser", function () {
    function expectLock(l, e) {
      expect(l.sender.toLowerCase()).to.equal(e.sender);
      expect(l.recipient.toLowerCase()).to.equal(e.recipient);
      expect(l.recipient.toLowerCase()).to.equal(BRIDGE);
      expect(l.value).to.equal(e.value);
      expect(l.fee).to.equal(e.fee);
      expect(l.validityStartHeight).to.equal(e.validityStartHeight);
      expect(l.networkId).to.equal(e.networkId);
      expect(l.historicNetworkId).to.equal(vectors.networkId);
      expect(l.nonce).to.equal(e.nonce);
      expect(l.destination.toLowerCase()).to.equal(e.destination);
      expect(l.evmChainId).to.equal(e.evmChainId);
      expect(l.evmBridge.toLowerCase()).to.equal(e.evmBridge);
    }

    it("reads both locks exactly as core-rs built them", async function () {
      for (const name of ["lock", "lock_2"]) {
        expectLock(await t.parseLock(byName[name].serialized, BRIDGE), byName[name].expected);
      }
    });

    it("reads a lock from an ES256, a WebAuthn and a multisig wallet, whose proof lengths take up to two LEB128 bytes", async function () {
      const widths = [];
      for (const v of vectors.walletLocks.locks) {
        // The proof ends the transaction, right after its length.
        const raw = bytes(v.serialized);
        const length = leb128(v.proofLength);
        const at = raw.length - v.proofLength - length.length;
        expect(raw.subarray(at, at + length.length), v.name).to.deep.equal(length);
        widths.push(length.length);
        expectLock(await t.parseLock(v.serialized, BRIDGE), v.expected);
      }
      expect(widths).to.include(2);
    });

    const rejections = {
      // Its 48-byte creation data is refused first; a creation transaction with 56-byte data is
      // stopped by the flags check, tested below.
      bridge_creation: "NimiqUtils: recipient data is not 56 bytes",
      reward_inherent: "NimiqUtils: not a transaction",
      basic_format: "NimiqUtils: not the Extended format",
      failed_lock: "NimiqUtils: transaction failed",
      lock_28_byte_data: "NimiqUtils: recipient data is not 56 bytes",
      lock_recipient_type_basic: "NimiqUtils: recipient is not a bridge",
      transfer_elsewhere: "NimiqUtils: not the Extended format",
    };

    it("covers every rejected vector", function () {
      const rejected = vectors.historicTransactions.filter((v) => !v.accept).map((v) => v.name);
      expect(Object.keys(rejections).sort()).to.deep.equal(rejected.sort());
    });

    for (const [name, reason] of Object.entries(rejections)) {
      it(`rejects ${name}`, async function () {
        await expect(t.parseLock(byName[name].serialized, BRIDGE)).to.be.revertedWith(reason);
      });
    }

    it("rejects a lock whose sender is the bridge", async function () {
      const raw = bytes(byName.lock.serialized);
      bytes(BRIDGE).copy(raw, senderOffset(raw));
      await expect(t.parseLock(hex(raw), BRIDGE)).to.be.revertedWith("NimiqUtils: sender is the bridge");
    });

    it("rejects a lock to another bridge account", async function () {
      const raw = bytes(byName.lock.serialized);
      // recipient follows sender(20) ++ sender_type(1) ++ sender_data (empty: one length byte).
      let at = senderOffset(raw) + 20 + 1;
      at += lebLength(raw, at);
      Buffer.alloc(20, 0x33).copy(raw, at);
      await expect(t.parseLock(hex(raw), BRIDGE)).to.be.revertedWith("NimiqUtils: lock is to another bridge");
    });

    it("rejects non-zero flags (contract creation) on an otherwise valid lock", async function () {
      const raw = bytes(byName.lock.serialized);
      raw[flagsOffset(raw)] = 1; // TransactionFlags::CONTRACT_CREATION
      await expect(t.parseLock(hex(raw), BRIDGE)).to.be.revertedWith("NimiqUtils: flags are not zero");
    });

    it("rejects trailing bytes", async function () {
      const raw = Buffer.concat([bytes(byName.lock.serialized), Buffer.from([0])]);
      await expect(t.parseLock(hex(raw), BRIDGE)).to.be.revertedWith("NimiqUtils: trailing bytes");
    });

    it("rejects truncated input at every length", async function () {
      const raw = bytes(byName.lock.serialized);
      for (let len = 0; len < raw.length; len++) {
        await expect(t.parseLock(hex(raw.subarray(0, len)), BRIDGE), `length ${len}`).to.be.reverted;
      }
      await expect(t.parseLock(hex(raw.subarray(0, raw.length - 1)), BRIDGE)).to.be.revertedWith(
        "NimiqUtils: truncated"
      );
    });

    it("rejects a non-canonical LEB128 block number", async function () {
      const raw = bytes(byName.lock.serialized);
      const len = lebLength(raw, 1);
      // Same value, one byte longer: set the continuation bit on the last byte and append 0x00.
      const padded = Buffer.from(raw.subarray(1, 1 + len));
      padded[len - 1] |= 0x80;
      const mutated = Buffer.concat([raw.subarray(0, 1), padded, Buffer.from([0]), raw.subarray(1 + len)]);
      await expect(t.parseLock(hex(mutated), BRIDGE)).to.be.revertedWith(
        "NimiqUtils: non-canonical LEB128"
      );
    });

    it("rejects a block number wider than 32 bits", async function () {
      const raw = bytes(byName.lock.serialized);
      const len = lebLength(raw, 1);
      const wide = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x10]); // 2^32
      const mutated = Buffer.concat([raw.subarray(0, 1), wide, raw.subarray(1 + len)]);
      await expect(t.parseLock(hex(mutated), BRIDGE)).to.be.revertedWith("NimiqUtils: LEB128 overflow");
    });

    it("never interprets sender_data or proof bytes", async function () {
      // The vectors' locks carry a 98-byte signature proof; changing its bytes changes nothing.
      const raw = bytes(byName.lock.serialized);
      const flipped = Buffer.from(raw);
      flipped[raw.length - 5] ^= 0xff;
      const a = await t.parseLock(hex(raw), BRIDGE);
      const b = await t.parseLock(hex(flipped), BRIDGE);
      expect(b).to.deep.equal(a);
    });

    it("skips a sender_data whose length takes two LEB128 bytes", async function () {
      // The vectors' locks have empty sender_data: one 0x00 length byte after sender_type. Give
      // it 200 bytes instead, whose length is 0xc8 0x01, and fill them with 0xff, which would
      // not parse as any field.
      const raw = bytes(byName.lock.serialized);
      const at = senderOffset(raw) + 20 + 1;
      expect(raw[at]).to.equal(0);
      const senderData = Buffer.concat([Buffer.from([0xc8, 0x01]), Buffer.alloc(200, 0xff)]);
      const patched = Buffer.concat([raw.subarray(0, at), senderData, raw.subarray(at + 1)]);
      expect(await t.parseLock(hex(patched), BRIDGE)).to.deep.equal(await t.parseLock(hex(raw), BRIDGE));
      // One byte short of its stated length, it takes the recipient's first byte, so the length
      // of the recipient data is read as the recipient type.
      const short = Buffer.concat([raw.subarray(0, at), senderData.subarray(0, 201), raw.subarray(at + 1)]);
      await expect(t.parseLock(hex(short), BRIDGE)).to.be.revertedWith("NimiqUtils: recipient is not a bridge");
    });
  });

  describe("header fields", function () {
    it("rejects a header that is not its format's length", async function () {
      const content = bytes(vectors.trees[0].header.content);
      await expect(t.headerFields(hex(content.subarray(0, FORMAT.headerLength - 1)), FORMAT)).to.be.revertedWith(
        "NimiqUtils: wrong header length"
      );
    });

    it("reads the history root at the format's offset", async function () {
      const content = vectors.trees[0].header.content;
      const stateRoot = hex(bytes(content).subarray(FORMAT.stateRoot, FORMAT.stateRoot + 32));
      const [, , root] = await t.headerFields(content, { ...FORMAT, historyRoot: FORMAT.stateRoot });
      expect(root).to.equal(stateRoot);
    });

    it("rejects a header too short to carry a version", async function () {
      await expect(t.headerVersion("0x0500")).to.be.revertedWith("NimiqUtils: truncated");
    });
  });

  it("reports verifier gas by tree size, for the first and the last leaf", async function () {
    const rows = [];
    for (const tree of [...vectors.trees, vectors.largeTree]) {
      const gas = [];
      for (const p of [tree.proofs[0], tree.proofs[tree.proofs.length - 1]]) {
        const leaf = vectors.leaves[p.leafIndex % vectors.leaves.length].serialized;
        gas.push(await t.rootGas(leaf, p.proof.mmrSize, p.leafIndex, p.proof.nodes));
      }
      rows.push(`${tree.numLeaves} leaves: ${gas.join(" / ")} gas`);
    }
    console.log("      MMR verification (first / last leaf): " + rows.join("; "));
  });
});
