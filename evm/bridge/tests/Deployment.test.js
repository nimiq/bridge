const { expect } = require("chai");
const { ethers } = require("hardhat");
const { createEVM } = require("@ethereumjs/evm");
const { createAddressFromString } = require("@ethereumjs/util");
const { evmOracleArgs } = require("./helpers/lock");

// Hardhat runs blake2f at 0x09 whatever code is set there, so the real contracts are created in
// an EVM that can remove or replace the precompile.
const BLAKE2F = "0x0000000000000000000000000000000000000009";
const DEPLOYER = createAddressFromString("0x" + "11".repeat(20));

// What each constructor requires of Blake2b.selfTest.
const REASONS = {
  EvmBridge: "blake2f unavailable",
  EvmOracle: "EvmOracle: blake2f unavailable",
};

// The precompile as it is, removed, or answering every call with 64 zero bytes.
const PRECOMPILES = {
  real: [],
  missing: [{ address: BLAKE2F }],
  wrong: [{ address: BLAKE2F, function: () => ({ executionGasUsed: 0n, returnValue: new Uint8Array(64) }) }],
};

async function creationCode(name) {
  const factory = await ethers.getContractFactory(name);
  const args = name === "EvmOracle" ? evmOracleArgs() : [];
  return ethers.getBytes((await factory.getDeployTransaction(...args)).data);
}

// Runs `code` as a contract creation with one of PRECOMPILES at 0x09. Returns the revert, the size
// of the code it left, and how many calls it made to 0x09.
async function create(code, precompile) {
  const evm = await createEVM({ customPrecompiles: PRECOMPILES[precompile] });
  let blake2fCalls = 0;
  evm.events.on("beforeMessage", (message, resolve) => {
    if (message.to?.toString() === BLAKE2F) blake2fCalls++;
    resolve?.();
  });
  const { execResult, createdAddress } = await evm.runCall({ data: code, gasLimit: 30_000_000n, caller: DEPLOYER });
  return {
    error: execResult.exceptionError?.error,
    revertData: ethers.hexlify(execResult.returnValue),
    codeSize: (await evm.stateManager.getCode(createdAddress)).length,
    blake2fCalls,
  };
}

// The revert data of `require(false, reason)`.
function errorString(reason) {
  return ethers.concat([ethers.id("Error(string)").slice(0, 10), ethers.AbiCoder.defaultAbiCoder().encode(["string"], [reason])]);
}

describe("Deployment without the blake2f precompile", function () {
  for (const name of Object.keys(REASONS)) {
    it(`fails for ${name}, which deploys where blake2f exists`, async function () {
      const code = await creationCode(name);

      const deployed = await create(code, "real");
      expect(deployed.error).to.equal(undefined);
      expect(deployed.codeSize).to.be.greaterThan(0);
      expect(deployed.blake2fCalls).to.be.greaterThan(0);

      // Blake2b reverts, with no data, as soon as its first call returns nothing.
      const missing = await create(code, "missing");
      expect(missing.error).to.equal("revert");
      expect(missing.revertData).to.equal("0x");
      expect(missing.codeSize).to.equal(0);
      expect(missing.blake2fCalls).to.equal(1);

      // A precompile that answers, wrongly, gets past Blake2b to the constructor's require.
      const wrong = await create(code, "wrong");
      expect(wrong.error).to.equal("revert");
      expect(wrong.revertData).to.equal(errorString(REASONS[name]));
      expect(wrong.codeSize).to.equal(0);
      expect(wrong.blake2fCalls).to.equal(1);
    });
  }
});
