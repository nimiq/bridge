/* eslint-disable no-undef */
const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  vectors, H, hex, fromHex, tag, buildHeader, buildChain, blockHash, isElection, formatWithExtra,
  FORMAT, ANCHOR_HEIGHT, GENESIS, BATCH, EPOCH,
} = require("./helpers/headers");

// Header validation, header formats per version and the ring rule of the macro-header store.
const WINDOW = 1024;
const VERSION = 3;
const ANCHOR_HASH = vectors.anchor.blockHash;
const BATCHES_PER_EPOCH = EPOCH / BATCH;
const VERSION_REJECTED = "EvmOracle: version changes only by one, on an election block";

async function deployOracle(overrides = {}) {
  const args = {
    anchor: vectors.anchor.content,
    format: FORMAT,
    genesis: GENESIS,
    epoch: EPOCH,
    interval: BATCH,
    network: vectors.networkId,
    ...overrides,
  };
  const factory = await ethers.getContractFactory("EvmOracle");
  const oracle = await factory.deploy(
    args.anchor, args.format, args.genesis, args.epoch, args.interval, args.network
  );
  await oracle.waitForDeployment();
  return oracle;
}

// The oracle's format of `version`, as a plain object like FORMAT.
async function formatAt(oracle, version) {
  const format = await oracle.headerFormat(version);
  return Object.fromEntries(Object.keys(FORMAT).map((field) => [field, Number(format[field])]));
}

// Submits headers in batches small enough for one transaction each.
async function submitAll(oracle, headers, batchSize = 100) {
  for (let i = 0; i < headers.length; i += batchSize) {
    await oracle.submitMany(headers.slice(i, i + batchSize).map((h) => h.content));
  }
}

// The ring rule, recomputed off-chain: slot value after every write so far.
function ringAfter(headers) {
  const slots = new Array(WINDOW).fill(Buffer.alloc(32));
  headers.forEach((h, i) => {
    slots[i % WINDOW] = H(Buffer.concat([slots[i % WINDOW], h.hash]));
  });
  return slots;
}

describe("EvmOracle header builder", function () {
  it("reproduces every core-rs header vector byte for byte", function () {
    const all = [vectors.anchor, ...vectors.macroChain, vectors.versionCheck.v2];
    for (const v of all) {
      const built = buildHeader(v.height, v.parentElectionHash, v.historyRoot, {
        version: v.version,
        timestamp: BigInt(v.timestamp),
      });
      expect(hex(built), `height ${v.height} v${v.version}`).to.equal(v.content);
      expect(hex(blockHash(built))).to.equal(v.blockHash);
    }
  });

  it("places the testnet anchor off the epoch grid", function () {
    expect(ANCHOR_HEIGHT % EPOCH).to.not.equal(0);
    expect(isElection(ANCHOR_HEIGHT)).to.equal(true);
  });

  it("builds a made-up later layout whose fields are where its format says", function () {
    const height = ANCHOR_HEIGHT + BATCH;
    const header = buildHeader(height, ANCHOR_HASH, tag("history", height), {
      version: 4,
      extra: Buffer.alloc(5, 0xee),
    });
    const format = formatWithExtra(5);
    expect(header.length).to.equal(format.headerLength);
    expect(header.readUInt32BE(format.blockNumber)).to.equal(height);
    const at = (offset) => hex(header.subarray(offset, offset + 32));
    expect(at(format.parentElectionHash)).to.equal(ANCHOR_HASH);
    expect(at(format.stateRoot)).to.equal(hex(tag("state-root", height)));
    expect(at(format.historyRoot)).to.equal(hex(tag("history", height)));
  });
});

