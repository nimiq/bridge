import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { isConfig } from "../../frontend/src/context.ts";
import { CONFIG, ETHEREUM } from "./view-fixtures.ts";

test("a configuration is one if it says all that the page cannot do without", () => {
  assert.ok(isConfig(CONFIG));
  assert.ok(isConfig(ETHEREUM));
  const nothingPublic = { explorer_url: null, explorer_name: null };
  const evm = { ...CONFIG.evm, ...nothingPublic, wallet_rpc_url: null };
  const nimiq = { suffix: "Devnet", ...nothingPublic, wallet_url: null, faucet_url: null };
  assert.ok(isConfig({ ...CONFIG, evm, nimiq }));
  for (const other of [null, undefined, "", "<html>", [], {}]) assert.equal(isConfig(other), false);
});

test("a configuration that misses something, or has it wrong, is none", () => {
  const damaged = (path: string[], value: unknown): unknown => {
    const copy = structuredClone(CONFIG) as unknown as Record<string, unknown>;
    let at = copy;
    for (const key of path.slice(0, -1)) at = at[key] as Record<string, unknown>;
    at[path.at(-1)!] = value;
    return copy;
  };
  const paths = (of: object, before: string[] = []): string[][] =>
    Object.entries(of).flatMap(([key, value]) => [
      [...before, key],
      ...(typeof value === "object" && value ? paths(value as object, [...before, key]) : []),
    ]);
  // These two nobody reads.
  const unread = new Set(["network_id", "evm.name"]);
  for (const path of paths(CONFIG)) {
    if (unread.has(path.join("."))) continue;
    for (const wrong of [undefined, {}, true]) {
      assert.equal(
        isConfig(damaged(path, wrong)),
        false,
        `${path.join(".")}: ${JSON.stringify(wrong)}`,
      );
    }
  }
  for (const [path, wrong] of [
    [["hub_url"], "hub"],
    [["min_amount_luna"], 0.5],
    [["evm", "chain_id"], "137"],
    [["evm", "short_label"], ""],
  ] as const) {
    assert.equal(isConfig(damaged([...path], wrong)), false, path.join("."));
  }
});
