const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const NIMIQ_BRIDGE = "0xad25610feb43d75307763d3f010822a757027429";
const TARGET = "0x4a88aaad038f9b8248865c4b9249efc554960e16";
const OTHER_TARGET = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const TYPES = {
  BurnAuthorization: [
    { name: "from", type: "address" },
    { name: "target", type: "bytes20" },
    { name: "nimiqNonce", type: "uint256" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
const PERMIT_TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
const BALANCE = 1_000n;
const AMOUNT = 300n;
const NIMIQ_NONCE = 7n;

describe("EvmBridge burnWithAuthorization", function () {
  let bridge, oracle, holder, sponsor, stranger, domain, deadline;

  beforeEach(async function () {
    [, holder, sponsor, stranger] = await ethers.getSigners();
    oracle = await (await ethers.getContractFactory("MockOracle")).deploy();
    bridge = await (await ethers.getContractFactory("TestEvmBridge")).deploy();
    await bridge.setOracle(await oracle.getAddress());
    await bridge.setNimiqBridgeAddress(NIMIQ_BRIDGE);
    await bridge.testMint(holder.address, BALANCE);
    domain = {
      name: "Nimiq Bridge",
      version: "1",
      chainId: (await ethers.provider.getNetwork()).chainId,
      verifyingContract: await bridge.getAddress(),
    };
    deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
  });

  // The arguments of burnWithAuthorization for `call`, with a signature by `signer` over the same
  // burn at the holder's first nonce, but for `message` and `domain`.
  async function authorize({ signer = holder, call = {}, message = {}, domain: other = {} } = {}) {
    const burn = { from: holder.address, target: TARGET, nimiqNonce: NIMIQ_NONCE, amount: AMOUNT, deadline, ...call };
    const signature = await signer.signTypedData({ ...domain, ...other }, TYPES, { ...burn, nonce: 0n, ...message });
    return [burn.from, burn.target, burn.nimiqNonce, burn.amount, burn.deadline, signature];
  }

  const submit = (args) => bridge.connect(sponsor).burnWithAuthorization(...args);

  async function expectNothingBurned() {
    expect(await bridge.totalSupply()).to.equal(BALANCE);
    expect(await bridge.nonces(holder.address)).to.equal(0);
    expect(await oracle.queryFilter(oracle.filters.DataForwarded())).to.have.length(0);
  }

  it("burns the holder's wNIM and forwards what its own burn would, sent by a sponsor", async function () {
    const transactions = await ethers.provider.getTransactionCount(holder.address);
    const own = await bridge.connect(holder).burn.populateTransaction(TARGET, NIMIQ_NONCE, AMOUNT);
    const snapshot = await network.provider.send("evm_snapshot");
    await holder.sendTransaction(own);
    const [expected] = await oracle.queryFilter(oracle.filters.DataForwarded());
    await network.provider.send("evm_revert", [snapshot]);

    const tx = submit(await authorize());
    await expect(tx).to.emit(oracle, "DataForwarded").withArgs(await bridge.getAddress(), expected.args.data);
    await expect(tx).to.emit(bridge, "TokensBurned").withArgs(TARGET, NIMIQ_NONCE, AMOUNT, domain.chainId);
    expect(await bridge.balanceOf(holder.address)).to.equal(BALANCE - AMOUNT);
    expect(await bridge.totalSupply()).to.equal(BALANCE - AMOUNT);
    expect(await ethers.provider.getTransactionCount(holder.address)).to.equal(transactions);
  });

  it("burns once per authorization", async function () {
    const args = await authorize();
    await submit(args);
    await expect(submit(args)).to.be.revertedWith("Invalid burn authorization");
    expect(await bridge.balanceOf(holder.address)).to.equal(BALANCE - AMOUNT);
  });

  it("rejects an authorization past its deadline", async function () {
    const args = await authorize();
    await network.provider.send("evm_setNextBlockTimestamp", [Number(deadline) + 1]);
    await expect(submit(args)).to.be.revertedWith("Burn authorization expired");
    await expectNothingBurned();
  });

  it("accepts an authorization at its deadline", async function () {
    const args = await authorize();
    await network.provider.send("evm_setNextBlockTimestamp", [Number(deadline)]);
    await expect(submit(args)).to.emit(bridge, "TokensBurned");
  });

  it("rejects another signer, another burn than the one signed and another domain", async function () {
    const wrong = {
      signer: { signer: stranger },
      from: { message: { from: stranger.address } },
      target: { message: { target: OTHER_TARGET } },
      "Nimiq nonce": { message: { nimiqNonce: NIMIQ_NONCE + 1n } },
      amount: { message: { amount: AMOUNT - 1n } },
      nonce: { message: { nonce: 1n } },
      deadline: { message: { deadline: deadline - 1n } },
      chain: { domain: { chainId: 1 } },
      contract: { domain: { verifyingContract: stranger.address } },
      name: { domain: { name: "WrappedNIM" } },
      version: { domain: { version: "2" } },
    };
    for (const [what, change] of Object.entries(wrong)) {
      await expect(submit(await authorize(change)), what).to.be.revertedWith("Invalid burn authorization");
    }
    const args = await authorize();
    for (const signature of ["0x", "0x" + "00".repeat(65)]) {
      await expect(submit([...args.slice(0, 5), signature]), signature).to.be.revertedWith("Invalid burn authorization");
    }
    await expectNothingBurned();
  });

  it("refuses the burns that burn refuses, and leaves the authorization's nonce", async function () {
    const refused = [
      [{ target: NIMIQ_BRIDGE }, "Nimiq cannot release to this target"],
      [{ target: ethers.ZeroAddress }, "Nimiq cannot release to this target"],
      [{ nimiqNonce: 0n }, "Nonce must be a positive u64"],
      [{ nimiqNonce: 2n ** 64n }, "Nonce must be a positive u64"],
      [{ amount: 0n }, "Amount must be positive"],
      [{ amount: 2n ** 53n }, "Amount exceeds a Nimiq transaction"],
    ];
    for (const [call, reason] of refused) {
      await expect(submit(await authorize({ call })), reason).to.be.revertedWith(reason);
    }
    await expect(submit(await authorize({ call: { amount: BALANCE + 1n } }))).to.be.revertedWithCustomError(
      bridge,
      "ERC20InsufficientBalance"
    );
    await expectNothingBurned();
  });

  it("takes its nonce from the permits' sequence, so a permit cancels an authorization", async function () {
    const args = await authorize();
    const permit = { owner: holder.address, spender: stranger.address, value: 0n, nonce: 0n, deadline };
    const { v, r, s } = ethers.Signature.from(await holder.signTypedData(domain, PERMIT_TYPES, permit));
    await bridge.connect(sponsor).permit(holder.address, stranger.address, 0n, deadline, v, r, s);
    await expect(submit(args)).to.be.revertedWith("Invalid burn authorization");

    await submit(await authorize({ message: { nonce: 1n } }));
    expect(await bridge.nonces(holder.address)).to.equal(2);
    expect(await bridge.mintNonces(holder.address)).to.equal(0);
  });

  it("accepts an EIP-1271 signature for a contract wallet's wNIM", async function () {
    const wallet = await (await ethers.getContractFactory("MockContractWallet")).deploy(stranger.address);
    const from = await wallet.getAddress();
    await bridge.testMint(from, AMOUNT);
    await expect(submit(await authorize({ signer: sponsor, call: { from } }))).to.be.revertedWith("Invalid burn authorization");
    await submit(await authorize({ signer: stranger, call: { from } }));
    expect(await bridge.balanceOf(from)).to.equal(0);
  });

  it("accepts an ECDSA signature from an EOA that delegated its code", async function () {
    const delegation = "0xef0100" + stranger.address.slice(2).toLowerCase();
    await network.provider.send("hardhat_setCode", [holder.address, delegation]);
    await expect(submit(await authorize())).to.emit(bridge, "TokensBurned");
  });
});
