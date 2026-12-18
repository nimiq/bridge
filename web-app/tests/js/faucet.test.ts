import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { createFaucet, type FaucetState } from "../../frontend/src/faucet.ts";

const URL = "https://faucet.example";
const ADDRESS = "NQ07 K3TB 0000 0000 0000 0000 0000 T2GY";
const INFO = {
  network: "dev",
  address: "NQ68 UKN4 CNSH Q0GR UDG6 YBVN 1U8C HNCS 6LBD",
  balance: 749_119_999,
  dispenseAmount: 110_000,
  dispensesRemaining: 6810,
  availableInRegion: true,
};

/** A faucet that answers `info` and `tap`, or fails to be reached where they are "offline". */
function faucet(
  info: unknown = INFO,
  tap: unknown = { success: true, msg: "Sent", expectedBlocks: 2 },
) {
  const asked: { what: string; body: unknown }[] = [];
  let changes = 0;
  let refreshes = 0;
  let slept = 0;
  const answer = (body: unknown) =>
    body === "offline"
      ? Promise.reject(new TypeError("Failed to fetch"))
      : Promise.resolve(new Response(JSON.stringify(body)));
  const it = createFaucet({
    url: URL,
    fetch: (async (path: string, options?: RequestInit) => {
      const what = `${options?.method ?? "GET"} ${path}`;
      asked.push({ what, body: options?.body ? JSON.parse(options.body as string) : null });
      return answer(what.endsWith("/info") ? info : tap);
    }) as typeof fetch,
    refresh: async () => void (refreshes += 1),
    sleep: async (ms) => void (slept += ms),
    changed: () => void (changes += 1),
  });
  return {
    it,
    asked,
    get changes() {
      return changes;
    },
    get refreshes() {
      return refreshes;
    },
    get slept() {
      return slept;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("an empty account is given NIM by the faucet, once", async () => {
  const f = faucet();
  f.it.consider(ADDRESS, 0);
  assert.equal(f.it.stateOf(ADDRESS), "asking" satisfies FaucetState);
  await settle();
  assert.deepEqual(f.asked, [
    { what: `GET ${URL}/info`, body: null },
    { what: `POST ${URL}/tapit`, body: { address: ADDRESS } },
  ]);
  // The page asks for the balance until the NIM are there.
  assert.ok(f.refreshes > 0);
  f.it.consider(ADDRESS, 11_000_000_000);
  assert.equal(f.it.stateOf(ADDRESS), null);
  assert.ok(f.changes >= 2);

  // Spent again, it is not asked twice in one visit.
  f.it.consider(ADDRESS, 0);
  await settle();
  assert.equal(f.asked.length, 2);
  assert.equal(f.it.stateOf(ADDRESS), null);
});

test("an account that has NIM, or of which nothing is known yet, is left alone", async () => {
  const f = faucet();
  for (const luna of [1, undefined, null]) f.it.consider(ADDRESS, luna);
  f.it.consider(null, 0);
  await settle();
  assert.deepEqual(f.asked, []);
  assert.equal(f.it.stateOf(ADDRESS), null);
});

test("a faucet that cannot give leads to the wallet", async () => {
  const rows: [string, unknown, unknown, number][] = [
    ["empty", { ...INFO, dispensesRemaining: 0 }, undefined, 1],
    ["of mainnet", { ...INFO, network: "main" }, undefined, 1],
    ["not here", { ...INFO, availableInRegion: false }, undefined, 1],
    ["not reached", "offline", undefined, 1],
    ["no answer to read", "not json", undefined, 1],
    ["refusing", INFO, { success: false, msg: "Later", error: "RATE_LIMIT", wait: 3600 }, 2],
    ["out of funds", INFO, { success: false, msg: "None", error: "OUT_OF_FUNDS" }, 2],
    ["failing to send", INFO, "offline", 2],
  ];
  for (const [name, info, tap, asked] of rows) {
    const f = faucet(info, tap);
    f.it.consider(ADDRESS, 0);
    await settle();
    assert.equal(f.it.stateOf(ADDRESS), "failed", name);
    assert.equal(f.asked.length, asked, name);
    assert.equal(f.refreshes, 0, name);
  }
});

test("NIM that do not arrive in time lead to the wallet as well", async () => {
  const f = faucet();
  f.it.consider(ADDRESS, 0);
  await settle();
  assert.equal(f.it.stateOf(ADDRESS), "failed");
  assert.ok(f.slept >= 30_000);
  // They may still come.
  f.it.consider(ADDRESS, 5);
  assert.equal(f.it.stateOf(ADDRESS), null);
});
