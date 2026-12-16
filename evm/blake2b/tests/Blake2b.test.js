const { expect } = require("chai");
const { ethers } = require("hardhat");
const { blake2b } = require("@noble/hashes/blake2b");

const ref = (data) => "0x" + Buffer.from(blake2b(Buffer.from(data), { dkLen: 32 })).toString("hex");

// Deterministic bytes so a failing case can be replayed.
function pseudoRandom(seed, len) {
  const out = Buffer.alloc(len);
  let x = seed >>> 0;
  for (let i = 0; i < len; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

const BLAKE2F = "0x0000000000000000000000000000000000000009";
// An address with no code: a call to it succeeds with no return data, as a call to 0x09 would on
// a chain without the precompile.
const NO_PRECOMPILE = "0x00000000000000000000000000000000000b1a2f";

describe("Blake2b", function () {
  let t;

  before(async function () {
    t = await (await ethers.getContractFactory("TestBlake2b")).deploy();
  });

  it("matches the RFC 7693 known answers", async function () {
    expect(await t.hash(Buffer.alloc(0))).to.equal("0x0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8");
    expect(await t.hash(Buffer.from("abc"))).to.equal("0xbddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319");
    expect(await t.selfTest()).to.equal(true);
  });

  it("matches the reference on every block boundary", async function () {
    for (const len of [0, 1, 31, 32, 33, 63, 64, 65, 96, 127, 128, 129, 255, 256, 257, 383, 384, 385, 1024, 1025]) {
      const data = pseudoRandom(len, len);
      expect(await t.hash(data), `len ${len}`).to.equal(ref(data));
    }
  });

  it("matches the reference on random lengths (differential fuzz)", async function () {
    for (let i = 0; i < 200; i++) {
      const len = pseudoRandom(i, 4).readUInt32BE(0) % 2049;
      const data = pseudoRandom(1000 + i, len);
      expect(await t.hash(data), `case ${i}, len ${len}`).to.equal(ref(data));
    }
  });

  it("hash64 is the ordered hash of the concatenation", async function () {
    const a = pseudoRandom(7, 32);
    const b = pseudoRandom(8, 32);
    expect(await t.hash64(a, b)).to.equal(ref(Buffer.concat([a, b])));
    expect(await t.hash64(b, a)).to.equal(ref(Buffer.concat([b, a])));
    expect(await t.hash64(a, b)).to.not.equal(await t.hash64(b, a));
    expect(await t.hash64(a, b)).to.equal(await t.hash(Buffer.concat([a, b])));
  });

  it("hashPair sorts its inputs", async function () {
    const a = pseudoRandom(9, 32);
    const b = pseudoRandom(10, 32);
    const [lo, hi] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a];
    expect(await t.hashPair(a, b)).to.equal(ref(Buffer.concat([lo, hi])));
    expect(await t.hashPair(b, a)).to.equal(await t.hashPair(a, b));
    expect(await t.hashPair(a, a)).to.equal(ref(Buffer.concat([a, a])));
  });

  it("the explicit-address variants agree with the defaults at 0x09", async function () {
    const data = pseudoRandom(42, 300);
    const a = pseudoRandom(1, 32);
    const b = pseudoRandom(2, 32);
    expect(await t.hashAt(BLAKE2F, data)).to.equal(await t.hash(data));
    expect(await t.hash64At(BLAKE2F, a, b)).to.equal(await t.hash64(a, b));
  });

  it("reverts instead of hashing when the precompile is missing", async function () {
    expect(await ethers.provider.getCode(NO_PRECOMPILE)).to.equal("0x");
    await expect(t.hashAt(NO_PRECOMPILE, Buffer.from("abc"))).to.be.reverted;
    await expect(t.hashAt(NO_PRECOMPILE, Buffer.alloc(0))).to.be.reverted;
    await expect(t.hash64At(NO_PRECOMPILE, ethers.ZeroHash, ethers.ZeroHash)).to.be.reverted;
  });

  it("makes deployment fail when the precompile is missing", async function () {
    const factory = await ethers.getContractFactory("Blake2bConstructorCheck");
    await expect(factory.deploy(NO_PRECOMPILE)).to.be.reverted;
    await expect(factory.deploy(BLAKE2F)).to.not.be.reverted;
  });
});
