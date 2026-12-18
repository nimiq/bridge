import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { exclusive } from "../../frontend/src/exclusive.ts";
import { FakeLocks } from "./fakes.ts";

test("a second tab has to wait until the first is through", async () => {
  const locks = new FakeLocks();
  const first = exclusive("lock", "0xAB", locks);
  await first.held;
  await assert.rejects(exclusive("lock", "0xab", locks).held, /still asking you/);
  await exclusive("burn", "0xab", locks).held;
  await exclusive("lock", "0xcd", locks).held;
  first.release();
  await new Promise((resolve) => setTimeout(resolve));
  await exclusive("lock", "0xab", locks).held;
});

test("a browser without locks goes on without", async () => {
  const turn = exclusive("lock", "0xab", undefined);
  await turn.held;
  turn.release();
});
