const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const vectors = require("./vectors/history-proofs.json");
const rpcVector = require("./vectors/rpc-history-proof.json");
const authorizationVector = require("./vectors/mint-authorization.json");
const {
  H,
  bytes,
  hex,
  leb128,
  lockData,
  historicTransaction,
  leafHash,
  perfectTreeProof,
  headerWithRoot,
  Ring,
  FORMAT,
  VERSION,
  BLOCKS_PER_BATCH: BATCH,
  evmOracleArgs,
  ACCOUNT_TYPE_BASIC,
} = require("./helpers/lock");

// The vectors' locks name Hardhat's chain id and the first contract the first account deploys on
// a fresh network, so every test here deploys the bridge first after a reset.
const byName = Object.fromEntries(vectors.historicTransactions.map((t) => [t.name, t]));
const LOCK = byName.lock;
const LOCK_2 = byName.lock_2;
const WALLET_LOCKS = vectors.walletLocks;
const AMOUNT = BigInt(LOCK.expected.value); // what a lock of LOCK's value mints
const AMOUNT_2 = BigInt(LOCK_2.expected.value);
const HEADER_TEMPLATE = vectors.trees[0].header.content;
const OTHER_NIMIQ = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
const TYPES = { MintAuthorization: [{ name: "leaf", type: "bytes32" }] };

// The bridge, deployed first after a reset, then the oracle `makeOracle` deploys, then a lock
// parser for VERSION, with the bridge wired to each unless `configure` says otherwise.
async function deployBridge(makeOracle, { nimiqBridge = vectors.nimiqBridge, networkId = vectors.networkId, configure = {} } = {}) {
  await network.provider.request({ method: "hardhat_reset", params: [] });
  const bridge = await (await ethers.getContractFactory("EvmBridge")).deploy();
  expect((await bridge.getAddress()).toLowerCase()).to.equal(vectors.evmBridge);
  const oracle = await makeOracle();
  const parser = await (await ethers.getContractFactory("LockParser")).deploy();
  const {
    oracle: setOracle = true,
    nimiqBridge: setBridge = true,
    networkId: setNetwork = true,
    lockParser: setParser = true,
  } = configure;
  if (setOracle) await bridge.setOracle(await oracle.getAddress());
  if (setBridge) await bridge.setNimiqBridgeAddress(nimiqBridge);
  if (setNetwork) await bridge.setNimiqNetworkId(networkId);
  if (setParser) await bridge.setLockParser(VERSION, await parser.getAddress());
  const [, destination, sponsor, stranger] = await ethers.getSigners();
  expect(destination.address.toLowerCase()).to.equal(vectors.evmDestination);
  return { bridge, oracle, parser, destination, sponsor, stranger };
}

// The bridge on a MockOracle of `window` slots.
async function deploy({ window, ...options } = {}) {
  const { bridge, oracle, parser, destination, sponsor, stranger } = await deployBridge(async () => {
    const mock = await (await ethers.getContractFactory("MockOracle")).deploy();
    if (window) await mock.setWindow(window);
    await mock.setHeaderFormat(VERSION, FORMAT);
    return mock;
  }, options);
  const ring = new Ring(window || 1024);

  // Writes `header`'s block hash to `to` (by default the bridge's oracle), tracked in `r`.
  async function submit(header, to = oracle, r = ring) {
    const blockHash = H(header);
    await to.push(blockHash);
    return r.record(blockHash);
  }

  // Arguments for mint, with the ring segment as of now.
  const args = (tx, proof, header, index, r = ring) => [hex(tx), proof, hex(header), index, r.segment(index)];

  async function sign(signer, leaf, domain = {}) {
    const base = {
      name: "Nimiq Bridge",
      version: "1",
      chainId: (await ethers.provider.getNetwork()).chainId,
      verifyingContract: await bridge.getAddress(),
    };
    return signer.signTypedData({ ...base, ...domain }, TYPES, { leaf: hex(leaf) });
  }

  return { bridge, oracle, parser, ring, submit, args, sign, destination, sponsor, stranger };
}

// A lock like the vectors' first one, built by the JS encoder, so any field can change.
function buildLock(overrides = {}) {
  const e = LOCK.expected;
  const fields = {
    nonce: e.nonce,
    destination: e.destination,
    evmChainId: e.evmChainId,
    evmBridge: e.evmBridge,
    ...overrides,
  };
  return historicTransaction({
    historicNetworkId: vectors.networkId,
    blockNumber: 3_464_018,
    blockTime: 1_790_000_008_000,
    sender: e.sender,
    recipient: vectors.nimiqBridge,
    recipientData: lockData(fields),
    value: e.value,
    fee: e.fee,
    validityStartHeight: e.validityStartHeight,
    ...overrides,
  });
}

// Puts `tx` alone in a history tree, and a header committing to it in the oracle.
async function proveAlone(d, tx, { headerNetworkId } = {}) {
  const leaf = leafHash(tx);
  const { proof } = perfectTreeProof(leaf, []);
  const header = headerWithRoot(HEADER_TEMPLATE, leaf, headerNetworkId);
  const index = await d.submit(header);
  return { tx, leaf, proof, header, index };
}

const mintArgs = (d, p) => d.args(p.tx, p.proof, p.header, p.index);

// The real oracle's anchor.
const ANCHOR = bytes(evmOracleArgs()[0]);
const ANCHOR_HEIGHT = ANCHOR.readUInt32BE(FORMAT.blockNumber);

// A header after the anchor: at `height`, a second a block later than it, of `version`, naming
// `parentElection` and committing to the history root `root`.
function headerAfterAnchor(height, version, parentElection, root) {
  const h = headerWithRoot(HEADER_TEMPLATE, root);
  h.writeUInt16BE(version, 1);
  h.writeUInt32BE(height, FORMAT.blockNumber);
  h.writeBigUInt64BE(ANCHOR.readBigUInt64BE(FORMAT.timestamp) + BigInt(height - ANCHOR_HEIGHT) * 1000n, FORMAT.timestamp);
  Buffer.from(parentElection).copy(h, FORMAT.parentElectionHash);
  return h;
}

