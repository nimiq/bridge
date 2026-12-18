import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  browserStorage,
  openCount,
  openTransfer,
  reconcile,
  StorageError,
  Store,
  type KeyValueStorage,
  type NewRecord,
} from "../../frontend/src/store.ts";
import type { Transfer, TransferRecord } from "../../frontend/src/types.ts";
import { readRecord } from "../../frontend/src/view-record.ts";

const NIMIQ = "NQ21 SEXP BY6P CVJG 8RQX UVFR BQFD FBD6 S5LD";
const EVM = "0x1563915e194D8CfBA1943570603F7606A3115508";
const WHO = { nimiq: NIMIQ, evm: EVM };
const HASH = "a1".repeat(32);

class FakeStorage implements KeyValueStorage {
  items = new Map<string, string>();
  getItem = (key: string) => this.items.get(key) ?? null;
  setItem = (key: string, value: string) => this.items.set(key, value);
  removeItem = (key: string) => this.items.delete(key);
}

// The fixtures leave out what a test is not about, such as `next` or the id.
const found = (changes: Partial<Transfer> = {}) =>
  ({
    kind: "burn",
    tx_hash: HASH,
    nonce: 3,
    amount_luna: 5,
    from: EVM,
    to: NIMIQ,
    own: true,
    ...changes,
  }) as Transfer;
const burn = (changes: Partial<TransferRecord> = {}) =>
  ({
    id: "b",
    kind: "burn",
    status: "open",
    nonce: 3,
    hash: null,
    ...WHO,
    ...changes,
  }) as TransferRecord;

test("a browser that forbids storage is told apart from what else may be wrong", () => {
  const storage = new FakeStorage();
  assert.equal(
    browserStorage(() => storage),
    storage,
  );
  const forbidden = () => {
    throw new DOMException("Access is denied for this document.", "SecurityError");
  };
  assert.throws(
    () => browserStorage(forbidden),
    (error) =>
      error instanceof StorageError &&
      error.message.startsWith("This browser does not let the page"),
  );
});

test("records survive a reload, and bridges do not share them", () => {
  const storage = new FakeStorage();
  new Store(storage, "one").add({ id: "x", kind: "lock", signed: "00" });
  assert.equal(new Store(storage, "one").get("x")!.signed, "00");
  assert.deepEqual(new Store(storage, "two").all(), []);
});

test("only what is finished is cleared, and of that only what was asked about", () => {
  const store = new Store(new FakeStorage(), "one");
  const statuses = ["open", undefined, null, 7, {}, "done", "failed", "contested", "dismissed"];
  statuses.forEach((status, index) => {
    const changes = { status, hash: HASH } as Partial<TransferRecord>;
    store.add({ ...burn(changes), id: `${index}`, created_at: 100 - index });
  });
  const listed = (status: string) =>
    store
      .all()
      .map((record) => readRecord(record)!)
      .filter((record) => (record.status === "open") === (status === "open"))
      .map(({ id }) => id);
  const left = () => store.all().map(({ id }) => id);
  assert.deepEqual(listed("open"), ["0", "1", "2", "3", "4"]);
  store.clearFinished(["5", "gone"]);
  assert.deepEqual(left(), ["0", "1", "2", "3", "4", "6", "7", "8"]);
  // What became of the seventh is not known: its page is the only one to explain that.
  store.clearFinished(left());
  assert.deepEqual(left(), ["0", "1", "2", "3", "4", "7"]);
  assert.deepEqual(listed("others"), ["7"]);
});

test("a damaged storage is an empty one", () => {
  for (const content of ["{", "{}", "null", "3"]) {
    const storage = new FakeStorage();
    storage.setItem("nimiq-bridge:one", content);
    assert.deepEqual(new Store(storage, "one").all(), []);
  }
});

test("listeners hear of changes, and only of changes", () => {
  const store = new Store(new FakeStorage(), "one");
  store.add({ id: "x" } as NewRecord);
  let heard = 0;
  store.onChange(() => (heard += 1));
  store.patch("x", { hash: "1" });
  store.patch("x", { hash: "1" });
  assert.equal(heard, 1);
  assert.equal(store.patch("gone", { hash: "1" }), null);
});

test("without storage nothing is signed", () => {
  const store = new Store(
    {
      setItem() {
        throw new Error("QuotaExceededError");
      },
    } as unknown as KeyValueStorage,
    "one",
  );
  assert.throws(() => store.probe(), /does not let the page store data/);
  // Not with the browser's own words, such as "QuotaExceededError", either.
  assert.throws(() => store.add({ id: "a", kind: "lock" }), /does not let the page store data/);
  assert.throws(() => store.remove("a"), /does not let the page store data/);
});

test("clearing keeps what is open", () => {
  const store = new Store(new FakeStorage(), "one");
  store.add({ id: "open" } as NewRecord);
  store.add({ id: "done", status: "done" } as NewRecord);
  store.clearFinished(["open", "done"]);
  assert.deepEqual(
    store.all().map((record) => record.id),
    ["open"],
  );
});

