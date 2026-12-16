const { expect } = require("chai");
const { ethers } = require("hardhat");

// Nimiq bridge account the burns name.
const NIMIQ_BRIDGE_ADDRESS = "0xad25610feb43d75307763d3f010822a757027429";

describe("EvmBridge", function () {
  let bridge;
  let mockOracle;
  let owner;
  let recipient;
  let other;

  beforeEach(async function () {
    [owner, recipient, other] = await ethers.getSigners();

    // Deploy Mock Oracle
    const MockOracleFactory = await ethers.getContractFactory("MockOracle");
    mockOracle = await MockOracleFactory.deploy();

    // Deploy Bridge
    const BridgeFactory = await ethers.getContractFactory("TestEvmBridge");
    bridge = await BridgeFactory.deploy();

    // Set oracle
    await bridge.setOracle(mockOracle.address || await mockOracle.getAddress());
    // Configure the Nimiq bridge account burns name
    await bridge.setNimiqBridgeAddress(NIMIQ_BRIDGE_ADDRESS);
  });

  describe("burn", function () {
    // Test NIMIQ addresses (20-byte arrays)
    const nimiqAddress1 = ethers.getBytes("0x4a88aaad038f9b8248865c4b9249efc554960e16");
    const nimiqAddress2 = ethers.getBytes("0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc");
    const nimiqAddress3 = ethers.getBytes("0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
    let chainId;

    before(async function () {
      ({ chainId } = await ethers.provider.getNetwork());
    });
    
    // Funds an account without the lock-and-mint path, which these tests do not exercise.
    async function mintTokens(toAddress, amountInLunas) {
      await bridge.testMint(toAddress, BigInt(amountInLunas));
    }

    it("should burn tokens from caller's balance", async function () {
      // Mint 10 NIM (1,000,000 LUNAs) to owner
      await mintTokens(owner.address, "1000000");
      const burnAmount = "50000"; // 0.5 NIM = 50,000 LUNAs
      const initialBalance = (await bridge.balanceOf(owner.address)).toString();

      // Use NIMIQ address for burn target
      const targetBytes20 = ethers.hexlify(nimiqAddress1);

      await expect(bridge.burn(nimiqAddress1, 1000, burnAmount))
        .to.emit(bridge, "TokensBurned")
        .withArgs(targetBytes20, 1000, burnAmount, chainId);

      const finalBalance = (await bridge.balanceOf(owner.address)).toString();
      const balanceDecrease = (BigInt(initialBalance) - BigInt(finalBalance)).toString();
      expect(balanceDecrease).to.equal(burnAmount);
    });

    it("should emit TokensBurned event with correct parameters", async function () {
      // Mint 10 NIM (1,000,000 LUNAs) to owner
      await mintTokens(owner.address, "1000000");

      const burnAmount = "10000"; // 0.1 NIM = 10,000 LUNAs
      // Use NIMIQ address for burn target
      const targetBytes20 = ethers.hexlify(nimiqAddress2);
      const validityStartHeight = 5000;

      await expect(bridge.burn(nimiqAddress2, validityStartHeight, burnAmount))
        .to.emit(bridge, "TokensBurned")
        .withArgs(targetBytes20, validityStartHeight, burnAmount, chainId);
    });

    it("should fail when burning more than balance", async function () {
      const ownerBalance = (await bridge.balanceOf(owner.address)).toString();
      const burnAmount = (BigInt(ownerBalance) + 1n).toString();

      // Use NIMIQ address for burn target
      await expect(
        bridge.burn(nimiqAddress1, 1000, burnAmount)
      ).to.be.reverted;
    });

    it("should allow multiple burns from same user", async function () {
      // Mint 10 NIM (1,000,000 LUNAs) to owner
      await mintTokens(owner.address, "1000000");

      const burnAmount1 = "10000"; // 10,000 LUNAs
      const burnAmount2 = "20000"; // 20,000 LUNAs
      const initialBalance = (await bridge.balanceOf(owner.address)).toString();

      // First burn with NIMIQ address
      await bridge.burn(nimiqAddress1, 1000, burnAmount1);

      // Second burn with NIMIQ address
      await bridge.burn(nimiqAddress2, 2000, burnAmount2);

      const finalBalance = (await bridge.balanceOf(owner.address)).toString();
      const totalBurned = (BigInt(burnAmount1) + BigInt(burnAmount2)).toString();
      const balanceDecrease = (BigInt(initialBalance) - BigInt(finalBalance)).toString();
      expect(balanceDecrease).to.equal(totalBurned);
    });

    it("should allow different users to burn their own tokens independently", async function () {
      // Mint tokens to both owner and other (using 'other' instead of 'recipient' to avoid nonce conflicts)
      await mintTokens(owner.address, "1000000"); // 10 NIM to owner
      await mintTokens(other.address, "1000000"); // 10 NIM to other

      // Owner burns their tokens with NIMIQ address
      const ownerBurnAmount = "10000"; // 10,000 LUNAs
      const ownerInitialBalance = (await bridge.balanceOf(owner.address)).toString();
      await bridge.burn(nimiqAddress1, 1000, ownerBurnAmount);

      // Other burns their tokens with NIMIQ address
      const otherBurnAmount = "20000"; // 20,000 LUNAs
      const otherInitialBalance = (await bridge.balanceOf(other.address)).toString();
      await bridge.connect(other).burn(nimiqAddress2, 2000, otherBurnAmount);

      // Verify both balances decreased correctly
      const ownerFinalBalance = (await bridge.balanceOf(owner.address)).toString();
      const otherFinalBalance = (await bridge.balanceOf(other.address)).toString();

      expect((BigInt(ownerInitialBalance) - BigInt(ownerFinalBalance)).toString()).to.equal(ownerBurnAmount);
      expect((BigInt(otherInitialBalance) - BigInt(otherFinalBalance)).toString()).to.equal(otherBurnAmount);
    });

    it("should allow burning all tokens", async function () {
      // Mint 10 NIM (1,000,000 LUNAs) to owner
      await mintTokens(owner.address, "1000000");
      
      const ownerBalance = (await bridge.balanceOf(owner.address)).toString();
      // Use NIMIQ address for burn target
      const targetBytes20 = ethers.hexlify(nimiqAddress3);

      await expect(bridge.burn(nimiqAddress3, 1000, ownerBalance))
        .to.emit(bridge, "TokensBurned")
        .withArgs(targetBytes20, 1000, ownerBalance, chainId);

      const finalBalance = (await bridge.balanceOf(owner.address)).toString();
      expect(finalBalance).to.equal("0");
    });

    it("should reject burning a zero amount", async function () {
      const initialBalance = (await bridge.balanceOf(owner.address)).toString();

      await expect(
        bridge.burn(nimiqAddress1, 1000, "0")
      ).to.be.revertedWith("Amount must be positive");

      const finalBalance = (await bridge.balanceOf(owner.address)).toString();
      expect(finalBalance).to.equal(initialBalance); // Balance should not change
    });
  });
});

