// Regression tests for the bridge's configuration, ownership and token unit. The mint's checks
// are in EvmBridge.mint.test.js.
const { expect } = require("chai");
const { ethers } = require("hardhat");

const NIMIQ_BRIDGE_ADDRESS = "0xad25610feb43d75307763d3f010822a757027429";

async function addressOf(contract) {
  return contract.address || (await contract.getAddress());
}

describe("EvmBridge security fixes", function () {
  let bridge;
  let owner;
  let alice;

  async function deployBridge({
    setBridgeAddress = true,
    setOracleAddr = true,
    setNetworkId = true,
  } = {}) {
    const oracle = await (await ethers.getContractFactory("MockOracle")).deploy();
    const b = await (await ethers.getContractFactory("TestEvmBridge")).deploy();
    if (setOracleAddr) {
      await b.setOracle(await addressOf(oracle));
    }
    if (setBridgeAddress) {
      await b.setNimiqBridgeAddress(NIMIQ_BRIDGE_ADDRESS);
    }
    if (setNetworkId) {
      await b.setNimiqNetworkId(0x01);
    }
    return { b, oracle };
  }

  beforeEach(async function () {
    [owner, alice] = await ethers.getSigners();
    ({ b: bridge } = await deployBridge());
  });

  it("rejects configuring the reserved zero network id", async function () {
    await expect(bridge.setNimiqNetworkId(0)).to.be.revertedWith("Invalid network id");
  });

  // ---------------------------------------------------------------------------
  // Finding: centralization / footgun — Ownable2Step + onlyOwner config setters
  // ---------------------------------------------------------------------------
  describe("Access control and two-step ownership", function () {
    it("rejects setOracle / setNimiqBridgeAddress / setNimiqNetworkId from a non-owner", async function () {
      await expect(
        bridge.connect(alice).setOracle(alice.address)
      ).to.be.revertedWithCustomError(bridge, "OwnableUnauthorizedAccount");
      await expect(
        bridge.connect(alice).setNimiqBridgeAddress(NIMIQ_BRIDGE_ADDRESS)
      ).to.be.revertedWithCustomError(bridge, "OwnableUnauthorizedAccount");
      await expect(
        bridge.connect(alice).setNimiqNetworkId(0x01)
      ).to.be.revertedWithCustomError(bridge, "OwnableUnauthorizedAccount");
    });

    it("transfers bridge ownership in two steps (nominate then accept)", async function () {
      await bridge.transferOwnership(alice.address);
      // Ownership does not move on nomination alone.
      expect(await bridge.owner()).to.equal(owner.address);
      expect(await bridge.pendingOwner()).to.equal(alice.address);

      // A non-pending account cannot accept.
      await expect(
        bridge.connect(owner).acceptOwnership()
      ).to.be.revertedWithCustomError(bridge, "OwnableUnauthorizedAccount");

      // The nominee accepts and becomes owner.
      await bridge.connect(alice).acceptOwnership();
      expect(await bridge.owner()).to.equal(alice.address);

      // The new owner can configure; the old owner can no longer.
      await bridge.connect(alice).setNimiqBridgeAddress(NIMIQ_BRIDGE_ADDRESS);
      await expect(
        bridge.connect(owner).setOracle(owner.address)
      ).to.be.revertedWithCustomError(bridge, "OwnableUnauthorizedAccount");
    });

    it("emits OracleSet, NimiqBridgeAddressSet and NimiqNetworkIdSet on configuration", async function () {
      const { b, oracle } = await deployBridge({
        setBridgeAddress: false,
        setOracleAddr: false,
        setNetworkId: false,
      });
      const oracleAddr = await addressOf(oracle);
      await expect(b.setOracle(oracleAddr)).to.emit(b, "OracleSet").withArgs(oracleAddr);
      await expect(b.setNimiqBridgeAddress(NIMIQ_BRIDGE_ADDRESS))
        .to.emit(b, "NimiqBridgeAddressSet")
        .withArgs(ethers.getAddress(NIMIQ_BRIDGE_ADDRESS));
      await expect(b.setNimiqNetworkId(0x01))
        .to.emit(b, "NimiqNetworkIdSet")
        .withArgs(0x01);
    });
  });

  // ---------------------------------------------------------------------------
  // wNIM's base unit is the luna, so no balance holds dust a burn cannot release
  // ---------------------------------------------------------------------------
  describe("wNIM is denominated in luna", function () {
    let chainId;

    before(async function () {
      ({ chainId } = await ethers.provider.getNetwork());
    });

    it("has NIM's 5 decimals", async function () {
      expect(await bridge.decimals()).to.equal(5);
    });

    it("burns a single luna", async function () {
      const target = "0x4a88aaad038f9b8248865c4b9249efc554960e16";
      await bridge.testMint(owner.address, 1n);
      await expect(bridge.burn(ethers.getBytes(target), 1, 1n))
        .to.emit(bridge, "TokensBurned")
        .withArgs(target, 1, 1n, chainId);
      expect(await bridge.balanceOf(owner.address)).to.equal(0n);
    });
  });
});