test("an open transfer holds its destination's number, whoever of the user's accounts sent it", () => {
  const lock = {
    kind: "lock",
    status: "open",
    evm: EVM.toLowerCase(),
    nimiq: "NQ99",
  } as TransferRecord;
  assert.equal(openTransfer([lock], "lock", EVM), lock);
  assert.equal(openTransfer([lock], "burn", NIMIQ), null);
  assert.equal(openTransfer([{ ...lock, status: "done" }], "lock", EVM), null);
  // Somebody else's that the user has taken on: minting it uses the number up.
  assert.ok(openTransfer([{ ...lock, foreign: true }], "lock", EVM));
  assert.equal(openTransfer([burn()], "burn", NIMIQ.replaceAll(" ", ""))!.id, "b");
});

test("an own transfer from another device is taken over, another's is not", () => {
  const { add, patch, foreign } = reconcile([], [found(), found({ own: false })], WHO);
  assert.equal(add.length, 1);
  assert.deepEqual([add[0]!.hash, add[0]!.nimiq, add[0]!.evm], [HASH, NIMIQ, EVM]);
  assert.deepEqual(patch, []);
  assert.equal(foreign.length, 1);
});

test("a known one is left as it is", () => {
  assert.deepEqual(reconcile([burn({ hash: HASH, amount_luna: 5 })], [found()], WHO), {
    add: [],
    patch: [],
    foreign: [],
  });
});

test("what the chain says of an open burn counts, if it is that one", () => {
  const known = burn({ hash: HASH, amount_luna: 900 });
  const patched = (record: TransferRecord, transfers = [found()]) =>
    reconcile([record], transfers, WHO).patch;
  assert.deepEqual(patched(known), [["b", { amount_luna: 5 }]]);
  assert.deepEqual(patched({ ...known, foreign: true }, [found({ own: false })]), [
    ["b", { amount_luna: 5 }],
  ]);
  // One that was given up on is open again by that.
  assert.deepEqual(patched({ ...known, status: "dismissed" }), [
    ["b", { status: "open", error: null, finished_at: null, amount_luna: 5 }],
  ]);
  // It is right already, or it is another burn.
  assert.deepEqual(patched({ ...known, amount_luna: 5 }), []);
  assert.deepEqual(patched({ ...known, nonce: 2 }), []);
  assert.deepEqual(
    patched({ ...known, nimiq: "NQ47 PAXL SU1N R9E5 UKNS X1JQ 4VD2 15HD 89U7" }),
    [],
  );
  // Of two with the same number, the first is the one that is released.
  assert.deepEqual(patched(known, [found(), found({ amount_luna: 7 })]), [
    ["b", { amount_luna: 5 }],
  ]);
});

test("of several burns in one transaction, the one that is released next is taken over", () => {
  const { add } = reconcile([], [found(), found({ nonce: 4, amount_luna: 7 })], WHO);
  assert.deepEqual(
    add.map(({ nonce, amount_luna: luna }) => [nonce, luna]),
    [[3, 5]],
  );
});

test("a burn gets the hash its wallet never told, or replaced", () => {
  for (const hash of [null, "b2".repeat(32)]) {
    const { add, patch } = reconcile([burn({ hash })], [found()], WHO);
    assert.deepEqual(add, []);
    const { amount_luna: luna } = found();
    assert.deepEqual(patch, [["b", { hash: HASH, amount_luna: luna, sent: true, seen: true }]]);
  }
  // Another number, or one that was on chain already, is another burn.
  for (const other of [burn({ nonce: 2 }), burn({ hash: "b2".repeat(32), seen: true })]) {
    assert.equal(reconcile([other], [found()], WHO).add.length, 1);
  }
});

test("one given up on opens again when it is on chain after all", () => {
  const { patch } = reconcile([burn({ hash: HASH, status: "dismissed" })], [found()], WHO);
  assert.equal(patch[0]![1].status, "open");
});

test("somebody else's transfer, once dismissed, stays dismissed and is listed as theirs", () => {
  const record = burn({ hash: HASH, foreign: true, status: "dismissed" });
  const result = reconcile([record], [found({ own: false })], WHO);
  assert.deepEqual([result.add, result.patch, result.foreign.length], [[], [], 1]);
});

test("how many transfers are open on a bridge is counted from what the browser keeps of it", () => {
  const storage = new FakeStorage();
  const amoy = new Store(storage, "amoy");
  amoy.add(burn({ id: "one" }));
  amoy.add(burn({ id: "two", status: "done" }));
  amoy.add(burn({ id: "three", kind: "lock" }));
  amoy.add(burn({ id: "four", status: "dismissed" }));
  new Store(storage, "sepolia").add(burn({ id: "five" }));
  assert.equal(openCount(storage, "amoy"), 2);
  assert.equal(openCount(storage, "sepolia"), 1);
  assert.equal(openCount(storage, "polygon"), 0);
});

test("a bridge whose records cannot be read has nothing open, as far as anyone can tell", () => {
  const storage = new FakeStorage();
  storage.setItem("nimiq-bridge:amoy", "{not json");
  assert.equal(openCount(storage, "amoy"), 0);
  storage.setItem("nimiq-bridge:amoy", JSON.stringify([null, 5, { status: "open" }]));
  assert.equal(openCount(storage, "amoy"), 1);
  const forbidden: KeyValueStorage = {
    getItem() {
      throw new DOMException("Access is denied for this document.", "SecurityError");
    },
    setItem() {},
    removeItem() {},
  };
  assert.equal(openCount(forbidden, "amoy"), 0);
});
