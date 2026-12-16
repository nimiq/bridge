require("@nomicfoundation/hardhat-toolbox");
const { subtask } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOURCE_PATHS } = require("hardhat/builtin-tasks/task-names");
const path = require("path");

// Extend the compile task to include test contracts
subtask(TASK_COMPILE_SOLIDITY_GET_SOURCE_PATHS, async (_, { config }, runSuper) => {
  const sources = await runSuper();
  // Add test contracts (excluding test files themselves)
  const testDir = path.join(config.paths.root, "tests");
  const fs = require("fs");
  if (fs.existsSync(testDir)) {
    const testFiles = fs.readdirSync(testDir)
      .filter(file => file.endsWith(".sol") && !file.endsWith("_test.sol"))
      .map(file => path.join(testDir, file));
    return [...sources, ...testFiles];
  }
  return sources;
});

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.20",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  gasReporter: {
    enabled: !!process.env.REPORT_GAS,
    outputFile: process.env.GAS_REPORT_FILE,
    noColors: !!process.env.GAS_REPORT_FILE,
  },
  paths: {
    sources: "./contracts",
    tests: "./tests",
    cache: "./cache",
    artifacts: "./artifacts",
  },
};

