const { expect } = require("chai");
const { ethers } = require("hardhat");
const { evmOracleArgs } = require("./helpers/lock");

// burn forwards its data through the oracle.
describe("EvmBridge burn forwards through the oracle", function () {
  const NIMIQ_BRIDGE_ADDRESS = "0xad25610feb43d75307763d3f010822a757027429";
  const TARGET = "0x4a88aaad038f9b8248865c4b9249efc554960e16";

  let bridge;
  let oracle;
  let owner;
  let user;
  let chainId;

  // The 136-byte data, built independently of the contract:
  // target(20) ++ nonce(32) ++ amount(32) ++ chain id(32) ++ Nimiq bridge(20).
  function expectedData(target, nonce, amount, chain, nimiqBridge) {
    return ethers.concat([
      ethers.getBytes(target),
      ethers.getBytes(ethers.zeroPadValue(ethers.toBeHex(nonce), 32)),
      ethers.getBytes(ethers.zeroPadValue(ethers.toBeHex(amount), 32)),
      ethers.getBytes(ethers.zeroPadValue(ethers.toBeHex(chain), 32)),
      ethers.getBytes(nimiqBridge),
    ]);
  }

  async function deploy({ wireOracle = true, wireBridge = true } = {}) {
    oracle = await (await ethers.getContractFactory("MockOracle")).deploy();
    bridge = await (await ethers.getContractFactory("TestEvmBridge")).deploy();
    if (wireOracle) await bridge.setOracle(await oracle.getAddress());
    if (wireBridge) await bridge.setNimiqBridgeAddress(NIMIQ_BRIDGE_ADDRESS);
    await bridge.testMint(user.address, 1000n);
  }

  before(async function () {
    [owner, user] = await ethers.getSigners();
    ({ chainId } = await ethers.provider.getNetwork());
  });

  beforeEach(async function () {
    await deploy();
  });

  it("forwards exactly the 136-byte data, with the bridge as source", async function () {
    const nonce = 7n;
    const amount = 5n;
    const data = expectedData(TARGET, nonce, amount, chainId, NIMIQ_BRIDGE_ADDRESS);
    expect(ethers.getBytes(data).length).to.equal(136);

    await expect(bridge.connect(user).burn(ethers.getBytes(TARGET), nonce, amount))
      .to.emit(oracle, "DataForwarded")
      .withArgs(await bridge.getAddress(), ethers.hexlify(data));
  });

  it("forwards through the real oracle, which tags the data with the bridge as source", async function () {
    const real = await (await ethers.getContractFactory("EvmOracle")).deploy(...evmOracleArgs());
    await bridge.setOracle(await real.getAddress());
    const data = expectedData(TARGET, 7n, 5n, chainId, NIMIQ_BRIDGE_ADDRESS);
    await expect(bridge.connect(user).burn(ethers.getBytes(TARGET), 7n, 5n))
      .to.emit(real, "DataForwarded")
      .withArgs(await bridge.getAddress(), ethers.hexlify(data));
  });

  it("places each field at the offsets the Nimiq validation program reads", async function () {
    const nonce = 0x0102030405n;
    const amount = 123n;
    const tx = await bridge.connect(user).burn(ethers.getBytes(TARGET), nonce, amount);
    const receipt = await tx.wait();
    const log = receipt.logs
      .map((l) => { try { return oracle.interface.parseLog(l); } catch { return null; } })
      .find((l) => l && l.name === "DataForwarded");
    const source = ethers.getBytes(log.args.source);
    const record = ethers.concat([source, log.args.data]); // what the relayer commits
    const r = ethers.getBytes(record);

    // Record offsets (source is prepended by the relayer).
    expect(r.length).to.equal(156);
    expect(ethers.hexlify(r.slice(0, 20))).to.equal((await bridge.getAddress()).toLowerCase());
    expect(ethers.hexlify(r.slice(20, 40))).to.equal(TARGET);
    expect(ethers.toBigInt(r.slice(40, 72))).to.equal(nonce);
    expect(ethers.toBigInt(r.slice(72, 104))).to.equal(amount);
    expect(ethers.toBigInt(r.slice(104, 136))).to.equal(chainId);
    expect(ethers.hexlify(r.slice(136, 156))).to.equal(NIMIQ_BRIDGE_ADDRESS);
  });

  it("names the currently wired Nimiq bridge, so a repointed bridge gets new burns only", async function () {
    const other = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
    await bridge.setNimiqBridgeAddress(other);
    const amount = 1n;
    await expect(bridge.connect(user).burn(ethers.getBytes(TARGET), 1, amount))
      .to.emit(oracle, "DataForwarded")
      .withArgs(await bridge.getAddress(), ethers.hexlify(expectedData(TARGET, 1, amount, chainId, other)));
  });

  it("still burns the tokens and emits TokensBurned for wallets", async function () {
    const amount = 3n;
    const before = await bridge.balanceOf(user.address);
    await expect(bridge.connect(user).burn(ethers.getBytes(TARGET), 2, amount))
      .to.emit(bridge, "TokensBurned")
      .withArgs(TARGET, 2, amount, chainId);
    expect(before - (await bridge.balanceOf(user.address))).to.equal(amount);
  });

  it("refuses to burn when the oracle is not set", async function () {
    await deploy({ wireOracle: false });
    await expect(
      bridge.connect(user).burn(ethers.getBytes(TARGET), 1, 1n)
    ).to.be.revertedWith("Oracle not set");
  });

  it("refuses to burn when the Nimiq bridge address is not set", async function () {
    await deploy({ wireBridge: false });
    await expect(
      bridge.connect(user).burn(ethers.getBytes(TARGET), 1, 1n)
    ).to.be.revertedWith("Nimiq Bridge address not set");
  });

  it("burns any amount, the whole balance included", async function () {
    await bridge.testMint(user.address, 1n);
    const amount = await bridge.balanceOf(user.address);
    await expect(bridge.connect(user).burn(ethers.getBytes(TARGET), 1, amount))
      .to.emit(oracle, "DataForwarded")
      .withArgs(await bridge.getAddress(), ethers.hexlify(expectedData(TARGET, 1, amount, chainId, NIMIQ_BRIDGE_ADDRESS)));
    expect(await bridge.balanceOf(user.address)).to.equal(0n);
  });

  it("refuses more than a Nimiq transaction carries", async function () {
    const maxLuna = 2n ** 53n - 1n;
    await bridge.testMint(user.address, maxLuna);
    await expect(
      bridge.connect(user).burn(ethers.getBytes(TARGET), 1, maxLuna + 1n)
    ).to.be.revertedWith("Amount exceeds a Nimiq transaction");
    await expect(bridge.connect(user).burn(ethers.getBytes(TARGET), 1, maxLuna))
      .to.emit(oracle, "DataForwarded")
      .withArgs(await bridge.getAddress(), ethers.hexlify(expectedData(TARGET, 1, maxLuna, chainId, NIMIQ_BRIDGE_ADDRESS)));
  });

  it("refuses a nonce Nimiq can never release, and burns nothing", async function () {
    // Release nonces run from 1, and Nimiq reads this one as a u64.
    for (const nonce of [0n, 2n ** 64n, 2n ** 256n - 1n]) {
      await expect(bridge.connect(user).burn(ethers.getBytes(TARGET), nonce, 1n), `nonce ${nonce}`).to.be.revertedWith(
        "Nonce must be a positive u64"
      );
    }
    expect(await bridge.balanceOf(user.address)).to.equal(1000n);
    for (const nonce of [1n, 2n ** 64n - 1n]) {
      await expect(bridge.connect(user).burn(ethers.getBytes(TARGET), nonce, 1n))
        .to.emit(oracle, "DataForwarded")
        .withArgs(await bridge.getAddress(), ethers.hexlify(expectedData(TARGET, nonce, 1n, chainId, NIMIQ_BRIDGE_ADDRESS)));
    }
  });

  it("refuses a target that is not 20 bytes, and burns nothing", async function () {
    for (const length of [0, 19, 21, 32]) {
      await expect(bridge.connect(user).burn(new Uint8Array(length).fill(0x4a), 1, 1n), `${length} bytes`).to.be.revertedWith(
        "Target must be 20 bytes"
      );
    }
    expect(await bridge.balanceOf(user.address)).to.equal(1000n);
  });

  it("refuses a target Nimiq can never release to, and burns nothing", async function () {
    // The Nimiq bridge sends the release and the target signs it: the bridge cannot pay itself,
    // and no key signs for the zero address.
    for (const target of [NIMIQ_BRIDGE_ADDRESS, ethers.ZeroAddress]) {
      await expect(bridge.connect(user).burn(ethers.getBytes(target), 1, 1n), target).to.be.revertedWith(
        "Nimiq cannot release to this target"
      );
    }
    // The refusal follows the Nimiq bridge currently wired.
    const other = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
    await bridge.setNimiqBridgeAddress(other);
    await expect(bridge.connect(user).burn(ethers.getBytes(other), 1, 1n)).to.be.revertedWith(
      "Nimiq cannot release to this target"
    );
    expect(await bridge.balanceOf(user.address)).to.equal(1000n);
  });

  it("forwards nothing when the burn reverts", async function () {
    await expect(
      bridge.connect(user).burn(ethers.getBytes(TARGET), 1, 1001n)
    ).to.be.revertedWithCustomError(bridge, "ERC20InsufficientBalance");
    await expect(
      bridge.connect(user).burn(ethers.getBytes(TARGET), 1, 0)
    ).to.be.revertedWith("Amount must be positive");
  });
});
