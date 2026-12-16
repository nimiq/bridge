const { expect } = require("chai");
const { ethers } = require("hardhat");
const vectors = require("./vectors/history-proofs.json");
const { H, hex, lockData, historicTransaction, leafHash, perfectTreeProof, headerWithRoot, Ring, FORMAT, VERSION } = require("./helpers/lock");
const { writeReport } = require("./helpers/report");

// A history proof of depth d is d siblings. The verifier never sees the rest of the tree, so a
// leaf in a perfect tree of 2^d leaves measures what a real proof of that depth costs. A ring
// segment of length r means the header's slot was overwritten r - 1 times since; a one-slot
// oracle reaches any length with r - 1 writes.
const DEPTHS = [0, 4, 8, 12, 16, 20];
const RING_LENGTHS = [1, 2, 4, 8];
const HEADER_TEMPLATE = vectors.trees[0].header.content;
const E = vectors.historicTransactions.find((t) => t.name === "lock").expected;

// A header a minute rotates the 1,024-slot ring about every 17 hours: 513 times a year.
const ROTATIONS_PER_YEAR = Math.floor((365.25 * 24 * 60) / 1024);
// Polygon's nodes refuse a transaction whose signed encoding exceeds 128 KB, as geth does, or
// whose gas limit exceeds 2^25: Bor's EIP-7825 cap, twice Ethereum's.
const TX_MAX_SIZE = 128 * 1024;
const TX_GAS_LIMIT = 2 ** 25;

// The bridge on a one-slot oracle, and mintOnce, which mints a fresh lock with a history proof of
// `depth` and a ring segment of `ringLength`, and returns its gas and arguments.
async function setup() {
  const [, destination, sponsor] = await ethers.getSigners();
  const oracle = await (await ethers.getContractFactory("MockOracle")).deploy();
  await oracle.setWindow(1);
  await oracle.setHeaderFormat(VERSION, FORMAT);
  const bridge = await (await ethers.getContractFactory("EvmBridge")).deploy();
  await bridge.setOracle(await oracle.getAddress());
  await bridge.setNimiqBridgeAddress(vectors.nimiqBridge);
  await bridge.setNimiqNetworkId(vectors.networkId);
  const parser = await (await ethers.getContractFactory("LockParser")).deploy();
  await bridge.setLockParser(VERSION, await parser.getAddress());
  const ring = new Ring(1);
  const { chainId } = await ethers.provider.getNetwork();
  const domain = { name: "Nimiq Bridge", version: "1", chainId, verifyingContract: await bridge.getAddress() };

  let nonce = 0;
  async function mintOnce(depth, ringLength, signed = false) {
    nonce++;
    const tx = historicTransaction({
      historicNetworkId: vectors.networkId,
      blockNumber: 3_464_018,
      blockTime: 1_790_000_008_000,
      sender: E.sender,
      recipient: vectors.nimiqBridge,
      recipientData: lockData({ nonce, destination: destination.address, evmChainId: chainId, evmBridge: await bridge.getAddress() }),
      value: E.value,
      fee: E.fee,
      validityStartHeight: E.validityStartHeight,
    });
    const siblings = Array.from({ length: depth }, (_, i) => H(Buffer.from(`${nonce}:${i}`)));
    const { proof, root } = perfectTreeProof(leafHash(tx), siblings);
    const header = headerWithRoot(HEADER_TEMPLATE, root);
    await oracle.push(H(header));
    const index = ring.record(H(header));
    const fillers = Array.from({ length: ringLength - 1 }, (_, i) => H(Buffer.from(`filler ${nonce}:${i}`)));
    for (let i = 0; i < fillers.length; i += 1000) await oracle.pushMany(fillers.slice(i, i + 1000));
    fillers.forEach((filler) => ring.record(filler));
    const args = [hex(tx), proof, hex(header), index, ring.segment(index)];
    expect(args[4]).to.have.length(ringLength);
    const sent = signed
      ? bridge.connect(sponsor).mintWithSignature(...args, await destination.signTypedData(domain, { MintAuthorization: [{ name: "leaf", type: "bytes32" }] }, { leaf: hex(leafHash(tx)) }))
      : bridge.connect(destination).mint(...args);
    const receipt = await (await sent).wait();
    expect(receipt.status).to.equal(1);
    return { gas: Number(receipt.gasUsed), args };
  }

  return { bridge, chainId, mintOnce };
}