// The bridge on an EvmOracle with epochs of `blocksPerEpoch` blocks and a header every
// `headerInterval` blocks.
const deployWithRealOracle = (blocksPerEpoch, headerInterval) =>
  deployBridge(async () =>
    (await ethers.getContractFactory("EvmOracle")).deploy(
      ...evmOracleArgs(blocksPerEpoch, headerInterval)
    )
  );

describe("EvmBridge mint", function () {
  describe("JS lock encoder", function () {
    it("builds core-rs's locks byte for byte", async function () {
      const t = await (await ethers.getContractFactory("TestNimiqHistory")).deploy();
      for (const v of [LOCK, LOCK_2, ...WALLET_LOCKS.locks]) {
        const raw = bytes(v.serialized);
        const l = await t.parseLock(v.serialized, vectors.nimiqBridge);
        const fields = {
          historicNetworkId: Number(l.historicNetworkId),
          blockNumber: l.blockNumber,
          blockTime: l.blockTime,
          sender: l.sender,
          recipient: l.recipient,
          recipientData: lockData({
            nonce: l.nonce,
            destination: l.destination,
            evmChainId: l.evmChainId,
            evmBridge: l.evmBridge,
          }),
          value: l.value,
          fee: l.fee,
          validityStartHeight: l.validityStartHeight,
          networkId: Number(l.networkId),
        };
        // The vectors carry a signature proof; take it from the serialization, after its length.
        const prefix = historicTransaction(fields).subarray(0, -1);
        const rest = raw.length - prefix.length;
        const width = [1, 2, 3].find((w) => leb128(rest - w).length === w);
        const proof = raw.subarray(prefix.length + width);
        expect(hex(historicTransaction({ ...fields, proof }))).to.equal(v.serialized);
      }
    });
  });

  describe("core-rs vectors", function () {
    it("mints the core-rs locks against every tree that holds them, in nonce order", async function () {
      const d = await deploy();
      expect(vectors.leaves[0].serialized).to.equal(LOCK.serialized);
      expect(vectors.leaves[7].serialized).to.equal(LOCK_2.serialized);
      const indexOf = {};
      for (const tree of vectors.trees) indexOf[tree.numLeaves] = await d.submit(bytes(tree.header.content));
      const proofFor = (tree, leafIndex) => {
        const p = tree.proofs[leafIndex].proof;
        return { mmrSize: p.mmrSize, leafIndex, nodes: p.nodes };
      };

      // Each tree is a later state of the history: every one that holds a lock proves it.
      for (const tree of vectors.trees) {
        const args = d.args(bytes(LOCK.serialized), proofFor(tree, 0), bytes(tree.header.content), indexOf[tree.numLeaves]);
        await d.bridge.connect(d.destination).mint.staticCall(...args);
      }

      const lock2Tree = vectors.trees.find((t) => t.numLeaves === 16);
      const lock2Args = d.args(bytes(LOCK_2.serialized), proofFor(lock2Tree, 7), bytes(lock2Tree.header.content), indexOf[16]);
      await expect(d.bridge.connect(d.destination).mint(...lock2Args)).to.be.revertedWith("Wrong nonce");

      const tree = vectors.trees.find((t) => t.numLeaves === 7);
      await expect(
        d.bridge.connect(d.destination).mint(...d.args(bytes(LOCK.serialized), proofFor(tree, 0), bytes(tree.header.content), indexOf[7]))
      )
        .to.emit(d.bridge, "Minted")
        .withArgs(d.destination.address, 1, LOCK.leafHash, AMOUNT);
      await expect(d.bridge.connect(d.destination).mint(...lock2Args))
        .to.emit(d.bridge, "Minted")
        .withArgs(d.destination.address, 2, LOCK_2.leafHash, AMOUNT_2);

      expect(await d.bridge.mintNonces(d.destination.address)).to.equal(2);
      expect(await d.bridge.balanceOf(d.destination.address)).to.equal(AMOUNT + AMOUNT_2);

      // The leaf is indexed, so a lock's mint is found without scanning every Minted event.
      const [minted] = await d.bridge.queryFilter(d.bridge.filters.Minted(null, null, LOCK_2.leafHash));
      expect(minted.args.nonce).to.equal(2);
      expect(await d.bridge.queryFilter(d.bridge.filters.Minted(null, null, ethers.ZeroHash))).to.have.length(0);
    });

    it("mints a lock from an ES256, a WebAuthn and a multisig wallet, in nonce order", async function () {
      const d = await deploy();
      const { locks, tree } = WALLET_LOCKS;
      const header = bytes(tree.header.content);
      const index = await d.submit(header);
      let total = 0n;
      for (const [leafIndex, v] of locks.entries()) {
        const { proof } = tree.proofs[leafIndex];
        const args = d.args(bytes(v.serialized), { mmrSize: proof.mmrSize, leafIndex, nodes: proof.nodes }, header, index);
        await expect(d.bridge.connect(d.destination).mint(...args), v.name)
          .to.emit(d.bridge, "Minted")
          .withArgs(d.destination.address, v.expected.nonce, v.leafHash, v.expected.value);
        total += BigInt(v.expected.value);
      }
      expect(await d.bridge.mintNonces(d.destination.address)).to.equal(locks.length);
      expect(await d.bridge.balanceOf(d.destination.address)).to.equal(total);
    });

    it("mints with a proof against an earlier checkpoint state of the tree", async function () {
      const d = await deploy();
      const tree11 = vectors.trees.find((t) => t.numLeaves === 11);
      const index = await d.submit(bytes(tree11.header.content));
      const cp = vectors.checkpointProofs.find((p) => p.leafIndex === 0);
      expect(cp.root).to.equal(tree11.root);
      const proof = { mmrSize: cp.proof.mmrSize, leafIndex: 0, nodes: cp.proof.nodes };
      await expect(d.bridge.connect(d.destination).mint(...d.args(bytes(LOCK.serialized), proof, bytes(tree11.header.content), index)))
        .to.emit(d.bridge, "Minted")
        .withArgs(d.destination.address, 1, LOCK.leafHash, AMOUNT);
    });

    it("rejects every non-lock vector with a valid proof", async function () {
      const d = await deploy();
      const tree = vectors.trees.find((t) => t.numLeaves === 16);
      const index = await d.submit(bytes(tree.header.content));
      const reasons = {
        bridge_creation: "NimiqUtils: recipient data is not 56 bytes",
        reward_inherent: "NimiqUtils: not a transaction",
        basic_format: "NimiqUtils: not the Extended format",
        failed_lock: "NimiqUtils: transaction failed",
        lock_28_byte_data: "NimiqUtils: recipient data is not 56 bytes",
        lock_recipient_type_basic: "NimiqUtils: recipient is not a bridge",
        transfer_elsewhere: "NimiqUtils: not the Extended format",
      };
      for (const [name, reason] of Object.entries(reasons)) {
        const leafIndex = vectors.leaves.findIndex((l) => l.serialized === byName[name].serialized);
        const p = tree.proofs[leafIndex].proof;
        const args = d.args(bytes(byName[name].serialized), { mmrSize: p.mmrSize, leafIndex, nodes: p.nodes }, bytes(tree.header.content), index);
        await expect(d.bridge.connect(d.destination).mint(...args), name).to.be.revertedWith(reason);
      }
    });

    it("mints the lock a core-rs node served over RPC", async function () {
      const d = await deploy({ nimiqBridge: rpcVector.nimiqBridge, networkId: rpcVector.networkId });
      const tx = bytes(rpcVector.proofs[0].response.historicTransaction);
      const amount = BigInt(rpcVector.lock.expected.value);
      for (const [i, p] of rpcVector.proofs.entries()) {
        const header = bytes(p.rawMacroHeader);
        const index = await d.submit(header);
        const r = p.response;
        const args = d.args(tx, { mmrSize: r.mmrSize, leafIndex: r.leafIndex, nodes: r.nodes.map((n) => "0x" + n) }, header, index);
        if (i < rpcVector.proofs.length - 1) {
          await d.bridge.connect(d.destination).mint.staticCall(...args);
        } else {
          await expect(d.bridge.connect(d.destination).mint(...args))
            .to.emit(d.bridge, "Minted")
            .withArgs(d.destination.address, rpcVector.lock.expected.nonce, hex(leafHash(tx)), amount);
        }
      }
      expect(await d.bridge.balanceOf(d.destination.address)).to.equal(amount);
    });
  });

  describe("consent", function () {
    it("mint is reserved to the destination", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      await expect(d.bridge.connect(d.sponsor).mint(...mintArgs(d, p))).to.be.revertedWith("Caller is not the destination");
    });

    it("a contract destination mints by calling mint itself", async function () {
      const d = await deploy();
      const wallet = await (await ethers.getContractFactory("MockContractWallet")).deploy(d.stranger.address);
      const p = await proveAlone(d, buildLock({ destination: await wallet.getAddress() }));
      const data = d.bridge.interface.encodeFunctionData("mint", mintArgs(d, p));
      await expect(wallet.connect(d.stranger).execute(await d.bridge.getAddress(), data))
        .to.emit(d.bridge, "Minted")
        .withArgs(await wallet.getAddress(), 1, hex(p.leaf), AMOUNT);
    });

    it("never mints a lock to address(0)", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock({ destination: ethers.ZeroAddress }));
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith("Caller is not the destination");
      // ecrecover reads an all-zero signature as address(0).
      for (const sig of [await d.sign(d.destination, p.leaf), hex(Buffer.alloc(65))]) {
        await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), sig)).to.be.revertedWith(
          "Invalid mint authorization"
        );
      }

      // Not even from address(0) itself, which no key controls.
      const zero = await ethers.getImpersonatedSigner(ethers.ZeroAddress);
      await network.provider.request({
        method: "hardhat_setBalance",
        params: [ethers.ZeroAddress, ethers.toQuantity(ethers.parseEther("1"))],
      });
      await expect(d.bridge.connect(zero).mint(...mintArgs(d, p)))
        .to.be.revertedWithCustomError(d.bridge, "ERC20InvalidReceiver")
        .withArgs(ethers.ZeroAddress);
      expect(await d.bridge.mintNonces(ethers.ZeroAddress)).to.equal(0);
    });
  });

  describe("mintWithSignature", function () {
    it("signs the EIP-712 MintAuthorization(leaf) under the Nimiq Bridge domain", async function () {
      const d = await deploy();
      const leaf = hex(leafHash(buildLock()));
      const domain = {
        name: "Nimiq Bridge",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await d.bridge.getAddress(),
      };
      expect(await d.bridge.mintAuthorizationDigest(leaf)).to.equal(ethers.TypedDataEncoder.hash(domain, TYPES, { leaf }));
    });

    it("matches the digest vector bridge-tool checks its authorizations against", async function () {
      const d = await deploy();
      const v = authorizationVector;
      expect(v.leaf).to.equal(LOCK.leafHash);
      expect((await d.bridge.getAddress()).toLowerCase()).to.equal(v.verifyingContract);
      expect((await ethers.provider.getNetwork()).chainId).to.equal(BigInt(v.chainId));
      expect(await d.bridge.mintAuthorizationDigest(v.leaf)).to.equal(v.digest);
    });

    it("mints to the destination, not the submitter", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      const sig = await d.sign(d.destination, p.leaf);
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), sig))
        .to.emit(d.bridge, "Minted")
        .withArgs(d.destination.address, 1, hex(p.leaf), AMOUNT);
      expect(await d.bridge.balanceOf(d.destination.address)).to.equal(AMOUNT);
      expect(await d.bridge.balanceOf(d.sponsor.address)).to.equal(0);
    });

    it("rejects a signature by anyone but the destination", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      const sig = await d.sign(d.sponsor, p.leaf);
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), sig)).to.be.revertedWith(
        "Invalid mint authorization"
      );
    });

    it("rejects an empty signature for an EOA destination", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), "0x")).to.be.revertedWith(
        "Invalid mint authorization"
      );
    });

    it("rejects a signature for another lock", async function () {
      const d = await deploy();
      const first = await proveAlone(d, buildLock({ nonce: 1 }));
      const second = await proveAlone(d, buildLock({ nonce: 2 }));
      const sig = await d.sign(d.destination, first.leaf);
      await d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, first), sig);
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, second), sig)).to.be.revertedWith(
        "Invalid mint authorization"
      );
    });

    it("cannot be reused once the lock's nonce is consumed", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      const sig = await d.sign(d.destination, p.leaf);
      await d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), sig);
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), sig)).to.be.revertedWith("Wrong nonce");
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith("Wrong nonce");
    });

    it("rejects a signature for another chain or another contract", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      for (const domain of [{ chainId: 1 }, { verifyingContract: OTHER_NIMIQ }, { name: "Other" }, { version: "2" }]) {
        const sig = await d.sign(d.destination, p.leaf, domain);
        await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), sig), JSON.stringify(domain)).to.be.revertedWith(
          "Invalid mint authorization"
        );
      }
    });

    it("accepts an ECDSA signature from an EOA that delegated its code", async function () {
      // An EIP-7702 delegation gives the EOA code (0xef0100 ++ delegate), here to an account
      // without isValidSignature.
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      const delegation = "0xef0100" + d.stranger.address.slice(2).toLowerCase();
      await network.provider.request({ method: "hardhat_setCode", params: [d.destination.address, delegation] });
      await expect(
        d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), await d.sign(d.sponsor, p.leaf))
      ).to.be.revertedWith("Invalid mint authorization");
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), await d.sign(d.destination, p.leaf)))
        .to.emit(d.bridge, "Minted")
        .withArgs(d.destination.address, 1, hex(p.leaf), AMOUNT);
    });

    it("accepts an EIP-1271 signature from a contract destination", async function () {
      const d = await deploy();
      const wallet = await (await ethers.getContractFactory("MockContractWallet")).deploy(d.stranger.address);
      const p = await proveAlone(d, buildLock({ destination: await wallet.getAddress() }));
      await expect(
        d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), await d.sign(d.sponsor, p.leaf))
      ).to.be.revertedWith("Invalid mint authorization");
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), await d.sign(d.stranger, p.leaf)))
        .to.emit(d.bridge, "Minted")
        .withArgs(await wallet.getAddress(), 1, hex(p.leaf), AMOUNT);
    });

    it("stays valid when the ring grows: the sponsor extends the proof", async function () {
      const d = await deploy({ window: 2 });
      const p = await proveAlone(d, buildLock());
      const sig = await d.sign(d.destination, p.leaf);
      const stale = mintArgs(d, p);
      for (let i = 0; i < 4; i++) await d.submit(headerWithRoot(HEADER_TEMPLATE, H(Buffer.from([i]))));
      expect(d.ring.segment(p.index)).to.have.length(3);
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...stale, sig)).to.be.revertedWith("Header is not in the oracle");
      await expect(d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, p), sig)).to.emit(d.bridge, "Minted");
    });
  });

  describe("deployment binding", function () {
    it("rejects a lock naming another chain id", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock({ evmChainId: 80002 }));
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith("Lock names another chain");
    });

    it("rejects a lock naming another bridge contract", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock({ evmBridge: OTHER_NIMIQ }));
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith("Lock names another bridge");
    });

    it("a second deployment with fresh nonces cannot redeem the first one's locks", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      const second = await (await ethers.getContractFactory("EvmBridge")).deploy();
      await second.setOracle(await d.oracle.getAddress());
      await second.setNimiqBridgeAddress(vectors.nimiqBridge);
      await second.setNimiqNetworkId(vectors.networkId);
      await second.setLockParser(VERSION, await d.parser.getAddress());
      expect(await second.mintNonces(d.destination.address)).to.equal(0);
      await expect(second.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith("Lock names another bridge");
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.emit(d.bridge, "Minted");
    });
  });

  describe("mint nonces", function () {
    it("consumes each destination's nonces strictly in order", async function () {
      const d = await deploy();
      const locks = [];
      for (const nonce of [0, 1, 2, 3]) locks.push(await proveAlone(d, buildLock({ nonce })));
      const mint = (p) => d.bridge.connect(d.destination).mint(...mintArgs(d, p));
      await expect(mint(locks[0])).to.be.revertedWith("Wrong nonce");
      await expect(mint(locks[2])).to.be.revertedWith("Wrong nonce");
      await mint(locks[1]);
      await expect(mint(locks[1])).to.be.revertedWith("Wrong nonce");
      await expect(mint(locks[3])).to.be.revertedWith("Wrong nonce");
      await mint(locks[2]);
      await mint(locks[3]);
      expect(await d.bridge.mintNonces(d.destination.address)).to.equal(3);
    });

    it("keeps a separate counter per destination", async function () {
      const d = await deploy();
      const mine = await proveAlone(d, buildLock({ nonce: 1 }));
      const theirs = await proveAlone(d, buildLock({ nonce: 1, destination: d.sponsor.address }));
      await d.bridge.connect(d.destination).mint(...mintArgs(d, mine));
      await d.bridge.connect(d.sponsor).mint(...mintArgs(d, theirs));
      expect(await d.bridge.mintNonces(d.destination.address)).to.equal(1);
      expect(await d.bridge.mintNonces(d.sponsor.address)).to.equal(1);
    });

    it("mints one of two locks naming one destination and nonce, and never the other", async function () {
      const d = await deploy();
      const mint = (p) => d.bridge.connect(d.destination).mint(...mintArgs(d, p));
      const first = await proveAlone(d, buildLock({ nonce: 1 }));
      const second = await proveAlone(d, buildLock({ nonce: 1, value: 3n * AMOUNT, blockNumber: 3_464_019 }));
      expect(hex(second.leaf)).to.not.equal(hex(first.leaf));
      await expect(mint(first)).to.emit(d.bridge, "Minted").withArgs(d.destination.address, 1, hex(first.leaf), AMOUNT);
      await expect(mint(second)).to.be.revertedWith("Wrong nonce");

      // Not even once the destination's later locks have minted.
      const next = await proveAlone(d, buildLock({ nonce: 2 }));
      await mint(next);
      await expect(mint(second)).to.be.revertedWith("Wrong nonce");
      await expect(
        d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, second), await d.sign(d.destination, second.leaf))
      ).to.be.revertedWith("Wrong nonce");
      expect(await d.bridge.balanceOf(d.destination.address)).to.equal(2n * AMOUNT);
      expect(await d.bridge.totalSupply()).to.equal(2n * AMOUNT);
    });
  });

  describe("lock value", function () {
    it("mints zero for a zero-value lock and consumes its nonce", async function () {
      // Nimiq commits no such lock: only a signaling transaction may have a zero value, and both
      // the Nimiq bridge and the parser refuse those (next test). Refusing one here would leave its
      // nonce open, and the destination's later locks waiting until another lock takes it.
      const d = await deploy();
      const mint = (p) => d.bridge.connect(d.destination).mint(...mintArgs(d, p));
      const zero = await proveAlone(d, buildLock({ value: 0 }));
      await expect(mint(zero))
        .to.emit(d.bridge, "Minted")
        .withArgs(d.destination.address, 1, hex(zero.leaf), 0)
        .and.to.emit(d.bridge, "Transfer")
        .withArgs(ethers.ZeroAddress, d.destination.address, 0);
      expect(await d.bridge.balanceOf(d.destination.address)).to.equal(0);
      expect(await d.bridge.totalSupply()).to.equal(0);
      expect(await d.bridge.mintNonces(d.destination.address)).to.equal(1);

      const next = await proveAlone(d, buildLock({ nonce: 2 }));
      await expect(mint(next)).to.emit(d.bridge, "Minted").withArgs(d.destination.address, 2, hex(next.leaf), AMOUNT);
    });

    it("refuses a zero-value lock with the signaling flag, the only kind Nimiq lets have a zero value", async function () {
      const SIGNALING = 0b10; // core-rs TransactionFlags::SIGNALING
      const d = await deploy();
      const p = await proveAlone(d, buildLock({ value: 0, flags: SIGNALING }));
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith("NimiqUtils: flags are not zero");
    });

    it("mints a lock of 2^64 - 1 luna exactly", async function () {
      // More than a Nimiq transaction carries, so no lock holds it; the parser reads a full u64.
      const d = await deploy();
      const MAX_U64 = 2n ** 64n - 1n;
      for (const nonce of [1, 2]) {
        const p = await proveAlone(d, buildLock({ nonce, value: MAX_U64 }));
        await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p)))
          .to.emit(d.bridge, "Minted")
          .withArgs(d.destination.address, nonce, hex(p.leaf), MAX_U64);
      }
      // Two of them exceed a u64.
      expect(await d.bridge.balanceOf(d.destination.address)).to.equal(2n * MAX_U64);
      expect(await d.bridge.totalSupply()).to.equal(2n * MAX_U64);
    });
  });

  describe("reentrancy", function () {
    // A contract destination that tries to mint its lock again from fallback, receive and
    // isValidSignature.
    async function reentrant(d) {
      const wallet = await (await ethers.getContractFactory("ReentrantWallet")).deploy();
      const address = await wallet.getAddress();
      const p = await proveAlone(d, buildLock({ destination: address }));
      const data = d.bridge.interface.encodeFunctionData("mint", mintArgs(d, p));
      await wallet.arm(data);
      return { wallet, address, p, data };
    }

    async function expectMintedOnce(d, { wallet, address }) {
      expect(await d.bridge.balanceOf(address)).to.equal(AMOUNT);
      expect(await d.bridge.totalSupply()).to.equal(AMOUNT);
      expect(await d.bridge.mintNonces(address)).to.equal(1);
      expect(await wallet.callbacks(), "calls to the destination that could write").to.equal(0);
    }

    it("mints once to a destination that re-enters from any callback", async function () {
      // A mint makes no call to the destination that could write.
      const d = await deploy();
      const r = await reentrant(d);
      await expect(r.wallet.execute(await d.bridge.getAddress(), r.data))
        .to.emit(d.bridge, "Minted")
        .withArgs(r.address, 1, hex(r.p.leaf), AMOUNT);
      await expectMintedOnce(d, r);
    });

    it("mints once to a destination that re-enters from isValidSignature", async function () {
      // The bridge calls it with STATICCALL, so the re-entry cannot write.
      const d = await deploy();
      const r = await reentrant(d);
      const reentryGas = await r.wallet.REENTRY_GAS();
      const mintGas = await r.wallet.execute.estimateGas(await d.bridge.getAddress(), r.data);
      expect(mintGas, "the re-entry has the gas a mint takes").to.be.lessThan(reentryGas);
      const tx = await d.bridge.connect(d.sponsor).mintWithSignature(...mintArgs(d, r.p), "0x");
      await expect(tx).to.emit(d.bridge, "Minted").withArgs(r.address, 1, hex(r.p.leaf), AMOUNT);
      // The wallet cannot record the static re-entry, but a write under STATICCALL spends all the
      // re-entry's gas: it ran to the mint's first write.
      expect((await tx.wait()).gasUsed, "gas the re-entry spent").to.be.greaterThan(reentryGas);
      await expectMintedOnce(d, r);
    });
  });

  describe("origin", function () {
    it("rejects a transfer to another Nimiq bridge account", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock({ recipient: OTHER_NIMIQ }));
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith(
        "NimiqUtils: lock is to another bridge"
      );
    });

    it("checks the recipient and sender itself, whatever the parser reports", async function () {
      const d = await deploy();
      const faulty = await (await ethers.getContractFactory("FaultyLockParser")).deploy();
      await d.bridge.setLockParser(VERSION, await faulty.getAddress());
      const bridge = vectors.nimiqBridge;
      const sender = LOCK.expected.sender;

      // A transfer to another account, which the parser takes for a lock to the bridge.
      const elsewhere = await proveAlone(d, buildLock({ recipient: OTHER_NIMIQ }));
      await faulty.set(OTHER_NIMIQ, OTHER_NIMIQ, sender);
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, elsewhere))).to.be.revertedWith(
        "Recipient is not the bridge"
      );

      // A lock the parser reports as sent by the bridge itself.
      const p = await proveAlone(d, buildLock());
      await faulty.set(bridge, bridge, bridge);
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith("Sender is the bridge");
      await faulty.set(bridge, bridge, sender);
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.emit(d.bridge, "Minted");
    });

    it("rejects a transfer to the bridge address that is not to a bridge account", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock({ recipientType: ACCOUNT_TYPE_BASIC }));
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith(
        "NimiqUtils: recipient is not a bridge"
      );
    });

    it("rejects recipient data longer than a lock's 56 bytes", async function () {
      const d = await deploy();
      const data = lockData(LOCK.expected);
      // 57 and 112 take one LEB128 byte. 184 takes 0xb8 0x01, so a parser reading only the first
      // byte's low 7 bits gets 56.
      for (const length of [57, 112, 184]) {
        const recipientData = Buffer.concat([data, Buffer.alloc(length - data.length)]);
        const p = await proveAlone(d, buildLock({ recipientData }));
        await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p)), `${recipientData.length} bytes`).to.be.revertedWith(
          "NimiqUtils: recipient data is not 56 bytes"
        );
      }
    });

    it("requires the transaction's, the record's and the header's network to be the configured one", async function () {
      const d = await deploy();
      const other = vectors.networkId + 1;
      const cases = [
        await proveAlone(d, buildLock({ networkId: other })),
        await proveAlone(d, buildLock({ historicNetworkId: other, networkId: vectors.networkId })),
        await proveAlone(d, buildLock(), { headerNetworkId: other }),
      ];
      for (const p of cases) {
        await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith("Wrong Nimiq network");
      }
    });

    it("refuses to mint until the oracle, the Nimiq bridge, the network and a lock parser are configured", async function () {
      for (const [setting, reason] of [
        ["oracle", "Oracle not set"],
        ["nimiqBridge", "Nimiq Bridge address not set"],
        ["networkId", "Network id not set"],
        ["lockParser", "No lock parser for the protocol version"],
      ]) {
        const d = await deploy({ configure: { [setting]: false } });
        const p = await proveAlone(d, buildLock());
        await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p)), setting).to.be.revertedWith(reason);
      }
    });
  });

  describe("lock parsers", function () {
    const NEXT = VERSION + 1;
    // The election block after the vectors' anchor; the mock oracle checks no heights.
    const ELECTION = 3_507_210;

    // Puts `tx` alone in a history tree, and a header of `version` at `height` committing to it in
    // the oracle.
    async function proveAt(d, tx, version, height) {
      const leaf = leafHash(tx);
      const { proof } = perfectTreeProof(leaf, []);
      const header = headerWithRoot(HEADER_TEMPLATE, leaf);
      header.writeUInt16BE(version, 1);
      header.writeUInt32BE(height, FORMAT.blockNumber);
      const index = await d.submit(header);
      return { tx, leaf, proof, header, index };
    }

    const refuser = async () => (await ethers.getContractFactory("MockLockParser")).deploy();

    it("reads a lock with the parser set for its version", async function () {
      const d = await deploy();
      const parser = await d.parser.getAddress();
      expect(await d.bridge.lockParsers(VERSION)).to.equal(parser);
      const p = await proveAlone(d, buildLock());
      const mint = () => d.bridge.connect(d.destination).mint(...mintArgs(d, p));
      await d.bridge.setLockParser(VERSION, await (await refuser()).getAddress());
      await expect(mint()).to.be.revertedWith("MockLockParser: not this encoding");
      await d.bridge.setLockParser(VERSION, parser);
      await expect(mint()).to.emit(d.bridge, "Minted");
    });

    it("lets a version's locks wait until it has a parser", async function () {
      const d = await deploy();
      await d.oracle.setHeaderFormat(NEXT, FORMAT);
      await d.oracle.setVersionStart(NEXT, ELECTION);
      const p = await proveAt(d, buildLock(), NEXT, ELECTION + BATCH);
      const mint = () => d.bridge.connect(d.destination).mint(...mintArgs(d, p));
      await expect(mint()).to.be.revertedWith("No lock parser for the protocol version");
      await d.bridge.setLockParser(NEXT, await d.parser.getAddress());
      await expect(mint()).to.emit(d.bridge, "Minted");
    });

    it("reads the locks of the election block that activated a version with the previous version's parser", async function () {
      // That block closes the epoch that ran under the previous version.
      const d = await deploy();
      await d.oracle.setHeaderFormat(NEXT, FORMAT);
      await d.oracle.setVersionStart(NEXT, ELECTION);
      const next = await refuser();
      await d.bridge.setLockParser(NEXT, await next.getAddress());
      expect(await d.bridge.lockParserFor(NEXT, ELECTION)).to.equal(await d.parser.getAddress());
      expect(await d.bridge.lockParserFor(NEXT, ELECTION + BATCH)).to.equal(await next.getAddress());
      expect(await d.bridge.lockParserFor(VERSION, ELECTION - BATCH)).to.equal(await d.parser.getAddress());

      const p = await proveAt(d, buildLock(), NEXT, ELECTION);
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.emit(d.bridge, "Minted");
      const q = await proveAt(d, buildLock({ nonce: 2 }), NEXT, ELECTION + BATCH);
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, q))).to.be.revertedWith(
        "MockLockParser: not this encoding"
      );
    });

    it("reads the activating election block's locks with the previous parser, through the real oracle", async function () {
      // EvmOracle with two batches per epoch: the anchor, a checkpoint, then an election block
      // that activates NEXT, then a checkpoint of NEXT.
      const { bridge, oracle, parser, destination } = await deployWithRealOracle(2 * BATCH);
      await oracle.setHeaderFormat(NEXT, FORMAT);
      const next = await refuser();
      await bridge.setLockParser(NEXT, await next.getAddress());

      const first = buildLock();
      const second = buildLock({ nonce: 2 });
      const election = ANCHOR_HEIGHT + 2 * BATCH;
      const headers = [
        headerAfterAnchor(ANCHOR_HEIGHT + BATCH, VERSION, H(ANCHOR), Buffer.alloc(32)),
        headerAfterAnchor(election, NEXT, H(ANCHOR), leafHash(first)),
      ];
      headers.push(headerAfterAnchor(election + BATCH, NEXT, H(headers[1]), leafHash(second)));
      const ring = new Ring(1024);
      for (const h of headers) {
        await oracle.submit(h);
        ring.record(H(h));
      }
      expect(await oracle.versionStart(NEXT)).to.equal(election);
      expect(await bridge.lockParserFor(NEXT, election)).to.equal(await parser.getAddress());

      const mint = (tx, index) =>
        bridge
          .connect(destination)
          .mint(hex(tx), perfectTreeProof(leafHash(tx), []).proof, hex(headers[index]), index, ring.segment(index));
      await expect(mint(first, 1)).to.emit(bridge, "Minted");
      await expect(mint(second, 2)).to.be.revertedWith("MockLockParser: not this encoding");
      await bridge.setLockParser(NEXT, await parser.getAddress());
      await expect(mint(second, 2)).to.emit(bridge, "Minted");
    });

    it("lets only the owner set a parser, which is a contract or zero to remove it", async function () {
      const d = await deploy();
      const parser = await d.parser.getAddress();
      await expect(d.bridge.connect(d.stranger).setLockParser(NEXT, parser)).to.be.revertedWithCustomError(
        d.bridge,
        "OwnableUnauthorizedAccount"
      );
      await expect(d.bridge.setLockParser(NEXT, d.stranger.address)).to.be.revertedWith("Lock parser is not a contract");
      await expect(d.bridge.setLockParser(NEXT, parser)).to.emit(d.bridge, "LockParserSet").withArgs(NEXT, parser);
      expect(await d.bridge.lockParsers(NEXT)).to.equal(parser);

      await expect(d.bridge.setLockParser(VERSION, ethers.ZeroAddress))
        .to.emit(d.bridge, "LockParserSet")
        .withArgs(VERSION, ethers.ZeroAddress);
      const p = await proveAlone(d, buildLock());
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.be.revertedWith(
        "No lock parser for the protocol version"
      );
    });
  });

  describe("proof", function () {
    it("rejects a history proof that does not reach the header's root", async function () {
      const d = await deploy();
      const tx = buildLock();
      const { proof, root } = perfectTreeProof(leafHash(tx), [H(Buffer.from("a")), H(Buffer.from("b"))]);
      const header = headerWithRoot(HEADER_TEMPLATE, root);
      const index = await d.submit(header);
      await d.bridge.connect(d.destination).mint.staticCall(...d.args(tx, proof, header, index));
      const tampered = { ...proof, nodes: [proof.nodes[0], hex(H(Buffer.from("c")))] };
      await expect(d.bridge.connect(d.destination).mint(...d.args(tx, tampered, header, index))).to.be.revertedWith(
        "History proof does not match the header"
      );
    });

    it("requires the length of the header's version format", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      const length = FORMAT.headerLength;
      for (const header of [p.header.subarray(0, length - 1), Buffer.concat([p.header, Buffer.from([0])])]) {
        await expect(d.bridge.connect(d.destination).mint(...d.args(p.tx, p.proof, header, p.index))).to.be.revertedWith(
          "NimiqUtils: wrong header length"
        );
      }
    });

    it("reads the history root with the oracle's format for the header's version", async function () {
      const d = await deploy();
      const tx = buildLock();
      const leaf = leafHash(tx);
      const { proof } = perfectTreeProof(leaf, []);
      // A later version, 32 bytes longer, with the history root in its last 32 bytes.
      const version = VERSION + 1;
      const format = { ...FORMAT, headerLength: FORMAT.headerLength + 32, historyRoot: FORMAT.headerLength };
      const header = Buffer.concat([bytes(HEADER_TEMPLATE), leaf]);
      header.writeUInt16BE(version, 1);
      const index = await d.submit(header);
      const mint = () => d.bridge.connect(d.destination).mint(...d.args(tx, proof, header, index));
      await d.bridge.setLockParser(version, await d.parser.getAddress());
      await expect(mint()).to.be.revertedWith("MockOracle: unsupported header version");
      await d.oracle.setHeaderFormat(version, format);
      await expect(mint()).to.emit(d.bridge, "Minted").withArgs(d.destination.address, 1, hex(leaf), AMOUNT);

      // The same bytes as the vectors' version are read in its format: wrong length.
      const asCurrent = Buffer.from(header);
      asCurrent.writeUInt16BE(VERSION, 1);
      const indexCurrent = await d.submit(asCurrent);
      await expect(
        d.bridge.connect(d.destination).mint(...d.args(tx, proof, asCurrent, indexCurrent))
      ).to.be.revertedWith("NimiqUtils: wrong header length");
    });

    // Root offsets the real oracle accepts, since no field overlaps another: the two roots swapped,
    // and the history root read from the diff root, the header's last 32 bytes.
    it("fails a mint while the format's history root is wrong, and mints once it is corrected", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      const mint = () => d.bridge.connect(d.destination).mint(...mintArgs(d, p));
      const wrong = [
        { stateRoot: FORMAT.historyRoot, historyRoot: FORMAT.stateRoot },
        { historyRoot: FORMAT.headerLength - 32 },
      ];
      for (const roots of wrong) {
        await d.oracle.setHeaderFormat(VERSION, { ...FORMAT, ...roots });
        await expect(mint()).to.be.revertedWith("History proof does not match the header");
      }
      await d.oracle.setHeaderFormat(VERSION, FORMAT);
      await expect(mint()).to.emit(d.bridge, "Minted").withArgs(d.destination.address, 1, hex(p.leaf), AMOUNT);
    });

    it("rejects a header the oracle does not hold", async function () {
      const d = await deploy();
      const tx = buildLock();
      const leaf = leafHash(tx);
      const header = headerWithRoot(HEADER_TEMPLATE, leaf);
      const index = await d.submit(headerWithRoot(HEADER_TEMPLATE, H(Buffer.from("another header"))));
      await expect(d.bridge.connect(d.destination).mint(...d.args(tx, perfectTreeProof(leaf, []).proof, header, index))).to.be.revertedWith(
        "Header is not in the oracle"
      );
    });

    it("rejects an empty, a wrong or a stale ring segment", async function () {
      const d = await deploy({ window: 2 });
      const p = await proveAlone(d, buildLock());
      const mint = (ring) => d.bridge.connect(d.destination).mint(hex(p.tx), p.proof, hex(p.header), p.index, ring);
      await expect(mint([])).to.be.revertedWith("Empty ring proof");
      await expect(mint([hex(H(Buffer.from("x")))])).to.be.revertedWith("Header is not in the oracle");
      const before = d.ring.segment(p.index);
      await d.submit(headerWithRoot(HEADER_TEMPLATE, H(Buffer.from("next"))));
      await d.submit(headerWithRoot(HEADER_TEMPLATE, H(Buffer.from("overwrites the slot"))));
      await expect(mint(before)).to.be.revertedWith("Header is not in the oracle");
      await expect(mint(d.ring.segment(p.index))).to.emit(d.bridge, "Minted");
    });

    it("proves a header written several rotations ago", async function () {
      const d = await deploy({ window: 3 });
      const p = await proveAlone(d, buildLock());
      for (let i = 0; i < 9; i++) await d.submit(headerWithRoot(HEADER_TEMPLATE, H(Buffer.from([i]))));
      expect(d.ring.segment(p.index)).to.have.length(4);
      await expect(d.bridge.connect(d.destination).mint(...mintArgs(d, p))).to.emit(d.bridge, "Minted");
    });

    it("mints a lock proven on a replaced oracle once the new one holds its header, and not before", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      const bridge = d.bridge.connect(d.destination);
      await bridge.mint.staticCall(...mintArgs(d, p));

      // The old oracle still holds the header, but the bridge reads only the new one.
      const replacement = await (await ethers.getContractFactory("MockOracle")).deploy();
      await replacement.setHeaderFormat(VERSION, FORMAT);
      await d.bridge.setOracle(await replacement.getAddress());
      await expect(bridge.mint(...mintArgs(d, p))).to.be.revertedWith("MockOracle: index not written yet");
      const ring = new Ring(1024);
      const mint = (index) => bridge.mint(...d.args(p.tx, p.proof, p.header, index, ring));
      const other = await d.submit(headerWithRoot(HEADER_TEMPLATE, H(Buffer.from("another header"))), replacement, ring);
      await expect(mint(other)).to.be.revertedWith("Header is not in the oracle");

      const index = await d.submit(p.header, replacement, ring);
      await expect(mint(index)).to.emit(d.bridge, "Minted").withArgs(d.destination.address, 1, hex(p.leaf), AMOUNT);
    });

    it("mints through the real 1,024-slot oracle after the header's slot is overwritten, not with the old path", async function () {
      const BATCHES_PER_EPOCH = 720;
      const d = await deployWithRealOracle(BATCHES_PER_EPOCH * BATCH);
      const window = Number(await d.oracle.windowSize());
      expect(window).to.equal(1024);

      // The checkpoint that commits the lock, then a window's worth more, across an election.
      const tx = buildLock();
      const headers = [];
      let election = H(ANCHOR);
      for (let k = 1; k <= window + 1; k++) {
        const root = k === 1 ? leafHash(tx) : H(Buffer.from(`root ${k}`));
        headers.push(headerAfterAnchor(ANCHOR_HEIGHT + k * BATCH, VERSION, election, root));
        if (k % BATCHES_PER_EPOCH === 0) election = H(headers[k - 1]);
      }
      const ring = new Ring(window);
      const submit = async (batch) => {
        await d.oracle.submitMany(batch);
        batch.forEach((h) => ring.record(H(h)));
      };
      for (let i = 0; i < window; i += 256) await submit(headers.slice(i, Math.min(i + 256, window)));

      const bridge = d.bridge.connect(d.destination);
      const args = (segment) => [hex(tx), perfectTreeProof(leafHash(tx), []).proof, hex(headers[0]), 0, segment];
      const before = ring.segment(0);
      expect(before).to.have.length(1);
      await bridge.mint.staticCall(...args(before));

      await submit(headers.slice(window));
      expect(await d.oracle.earliestIndex()).to.equal(1);
      await expect(bridge.mint(...args(before))).to.be.revertedWith("Header is not in the oracle");
      expect(ring.segment(0)).to.have.length(2);
      await expect(bridge.mint(...args(ring.segment(0))))
        .to.emit(d.bridge, "Minted")
        .withArgs(d.destination.address, 1, hex(leafHash(tx)), AMOUNT);
    });

    it("mints against an election block through a real oracle of election blocks only", async function () {
      // A header interval of one epoch: the oracle takes the next election block, no checkpoint.
      const EPOCH = 720 * BATCH;
      const d = await deployWithRealOracle(EPOCH, EPOCH);
      const checkpoint = headerAfterAnchor(ANCHOR_HEIGHT + BATCH, VERSION, H(ANCHOR), Buffer.alloc(32));
      await expect(d.oracle.submit(checkpoint)).to.be.revertedWith("EvmOracle: not the next macro block");

      const tx = buildLock();
      const election = headerAfterAnchor(ANCHOR_HEIGHT + EPOCH, VERSION, H(ANCHOR), leafHash(tx));
      await d.oracle.submit(election);
      const ring = new Ring(1024);
      ring.record(H(election));
      const [index] = await d.oracle.getDataForHeight(ANCHOR_HEIGHT + EPOCH);
      expect(index).to.equal(0);
      await expect(
        d.bridge
          .connect(d.destination)
          .mint(hex(tx), perfectTreeProof(leafHash(tx), []).proof, hex(election), 0, ring.segment(0))
      )
        .to.emit(d.bridge, "Minted")
        .withArgs(d.destination.address, 1, hex(leafHash(tx)), AMOUNT);
    });

    it("rejects an index the oracle has not written", async function () {
      const d = await deploy();
      const p = await proveAlone(d, buildLock());
      await expect(
        d.bridge.connect(d.destination).mint(hex(p.tx), p.proof, hex(p.header), p.index + 1, [ethers.ZeroHash])
      ).to.be.revertedWith("MockOracle: index not written yet");
    });
  });
});
