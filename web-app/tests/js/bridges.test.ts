import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  bridgeAddress,
  bridgeIn,
  lastBridge,
  rememberBridge,
  startingBridge,
  switcherView,
  withSign,
} from "../../frontend/src/bridges.ts";
import type { BridgeEntry } from "../../frontend/src/types.ts";
import { fakeStorage } from "./fakes.ts";

const AMOY: BridgeEntry = {
  name: "polygon-amoy",
  short_label: "Polygon",
  suffix: "Amoy",
  scope: "testnet:80002:0xaa:NQ11",
};
const SEPOLIA: BridgeEntry = {
  name: "ethereum-sepolia",
  short_label: "Ethereum",
  suffix: "Sepolia",
  scope: "testnet:11155111:0xbb:NQ22",
};

test("the first part of the path names the bridge", () => {
  assert.equal(bridgeIn("/polygon-amoy/"), "polygon-amoy");
  assert.equal(bridgeIn("/ethereum-sepolia/"), "ethereum-sepolia");
  assert.equal(bridgeIn("/ethereum-sepolia"), "ethereum-sepolia");
});

test("the address may spell the name in another way than the server does", () => {
  // A browser leaves "%2D" as it is, and the server takes it for the "-" that it stands for.
  assert.equal(bridgeIn("/polygon%2Damoy/"), "polygon-amoy");
  // What stands for nothing is left as it is: the server then knows no such bridge.
  assert.equal(bridgeIn("/%E0%A4%A/"), "%E0%A4%A");
});

test("at the root there is no bridge yet", () => {
  for (const path of ["/", "", "//"]) assert.equal(bridgeIn(path), null, path);
});

test("a visit starts at the bridge of the last one, if that is still served", () => {
  assert.equal(startingBridge([AMOY, SEPOLIA], "ethereum-sepolia"), "ethereum-sepolia");
  assert.equal(startingBridge([AMOY, SEPOLIA], "polygon-amoy"), "polygon-amoy");
});

test("otherwise it starts at the first bridge", () => {
  assert.equal(startingBridge([AMOY, SEPOLIA], null), "polygon-amoy");
  assert.equal(startingBridge([SEPOLIA, AMOY], "polygon"), "ethereum-sepolia");
});

test("a server without bridges has nowhere to start", () => {
  assert.equal(startingBridge([], "polygon-amoy"), null);
});

test("the bridge of a visit is the last one at the next", () => {
  const storage = fakeStorage();
  assert.equal(lastBridge(storage), null);
  rememberBridge(storage, "ethereum-sepolia");
  assert.equal(lastBridge(storage), "ethereum-sepolia");
  assert.equal(startingBridge([AMOY, SEPOLIA], lastBridge(storage)), "ethereum-sepolia");
});

test("a browser that stores nothing starts at the first bridge each time", () => {
  const refuses = {
    getItem() {
      throw new Error("forbidden");
    },
    setItem() {
      throw new Error("forbidden");
    },
    removeItem() {},
  };
  rememberBridge(refuses, "ethereum-sepolia");
  assert.equal(lastBridge(refuses), null);
});

// ── The switcher ───────────────────────────────────────────────────────

const none = () => 0;

test("a server with one bridge offers no other", () => {
  assert.equal(switcherView([AMOY], "polygon-amoy", false, none), null);
});

test("the switcher is named after the bridge of the page, and lists them all in the server's order", () => {
  const view = switcherView([AMOY, SEPOLIA], "ethereum-sepolia", false, none)!;
  assert.equal(view.label, "Ethereum Sepolia");
  assert.deepEqual(view.choices, [
    {
      name: "polygon-amoy",
      label: "Polygon Amoy",
      path: "/polygon-amoy/",
      current: false,
      off: false,
      note: null,
    },
    {
      name: "ethereum-sepolia",
      label: "Ethereum Sepolia",
      path: "/ethereum-sepolia/",
      current: true,
      off: false,
      note: null,
    },
  ]);
  assert.equal(view.sign, null);
});

test("a chain on its main network is named without one", () => {
  const polygon = { ...AMOY, name: "polygon", suffix: "" };
  const view = switcherView(
    [polygon, { ...SEPOLIA, name: "ethereum", suffix: "" }],
    "polygon",
    false,
    none,
  )!;
  assert.deepEqual(
    [view.label, ...view.choices.map(({ label }) => label)],
    ["Polygon", "Polygon", "Ethereum"],
  );
});

test("while a wallet is asking, no other bridge can be chosen", () => {
  const view = switcherView([AMOY, SEPOLIA], "polygon-amoy", true, none)!;
  assert.deepEqual(
    view.choices.map(({ name, off }) => [name, off]),
    [
      ["polygon-amoy", false],
      ["ethereum-sepolia", true],
    ],
  );
});

test("another bridge says how many transfers this browser has open there, and the switcher has a sign", () => {
  const open = (scope: string) => (scope === SEPOLIA.scope ? 1 : 0);
  const view = switcherView([AMOY, SEPOLIA], "polygon-amoy", false, open)!;
  assert.deepEqual(
    view.choices.map(({ note }) => note),
    [null, "1 open transfer"],
  );
  assert.equal(view.sign, "1 open transfer on Ethereum Sepolia");

  const two = switcherView([AMOY, SEPOLIA], "polygon-amoy", false, () => 2)!;
  assert.deepEqual(
    two.choices.map(({ note }) => note),
    [null, "2 open transfers"],
  );
  assert.equal(two.sign, "2 open transfers on Ethereum Sepolia");
});

test("what is open on the bridge of the page is on the page, so it gets no note and no sign", () => {
  const open = (scope: string) => (scope === AMOY.scope ? 3 : 0);
  const view = switcherView([AMOY, SEPOLIA], "polygon-amoy", false, open)!;
  assert.deepEqual(
    view.choices.map(({ note }) => note),
    [null, null],
  );
  assert.equal(view.sign, null);
});

test("with transfers open on several other bridges, the sign names none of them", () => {
  const polygon = { ...AMOY, name: "polygon", scope: "third" };
  const view = switcherView([AMOY, SEPOLIA, polygon], "polygon-amoy", false, () => 1)!;
  assert.equal(view.sign, "Open transfers on other bridges");
});

test("a button that leads to the bridges is called by its name, and by its sign if it has one", () => {
  assert.equal(withSign("Menu", null), "Menu");
  assert.equal(
    withSign("Menu", "1 open transfer on Ethereum Sepolia"),
    "Menu: 1 open transfer on Ethereum Sepolia",
  );
  assert.equal(
    withSign("Menu", "Open transfers on other bridges"),
    "Menu: open transfers on other bridges",
  );
});

test("the way from the root to a bridge keeps what else the address says", () => {
  assert.equal(bridgeAddress("polygon-amoy", { search: "", hash: "" }), "/polygon-amoy/");
  assert.equal(
    bridgeAddress("ethereum-sepolia", { search: "?state=F1-first", hash: "#history" }),
    "/ethereum-sepolia/?state=F1-first#history",
  );
});