describe("EvmOracle", function () {
  let oracle;
  let owner;
  let other;

  beforeEach(async function () {
    [owner, other] = await ethers.getSigners();
    oracle = await deployOracle();
  });

  describe("deployment", function () {
    it("starts from the anchor header, read with core-rs's layout for its version", async function () {
      expect(await oracle.owner()).to.equal(owner.address);
      expect(await oracle.anchorHeight()).to.equal(ANCHOR_HEIGHT);
      expect(await oracle.latestHeight()).to.equal(ANCHOR_HEIGHT);
      expect(await oracle.latestTimestamp()).to.equal(vectors.anchor.timestamp);
      expect(await oracle.latestVersion()).to.equal(VERSION);
      expect(await oracle.latestElectionHash()).to.equal(ANCHOR_HASH);
      expect(await oracle.nextIndex()).to.equal(0);
      expect(await oracle.windowSize()).to.equal(WINDOW);
      for (const read of [oracle.earliestIndex(), oracle.getEntry(0), oracle.latestData()]) {
        await expect(read).to.be.revertedWith("EvmOracle: no header stored yet");
      }
      expect(await oracle.blocksPerEpoch()).to.equal(EPOCH);
      expect(await oracle.headerInterval()).to.equal(BATCH);
      expect(await oracle.networkId()).to.equal(vectors.networkId);
      expect(await formatAt(oracle, VERSION)).to.deep.equal(FORMAT);
      expect(FORMAT).to.deep.include({ headerLength: 371, historyRoot: 307 });
    });

    it("rejects inconsistent parameters", async function () {
      await expect(deployOracle({ interval: 0 })).to.be.revertedWith(
        "EvmOracle: zero header interval"
      );
      await expect(deployOracle({ epoch: 0 })).to.be.revertedWith("EvmOracle: zero epoch length");
      for (const lengths of [
        { interval: EPOCH + BATCH },
        { interval: 7 * BATCH },
        { epoch: EPOCH + 1 },
      ]) {
        await expect(deployOracle(lengths), JSON.stringify(lengths)).to.be.revertedWith(
          "EvmOracle: header interval must divide the epoch"
        );
      }
      await expect(
        deployOracle({ format: { ...FORMAT, historyRoot: FORMAT.headerLength } })
      ).to.be.revertedWith("EvmOracle: header field out of bounds");
    });

    it("rejects an anchor header that does not match the parameters", async function () {
      const anchor = fromHex(vectors.anchor.content);
      await expect(deployOracle({ network: 24 })).to.be.revertedWith("EvmOracle: wrong network");
      await expect(deployOracle({ anchor: anchor.subarray(0, 370) })).to.be.revertedWith(
        "EvmOracle: wrong header length"
      );
      await expect(deployOracle({ anchor: anchor.subarray(0, 2) })).to.be.revertedWith(
        "EvmOracle: header too short"
      );
    });

    it("rejects an anchor that is not an election block of the network", async function () {
      // The anchor's hash is the first header's parent election: an oracle anchored on a
      // checkpoint would refuse every header, so it is refused at deployment.
      const checkpoint = vectors.macroChain[0];
      expect(checkpoint.isElection).to.equal(false);
      for (const overrides of [
        { anchor: checkpoint.content },
        // The genesis given wrong: off by a batch, or above the anchor.
        { genesis: GENESIS + BATCH },
        { genesis: ANCHOR_HEIGHT + EPOCH },
        // An oracle of election blocks needs one as its anchor too.
        { anchor: checkpoint.content, interval: EPOCH },
      ]) {
        await expect(deployOracle(overrides), JSON.stringify(Object.keys(overrides))).to.be.revertedWith(
          "EvmOracle: anchor is not an election block"
        );
      }
    });

    it("takes any election block as its anchor, the genesis included", async function () {
      const atGenesis = await deployOracle({ genesis: ANCHOR_HEIGHT });
      expect(await atGenesis.anchorHeight()).to.equal(ANCHOR_HEIGHT);

      // A later election block of the core-rs vectors, and the header after it follows.
      const election = vectors.macroChain.find((c) => c.isElection);
      const after = vectors.macroChain.find((c) => c.height === election.height + BATCH);
      const later = await deployOracle({ anchor: election.content });
      expect(await later.anchorHeight()).to.equal(election.height);
      await expect(later.submit(after.content)).to.emit(later, "Submitted");
    });
  });

  describe("submit", function () {
    it("stores the first checkpoint after the anchor (core-rs vector)", async function () {
      const v = vectors.macroChain[0];
      const newEntry = hex(H(Buffer.concat([Buffer.alloc(32), fromHex(v.blockHash)])));
      await expect(oracle.submit(v.content))
        .to.emit(oracle, "Submitted")
        .withArgs(0, v.height, v.blockHash, newEntry);
      expect(await oracle.entryAt(0)).to.equal(newEntry);
      expect(await oracle.nextIndex()).to.equal(1);
      expect(await oracle.latestHeight()).to.equal(v.height);
      expect(await oracle.latestTimestamp()).to.equal(v.timestamp);
      expect(await oracle.latestVersion()).to.equal(v.version);
      expect(await oracle.latestData()).to.equal(newEntry);
      expect(await oracle.earliestIndex()).to.equal(0);
      expect(await oracle.getEntry(0)).to.deep.equal([v.height, newEntry]);
    });

    it("only the owner can submit", async function () {
      await expect(oracle.connect(other).submit(vectors.macroChain[0].content)).to.be.revertedWith(
        "EvmOracle: caller is not the owner"
      );
      await expect(oracle.connect(other).submitMany([vectors.macroChain[0].content])).to.be.revertedWith(
        "EvmOracle: caller is not the owner"
      );
    });

    it("indexes the index and the height, so a slot's writes can be fetched directly", async function () {
      const chain = buildChain(ANCHOR_HEIGHT, ANCHOR_HASH, 3);
      await submitAll(oracle, chain);
      const byIndex = await oracle.queryFilter(oracle.filters.Submitted(1));
      expect(byIndex.length).to.equal(1);
      expect(byIndex[0].args.height).to.equal(chain[1].height);
      const byHeight = await oracle.queryFilter(oracle.filters.Submitted(null, chain[2].height));
      expect(byHeight.map((l) => l.args.index)).to.deep.equal([2n]);
    });
  });

  describe("header validation", function () {
    const next = ANCHOR_HEIGHT + BATCH;
    const valid = () => buildHeader(next, ANCHOR_HASH, tag("history", next));

    it("accepts the valid header these cases mutate", async function () {
      await expect(oracle.submit(valid())).to.emit(oracle, "Submitted");
    });

    it("rejects a header that is not exactly its version's length", async function () {
      const h = valid();
      for (const bad of [h.subarray(0, 370), Buffer.concat([h, Buffer.from([0])])]) {
        await expect(oracle.submit(bad)).to.be.revertedWith("EvmOracle: wrong header length");
      }
      await expect(oracle.submit(h.subarray(0, 2))).to.be.revertedWith("EvmOracle: header too short");
    });

    it("rejects any other version before reading the rest of the header", async function () {
      // A real v1 header has no diff_root and is 339 bytes, yet it is rejected for its version,
      // not its length. The v2 vector is otherwise a valid next header.
      expect(vectors.versionCheck.v1.length).to.equal(339);
      expect(vectors.versionCheck.v2.height).to.equal(next);
      for (const v of [vectors.versionCheck.v1, vectors.versionCheck.v2]) {
        await expect(oracle.submit(v.content), `v${v.version}`).to.be.revertedWith(
          VERSION_REJECTED
        );
      }
      for (const version of [4, 99]) {
        const h = buildHeader(next, ANCHOR_HASH, tag("history", next), { version });
        await expect(oracle.submit(h), `v${version}`).to.be.revertedWith(VERSION_REJECTED);
      }
    });

    it("rejects a wrong network", async function () {
      const h = buildHeader(next, ANCHOR_HASH, tag("history", next), { network: 24 });
      await expect(oracle.submit(h)).to.be.revertedWith("EvmOracle: wrong network");
    });

    it("rejects a gap", async function () {
      const h = buildHeader(next + BATCH, ANCHOR_HASH, tag("history", next + BATCH));
      await expect(oracle.submit(h)).to.be.revertedWith("EvmOracle: not the next macro block");
    });

    it("rejects a micro block height", async function () {
      const h = buildHeader(next - 1, ANCHOR_HASH, tag("history", next - 1));
      await expect(oracle.submit(h)).to.be.revertedWith("EvmOracle: not the next macro block");
    });

    it("rejects a repeated height", async function () {
      await oracle.submit(valid());
      await expect(oracle.submit(valid())).to.be.revertedWith("EvmOracle: not the next macro block");
    });

    it("rejects a timestamp below the previous one, the anchor's first, and accepts an equal one", async function () {
      const at = (height, timestamp) =>
        buildHeader(height, ANCHOR_HASH, tag("history", height), { timestamp });
      const anchor = BigInt(vectors.anchor.timestamp);
      await expect(oracle.submit(at(next, anchor - 1n))).to.be.revertedWith(
        "EvmOracle: timestamp decreased"
      );
      await oracle.submit(at(next, anchor + 5_000n));
      const second = next + BATCH;
      await expect(oracle.submit(at(second, anchor + 4_999n))).to.be.revertedWith(
        "EvmOracle: timestamp decreased"
      );
      await expect(oracle.submit(at(second, anchor + 5_000n))).to.emit(oracle, "Submitted");
    });

    it("rejects a wrong parent election hash", async function () {
      const h = buildHeader(next, tag("not-the-anchor", 0), tag("history", next));
      await expect(oracle.submit(h)).to.be.revertedWith("EvmOracle: wrong parent election hash");
    });

    it("submitMany is atomic: one bad header stores none", async function () {
      const chain = buildChain(ANCHOR_HEIGHT, ANCHOR_HASH, 3);
      const bad = buildHeader(chain[2].height, tag("wrong", 0), tag("history", chain[2].height));
      await expect(
        oracle.submitMany([chain[0].content, chain[1].content, bad])
      ).to.be.revertedWith("EvmOracle: wrong parent election hash");
      expect(await oracle.nextIndex()).to.equal(0);
    });

    it("submitMany equals submitting one by one", async function () {
      const chain = buildChain(ANCHOR_HEIGHT, ANCHOR_HASH, 5);
      const one = await deployOracle();
      for (const h of chain) await one.submit(h.content);
      await oracle.submitMany(chain.map((h) => h.content));
      for (let i = 0; i < chain.length; i++) {
        expect(await oracle.entryAt(i)).to.equal(await one.entryAt(i));
      }
    });
  });

  describe("testnet election detection (genesis 3,032,010)", function () {
    // One full epoch: 720 batches from the anchor to the next election, then one more.
    let chain;

    before(function () {
      chain = buildChain(ANCHOR_HEIGHT, ANCHOR_HASH, BATCHES_PER_EPOCH + 1);
    });

    it("counts elections from the anchor, so the chain continues past the next election", async function () {
      const election = chain[BATCHES_PER_EPOCH - 1];
      expect(election.height).to.equal(ANCHOR_HEIGHT + EPOCH);
      expect(election.height % EPOCH).to.not.equal(0); // a "height % epoch" rule would miss it
      // The builder's election header is the core-rs election vector.
      const v = vectors.macroChain.find((c) => c.height === election.height);
      expect(hex(election.hash)).to.equal(v.blockHash);

      await submitAll(oracle, chain.slice(0, BATCHES_PER_EPOCH));
      expect(await oracle.latestElectionHash()).to.equal(hex(election.hash));

      // The header after it names the new election as its parent, and is accepted.
      const after = chain[BATCHES_PER_EPOCH];
      expect(hex(after.content.subarray(51, 83))).to.equal(hex(election.hash));
      await expect(oracle.submit(after.content)).to.emit(oracle, "Submitted");
    });

    it("rejects a post-election header that still names the old election", async function () {
      await submitAll(oracle, chain.slice(0, BATCHES_PER_EPOCH));
      const after = chain[BATCHES_PER_EPOCH];
      const stale = buildHeader(after.height, ANCHOR_HASH, tag("history", after.height));
      await expect(oracle.submit(stale)).to.be.revertedWith("EvmOracle: wrong parent election hash");
    });

    it("does not treat checkpoints as elections", async function () {
      await submitAll(oracle, chain.slice(0, 3));
      expect(await oracle.latestElectionHash()).to.equal(ANCHOR_HASH);
    });
  });

  describe("header formats", function () {
    const V4 = formatWithExtra(32);

    it("only the owner sets a format", async function () {
      await expect(oracle.connect(other).setHeaderFormat(4, V4)).to.be.revertedWith(
        "EvmOracle: caller is not the owner"
      );
    });

    it("sets a new format only for the version after the latest", async function () {
      await expect(oracle.setHeaderFormat(VERSION + 2, V4)).to.be.revertedWith(
        "EvmOracle: not the next version"
      );
      // Older than the anchor: the oracle never had that version.
      await expect(oracle.setHeaderFormat(VERSION - 1, FORMAT)).to.be.revertedWith(
        "EvmOracle: unsupported header version"
      );
      await expect(oracle.setHeaderFormat(4, V4))
        .to.emit(oracle, "HeaderFormatSet")
        .withArgs(4, Object.values(V4));
      expect(await formatAt(oracle, 4)).to.deep.equal(V4);
      expect(await formatAt(oracle, VERSION)).to.deep.equal(FORMAT);
    });

    it("fixes the fields the anchor was read at, and lets the roots be corrected", async function () {
      for (const field of ["headerLength", "blockNumber", "timestamp", "parentElectionHash"]) {
        const moved = { ...FORMAT, [field]: FORMAT[field] + 1 };
        await expect(oracle.setHeaderFormat(VERSION, moved), field).to.be.revertedWith(
          "EvmOracle: checked fields are fixed"
        );
      }
      const swapped = { ...FORMAT, stateRoot: FORMAT.historyRoot, historyRoot: FORMAT.stateRoot };
      await expect(oracle.setHeaderFormat(VERSION, swapped))
        .to.emit(oracle, "HeaderFormatSet")
        .withArgs(VERSION, Object.values(swapped));
      expect(await formatAt(oracle, VERSION)).to.deep.equal(swapped);
    });

    it("has no format for a version nobody set", async function () {
      await expect(oracle.headerFormat(4)).to.be.revertedWith("EvmOracle: unsupported header version");
    });

    it("rejects a format a ring or MMR node could pass as, or whose fields do not fit", async function () {
      const cases = [
        [{ ...V4, headerLength: 64 }, "EvmOracle: header format too short"],
        [{ ...V4, headerLength: 72 }, "EvmOracle: header format too short"],
        // Inside the network and version prefix.
        [{ ...V4, blockNumber: 2 }, "EvmOracle: header field out of bounds"],
        // Running past the end, for each field.
        [{ ...V4, blockNumber: V4.headerLength - 3 }, "EvmOracle: header field out of bounds"],
        [{ ...V4, timestamp: V4.headerLength - 7 }, "EvmOracle: header field out of bounds"],
        [{ ...V4, parentElectionHash: V4.headerLength - 31 }, "EvmOracle: header field out of bounds"],
        [{ ...V4, stateRoot: V4.headerLength - 31 }, "EvmOracle: header field out of bounds"],
        [{ ...V4, historyRoot: V4.headerLength - 31 }, "EvmOracle: header field out of bounds"],
        // Overlapping another field, by a few bytes, by one, or exactly.
        [{ ...V4, timestamp: V4.blockNumber + 2 }, "EvmOracle: header fields overlap"],
        [{ ...V4, historyRoot: V4.stateRoot + 31 }, "EvmOracle: header fields overlap"],
        [{ ...V4, stateRoot: V4.parentElectionHash }, "EvmOracle: header fields overlap"],
      ];
      for (const [format, reason] of cases) {
        await expect(oracle.setHeaderFormat(4, format), JSON.stringify(format)).to.be.revertedWith(reason);
      }
      // A field may end at the header's last byte, and fields may touch.
      for (const format of [
        { ...V4, historyRoot: V4.headerLength - 32 },
        { ...V4, historyRoot: V4.stateRoot + 32 },
      ]) {
        await expect(oracle.setHeaderFormat(4, format), JSON.stringify(format)).to.emit(
          oracle,
          "HeaderFormatSet"
        );
      }
    });
  });

  describe("protocol upgrades", function () {
    // A made-up version 4 with 32 more bytes right after the version, so every field moves.
    const EXTRA = Buffer.alloc(32, 0x44);
    const V4 = formatWithExtra(EXTRA.length);
    const ELECTION = ANCHOR_HEIGHT + EPOCH;
    // The v3 checkpoints from the anchor up to the next election block.
    let checkpoints;

    before(function () {
      checkpoints = buildChain(ANCHOR_HEIGHT, ANCHOR_HASH, BATCHES_PER_EPOCH - 1);
      expect(isElection(ELECTION)).to.equal(true);
    });

    const header = (version, height, parentElection, opts = {}) =>
      buildHeader(height, parentElection, tag("history", height), { version, ...opts });
    const v4 = (height, parentElection) => header(4, height, parentElection, { extra: EXTRA });

    it("accepts the next version on an election block, and reads its headers in its format", async function () {
      await oracle.setHeaderFormat(4, V4);
      await submitAll(oracle, checkpoints);
      const upgrade = v4(ELECTION, ANCHOR_HASH);
      await expect(oracle.submit(upgrade)).to.emit(oracle, "Submitted");
      expect(await oracle.latestVersion()).to.equal(4);
      expect(await oracle.latestHeight()).to.equal(ELECTION);
      expect(await oracle.latestElectionHash()).to.equal(hex(blockHash(upgrade)));

      const after = v4(ELECTION + BATCH, blockHash(upgrade));
      await expect(oracle.submit(after)).to.emit(oracle, "Submitted");
      expect(await oracle.latestHeight()).to.equal(ELECTION + BATCH);
      expect(await oracle.latestTimestamp()).to.equal(after.readBigUInt64BE(V4.timestamp));
    });

    it("records the election block where the next version starts", async function () {
      await oracle.setHeaderFormat(4, V4);
      await submitAll(oracle, checkpoints);
      expect(await oracle.versionStart(VERSION)).to.equal(0);
      expect(await oracle.versionStart(4)).to.equal(0);

      const upgrade = v4(ELECTION, ANCHOR_HASH);
      await oracle.submit(upgrade);
      await oracle.submit(v4(ELECTION + BATCH, blockHash(upgrade)));
      expect(await oracle.versionStart(4)).to.equal(ELECTION);
      expect(await oracle.versionStart(VERSION)).to.equal(0);
    });

    it("never returns to an older version", async function () {
      await oracle.setHeaderFormat(4, V4);
      await submitAll(oracle, checkpoints);
      const upgrade = v4(ELECTION, ANCHOR_HASH);
      await oracle.submit(upgrade);
      const v3 = header(VERSION, ELECTION + BATCH, blockHash(upgrade));
      await expect(oracle.submit(v3)).to.be.revertedWith(VERSION_REJECTED);
    });

    it("rejects the next version on a checkpoint", async function () {
      await oracle.setHeaderFormat(4, V4);
      await expect(oracle.submit(v4(ANCHOR_HEIGHT + BATCH, ANCHOR_HASH))).to.be.revertedWith(
        VERSION_REJECTED
      );
    });

    it("rejects a version that skips one", async function () {
      await oracle.setHeaderFormat(4, V4);
      await submitAll(oracle, checkpoints);
      const skip = header(5, ELECTION, ANCHOR_HASH, { extra: EXTRA });
      await expect(oracle.submit(skip)).to.be.revertedWith(VERSION_REJECTED);
    });

    it("stops at a version without a format, and continues without a gap once it is set", async function () {
      await submitAll(oracle, checkpoints);
      const upgrade = v4(ELECTION, ANCHOR_HASH);
      await expect(oracle.submit(upgrade)).to.be.revertedWith("EvmOracle: unsupported header version");
      await oracle.setHeaderFormat(4, V4);
      await expect(oracle.submit(upgrade)).to.emit(oracle, "Submitted");
      expect(await oracle.nextIndex()).to.equal(BATCHES_PER_EPOCH);
    });

    it("lets a format be corrected until its version is in use, then only its roots", async function () {
      // Set by mistake to v3's layout: the upgrade does not match it and is rejected.
      await oracle.setHeaderFormat(4, FORMAT);
      await submitAll(oracle, checkpoints);
      const upgrade = v4(ELECTION, ANCHOR_HASH);
      await expect(oracle.submit(upgrade)).to.be.revertedWith("EvmOracle: wrong header length");

      await oracle.setHeaderFormat(4, V4);
      await oracle.submit(upgrade);
      // Both the version in use and the one before it keep their checked fields.
      for (const [version, wrong] of [[4, FORMAT], [VERSION, V4]]) {
        await expect(oracle.setHeaderFormat(version, wrong), `v${version}`).to.be.revertedWith(
          "EvmOracle: checked fields are fixed"
        );
      }
      expect(await formatAt(oracle, 4)).to.deep.equal(V4);
      for (const [version, format] of [[4, V4], [VERSION, FORMAT]]) {
        const swapped = { ...format, stateRoot: format.historyRoot, historyRoot: format.stateRoot };
        await expect(oracle.setHeaderFormat(version, swapped), `v${version}`).to.emit(
          oracle,
          "HeaderFormatSet"
        );
        expect(await formatAt(oracle, version)).to.deep.equal(swapped);
      }
      // The next version can still be prepared.
      await expect(oracle.setHeaderFormat(5, V4)).to.emit(oracle, "HeaderFormatSet");
    });
  });

  describe("an oracle of election blocks: a header interval an epoch long", function () {
    // A whole chain over three epochs, and the election blocks in it, each naming the last.
    let chain;
    let elections;

    before(function () {
      chain = buildChain(ANCHOR_HEIGHT, ANCHOR_HASH, 3 * BATCHES_PER_EPOCH);
      elections = chain.filter((h) => isElection(h.height));
      expect(elections.map((h) => h.height)).to.deep.equal(
        [1, 2, 3].map((n) => ANCHOR_HEIGHT + n * EPOCH)
      );
    });

    beforeEach(async function () {
      oracle = await deployOracle({ interval: EPOCH });
    });

    it("keeps Nimiq's epoch, and a header interval as long", async function () {
      expect(await oracle.blocksPerEpoch()).to.equal(EPOCH);
      expect(await oracle.headerInterval()).to.equal(EPOCH);
    });

    it("takes each election block in turn, and no checkpoint", async function () {
      await expect(oracle.submit(chain[0].content)).to.be.revertedWith(
        "EvmOracle: not the next macro block"
      );
      await expect(oracle.submit(elections[1].content)).to.be.revertedWith(
        "EvmOracle: not the next macro block"
      );
      await submitAll(oracle, elections);
      expect(await oracle.latestHeight()).to.equal(elections[2].height);
      expect(await oracle.latestElectionHash()).to.equal(hex(elections[2].hash));
      expect(await oracle.nextIndex()).to.equal(3);
      expect(await oracle.entryAt(2)).to.equal(hex(ringAfter(elections)[2]));
    });

    it("chains each election block to the one before it", async function () {
      await oracle.submit(elections[0].content);
      const unlinked = buildHeader(elections[1].height, ANCHOR_HASH, tag("history", elections[1].height));
      await expect(oracle.submit(unlinked)).to.be.revertedWith("EvmOracle: wrong parent election hash");
    });

    it("lets the version change on the first header, an election block", async function () {
      await oracle.setHeaderFormat(VERSION + 1, FORMAT);
      const height = elections[0].height;
      const upgrade = buildHeader(height, ANCHOR_HASH, tag("history", height), { version: VERSION + 1 });
      await oracle.submit(upgrade);
      expect(await oracle.latestVersion()).to.equal(VERSION + 1);
      expect(await oracle.versionStart(VERSION + 1)).to.equal(height);
    });

    it("getDataForHeight counts the indices an epoch apart", async function () {
      await submitAll(oracle, elections);
      const [index, data] = await oracle.getDataForHeight(elections[1].height);
      expect(index).to.equal(1);
      expect(data).to.equal(await oracle.entryAt(1));
      await expect(oracle.getDataForHeight(chain[0].height)).to.be.revertedWith(
        "EvmOracle: no header stored at that height"
      );
    });
  });

  describe("an oracle of one macro block in several batches", function () {
    // A third of an epoch: the oracle stores two checkpoints and the election block of each epoch.
    const INTERVAL = (BATCHES_PER_EPOCH / 3) * BATCH;
    let chain;
    let stored;

    before(function () {
      chain = buildChain(ANCHOR_HEIGHT, ANCHOR_HASH, BATCHES_PER_EPOCH + BATCHES_PER_EPOCH / 3);
      stored = chain.filter((h) => (h.height - ANCHOR_HEIGHT) % INTERVAL === 0);
      expect(stored.map((h) => h.height)).to.deep.equal(
        [1, 2, 3, 4].map((n) => ANCHOR_HEIGHT + n * INTERVAL)
      );
      expect(isElection(stored[2].height)).to.equal(true);
    });

    beforeEach(async function () {
      oracle = await deployOracle({ interval: INTERVAL });
    });

    it("takes the block a header interval on, the election block among them", async function () {
      await expect(oracle.submit(chain[0].content)).to.be.revertedWith(
        "EvmOracle: not the next macro block"
      );
      await submitAll(oracle, stored.slice(0, 3));
      expect(await oracle.latestElectionHash()).to.equal(hex(stored[2].hash));
      // The checkpoint after the election block names it.
      await oracle.submit(stored[3].content);
      expect(await oracle.latestHeight()).to.equal(stored[3].height);
      expect(await oracle.latestElectionHash()).to.equal(hex(stored[2].hash));
      const [index] = await oracle.getDataForHeight(stored[2].height);
      expect(index).to.equal(2);
    });
  });

  describe("ring buffer", function () {
    let chain;

    before(function () {
      chain = buildChain(ANCHOR_HEIGHT, ANCHOR_HASH, WINDOW + 3);
    });

    it("folds each write into the value it overwrites, past the first rotation", async function () {
      await submitAll(oracle, chain);
      const expected = ringAfter(chain);
      for (const i of [0, 1, 2, 3, 500, WINDOW - 1, WINDOW, WINDOW + 1, WINDOW + 2]) {
        expect(await oracle.entryAt(i), `index ${i}`).to.equal(hex(expected[i % WINDOW]));
      }
      // Slot 0 now commits to index 0 and index 1024: H(H(0 ++ hash_0) ++ hash_1024).
      const slot0 = H(Buffer.concat([H(Buffer.concat([Buffer.alloc(32), chain[0].hash])), chain[WINDOW].hash]));
      expect(await oracle.entryAt(0)).to.equal(hex(slot0));
      expect(await oracle.entryAt(WINDOW)).to.equal(hex(slot0));
      expect(await oracle.earliestIndex()).to.equal(3);
      expect(await oracle.nextIndex()).to.equal(WINDOW + 3);
    });

    it("entryAt serves overwritten indices and refuses unwritten ones", async function () {
      await submitAll(oracle, chain.slice(0, 2));
      await expect(oracle.entryAt(2)).to.be.revertedWith("EvmOracle: index not written yet");
    });

    it("getDataForHeight computes the index and enforces the window", async function () {
      await submitAll(oracle, chain);
      const [index, data] = await oracle.getDataForHeight(chain[5].height);
      expect(index).to.equal(5);
      expect(data).to.equal(await oracle.entryAt(5));
      // Evicted (index 0 < earliestIndex 3), the anchor itself, and the future.
      for (const height of [chain[0].height, ANCHOR_HEIGHT, chain[chain.length - 1].height + BATCH]) {
        await expect(oracle.getDataForHeight(height), `height ${height}`).to.be.revertedWith(
          "EvmOracle: height not found"
        );
      }
      await expect(oracle.getDataForHeight(chain[5].height + 1)).to.be.revertedWith(
        "EvmOracle: no header stored at that height"
      );
    });

    it("getEntry returns the height and value of indices still in the window", async function () {
      await submitAll(oracle, chain);
      const [height, data] = await oracle.getEntry(WINDOW + 2);
      expect(height).to.equal(chain[WINDOW + 2].height);
      expect(data).to.equal(await oracle.entryAt(WINDOW + 2));
      await expect(oracle.getEntry(2)).to.be.revertedWith("EvmOracle: index too old");
      await expect(oracle.getEntry(WINDOW + 3)).to.be.revertedWith("EvmOracle: index too large");
    });
  });

  it("two-step transferOwnership: nomination does not change owner until accepted", async function () {
    await oracle.transferOwnership(other.address);
    expect(await oracle.owner()).to.equal(owner.address);
    expect(await oracle.pendingOwner()).to.equal(other.address);
    await expect(oracle.connect(owner).acceptOwnership()).to.be.revertedWith(
      "EvmOracle: caller is not pendingOwner"
    );
    await oracle.connect(other).acceptOwnership();
    expect(await oracle.owner()).to.equal(other.address);
    expect(await oracle.pendingOwner()).to.equal(ethers.ZeroAddress);
    await expect(oracle.connect(owner).submit(vectors.macroChain[0].content)).to.be.revertedWith(
      "EvmOracle: caller is not the owner"
    );
    await expect(oracle.connect(owner).setHeaderFormat(4, FORMAT)).to.be.revertedWith(
      "EvmOracle: caller is not the owner"
    );
  });

  it("lets only the owner nominate, never the zero address, and logs every step", async function () {
    const [, , mistaken] = await ethers.getSigners();
    await expect(oracle.deploymentTransaction())
      .to.emit(oracle, "OwnerChanged")
      .withArgs(ethers.ZeroAddress, owner.address);
    await expect(oracle.connect(other).transferOwnership(other.address)).to.be.revertedWith(
      "EvmOracle: caller is not the owner"
    );
    await expect(oracle.transferOwnership(ethers.ZeroAddress)).to.be.revertedWith("EvmOracle: zero newOwner");
    expect(await oracle.pendingOwner()).to.equal(ethers.ZeroAddress);

    // A nomination cannot be withdrawn to zero, only replaced.
    await expect(oracle.transferOwnership(mistaken.address))
      .to.emit(oracle, "OwnershipTransferStarted")
      .withArgs(owner.address, mistaken.address);
    await expect(oracle.transferOwnership(other.address))
      .to.emit(oracle, "OwnershipTransferStarted")
      .withArgs(owner.address, other.address);
    await expect(oracle.connect(mistaken).acceptOwnership()).to.be.revertedWith(
      "EvmOracle: caller is not pendingOwner"
    );
    await expect(oracle.connect(other).acceptOwnership())
      .to.emit(oracle, "OwnerChanged")
      .withArgs(owner.address, other.address);
    await expect(oracle.connect(owner).transferOwnership(owner.address)).to.be.revertedWith(
      "EvmOracle: caller is not the owner"
    );
  });
});

