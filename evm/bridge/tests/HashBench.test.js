const { expect } = require("chai");
const { ethers } = require("hardhat");
const { blake2b } = require("@noble/hashes/blake2b");
const { writeReport } = require("./helpers/report");

const SIZES = [32, 64, 96, 128, 129, 256, 1024];
const ref = (data) => "0x" + Buffer.from(blake2b(data, { dkLen: 32 })).toString("hex");

describe("HashBench", function () {
  let bench;

  before(async function () {
    bench = await (await ethers.getContractFactory("HashBench")).deploy();
  });

  it("measures keccak256 and blake2b by input size", async function () {
    const rows = [];
    for (const size of SIZES) {
      const data = ethers.randomBytes(size);
      const [kGas, kh] = await bench.keccakBytes(data);
      const [bGas, bh] = await bench.blake2bBytes(data);
      expect(kh).to.equal(ethers.keccak256(data));
      expect(bh).to.equal(ref(data));
      rows.push([size, Number(kGas), Number(bGas)]);
    }
    const a = ethers.randomBytes(32);
    const b = ethers.randomBytes(32);
    const [kPair] = await bench.keccakPair(a, b);
    const [bPair] = await bench.blake2bPair(a, b);
    const [k64] = await bench.keccakHash64(a, b);
    const [b64] = await bench.blake2bHash64(a, b);
    rows.push(["pair (sorted 64)", Number(kPair), Number(bPair)]);
    rows.push(["ordered 64 (oracle chain)", Number(k64), Number(b64)]);
    writeReport("hash-bench.md", "Hash cost by input size (gas, measured in-call)", ["bytes", "keccak256", "blake2b-256"], rows);
  });
});
