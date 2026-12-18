import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { isConfig, isConfigOf } from "../../frontend/src/context.ts";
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
  // This one nobody reads. The bridges have a test of their own.
  const unread = new Set(["network_id"]);
  const listed = (path: string[]) => path[0] === "bridges" && path.length > 1;
  for (const path of paths(CONFIG)) {
    if (unread.has(path.join(".")) || listed(path)) continue;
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

test("a configuration names the bridges of its server, each with all that the page reads", () => {
  const [own] = CONFIG.bridges;
  const sepolia = {
    name: "ethereum-sepolia",
    short_label: "Ethereum",
    suffix: "Sepolia",
    scope: "s",
  };
  assert.ok(isConfig({ ...CONFIG, bridges: [own, sepolia] }));
  for (const bridges of [
    [],
    "polygon",
    [null],
    ["polygon"],
    [{ ...own, name: "" }],
    [{ ...own, name: undefined }],
    [{ ...own, short_label: "" }],
    [{ ...own, suffix: null }],
    [{ ...own, scope: "" }],
    [own, { ...sepolia, scope: 5 }],
  ]) {
    assert.equal(isConfig({ ...CONFIG, bridges }), false, JSON.stringify(bridges));
  }
});

test("a configuration is that of the address only if it is of the bridge that the address names", () => {
  assert.ok(isConfigOf(CONFIG, "polygon"));
  assert.ok(isConfigOf(ETHEREUM, "ethereum"));
  // Something else answered, or the server serves another bridge under this name by now.
  assert.equal(isConfigOf(CONFIG, "ethereum"), false);
  assert.equal(
    isConfigOf({ ...CONFIG, evm: { ...CONFIG.evm, name: undefined } }, "polygon"),
    false,
  );
  assert.equal(isConfigOf(null, "polygon"), false);
});
