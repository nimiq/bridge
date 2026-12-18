const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};
const VALUE = 1_000n;
const BALANCE = 5_000n;

describe("EvmBridge permit (ERC-2612)", function () {
  let bridge, owner, spender, relay, recipient, domain, deadline;

  beforeEach(async function () {
    [, owner, spender, relay, recipient] = await ethers.getSigners();
    bridge = await (await ethers.getContractFactory("TestEvmBridge")).deploy();
    await bridge.testMint(owner.address, BALANCE);
    domain = {
      name: "Nimiq Bridge",
      version: "1",
      chainId: (await ethers.provider.getNetwork()).chainId,
      verifyingContract: await bridge.getAddress(),
    };
    deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
  });

  // The arguments of a permit of VALUE by `owner`, signed by `signer` over `message` in `domain`.
  async function permit({ signer = owner, message = {}, domain: other = {} } = {}) {
    const signed = { owner: owner.address, spender: spender.address, value: VALUE, nonce: 0n, deadline, ...message };
    const { v, r, s } = ethers.Signature.from(await signer.signTypedData({ ...domain, ...other }, TYPES, signed));
    return [owner.address, spender.address, VALUE, deadline, v, r, s];
  }

  it("shares the mint authorization's EIP-712 domain and reports it", async function () {
    expect(await bridge.DOMAIN_SEPARATOR()).to.equal(ethers.TypedDataEncoder.hashDomain(domain));
    const reported = await bridge.eip712Domain();
    expect(reported.name).to.equal(domain.name);
    expect(reported.version).to.equal(domain.version);
    expect(reported.chainId).to.equal(domain.chainId);
    expect(reported.verifyingContract).to.equal(domain.verifyingContract);
  });

  it("sets the allowance whoever submits it, without a transaction of the owner, and the spender uses it up", async function () {
    const transactions = await ethers.provider.getTransactionCount(owner.address);
    await expect(bridge.connect(relay).permit(...(await permit())))
      .to.emit(bridge, "Approval")
      .withArgs(owner.address, spender.address, VALUE);
    expect(await bridge.allowance(owner.address, spender.address)).to.equal(VALUE);

    await bridge.connect(spender).transferFrom(owner.address, recipient.address, VALUE);
    expect(await bridge.balanceOf(recipient.address)).to.equal(VALUE);
    expect(await bridge.balanceOf(owner.address)).to.equal(BALANCE - VALUE);
    expect(await bridge.allowance(owner.address, spender.address)).to.equal(0);
    expect(await ethers.provider.getTransactionCount(owner.address)).to.equal(transactions);
  });

  it("consumes the permit nonce, never a mint nonce", async function () {
    await bridge.connect(relay).permit(...(await permit()));
    expect(await bridge.nonces(owner.address)).to.equal(1);
    expect(await bridge.mintNonces(owner.address)).to.equal(0);
  });

  it("cannot be replayed", async function () {
    const args = await permit();
    await bridge.connect(relay).permit(...args);
    await expect(bridge.connect(relay).permit(...args)).to.be.revertedWithCustomError(bridge, "ERC2612InvalidSigner");
  });

  it("rejects a permit past its deadline", async function () {
    const args = await permit();
    await network.provider.send("evm_setNextBlockTimestamp", [Number(deadline) + 1]);
    await expect(bridge.connect(relay).permit(...args))
      .to.be.revertedWithCustomError(bridge, "ERC2612ExpiredSignature")
      .withArgs(deadline);
  });

  it("rejects another signer, another message and another domain", async function () {
    const wrong = {
      signer: { signer: relay },
      spender: { message: { spender: relay.address } },
      value: { message: { value: VALUE + 1n } },
      nonce: { message: { nonce: 1n } },
      deadline: { message: { deadline: deadline + 1n } },
      chain: { domain: { chainId: 1 } },
      contract: { domain: { verifyingContract: relay.address } },
      name: { domain: { name: "WrappedNIM" } },
      version: { domain: { version: "2" } },
    };
    for (const [what, change] of Object.entries(wrong)) {
      await expect(bridge.connect(relay).permit(...(await permit(change))), what).to.be.revertedWithCustomError(
        bridge,
        "ERC2612InvalidSigner"
      );
    }
    expect(await bridge.allowance(owner.address, spender.address)).to.equal(0);
    expect(await bridge.nonces(owner.address)).to.equal(0);
  });

  it("does not take a mint authorization for a permit", async function () {
    const signature = await owner.signTypedData(
      domain,
      { MintAuthorization: [{ name: "leaf", type: "bytes32" }] },
      { leaf: ethers.id("leaf") }
    );
    const { v, r, s } = ethers.Signature.from(signature);
    await expect(
      bridge.connect(relay).permit(owner.address, spender.address, VALUE, deadline, v, r, s)
    ).to.be.revertedWithCustomError(bridge, "ERC2612InvalidSigner");
  });
});
