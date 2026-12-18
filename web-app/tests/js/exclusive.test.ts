import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { exclusive } from "../../frontend/src/exclusive.ts";
import { FakeLocks } from "./fakes.ts";

/** The scopes of two bridges of one server. */
const AMOY = "testnet:80002:0xaa:NQ11";
const SEPOLIA = "testnet:11155111:0xbb:NQ22";

test("a second tab has to wait until the first is through", async () => {
  const locks = new FakeLocks();
  const first = exclusive(AMOY, "lock", "0xAB", locks);
  await first.held;
  await assert.rejects(exclusive(AMOY, "lock", "0xab", locks).held, /still asking you/);
  await exclusive(AMOY, "burn", "0xab", locks).held;
  await exclusive(AMOY, "lock", "0xcd", locks).held;
  first.release();
  await new Promise((resolve) => setTimeout(resolve));
  await exclusive(AMOY, "lock", "0xab", locks).held;
});

test("a browser without locks goes on without", async () => {
  const turn = exclusive(AMOY, "lock", "0xab", undefined);
  await turn.held;
  turn.release();
});

test("a transfer on another bridge does not have to wait: its numbers are its own", async () => {
  const locks = new FakeLocks();
  const first = exclusive(AMOY, "lock", "0xab", locks);
  await first.held;
  const other = exclusive(SEPOLIA, "lock", "0xab", locks);
  await other.held;
  await assert.rejects(exclusive(SEPOLIA, "lock", "0xab", locks).held, /still asking you/);
  await assert.rejects(exclusive(AMOY, "lock", "0xab", locks).held, /still asking you/);
});