// The size of a signed EIP-1559 transaction calling mint with `args` and gas limit `gas`.
function signedSize(bridge, chainId, args, gas) {
  const tx = ethers.Transaction.from({
    type: 2,
    chainId,
    nonce: 1_000_000,
    to: vectors.evmBridge,
    data: bridge.interface.encodeFunctionData("mint", args),
    gasLimit: gas,
    maxFeePerGas: 1_000_000_000_000n,
    maxPriorityFeePerGas: 100_000_000_000n,
  });
  tx.signature = new ethers.Wallet(ethers.id("gas test")).signingKey.sign(tx.unsignedHash);
  return ethers.getBytes(tx.serialized).length;
}

// The least a Prague transaction calling mint with `args` pays (EIP-7623): 21,000 and 10 gas per
// calldata token, a zero byte being one token and any other byte four.
function calldataFloor(bridge, args) {
  const data = ethers.getBytes(bridge.interface.encodeFunctionData("mint", args));
  return 21_000 + 10 * data.reduce((tokens, byte) => tokens + (byte === 0 ? 1 : 4), 0);
}

describe("EvmBridge mint gas", function () {
  it("measures mint by history-proof depth and ring length", async function () {
    const { mintOnce } = await setup();
    await mintOnce(0, 1); // warm the destination's balance, nonce and totalSupply slots
    const rows = [];
    for (const depth of DEPTHS) {
      const row = [depth];
      for (const r of RING_LENGTHS) row.push((await mintOnce(depth, r)).gas);
      rows.push(row);
    }
    writeReport("mint-matrix.md", "mint gas by history-proof depth (rows) and ring length (columns)", ["depth", ...RING_LENGTHS], rows);

    const plain = (await mintOnce(16, 1)).gas;
    const signed = (await mintOnce(16, 1, true)).gas;
    writeReport("mint-signature.md", "mint vs mintWithSignature (ECDSA), depth 16, ring length 1", ["mint", "mintWithSignature"], [[plain, signed]]);
  });

  // Both mints pay the calldata floor, which is above what they execute: a mint a year late
  // costs about 0.72M gas, and a ring fits a transaction for about 7.9 years. These checks catch
  // a change in either, and execution outgrowing the floor.
  it("measures a mint a year late, and mints the longest ring a Polygon transaction carries", async function () {
    const { bridge, chainId, mintOnce } = await setup();
    await mintOnce(0, 1);
    const depth = 16;
    const yearLate = await mintOnce(depth, ROTATIONS_PER_YEAR + 1);
    expect(yearLate.gas).to.equal(calldataFloor(bridge, yearLate.args));
    expect(yearLate.gas).to.be.within(700_000, 740_000);

    // Each ring node adds 32 bytes, and the RLP length prefixes grow at 64 KiB: estimate the
    // longest ring that fits, then step to it.
    const sizeWithRing = (r) => {
      const args = [...yearLate.args];
      args[4] = Array.from({ length: r }, () => ethers.ZeroHash);
      return signedSize(bridge, chainId, args, TX_GAS_LIMIT);
    };
    let longest = ROTATIONS_PER_YEAR + 1 + Math.floor((TX_MAX_SIZE - sizeWithRing(ROTATIONS_PER_YEAR + 1)) / 32);
    while (sizeWithRing(longest) > TX_MAX_SIZE) longest--;
    while (sizeWithRing(longest + 1) <= TX_MAX_SIZE) longest++;
    const atLimit = await mintOnce(depth, longest);
    expect(signedSize(bridge, chainId, atLimit.args, atLimit.gas)).to.be.at.most(TX_MAX_SIZE);
    expect(atLimit.gas).to.equal(calldataFloor(bridge, atLimit.args));
    expect(atLimit.gas).to.be.within(5_100_000, 5_350_000);
    expect(atLimit.gas).to.be.below(TX_GAS_LIMIT);

    const years = (longest - 1) / ROTATIONS_PER_YEAR;
    expect(years).to.be.within(7.5, 8.5);
    writeReport(
      "mint-ring.md",
      `mint by ring length, depth ${depth}: a year late, and the longest that fits ${TX_MAX_SIZE} bytes`,
      ["ring length", "years late", "gas", "signed size (bytes)"],
      [
        [ROTATIONS_PER_YEAR + 1, 1, yearLate.gas, signedSize(bridge, chainId, yearLate.args, yearLate.gas)],
        [longest, years.toFixed(2), atLimit.gas, signedSize(bridge, chainId, atLimit.args, atLimit.gas)],
      ]
    );
  });
});