// The outbound generic forwarder.
describe("EvmOracle forward", function () {
  let oracle;
  let owner;
  let other;

  beforeEach(async function () {
    [owner, other] = await ethers.getSigners();
    oracle = await deployOracle();
  });

  it("emits the data tagged with the calling account as source", async function () {
    const data = "0x0102030405";
    await expect(oracle.connect(other).forward(data))
      .to.emit(oracle, "DataForwarded")
      .withArgs(other.address, data);
  });

  it("tags the calling contract, not the transaction origin, as source", async function () {
    const caller = await (await ethers.getContractFactory("ForwardCaller")).deploy();
    await caller.waitForDeployment();
    const data = "0xdeadbeef";
    await expect(caller.connect(other).callForward(await oracle.getAddress(), data))
      .to.emit(oracle, "DataForwarded")
      .withArgs(await caller.getAddress(), data);
  });

  it("is permissionless: the owner is not required", async function () {
    await expect(oracle.connect(other).forward("0x")).to.not.be.reverted;
    await expect(oracle.connect(owner).forward("0x")).to.not.be.reverted;
  });

  it("accepts data of exactly the cap and rejects one byte more", async function () {
    const cap = Number(await oracle.MAX_FORWARD_DATA_LENGTH());
    expect(cap).to.equal(3584);
    const atCap = ethers.hexlify(new Uint8Array(cap).fill(0xab));
    await expect(oracle.forward(atCap))
      .to.emit(oracle, "DataForwarded")
      .withArgs(owner.address, atCap);
    const overCap = ethers.hexlify(new Uint8Array(cap + 1));
    await expect(oracle.forward(overCap)).to.be.revertedWith("EvmOracle: forward data too long");
  });

  it("keeps no state", async function () {
    await oracle.submit(vectors.macroChain[0].content);
    const before = [await oracle.nextIndex(), await oracle.latestData(), await oracle.latestHeight()];
    await oracle.connect(other).forward("0x1234");
    const after = [await oracle.nextIndex(), await oracle.latestData(), await oracle.latestHeight()];
    expect(after).to.deep.equal(before);
  });
});
