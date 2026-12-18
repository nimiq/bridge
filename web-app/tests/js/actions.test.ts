import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";

import type { TransferRecord } from "../../frontend/src/types.ts";
import { transferView } from "../../frontend/src/view.ts";
import vector from "./burn-vector.json" with { type: "json" };
import {
  BRIDGE,
  burnData,
  burnRecord,
  closePage,
  EVM_HASH,
  FakeLocks,
  MINT_DATA,
  NIMIQ_BRIDGE,
  openPage,
  PREPARED_MINT,
  PREPARED_RELEASE,
  preparedBurn,
  preparedLock,
  preparedRelease,
  settle,
  SIGNED,
  walletError,
  type Answer,
} from "./fakes.ts";
import {
  burn,
  doneLock,
  input,
  lock,
  METAMASK,
  readyBurn,
  readyLock,
  SAVINGS,
  STRANGER,
  STRANGER_EVM,
  strangersLock,
} from "./view-fixtures.ts";

afterEach(closePage);

const ANOTHER_OPEN = "Another transfer in this direction is open. Finish it first.";
const DECLINED = walletError(4001);
const UNCLEAR = walletError(-32603, "Internal JSON-RPC error.");

const NO_STORE =
  "This browser does not let the page store data, so a transfer could be lost half way. Allow " +
  "storage for this site, or leave private browsing.";

const HASH = "ab".repeat(32);
const FOUND = { head: 9, sender: SAVINGS, destination: METAMASK, nonce: 7, value_luna: 5 };
const THEIR_BURN = { burner: STRANGER_EVM, target: SAVINGS, nonce: 4, amount_luna: 6 };

/** A wallet that never answers. */
const forever = () => new Promise(() => {});

const fail = (error: Error) => () => {
  throw error;
};

/** Within a minute of now. */
const isNow = (time: unknown) =>
  typeof time === "number" && Math.abs(Date.now() / 1000 - time) < 60;

// ── Within the click ───────────────────────────────────────────────────

test("the Hub is called before anything is awaited, or the browser blocks its window", async () => {
  const page = await openPage({ records: [readyBurn()], locks: new FakeLocks() });

  const locking = page.actions.lock("12.5", []);
  assert.deepEqual(page.hub.asked, ["signBridgeLock"]);
  assert.deepEqual(page.server.asked, []);
  await locking;

  page.hub.asked = [];
  const releasing = page.actions.redeem(page.store.get("the-burn")!);
  assert.deepEqual(page.hub.asked, ["signBridgeRelease"]);
  await releasing;

  page.hub.asked = [];
  const connecting = page.actions.connectNimiq();
  assert.deepEqual(page.hub.asked, ["chooseAddress"]);
  await connecting;
});

// ── Locking ────────────────────────────────────────────────────────────

test("a lock is signed as the server prepared it, kept, and only then sent", async () => {
  const page = await openPage();
  let kept: TransferRecord[] = [];
  page.server.answers["POST /api/polygon/send/lock"] = () => {
    kept = page.store.all();
    return [200, { tx_hash: SIGNED.hash }];
  };
  await page.actions.lock("12.5", ["f1".repeat(32)]);

  assert.deepEqual(page.server.sent("POST /api/polygon/prepare/lock"), [
    { nimiq: SAVINGS, evm: METAMASK, amount: "12.5", ignore: ["f1".repeat(32)] },
  ]);
  assert.deepEqual(page.hub.requests, [
    {
      appName: "Nimiq Bridge",
      sender: SAVINGS,
      bridge: NIMIQ_BRIDGE,
      evmChainId: 137,
      evmBridge: BRIDGE,
      evmRecipient: METAMASK,
      nonce: 8,
      value: 1_250_000,
      validityStartHeight: 41_208_000,
    },
  ]);
  assert.deepEqual(page.server.sent("POST /api/polygon/send/lock"), [{ transaction: SIGNED.hex }]);

  // Before it was sent, the record was the only copy.
  assert.equal(kept.length, 1);
  const { id, created_at: created, times, ...rest } = kept[0]!;
  assert.ok(id && isNow(created) && isNow(times!.lock_sign));
  assert.deepEqual(rest, {
    kind: "lock",
    status: "open",
    nimiq: SAVINGS,
    evm: METAMASK,
    hash: SIGNED.hash,
    nonce: 8,
    amount_luna: 1_250_000,
    signed: SIGNED.hex,
    expires_at_block: 41_215_200,
    sent: false,
  });
  const after = page.store.get(id)!;
  assert.equal(after.sent, true);
  assert.equal(after.status, "open");
  assert.equal(after.error, null);
  assert.deepEqual(page.shown, [id]);
  assert.equal(page.actions.getProblem(), null);
});

// The Hub shows what it is given, and not whether that is this bridge, or what was typed here.
test("the Hub gets no lock but the one that the user asked for", async () => {
  const refusals: [Record<string, unknown>, RegExp][] = [
    [{ bridge: STRANGER }, /to something else than the bridge\. Nothing was locked\.$/],
    [{ bridge: undefined }, /to something else than the bridge\. Nothing was locked\.$/],
    [{ evm_chain_id: 1 }, /to something else than the bridge\. Nothing was locked\.$/],
    [{ evm_chain_id: undefined }, /to something else than the bridge\. Nothing was locked\.$/],
    [{ evm_bridge: STRANGER_EVM }, /to something else than the bridge\. Nothing was locked\.$/],
    [{ evm_bridge: undefined }, /to something else than the bridge\. Nothing was locked\.$/],
    [{ sender: STRANGER }, /between other accounts than yours\. Nothing was locked\.$/],
    [{ sender: undefined }, /between other accounts than yours\. Nothing was locked\.$/],
    [{ evm_recipient: STRANGER_EVM }, /between other accounts than yours\. Nothing was locked\.$/],
    [{ evm_recipient: undefined }, /between other accounts than yours\. Nothing was locked\.$/],
    [{ value_luna: 1_250_001 }, /of another amount than yours\. Nothing was locked\.$/],
    [{ value_luna: 12.5 }, /of another amount than yours\. Nothing was locked\.$/],
    [{ value_luna: "1250000" }, /of another amount than yours\. Nothing was locked\.$/],
    [{ value_luna: undefined }, /of another amount than yours\. Nothing was locked\.$/],
  ];
  for (const [change, reason] of refusals) {
    const name = JSON.stringify(Object.entries(change));
    const page = await openPage();
    page.server.answers["POST /api/polygon/prepare/lock"] = ({ body }) => [
      200,
      { ...preparedLock(body), ...change },
    ];
    const locking = page.actions.lock("12.5", []);
    // Its window is open, as it has to be within the click. The Hub's client closes it then.
    assert.deepEqual(page.hub.asked, ["signBridgeLock"], name);
    assert.equal(await locking, false, name);
    assert.deepEqual(page.hub.requests, [], name);
    const problem = page.actions.getProblem()!;
    assert.match(problem.message, reason, name);
    assert.deepEqual([problem.code, problem.maybeSent], [null, false], name);
    assert.deepEqual(page.store.all(), [], name);
    assert.deepEqual(page.server.posts, ["POST /api/polygon/prepare/lock"], name);
    closePage();
  }
});

test("the Hub gets no release but that of the burn, from the bridge and to the account that it is for", async () => {
  const refusals: [Record<string, unknown>, RegExp][] = [
    [{ bridge: STRANGER }, /from something else than the bridge\. Nothing was released\.$/],
    [{ bridge: undefined }, /from something else than the bridge\. Nothing was released\.$/],
    [{ recipient: STRANGER }, /to another account than yours\. Nothing was released\.$/],
    [{ recipient: undefined }, /to another account than yours\. Nothing was released\.$/],
    // What is signed are the bytes of the record, whatever else the server says of it.
    ...(
      [
        [{ amount_luna: 250_000_001 }, "of another amount than yours"],
        [{ nonce: 5 }, "of another burn than this one"],
        [{ target: STRANGER }, "to another account than yours"],
        [{ chain_id: 1 }, "from something else than the bridge"],
        [{ nimiq_bridge: STRANGER }, "from something else than the bridge"],
        [{ source: STRANGER_EVM }, "from something else than the bridge"],
      ] as const
    ).map(([change, what]): [Record<string, unknown>, RegExp] => [
      { burn_record: burnRecord(change) },
      new RegExp(`${what}\\. Nothing was released\\.$`),
    ]),
    ...[
      undefined,
      "01",
      `${burnRecord()}00`,
      `0x${burnRecord()}`,
      `zz${burnRecord().slice(2)}`,
    ].map((record): [Record<string, unknown>, RegExp] => [
      { burn_record: record },
      /of something that is no burn\. Nothing was released\.$/,
    ]),
  ];
  for (const [change, reason] of refusals) {
    const name = JSON.stringify(Object.entries(change));
    const page = await openPage({ records: [readyBurn()] });
    page.server.answers["POST /api/polygon/prepare/release"] = [
      200,
      { ...PREPARED_RELEASE, ...change },
    ];
    const releasing = page.actions.redeem(page.store.get("the-burn")!);
    assert.deepEqual(page.hub.asked, ["signBridgeRelease"], name);
    assert.equal(await releasing, false, name);
    assert.deepEqual(page.hub.requests, [], name);
    const problem = page.actions.getProblem()!;
    assert.match(problem.message, reason, name);
    assert.deepEqual([problem.code, problem.maybeSent], [null, false], name);
    assert.equal(page.store.get("the-burn")!.redeem, undefined, name);
    assert.deepEqual(page.server.posts, ["POST /api/polygon/prepare/release"], name);
    closePage();
  }
});

test("a release is compared with what the record says of its burn, as far as it does", async () => {
  const [amount, other] = [250_000_000, 70_000_000];
  const state = { phase: "releasable", target: SAVINGS, nonce: 4, amount_luna: other } as const;
  // What the record says, what the server prepares, and whether it may.
  const rows: [string, Partial<TransferRecord>, { nonce: number; amount_luna: number }, boolean][] =
    [
      ["no nonce", { nonce: undefined }, { nonce: 9, amount_luna: amount }, true],
      ["a damaged nonce", { nonce: "4" as never }, { nonce: 9, amount_luna: amount }, true],
      ["no amount", { amount_luna: undefined }, { nonce: 4, amount_luna: other }, true],
      ["a damaged amount", { amount_luna: 0.5 }, { nonce: 4, amount_luna: other }, true],
      ["no nonce, another amount", { nonce: undefined }, { nonce: 4, amount_luna: other }, false],
      // The page shows what the record says. So that counts, and not what else is known by now.
      ["another number", { nonce: 5, state }, { nonce: 4, amount_luna: other }, false],
      ["another amount", { state }, { nonce: 4, amount_luna: other }, false],
    ];
  for (const [name, known, prepared, may] of rows) {
    const page = await openPage({ records: [{ ...readyBurn(), ...known }] });
    page.server.answers["POST /api/polygon/prepare/release"] = [200, preparedRelease(prepared)];
    assert.equal(await page.actions.redeem(page.store.get("the-burn")!), may, name);
    assert.equal(page.hub.requests.length, may ? 1 : 0, name);
    closePage();
  }
});

// A record can be wrong: an older page gave it the hash of a burn from another device, but not its
// amount, and a contract's wallet can burn several times in one transaction. Nothing is signed then
// that the page does not show, and the burn can be released all the same.
test("a burn whose record is wrong can be released once the page shows what the chain says", async () => {
  const its = { nonce: 4, amount_luna: 70_000_000 };
  const onChain = { ...its, kind: "burn", from: METAMASK, to: SAVINGS, own: true, next: true };
  const rows = [
    ["another amount", {}],
    ["no amount", { amount_luna: undefined, nonce: 3 }],
    ["another burn of the same transaction", { nonce: 5 }],
  ] as const;
  for (const [name, known] of rows) {
    for (const connect of [["nimiq", "evm"], ["nimiq"]] as const) {
      const what = `${name}, ${connect.join(" and ")}`;
      const page = await openPage({
        records: [{ ...readyBurn(), ...known }],
        connect: [...connect],
      });
      page.server.answers["GET /api/polygon/transfers"] = [
        200,
        { transfers: [{ ...onChain, tx_hash: page.store.get("the-burn")!.hash }] },
      ];
      const state = { ...readyBurn().state, ...its, burner: METAMASK, target: SAVINGS };
      page.server.answers["GET /api/polygon/burns/"] = [200, state];
      page.server.answers["POST /api/polygon/prepare/release"] = [200, preparedRelease(its)];

      assert.equal(await page.actions.redeem(page.store.get("the-burn")!), false, what);
      assert.deepEqual(page.hub.requests, [], what);
      assert.match(page.actions.getProblem()!.message, /Nothing was released\.$/, what);
      await settle();
      // At once, not with the next look in half a minute.
      const shown = page.store.get("the-burn")!;
      assert.deepEqual([shown.nonce, shown.amount_luna], [4, 70_000_000], what);
      assert.equal(await page.actions.redeem(shown), true, what);
      assert.equal(page.store.get("the-burn")!.redeem!.hash, SIGNED.hash, what);
      closePage();
    }
  }
});

test("only a release that does not fit the record makes the page look again", async () => {
  const page = await openPage({ records: [readyBurn()] });
  page.hub.user = fail(new Error("Connection was closed"));
  await page.actions.redeem(page.store.get("the-burn")!);
  await settle();
  assert.deepEqual(
    page.server.asked.map(({ what }) => what),
    ["POST /api/polygon/prepare/release"],
  );
});

test("a burn that turns out to be one from another device can be released", async () => {
  // The page was closed while the wallet asked, and the user burned another amount elsewhere.
  const asked = burn({ hash: null, sent: false, seen: false });
  const page = await openPage({ records: [asked] });
  const elsewhere = { kind: "burn", tx_hash: HASH, nonce: 4, amount_luna: 70_000_000 } as const;
  const transfer = { ...elsewhere, from: METAMASK, to: SAVINGS, own: true, next: true };
  page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [transfer] }];
  await page.tracker.lookUp();
  const release = preparedRelease({ amount_luna: 70_000_000 });
  page.server.answers["POST /api/polygon/prepare/release"] = [200, release];
  assert.equal(await page.actions.redeem(page.store.get("the-burn")!), true);
  assert.equal(page.store.get("the-burn")!.amount_luna, 70_000_000);
});

test("a burn whose place was taken by one from elsewhere is itself again with its hash", async () => {
  const page = await openPage();
  page.provider.user.eth_sendTransaction = async () => {
    const elsewhere = { kind: "burn", tx_hash: HASH, nonce: 5, amount_luna: 70_000_000 } as const;
    const transfer = { ...elsewhere, from: METAMASK, to: SAVINGS, own: true, next: true };
    page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [transfer] }];
    await page.tracker.lookUp();
    assert.equal(page.store.all()[0]!.amount_luna, 70_000_000);
  };
  await page.actions.burn("12.5", []);
  const [kept] = page.store.all();
  assert.deepEqual([kept!.hash, kept!.amount_luna], [EVM_HASH, 1_250_000]);
});

test("how an address is written does not matter to what the Hub gets", async () => {
  const other = (address: unknown) => String(address).replace(/\s/g, "").toLowerCase();
  const page = await openPage();
  page.server.answers["POST /api/polygon/prepare/lock"] = ({ body }) => {
    const lock = preparedLock(body);
    const [bridge, sender] = [other(lock.bridge), other(lock.sender)];
    const [evm, recipient] = [other(lock.evm_bridge), other(lock.evm_recipient)];
    return [200, { ...lock, bridge, sender, evm_bridge: evm, evm_recipient: recipient }];
  };
  for (const [amount, luna] of [
    ["0.00001", 1],
    ["12500", 1_250_000_000],
  ] as const) {
    for (const { id } of page.store.all()) page.store.remove(id);
    await page.actions.lock(amount, []);
    assert.equal(page.actions.getProblem(), null, amount);
    assert.equal((page.hub.requests.at(-1) as { value: number }).value, luna);
  }
  assert.equal(page.hub.requests.length, 2);
});

test("a lock that is not signed leaves nothing", async () => {
  const page = await openPage();
  page.hub.user = fail(new Error("Connection was closed"));
  await page.actions.lock("12.5", []);
  assert.deepEqual(page.store.all(), []);
  assert.deepEqual(page.server.posts, ["POST /api/polygon/prepare/lock"]);
  assert.equal(page.actions.getProblem()!.message, "You closed the Nimiq Hub before signing.");
  assert.deepEqual(page.shown, []);
});

test("what becomes of a new lock after each answer of the server", async () => {
  const unsure = (why: string) =>
    `It is not certain that the lock was sent: ${why} Sending it again is safe.`;
  const rows: [string, Answer, Partial<TransferRecord>][] = [
    ["sent", [200, { tx_hash: "x" }], { status: "open", sent: true, error: null }],
    [
      "refused",
      [400, { error: "The node says no." }],
      { status: "failed", sent: false, error: "The node says no." },
    ],
    [
      "its number spent",
      [409, { error: "It is spent.", code: "spent" }],
      { status: "failed", sent: false, error: "It is spent." },
    ],
    [
      "a failure",
      [502, { error: "Bad gateway." }],
      { status: "open", sent: false, error: unsure("Bad gateway.") },
    ],
    [
      "not reached",
      "offline",
      { status: "open", sent: false, error: unsure("The server cannot be reached.") },
    ],
    [
      "unreadable",
      "unreadable",
      { status: "open", sent: false, error: unsure("The server's answer could not be read.") },
    ],
    [
      "null",
      [200, null],
      { status: "open", sent: false, error: unsure("The server's answer could not be read.") },
    ],
  ];
  for (const [name, answer, expected] of rows) {
    const page = await openPage();
    page.server.answers["POST /api/polygon/send/lock"] = answer;
    assert.equal(await page.actions.lock("12.5", []), true, name);
    const [record, ...others] = page.store.all();
    assert.equal(others.length, 0, name);
    const { status, sent, error, signed, finished_at: finished } = record!;
    assert.deepEqual({ status, sent, error }, expected, name);
    // Unless it never happened, it can be sent again.
    assert.equal(signed, SIGNED.hex, name);
    assert.equal(isNow(finished), status === "failed", name);
    // The record says it, so it is no problem of the wallets.
    assert.equal(page.actions.getProblem(), null, name);
    closePage();
  }
});

test("what becomes of a lock that is sent again", async () => {
  const unsure = "It is not certain that the lock was sent: No. Sending it again is safe.";
  const taken =
    "Another lock to the same address has taken the number of this one, so it was not sent again. " +
    "It closes by itself once it can no longer be included.";
  const rows: [string, Answer, Partial<TransferRecord>][] = [
    ["sent", [200, { tx_hash: "x" }], { sent: true, signed: "00", error: null }],
    ["refused", [400, { error: "No." }], { sent: false, signed: "00", error: unsure }],
    ["a failure", [502, { error: "No." }], { sent: false, signed: "00", error: unsure }],
    ["spent", [409, { error: "No.", code: "spent" }], { sent: false, signed: null, error: taken }],
    [
      "unfinished",
      [409, { error: "No.", code: "unfinished" }],
      { sent: false, signed: null, error: taken },
    ],
  ];
  for (const [name, answer, expected] of rows) {
    const page = await openPage({ records: [lock({ sent: false, error: "Before." })] });
    page.server.answers["POST /api/polygon/send/lock"] = answer;
    await page.actions.resend(page.store.get("the-lock")!);
    assert.deepEqual(
      page.server.sent("POST /api/polygon/send/lock"),
      [{ transaction: "00" }],
      name,
    );
    const { status, sent, signed, error } = page.store.get("the-lock")!;
    assert.deepEqual({ status, sent, signed, error }, { status: "open", ...expected }, name);
    assert.deepEqual(page.hub.asked, [], name);
    closePage();
  }

  // The one that took its number is put on the list.
  const page = await openPage({ records: [lock({ sent: false })] });
  const other = strangersLock({ own: true, from: SAVINGS });
  page.server.answers["POST /api/polygon/send/lock"] = [
    409,
    { error: "No.", code: "unfinished", transfers: [other] },
  ];
  await page.actions.resend(page.store.get("the-lock")!);
  assert.ok(page.store.all().some(({ hash }) => hash === other.tx_hash));
});

// ── Burning ────────────────────────────────────────────────────────────

test("a burn is kept before its wallet is asked", async () => {
  const page = await openPage();
  let kept: TransferRecord[] = [];
  page.provider.user.eth_sendTransaction = () => {
    kept = page.store.all();
  };
  await page.actions.burn("12.5", ["f2".repeat(32)]);

  assert.deepEqual(page.server.sent("POST /api/polygon/prepare/burn"), [
    { nimiq: SAVINGS, evm: METAMASK, amount: "12.5", ignore: ["f2".repeat(32)] },
  ]);
  assert.deepEqual(page.provider.sent, [
    { from: METAMASK, to: BRIDGE, data: burnData(SAVINGS, 5, 1_250_000), value: "0x0" },
  ]);
  assert.equal(kept.length, 1);
  const { id, kind, status, hash, nonce, amount_luna: luna, nimiq, evm, times, sent } = kept[0]!;
  assert.deepEqual(
    { kind, status, hash, nonce, luna, nimiq, evm, sent },
    {
      kind: "burn",
      status: "open",
      hash: null,
      nonce: 5,
      luna: 1_250_000,
      nimiq: SAVINGS,
      evm: METAMASK,
      sent: undefined,
    },
  );
  assert.ok(isNow(times!.burn_sign));
  // On the page, too, while the wallet is asked.
  assert.deepEqual(page.shown, [id]);

  const after = page.store.get(id)!;
  assert.equal(after.hash, EVM_HASH);
  assert.equal(after.sent, true);
  assert.ok(isNow(after.times!.burn_include));
});

// The wallet shows a call that hardly anybody can read, and not whether it is what was typed here.
test("the wallet gets no burn but the one that the user asked for", async () => {
  const own = { nimiq: SAVINGS, evm: METAMASK, amount: "12.5" };
  const { data } = preparedBurn(own);
  const refusals: [Record<string, unknown>, string][] = [
    [{ to: STRANGER_EVM }, "on something else than the bridge"],
    [{ to: undefined }, "on something else than the bridge"],
    [{ chain_id: 1 }, "on something else than the bridge"],
    [{ from: STRANGER_EVM }, "between other accounts than yours"],
    [{ target: STRANGER }, "between other accounts than yours"],
    [{ target: undefined }, "between other accounts than yours"],
    [{ amount_luna: 1_250_001 }, "of another amount than yours"],
    [{ amount_luna: "1250000" }, "of another amount than yours"],
    [{ amount_luna: undefined }, "of another amount than yours"],
    // What is sent are these bytes, whatever else the server says of them.
    [{ data: burnData(SAVINGS, 5, 12_500_000) }, "whose call says something else"],
    [{ data: burnData(STRANGER, 5, 1_250_000) }, "whose call says something else"],
    [{ data: burnData(SAVINGS, 6, 1_250_000) }, "whose call says something else"],
    // Such as a transfer of the same wNIM: the bridge is its token, too.
    [{ data: data.replace("0x8827ff2b", "0xa9059cbb") }, "whose call says something else"],
    [{ data: `${data}00` }, "whose call says something else"],
    [{ data: undefined }, "whose call says something else"],
    [{ nonce: 6 }, "whose call says something else"],
    [{ nonce: undefined }, "whose call says something else"],
  ];
  for (const [change, what] of refusals) {
    const name = JSON.stringify(Object.entries(change));
    const page = await openPage();
    page.server.answers["POST /api/polygon/prepare/burn"] = [
      200,
      { ...preparedBurn(own), ...change },
    ];
    assert.equal(await page.actions.burn("12.5", []), false, name);
    assert.deepEqual(page.provider.asked, [], name);
    const { message, code, maybeSent } = page.actions.getProblem()!;
    assert.equal(message, `The server prepared a burn ${what}. Nothing was burned.`, name);
    assert.deepEqual([code, maybeSent], [null, false], name);
    assert.deepEqual([page.store.all(), page.shown], [[], []], name);
    closePage();
  }
});

test("no honest burn is refused, however its amount and the addresses are written", async () => {
  const amounts = [
    ["12.5", 1_250_000],
    ["1,000", 100_000_000],
    [" 007 ", 700_000],
    ["0.00001", 1],
    ["90,071,992,547.40991", Number.MAX_SAFE_INTEGER],
  ] as const;
  for (const [amount, luna] of amounts) {
    const page = await openPage();
    page.server.answers["POST /api/polygon/prepare/burn"] = [
      200,
      {
        ...preparedBurn({ nimiq: SAVINGS, evm: METAMASK, amount: "1" }),
        from: METAMASK.toLowerCase(),
        to: BRIDGE.toLowerCase(),
        target: SAVINGS.replaceAll(" ", ""),
        data: burnData(SAVINGS, 5, luna),
        amount_luna: luna,
      },
    ];
    assert.equal(await page.actions.burn(amount, []), true, amount);
    assert.equal(page.store.all()[0]!.amount_luna, luna, amount);
    closePage();
  }
});

test("a burn that was certainly not sent is gone, and any other stays", async () => {
  const rows: [string, string, Error, boolean][] = [
    ["declined", "eth_sendTransaction", DECLINED, false],
    ["busy before the send", "eth_requestAccounts", walletError(-32002), false],
    ["failed", "eth_sendTransaction", UNCLEAR, true],
    ["busy at the send", "eth_sendTransaction", walletError(-32002), true],
    ["refused", "eth_sendTransaction", walletError(4100), false],
  ];
  for (const [name, method, error, stays] of rows) {
    const page = await openPage();
    page.provider.user[method] = fail(error);
    assert.equal(await page.actions.burn("12.5", []), false, name);
    const records = page.store.all();
    assert.equal(records.length, stays ? 1 : 0, name);
    assert.ok(page.actions.getProblem()!.message, name);
    if (!stays) continue;
    assert.equal(records[0]!.hash, null, name);
    assert.equal(records[0]!.status, "open", name);
    closePage();
  }
});

test("a declined burn stays if its record stands for another one by then", async () => {
  // The same number, burned from another device, and found on chain while this wallet was asked.
  const page = await openPage();
  const elsewhere = strangersLock({ own: true, kind: "burn", tx_hash: "0b".repeat(32), nonce: 5 });
  page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [elsewhere] }];
  page.provider.user.eth_sendTransaction = async () => {
    await page.tracker.lookUp();
    throw DECLINED;
  };
  await page.actions.burn("1", []);
  const [record, ...others] = page.store.all();
  assert.equal(others.length, 0);
  assert.deepEqual([record!.hash, record!.status], [elsewhere.tx_hash, "open"]);
  assert.equal(page.actions.getProblem()!.message, "You declined it in your EVM wallet.");
});

test("a burn is not sent once another one with its number has turned up", async () => {
  // From another device: found by itself, while the user unlocks the wallet or switches its
  // network, or by its hash, for which the history asks at any time.
  const its = { kind: "burn", tx_hash: "0b".repeat(32), nonce: 5, amount_luna: 777 } as const;
  const elsewhere = { ...its, from: METAMASK, to: SAVINGS, own: true, next: true };
  const burned = { burner: METAMASK, target: SAVINGS, nonce: 5, amount_luna: 777 };
  for (const method of ["eth_requestAccounts", "eth_chainId", "eth_getCode"]) {
    for (const by of ["itself", "hash"]) {
      const name = `${method}, by ${by}`;
      const page = await openPage({ locks: new FakeLocks() });
      page.server.answers["GET /api/polygon/burns/"] = [200, { phase: "confirmed", ...burned }];
      page.provider.user[method] = async () => {
        if (by === "hash") return page.actions.find("burn", its.tx_hash);
        page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [elsewhere] }];
        return page.tracker.lookUp();
      };
      assert.equal(await page.actions.burn("12.5", []), false, name);
      await settle();
      assert.deepEqual(page.provider.sent, [], name);
      assert.ok(!page.provider.asked.includes("eth_sendTransaction"), name);

      // It is the one that is there, and where it is shown it says why.
      const [record, ...others] = page.store.all();
      assert.equal(others.length, 0, name);
      const { hash, status, amount_luna: luna } = record!;
      assert.deepEqual([hash, status, luna], [its.tx_hash, "open", 777], name);
      const { message, maybeSent, id } = page.actions.getProblem()!;
      assert.equal(message, `${ANOTHER_OPEN} Nothing was burned.`, name);
      assert.deepEqual([maybeSent, id], [false, record!.id], name);
      closePage();
    }
  }
});

test("a burn whose record is gone meanwhile is not taken for another one", async () => {
  const page = await openPage();
  page.provider.user.eth_getCode = () => page.store.remove(page.store.all()[0]!.id);
  assert.equal(await page.actions.burn("12.5", []), true);
  assert.equal(page.provider.sent.length, 1);
  assert.equal(page.store.all()[0]!.hash, EVM_HASH);
});

test("a burn that was taken off the list while it was asked for is back once it is out", async () => {
  // A browser without locks, so that nothing keeps it on the list.
  const page = await openPage();
  page.provider.user.eth_sendTransaction = () => page.actions.dismiss(page.store.all()[0]!);
  await page.actions.burn("12.5", []);
  let [record] = page.store.all();
  assert.equal(record!.hash, EVM_HASH);
  assert.equal(record!.status, "open");
  closePage();

  // Or it was found on chain, and dismissed then.
  const again = await openPage();
  again.provider.user.eth_sendTransaction = () =>
    void again.store.patch(again.store.all()[0]!.id, { status: "dismissed" });
  await again.actions.burn("12.5", []);
  [record] = again.store.all();
  assert.equal(record!.hash, EVM_HASH);
  assert.equal(record!.status, "open");
});

test("a burn names the wallet that is asked for it", async () => {
  const page = await openPage();
  let asked: string | undefined;
  page.provider.user.eth_sendTransaction = () => {
    asked = page.store.all()[0]!.wallet;
    throw UNCLEAR;
  };
  await page.actions.burn("1", []);
  assert.equal(asked, "MetaMask");
  // Also once another one is connected.
  page.provider.user = {};
  await page.actions.connectEvm({ ...page.choice, id: "x", name: "Other" });
  assert.equal(page.store.all()[0]!.wallet, "MetaMask");
});

// ── Around both ────────────────────────────────────────────────────────

test("nothing is signed if the browser keeps nothing", async () => {
  const page = await openPage();
  page.storage.setItem = fail(new Error("QuotaExceededError"));
  for (const kind of ["lock", "burn"] as const) {
    await page.actions[kind]("1", []);
    assert.match(page.actions.getProblem()!.message, /^This browser does not let the page store/);
  }
  assert.deepEqual([page.hub.asked, page.provider.asked, page.server.asked], [[], [], []]);
});

test("the chains are asked at once about what was sent", async () => {
  const page = await openPage();
  const looked = (hash: string) =>
    page.server.asked.some(({ what }) => what.startsWith("GET") && what.endsWith(hash));
  await page.actions.lock("1", []);
  assert.ok(looked(SIGNED.hash));
  await page.actions.burn("1", []);
  assert.ok(looked(EVM_HASH));
  closePage();

  const ready = await openPage({ records: [readyLock()] });
  await ready.actions.redeem(ready.store.get("the-lock")!);
  assert.equal(ready.server.asked.at(-1)!.what, `GET /api/polygon/transactions/evm/${EVM_HASH}`);
});

test("whatever came of it, the next one in the same direction gets its turn", async () => {
  const locks = new FakeLocks();
  const page = await openPage({ locks });
  const { actions, store, hub, provider } = page;
  const clear = async () => {
    for (const { id } of store.all()) store.remove(id);
    await settle();
  };
  hub.user = fail(new Error("Connection was closed"));
  assert.equal(await actions.lock("1", []), false);
  await settle();
  hub.user = () => {};
  assert.equal(await actions.lock("1", []), true);
  await clear();
  assert.equal(await actions.lock("1", []), true);
  await clear();

  provider.user.eth_sendTransaction = fail(UNCLEAR);
  assert.equal(await actions.burn("1", []), false);
  await settle();
  await actions.dismiss(store.all()[0]!);
  assert.equal(actions.getProblem()!.message, UNCLEAR.message);
  assert.deepEqual(store.all(), []);
  await settle();
  provider.user = {};
  assert.equal(await actions.burn("1", []), true);
});

// ── One at a time ──────────────────────────────────────────────────────

test("a second press while a wallet is asked does nothing", async () => {
  const page = await openPage({ records: [readyLock()] });
  page.provider.user.eth_sendTransaction = forever;
  void page.actions.redeem(page.store.get("the-lock")!);
  assert.deepEqual(page.actions.getBusy(), { during: "mint", id: "the-lock", preparing: true });
  await settle();
  const asked = [page.provider.asked.length, page.server.asked.length];

  const { actions } = page;
  assert.equal(await actions.lock("1", []), false);
  assert.equal(await actions.burn("1", []), false);
  assert.equal(await actions.redeem(page.store.get("the-lock")!), false);
  assert.equal(await actions.resend(page.store.get("the-lock")!), false);
  assert.equal(await actions.take(strangersLock()), false);
  assert.equal(await actions.connectNimiq(), false);
  assert.equal(await actions.connectEvm(page.choice), false);

  assert.deepEqual([page.provider.asked.length, page.server.asked.length], asked);
  assert.deepEqual(page.hub.asked, []);
  assert.deepEqual(actions.getBusy(), { during: "mint", id: "the-lock" });
  assert.equal(actions.getProblem(), null);
});

test("a mint or burn is preparing while the server is asked, and the wallet is asked after", async () => {
  const page = await openPage({ records: [readyLock()] });
  const { actions } = page;
  page.provider.user.eth_sendTransaction = forever;
  const go = holdFirst(page, "POST /api/polygon/prepare/mint", [200, PREPARED_MINT]);
  void actions.redeem(page.store.get("the-lock")!);
  await settle();
  assert.deepEqual(actions.getBusy(), { during: "mint", id: "the-lock", preparing: true });
  const told = page.told.length;
  go();
  await settle();
  assert.deepEqual(actions.getBusy(), { during: "mint", id: "the-lock" });
  assert.ok(page.told.length > told);
  closePage();

  const burning = await openPage();
  burning.provider.user.eth_sendTransaction = forever;
  const goBurn = holdFirst(burning, "POST /api/polygon/prepare/burn", [
    200,
    preparedBurn({ nimiq: SAVINGS, evm: METAMASK, amount: "1" }),
  ]);
  void burning.actions.burn("1", []);
  await settle();
  assert.deepEqual(burning.actions.getBusy(), { during: "burn", preparing: true });
  goBurn();
  await settle();
  const [record] = burning.store.all();
  assert.deepEqual(burning.actions.getBusy(), { during: "burn", id: record!.id });
  closePage();

  // The Hub's window opens at once, and waits for the server itself.
  const locking = await openPage();
  locking.hub.user = forever;
  void locking.actions.lock("1", []);
  assert.deepEqual(locking.actions.getBusy(), { during: "lock" });
});

test("a hash is looked up beside what a wallet is asked, and neither stops the other", async () => {
  const page = await openPage();
  const { actions } = page;
  page.server.answers["GET /api/polygon/burns/"] = [200, { phase: "releasable", ...THEIR_BURN }];
  let sign = () => {};
  page.hub.user = () => new Promise<void>((resolve) => (sign = resolve));
  const locking = actions.lock("1", []);
  await settle();
  const told = page.told.length;

  const id = await actions.find("burn", HASH);
  assert.equal(page.store.get(id)!.hash, HASH);
  await assert.rejects(actions.find("burn", "xyz"), /64 hex/);
  assert.deepEqual(actions.getBusy(), { during: "lock" });
  assert.equal(actions.getProblem(), null);
  assert.equal(page.told.length, told);
  sign();
  assert.equal(await locking, true);
  closePage();

  // The other way round: the server takes its time, and a lock is made meanwhile.
  const slow = await openPage();
  const go = holdFirst(slow, "GET /api/polygon/burns/", [
    200,
    { phase: "releasable", ...THEIR_BURN },
  ]);
  const finding = slow.actions.find("burn", HASH);
  await settle();
  assert.equal(slow.actions.getBusy(), null);
  assert.equal(await slow.actions.lock("1", []), true);
  go();
  await finding;
  assert.deepEqual(
    slow.store
      .all()
      .map(({ kind, status }) => `${kind} ${status}`)
      .sort(),
    ["burn open", "lock open"],
  );
});

test("a lock of the same number that is found while the Hub asks stops the new one", async () => {
  const page = await openPage();
  page.server.answers["GET /api/polygon/locks/"] = [200, { phase: "mintable", ...FOUND }];
  page.hub.user = () => page.actions.find("lock", HASH);
  assert.equal(await page.actions.lock("1", []), false);
  assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN);
  assert.deepEqual(page.server.sent("POST /api/polygon/send/lock"), []);
  assert.deepEqual(
    page.store.all().map(({ hash }) => hash),
    [HASH],
  );
});

test("a server that takes too long over a hash is no word about it", async () => {
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  const page = await openPage();
  vi.stubGlobal("fetch", (_path: string, { signal }: RequestInit = {}) => {
    const never = new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason as Error));
    });
    return never;
  });
  const finding = assert.rejects(
    page.actions.find("lock", HASH),
    /^ApiError: The server did not answer in time\. Try again\.$/,
  );
  limit.abort(new DOMException("Too late", "TimeoutError"));
  await finding;
  assert.deepEqual(page.store.all(), []);
  assert.deepEqual([page.actions.getBusy(), page.actions.getProblem()], [null, null]);
});

test("the page is told when something is asked for, and what came of it", async () => {
  const page = await openPage();
  page.hub.user = fail(new Error("Failed to open popup"));
  const blocked = "The browser blocked the Nimiq Hub's window. Allow popups for this page.";
  await page.actions.lock("1", []);
  assert.deepEqual(page.told, [
    { busy: "lock", problem: null },
    { busy: null, problem: blocked },
  ]);

  // The next one clears it.
  page.told.length = 0;
  page.hub.user = () => {};
  await page.actions.connectNimiq();
  assert.deepEqual(page.told, [
    { busy: "connect-nimiq", problem: null },
    { busy: null, problem: null },
  ]);

  page.hub.user = fail(new Error("Failed to open popup"));
  await page.actions.lock("1", []);
  page.actions.clearProblem();
  assert.equal(page.actions.getProblem(), null);
});

test("what is asked for names its transfer, as soon as there is one", async () => {
  const page = await openPage({
    records: [readyLock({ id: "mint" }), lock({ id: "resend", sent: false }), readyBurn()],
  });
  const { actions, store } = page;
  let asked: unknown;
  const look = () => {
    asked = actions.getBusy();
    // And the page was told.
    assert.equal(page.told.at(-1)!.busy, actions.getBusy()!.during);
  };
  page.provider.user.eth_sendTransaction = look;
  page.hub.user = look;
  page.server.answers["POST /api/polygon/send/lock"] = () => {
    look();
    return [200, { tx_hash: "x" }];
  };
  await actions.redeem(store.get("mint")!);
  assert.deepEqual(asked, { during: "mint", id: "mint" });
  await actions.redeem(store.get("the-burn")!);
  assert.deepEqual(asked, { during: "release", id: "the-burn" });
  await actions.resend(store.get("resend")!);
  assert.deepEqual(asked, { during: "resend", id: "resend" });
  await actions.connectNimiq();
  assert.deepEqual(asked, { during: "connect-nimiq" });

  for (const { id } of store.all()) store.remove(id);
  page.told.length = 0;
  await actions.lock("1", []);
  const [made] = store.all();
  assert.deepEqual(asked, { during: "lock", id: made!.id });
  // Told before it was sent, not only once it is over.
  assert.deepEqual(
    page.told.map(({ busy }) => busy),
    ["lock", "lock", null],
  );
  await actions.burn("1", []);
  const burning = store.all().find(({ kind }) => kind === "burn")!;
  assert.deepEqual(asked, { during: "burn", id: burning.id });

  // If the record is another one by the time that the wallet fails, that one is named.
  page.provider.user.eth_sendTransaction = () => {
    const { id, ...mine } = store.all().find(({ kind }) => kind === "burn")!;
    store.remove(id);
    store.add({ ...mine, id: "found", hash: EVM_HASH });
    throw UNCLEAR;
  };
  store.remove(burning.id);
  await actions.burn("1", []);
  assert.equal(actions.getProblem()!.id, "found");
});

test("a problem says what was asked for, why the wallet failed, and if it may be out", async () => {
  const CLOSED = new Error("Connection was closed");
  const BLOCKED = new Error("Failed to open popup");
  const BUSY = walletError(-32002);
  type Page = Awaited<ReturnType<typeof openPage>>;
  const asks = {
    lock: ({ actions }: Page) => actions.lock("1", []),
    burn: ({ actions }: Page) => actions.burn("1", []),
    mint: ({ actions, store }: Page) => actions.redeem(store.get("the-lock")!),
    release: ({ actions, store }: Page) => actions.redeem(store.get("the-burn")!),
    "connect-nimiq": ({ actions }: Page) => actions.connectNimiq(),
    "connect-evm": ({ actions, choice }: Page) => actions.connectEvm(choice),
  };
  const ready = [readyLock(), readyBurn()];
  // What is asked for, what fails with what, and the code and `maybeSent` of the problem.
  const rows: [keyof typeof asks, string, Error, string | null, boolean][] = [
    ["lock", "hub", CLOSED, "hub-closed", false],
    ["lock", "hub", BLOCKED, "hub-blocked", false],
    ["lock", "hub", new Error("Odd."), null, false],
    ["release", "hub", CLOSED, "hub-closed", false],
    ["connect-nimiq", "hub", BLOCKED, "hub-blocked", false],
    ["connect-evm", "eth_requestAccounts", DECLINED, "evm-declined", false],
    ["connect-evm", "eth_requestAccounts", BUSY, "evm-busy", false],
  ];
  for (const kind of ["burn", "mint"] as const) {
    rows.push(
      [kind, "eth_sendTransaction", DECLINED, "evm-declined", false],
      [kind, "eth_sendTransaction", UNCLEAR, null, true],
      [kind, "eth_sendTransaction", BUSY, "evm-busy", true],
      [kind, "eth_requestAccounts", BUSY, "evm-busy", false],
      [kind, "eth_getCode", UNCLEAR, null, false],
    );
  }
  for (const [during, at, error, code, maybeSent] of rows) {
    const name = `${during}: ${error.message} at ${at}`;
    const records = during === "mint" || during === "release" ? ready : [];
    const page = await openPage({ records });
    if (at === "hub") page.hub.user = fail(error);
    else page.provider.user[at] = fail(error);
    await asks[during](page);
    const { message, id, ...problem } = page.actions.getProblem()!;
    assert.deepEqual(problem, { during, code, maybeSent }, name);
    // A burn is kept before its wallet is asked, and this one may be gone again.
    if (during === "burn") assert.ok(id, name);
    else assert.equal(id, { mint: "the-lock", release: "the-burn" }[during as string], name);
    assert.ok(message, name);
    closePage();
  }

  // The server's codes are others.
  const page = await openPage();
  page.server.answers["POST /api/polygon/prepare/lock"] = [409, { error: "No.", code: "evm-busy" }];
  await page.actions.lock("1", []);
  const problem = { during: "lock", code: null, message: "No.", maybeSent: false };
  assert.deepEqual(page.actions.getProblem(), problem);
  closePage();

  const mint = await openPage({ records: ready });
  mint.provider.account = STRANGER_EVM;
  await mint.actions.redeem(readyLock());
  assert.equal(mint.actions.getProblem()!.code, "evm-account");
  assert.equal(mint.actions.getProblem()!.maybeSent, false);
});

test("a transfer that another tab opened meanwhile stops a new one", async () => {
  // Open already: the server is not even asked.
  for (const kind of ["lock", "burn"] as const) {
    const page = await openPage({ records: [kind === "lock" ? lock() : burn()] });
    await page.actions[kind]("1", []);
    assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN, kind);
    assert.deepEqual(page.server.posts, [], kind);
    assert.deepEqual(page.provider.sent, [], kind);
    assert.equal(page.store.all().length, 1, kind);
    closePage();
  }

  // While the user signs: it is signed, but neither kept nor sent.
  let page = await openPage();
  page.hub.user = () => void page.store.add(lock());
  await page.actions.lock("1", []);
  assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN);
  assert.deepEqual(page.server.posts, ["POST /api/polygon/prepare/lock"]);
  assert.deepEqual(
    page.store.all().map(({ id }) => id),
    ["the-lock"],
  );
  closePage();

  // While the burn is prepared: its wallet is not asked.
  page = await openPage();
  page.server.answers["POST /api/polygon/prepare/burn"] = ({ body }) => {
    page.store.add(burn());
    return [200, preparedBurn(body)];
  };
  await page.actions.burn("1", []);
  assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN);
  assert.deepEqual(
    page.store.all().map(({ id }) => id),
    ["the-burn"],
  );
});

test("a transfer that another device opened stops a new one, and is put on the list", async () => {
  const page = await openPage();
  const theirs = strangersLock({ own: true, from: SAVINGS });
  page.server.answers["POST /api/polygon/prepare/lock"] = [
    409,
    { error: "You have an unfinished lock.", code: "unfinished", transfers: [theirs] },
  ];
  await page.actions.lock("1", []);
  assert.equal(page.actions.getProblem()!.message, "You have an unfinished lock.");
  assert.deepEqual(page.server.sent("POST /api/polygon/send/lock"), []);
  const [record] = page.store.all();
  assert.equal(record!.hash, theirs.tx_hash);
  assert.equal(record!.foreign, undefined);
});

test("transfers that the server names belong to the accounts that were asked about", async () => {
  const own = strangersLock({ own: true, from: SAVINGS });
  const theirs = strangersLock({ tx_hash: "f3".repeat(32) });
  const refused: Answer = [409, { error: "No.", code: "unfinished", transfers: [own, theirs] }];
  type Page = Awaited<ReturnType<typeof openPage>>;
  const changes: [string, (page: Page) => unknown, boolean][] = [
    ["nothing", () => {}, true],
    ["another account", (page) => page.provider.switchTo(STRANGER_EVM), false],
    ["disconnected", (page) => page.session.disconnectEvm(), false],
  ];
  for (const [name, change, same] of changes) {
    const answer = (page: Page) => () => {
      change(page);
      return refused;
    };
    // A new lock, while it is prepared.
    let page = await openPage();
    page.server.answers["POST /api/polygon/prepare/lock"] = answer(page);
    await page.actions.lock("1", []);
    const added = page.store.all();
    assert.deepEqual(
      added.map(({ hash, nimiq, evm }) => [hash, nimiq, evm]),
      [[own.tx_hash, SAVINGS, METAMASK]],
      name,
    );
    assert.deepEqual(page.tracker.foreignTransfers(), same ? [theirs] : [], name);
    closePage();

    // One that is sent again, and is not for the accounts that are connected.
    page = await openPage({ records: [lock({ sent: false })] });
    page.server.answers["POST /api/polygon/send/lock"] = answer(page);
    await page.actions.resend(page.store.get("the-lock")!);
    const other = page.store.all().find(({ hash }) => hash === own.tx_hash)!;
    assert.deepEqual([other.nimiq, other.evm], [SAVINGS, METAMASK], name);
    assert.deepEqual(page.tracker.foreignTransfers(), same ? [theirs] : [], name);
    closePage();
  }
});

test("another tab that is asking a wallet for the same stops a new one", async () => {
  const locks = new FakeLocks();
  const other = await openPage({ locks });
  other.provider.user.eth_sendTransaction = forever;
  void other.actions.burn("1", []);
  await settle();

  const page = await openPage({ locks });
  await page.actions.burn("1", []);
  assert.match(page.actions.getProblem()!.message, /^A wallet is still asking you/);
  assert.deepEqual(page.server.posts, []);
  assert.deepEqual(page.provider.sent, []);
});

test("without both wallets nothing is started", async () => {
  for (const connect of [[], ["nimiq"], ["evm"]] as ("nimiq" | "evm")[][]) {
    const page = await openPage({ connect });
    for (const start of [
      () => page.actions.lock("1", []),
      () => page.actions.burn("1", []),
      () => page.actions.take(strangersLock()),
    ]) {
      assert.equal(await start(), false);
      assert.equal(page.actions.getProblem()!.message, "Connect both wallets first.");
    }
    await assert.rejects(page.actions.find("lock", "ab".repeat(32)), /^Error: Connect both/);
    assert.deepEqual([page.hub.asked, page.provider.asked, page.server.asked], [[], [], []]);
    closePage();
  }
});

// ── Redeeming ──────────────────────────────────────────────────────────

test("a mint is sent as the server prepared it, and kept once it is", async () => {
  const page = await openPage({ records: [readyLock({ error: "Before." })] });
  await page.actions.redeem(page.store.get("the-lock")!);
  assert.deepEqual(page.server.sent("POST /api/polygon/prepare/mint"), [
    { tx_hash: readyLock().hash, evm: METAMASK },
  ]);
  assert.deepEqual(page.provider.sent, [
    { from: METAMASK, to: BRIDGE, data: MINT_DATA, value: "0x0" },
  ]);
  const record = page.store.get("the-lock")!;
  assert.equal(record.redeem!.hash, EVM_HASH);
  assert.ok(isNow(record.redeem!.sent_at));
  assert.equal(record.error, null);
  assert.ok(isNow(record.times!.mint_confirm));
});

// The bridge is the wNIM's own contract: what is sent to it can give them away, too.
test("the wallet gets no mint but a mint, on the bridge and from the user's account", async () => {
  const args = `${"11".repeat(20).padStart(64, "0")}${(2_000_000_000).toString(16).padStart(64, "0")}`;
  const refusals: [Record<string, unknown>, string][] = [
    // transfer(0x1111…, 20,000 wNIM), and approve.
    [{ data: `0xa9059cbb${args}` }, "whose call says something else"],
    [{ data: `0x095ea7b3${args}` }, "whose call says something else"],
    [{ data: burnData(STRANGER, 5, 1_250_000) }, "whose call says something else"],
    [{ data: `0xa9059cbb${MINT_DATA.slice(2)}` }, "whose call says something else"],
    [{ data: "0xbc84f1" }, "whose call says something else"],
    [{ data: undefined }, "whose call says something else"],
    [{ data: [MINT_DATA] }, "whose call says something else"],
    [{ to: STRANGER_EVM }, "on something else than the bridge"],
    [{ to: undefined }, "on something else than the bridge"],
    [{ chain_id: 1 }, "on something else than the bridge"],
    [{ from: STRANGER_EVM }, "for another account than yours"],
    [{ from: undefined }, "for another account than yours"],
  ];
  for (const [change, what] of refusals) {
    for (const foreign of [false, true]) {
      const name = `${JSON.stringify(Object.entries(change))}, ${foreign}`;
      const page = await openPage({ records: [readyLock({ foreign })] });
      const before = page.store.all();
      page.server.answers["POST /api/polygon/prepare/mint"] = [
        200,
        { ...PREPARED_MINT, ...change },
      ];
      assert.equal(await page.actions.redeem(page.store.get("the-lock")!), false, name);
      assert.deepEqual(page.provider.asked, [], name);
      const { message, code, maybeSent } = page.actions.getProblem()!;
      assert.equal(message, `The server prepared a mint ${what}. Nothing was minted.`, name);
      assert.deepEqual([code, maybeSent], [null, false], name);
      // Nor is anything of it kept: it can be tried again.
      assert.deepEqual(page.store.all(), before, name);
      closePage();
    }
  }
});

test("the mint that the bridge tool prepares is sent, however the addresses are written", async () => {
  const { data, nonce } = vector.mint;
  const page = await openPage({ records: [readyLock()] });
  const from = METAMASK.toLowerCase();
  const prepared = { chain_id: 137, from, to: BRIDGE.toLowerCase(), data, nonce };
  page.server.answers["POST /api/polygon/prepare/mint"] = [200, prepared];
  assert.equal(await page.actions.redeem(page.store.get("the-lock")!), true);
  assert.deepEqual(page.provider.sent, [{ from, to: prepared.to, data, value: "0x0" }]);
});

test("a mint that the wallet did not send, or does not own up to, is not kept as sent", async () => {
  for (const error of [DECLINED, UNCLEAR]) {
    const page = await openPage({ records: [readyLock()] });
    page.provider.user.eth_sendTransaction = fail(error);
    await page.actions.redeem(page.store.get("the-lock")!);
    assert.equal(page.store.get("the-lock")!.redeem, undefined);
    assert.equal(page.actions.getProblem()!.during, "mint");
    closePage();
  }
});

test("a mint that may have been sent leaves its time, anew each time", async () => {
  for (const earlier of [undefined, 5]) {
    const page = await openPage({ records: [readyLock({ maybe_redeemed: earlier })] });
    const mint = () => page.actions.redeem(page.store.get("the-lock")!);
    const tried = () => page.store.get("the-lock")!.maybe_redeemed;

    page.provider.user = { eth_sendTransaction: fail(DECLINED) };
    await mint();
    assert.equal(tried(), earlier);
    page.provider.user = { eth_requestAccounts: fail(walletError(-32002)) };
    await mint();
    assert.equal(tried(), earlier);

    page.provider.user = { eth_sendTransaction: fail(UNCLEAR) };
    await mint();
    assert.ok(isNow(tried()));
    assert.equal(page.store.get("the-lock")!.redeem, undefined);
    assert.equal(page.actions.getProblem()!.message, UNCLEAR.message);
    assert.equal(page.actions.getProblem()!.maybeSent, true);
    closePage();
  }

  const page = await openPage({ records: [readyBurn()] });
  page.hub.user = fail(new Error("Odd."));
  await page.actions.redeem(page.store.get("the-burn")!);
  assert.equal(page.store.get("the-burn")!.maybe_redeemed, undefined);
});

test("a release that may have been sent counts as sent, and one that was refused does not", async () => {
  const rows: [string, Answer, boolean][] = [
    ["sent", [200, { tx_hash: "x" }], true],
    ["a failure", [502, { error: "No." }], true],
    ["not reached", "offline", true],
    ["unreadable", "unreadable", true],
    ["null", [200, null], true],
    ["refused", [400, { error: "No." }], false],
  ];
  for (const [name, answer, counts] of rows) {
    const page = await openPage({ records: [readyBurn()] });
    page.server.answers["POST /api/polygon/send/release"] = answer;
    await page.actions.redeem(page.store.get("the-burn")!);
    assert.deepEqual(page.server.sent("POST /api/polygon/prepare/release"), [
      { tx_hash: burn().hash, nimiq: SAVINGS },
    ]);
    assert.deepEqual(page.server.sent("POST /api/polygon/send/release"), [
      { transaction: SIGNED.hex },
    ]);
    const { redeem } = page.store.get("the-burn")!;
    assert.equal(redeem?.hash, counts ? SIGNED.hash : undefined, name);
    assert.equal(page.actions.getProblem()?.message, counts ? undefined : "No.", name);
    closePage();
  }
});

// The wallet of a contract can burn several times in one transaction, and its record is about the one
// that is released next. So it can go on to another one while the Hub or the server has the release.
const nextBurn = (phase = "releasable", contested = false): Answer => [
  200,
  { phase, contested, burner: METAMASK, target: SAVINGS, nonce: 5, amount_luna: 70_000 },
];

/** The release of number 4 has got into a block, and the record goes on to number 5. */
async function goOn(page: Awaited<ReturnType<typeof openPage>>, id: string) {
  page.server.answers["GET /api/polygon/burns/"] = nextBurn();
  page.server.answers["GET /api/polygon/transactions/"] = [200, { phase: "included" }];
  await page.tracker.follow(id);
  const { nonce, amount_luna: luna } = page.store.get(id)!;
  assert.deepEqual([nonce, luna], [5, 70_000]);
}

/** What the record and the page say of the burn that waits on the Nimiq side. */
function saysOf(page: Awaited<ReturnType<typeof openPage>>, id: string) {
  const record = page.store.get(id)!;
  const problem = page.actions.getProblem();
  const view = transferView(
    input({ records: [record], selected: record, problem, now: Date.now() / 1000 }),
  );
  const { redeem, error, maybe_redeemed: tried, times } = record;
  const { label, text } = view.nimiq.number;
  return {
    news: [redeem ?? null, error ?? null, tried ?? null, times!.release_confirm ?? null],
    problem,
    state: view.state,
    number: [label, text],
  };
}
const NEXT_IS_READY = {
  news: [null, null, null, null],
  problem: null,
  state: "ready",
  number: ["Ready to release, in NIM", "0.7"],
};

const SENDS: [string, Answer][] = [
  ["sent", [200, { tx_hash: SIGNED.hash }]],
  ["perhaps sent", "offline"],
  ["refused", [400, { error: "No." }]],
];

test("a release whose answer is slow says nothing of the next burn", async () => {
  for (const record of [readyBurn(), THEIRS.burn, readyBurn({ nonce: undefined })]) {
    for (const [name, answer] of SENDS) {
      const what = `${name}, ${record.foreign ? "a stranger's" : "own"}, ${record.nonce}`;
      const page = await openPage({ locks: new FakeLocks(), records: [record] });
      const sending = pause();
      page.server.answers["POST /api/polygon/send/release"] = async () => {
        await sending.wait();
        return answer;
      };
      const releasing = page.actions.redeem(record);
      await settle();
      assert.deepEqual(page.server.sent("POST /api/polygon/send/release").length, 1, what);
      await goOn(page, record.id);
      const before = page.store.get(record.id);
      page.server.asked = [];
      sending.go();
      await releasing;
      await settle();
      assert.deepEqual(saysOf(page, record.id), NEXT_IS_READY, what);
      const { state_at: _, ...kept } = page.store.get(record.id)!;
      const { state_at: __, ...was } = before!;
      assert.deepEqual(kept, was, what);
      const asked = page.server.asked.map((one) => one.what);
      assert.equal(
        asked.filter((one) => one.startsWith("GET /api/polygon/burns/")).length,
        1,
        what,
      );

      // The next one is released like any other.
      const its = { nonce: 5, amount_luna: 70_000 };
      page.server.answers["POST /api/polygon/prepare/release"] = [200, preparedRelease(its)];
      page.server.answers["POST /api/polygon/send/release"] = [200, {}];
      assert.equal(await page.actions.redeem(page.store.get(record.id)!), true, what);
      assert.equal(page.store.get(record.id)!.redeem!.hash, SIGNED.hash, what);
      closePage();
    }
  }
});

test("a release that is signed again while the first one gets through says nothing of the next burn", async () => {
  const closed = new Error("Connection was closed");
  const first = { hash: "aa".repeat(32), sent_at: Date.now() / 1000 - 100 };
  const outcomes = [...SENDS, ["not signed", null] as const];
  for (const record of [readyBurn({ redeem: first }), { ...THEIRS.burn, redeem: first }]) {
    for (const [name, answer] of outcomes) {
      const what = `${name}, ${record.foreign ? "a stranger's" : "own"}`;
      const page = await openPage({ locks: new FakeLocks(), records: [record] });
      const signing = pause();
      page.hub.user = async () => {
        await signing.wait();
        if (!answer) throw closed;
      };
      let atSend: unknown;
      page.server.answers["POST /api/polygon/send/release"] = () => {
        atSend = saysOf(page, record.id).news;
        return answer!;
      };
      const releasing = page.actions.redeem(record);
      await settle();
      await goOn(page, record.id);
      signing.go();
      await releasing;
      await settle();
      // Nothing is held back: what was signed is what the page had shown.
      assert.deepEqual(atSend, answer ? NEXT_IS_READY.news : undefined, what);
      assert.deepEqual(saysOf(page, record.id), NEXT_IS_READY, what);
      closePage();
    }
  }
});

test("a next burn that somebody else's took the number of is unclear, not received", async () => {
  const page = await openPage({ records: [readyBurn()] });
  const sending = pause();
  page.server.answers["POST /api/polygon/send/release"] = async () => {
    await sending.wait();
    return [200, {}];
  };
  const releasing = page.actions.redeem(readyBurn());
  await settle();
  await goOn(page, "the-burn");
  sending.go();
  await releasing;
  await settle();
  // The transactions that the server is asked about are all included, as that of number 4 is.
  page.server.answers["GET /api/polygon/burns/"] = nextBurn("redeemed", true);
  await page.tracker.follow("the-burn");
  assert.equal(page.store.get("the-burn")!.status, "contested");
  const { state, number } = saysOf(page, "the-burn");
  assert.deepEqual([state, number], ["unclear", ["Unclear if it arrived, in NIM", "0.7"]]);
});

test("only the account that a transfer is for can redeem it", async () => {
  const page = await openPage({
    records: [readyLock({ evm: STRANGER_EVM }), readyBurn({ nimiq: STRANGER })],
  });
  await page.actions.redeem(page.store.get("the-lock")!);
  assert.equal(
    page.actions.getProblem()!.message,
    `Only ${STRANGER_EVM} can mint this. Connect that account.`,
  );
  await page.actions.redeem(page.store.get("the-burn")!);
  assert.equal(
    page.actions.getProblem()!.message,
    `Only ${STRANGER} can release this. Connect that account.`,
  );
  assert.deepEqual([page.hub.asked, page.provider.asked, page.server.asked], [[], [], []]);
});

test("whoever redeems needs only the side that redeems", async () => {
  let page = await openPage({ connect: ["evm"], records: [readyLock()] });
  await page.actions.redeem(page.store.get("the-lock")!);
  assert.equal(page.actions.getProblem(), null);
  assert.equal(page.store.get("the-lock")!.redeem!.hash, EVM_HASH);
  closePage();

  page = await openPage({ connect: ["nimiq"], records: [readyBurn()] });
  const releasing = page.actions.redeem(page.store.get("the-burn")!);
  assert.deepEqual(page.hub.asked, ["signBridgeRelease"]);
  await releasing;
  assert.equal(page.actions.getProblem(), null);
  assert.equal(page.store.get("the-burn")!.redeem!.hash, SIGNED.hash);
  closePage();

  // The other side is none. An old record may not even say which account it is for.
  for (const evm of [METAMASK, undefined]) {
    page = await openPage({ connect: ["nimiq"], records: [readyLock({ evm })] });
    await page.actions.redeem(page.store.get("the-lock")!);
    assert.match(page.actions.getProblem()!.message, /^Only .* can mint this\. Connect that/);
    assert.deepEqual([page.provider.asked, page.server.asked], [[], []]);
    closePage();
  }
});

test("a stranger's transfer is redeemed only with both sides, to look for one's own", async () => {
  const records = [
    readyLock({ foreign: true, nimiq: STRANGER }),
    readyBurn({ foreign: true, evm: STRANGER_EVM }),
  ];
  for (const connect of [[], ["nimiq"], ["evm"]] as ("nimiq" | "evm")[][]) {
    const page = await openPage({ connect, records });
    for (const record of records) {
      await page.actions.redeem(record);
      assert.equal(page.actions.getProblem()!.message, "Connect both wallets first.");
    }
    assert.deepEqual([page.hub.asked, page.provider.asked, page.server.asked], [[], [], []]);
    closePage();
  }
});

test("a stranger's transfer with the number of one's own is not redeemed", async () => {
  const strangers = {
    lock: readyLock({ id: "theirs", hash: "f1".repeat(32), foreign: true, nimiq: STRANGER }),
    burn: readyBurn({ id: "theirs", hash: "f2".repeat(32), foreign: true, evm: STRANGER_EVM }),
  };
  const own = { lock: lock(), burn: burn() };
  for (const kind of ["lock", "burn"] as const) {
    const clash =
      `This ${kind} was made by somebody else, and has the same number as your own unfinished ` +
      "one. Redeeming it would lose yours. Finish your own first.";
    const nothingSent = (page: Awaited<ReturnType<typeof openPage>>) => {
      assert.equal(page.actions.getProblem()!.message, clash);
      assert.deepEqual(page.server.posts, []);
      assert.deepEqual(page.provider.asked, []);
      assert.equal(page.store.get("theirs")!.redeem, undefined);
    };

    // One's own is in this browser.
    let page = await openPage({ records: [own[kind], strangers[kind]] });
    await page.actions.redeem(strangers[kind]);
    nothingSent(page);
    assert.deepEqual(page.server.asked, []);
    closePage();

    // Only the server knows of it, from another device.
    page = await openPage({ records: [strangers[kind]] });
    const { nonce, hash, amount_luna } = own[kind];
    const mine = { kind, tx_hash: hash, nonce, amount_luna, from: "", to: "", own: true };
    page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [mine] }];
    await page.actions.redeem(strangers[kind]);
    nothingSent(page);
    assert.deepEqual(
      page.store.all().map((record) => record.hash),
      [hash, strangers[kind].hash],
    );
    closePage();

    // Whatever has another number does not matter.
    page = await openPage({ records: [strangers[kind]] });
    page.server.answers["GET /api/polygon/transfers"] = [
      200,
      { transfers: [{ ...mine, nonce: nonce! + 1 }] },
    ];
    await page.actions.redeem(strangers[kind]);
    assert.equal(page.actions.getProblem(), null);
    assert.ok(page.store.get("theirs")!.redeem);
    closePage();
  }
});

test("a transfer does not clash with itself, if its own maker has taken it on", async () => {
  // Taken on with another account, and then the one that made it was connected.
  const page = await openPage({ records: [THEIRS.lock] });
  const { hash, nonce } = THEIRS.lock;
  const same = strangersLock({ own: true, from: SAVINGS, tx_hash: hash!, nonce: nonce! });
  page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [same] }];
  await page.actions.redeem(THEIRS.lock);
  assert.equal(page.actions.getProblem(), null);
  assert.ok(page.store.get("theirs")!.redeem);
});

test("a stranger's transfer is not redeemed while the server cannot say what is open", async () => {
  const theirs = readyLock({ foreign: true, nimiq: STRANGER });
  const page = await openPage({ records: [theirs] });
  page.server.answers["GET /api/polygon/transfers"] = "offline";
  await page.actions.redeem(theirs);
  assert.equal(page.actions.getProblem()!.message, "The server cannot be reached.");
});

/** Somebody else's transfers to the user, ready to be redeemed. */
const THEIRS = {
  lock: readyLock({ id: "theirs", foreign: true, nimiq: STRANGER }),
  burn: readyBurn({ id: "theirs", foreign: true, evm: STRANGER_EVM }),
};

const ASKING = "A wallet is still asking you about a transfer like this. Answer it there first.";

/** Something that a user takes their time for, until `go`. */
function pause() {
  let go!: () => void;
  const over = new Promise<void>((resolve) => {
    go = resolve;
  });
  return { wait: () => over, go };
}

test("while a stranger's transfer is redeemed, it stays and nothing takes its number", async () => {
  for (const kind of ["lock", "burn"] as const) {
    for (const tabs of [1, 2]) {
      const name = `${kind}, ${tabs} tabs`;
      const locks = new FakeLocks();
      const page = await openPage({ locks, records: [THEIRS[kind]] });
      const { wait, go } = pause();
      page.provider.user.eth_sendTransaction = wait;
      page.hub.user = wait;
      const other = tabs === 2 ? await openPage({ locks, beside: page }) : page;
      const redeeming = page.actions.redeem(THEIRS[kind]);
      await settle();
      const posts = page.server.posts;
      const wallet = kind === "lock" ? page.provider.asked : page.hub.requests;
      assert.ok(wallet.length, name);

      await other.actions.dismiss(THEIRS[kind]);
      assert.equal(other.actions.getProblem()!.message, ASKING, name);
      assert.equal(page.store.get("theirs")!.status, "open", name);

      assert.equal(await other.actions[kind]("1", []), false, name);
      if (other !== page) assert.equal(other.actions.getProblem()!.message, ASKING, name);
      assert.deepEqual(page.server.posts, posts, name);

      go();
      assert.equal(await redeeming, true, name);
      assert.ok(page.store.get("theirs")!.redeem, name);
      await settle();
      // From here on the record itself stands in the way.
      await other.actions[kind]("1", []);
      assert.equal(other.actions.getProblem()!.message, ANOTHER_OPEN, name);
      await other.actions.dismiss(THEIRS[kind]);
      assert.equal(page.store.get("theirs")!.status, "open", name);
      closePage();
    }
  }
});

test("a stranger's transfer is not redeemed while one of one's own is made", async () => {
  for (const kind of ["lock", "burn"] as const) {
    const locks = new FakeLocks();
    const page = await openPage({ locks, records: [THEIRS[kind]] });
    // This tab does not know of it, so that it is the turn alone that counts.
    page.store.remove("theirs");
    const { wait, go } = pause();
    page.provider.user.eth_sendTransaction = wait;
    page.hub.user = wait;
    const other = await openPage({ locks, beside: page });
    const making = page.actions[kind]("1", []);
    await settle();
    page.store.add(THEIRS[kind]);
    const posts = page.server.posts;

    await other.actions.redeem(THEIRS[kind]);
    assert.equal(other.actions.getProblem()!.message, ASKING, kind);
    assert.deepEqual(page.server.posts, posts, kind);
    assert.deepEqual([other.provider.asked, other.hub.requests], [[], []], kind);

    page.store.remove("theirs");
    go();
    assert.equal(await making, true, kind);
    await settle();
    page.store.add(THEIRS[kind]);
    await other.actions.redeem(THEIRS[kind]);
    assert.match(other.actions.getProblem()!.message, /Finish your own first\.$/, kind);
    closePage();
  }
});

test("the turn for a stranger's transfer is given back, and not before the outcome is kept", async () => {
  type Page = Awaited<ReturnType<typeof openPage>>;
  const send = "POST /api/polygon/send/release";
  const rows: ["lock" | "burn", string, (page: Page) => unknown][] = [
    ["lock", "success", () => {}],
    ["lock", "declined", (page) => (page.provider.user.eth_sendTransaction = fail(DECLINED))],
    ["lock", "unclear", (page) => (page.provider.user.eth_sendTransaction = fail(UNCLEAR))],
    [
      "lock",
      "not prepared",
      (page) => (page.server.answers["POST /api/polygon/prepare/mint"] = [400, { error: "No." }]),
    ],
    ["burn", "success", () => {}],
    ["burn", "declined", (page) => (page.hub.user = fail(new Error("Connection was closed")))],
    ["burn", "refused", (page) => (page.server.answers[send] = [400, { error: "No." }])],
    ["burn", "unclear", (page) => (page.server.answers[send] = "offline")],
  ];
  for (const [kind, name, prepare] of rows) {
    const locks = new FakeLocks();
    const page = await openPage({ locks, records: [THEIRS[kind]] });
    prepare(page);
    const heldAtWrite: number[] = [];
    page.store.onChange(() => {
      heldAtWrite.push(locks.held);
    });
    const redeeming = page.actions.redeem(THEIRS[kind]);
    if (kind === "burn") assert.deepEqual(page.hub.asked, ["signBridgeRelease"], name);
    assert.deepEqual(page.server.asked, [], name);
    await redeeming;
    // Each time that anything was written.
    assert.ok(
      heldAtWrite.every((held) => held === 1),
      name,
    );
    if (name === "success" || name === "unclear") assert.ok(heldAtWrite.length, name);
    await settle();
    assert.equal(locks.held, 0, `${kind}, ${name}`);
    closePage();
  }
});

test("redeeming one's own transfer takes no turn", async () => {
  const locks = new FakeLocks();
  const page = await openPage({ locks, records: [readyLock(), readyBurn()] });
  const held: number[] = [];
  const look = () => void held.push(locks.held);
  page.provider.user.eth_sendTransaction = look;
  page.hub.user = look;
  await page.actions.redeem(readyLock());
  await page.actions.redeem(readyBurn());
  assert.deepEqual(held, [0, 0]);
});

test("a stranger's transfer that changed since it was drawn is not redeemed", async () => {
  const gone = "This transfer is not on your list any more.";
  const over = "This transfer has ended already.";
  const REDEEMED = { hash: EVM_HASH, sent_at: Date.now() / 1000 };
  const OLD = { hash: "0d".repeat(32), sent_at: 5 };
  for (const kind of ["lock", "burn"] as const) {
    const sent = `The ${kind === "lock" ? "mint" : "release"} was sent already.`;
    const rows: [string, TransferRecord, Partial<TransferRecord> | null, string | null][] = [
      ["gone", THEIRS[kind], null, gone],
      ["dismissed", THEIRS[kind], { status: "dismissed" }, gone],
      ["done", THEIRS[kind], { status: "done" }, over],
      ["sent", THEIRS[kind], { redeem: REDEEMED }, sent],
      ["sent again", { ...THEIRS[kind], redeem: OLD }, { redeem: REDEEMED }, sent],
      // These are what it is for.
      ["stuck", { ...THEIRS[kind], redeem: OLD }, { redeem: OLD }, null],
      ["failed", { ...THEIRS[kind], redeem: OLD }, { redeem: null }, null],
    ];
    for (const [name, drawn, now, message] of rows) {
      const records = now ? [{ ...THEIRS[kind], ...now }] : [];
      const page = await openPage({ locks: new FakeLocks(), records });
      await page.actions.redeem(drawn);
      const about = `${kind}, ${name}`;
      assert.equal(page.actions.getProblem()?.message ?? null, message, about);
      if (message === null) assert.ok(page.store.get("theirs")!.redeem!.sent_at > 5, about);
      else {
        assert.deepEqual(page.server.asked, [], about);
        assert.deepEqual([page.provider.asked, page.hub.requests], [[], []], about);
        assert.equal(page.store.get("theirs")?.status, now ? (now.status ?? "open") : undefined);
      }
      closePage();
    }
  }
});

test("a transfer that is gone when its mint or release comes back is put on the list again", async () => {
  // Somebody emptied the storage meanwhile.
  const rows: [string, TransferRecord, Error | null][] = [
    ["mint", readyLock(), null],
    ["a stranger's mint", THEIRS.lock, null],
    ["unclear mint", readyLock(), UNCLEAR],
    ["declined mint", readyLock(), DECLINED],
    ["release", readyBurn(), null],
    ["a stranger's release", THEIRS.burn, null],
  ];
  for (const [name, record, error] of rows) {
    const page = await openPage({ locks: new FakeLocks(), records: [record] });
    const empty = () => {
      page.store.remove(record.id);
      if (error) throw error;
    };
    page.provider.user.eth_sendTransaction = empty;
    page.server.answers["POST /api/polygon/send/release"] = () => {
      empty();
      return [200, { tx_hash: SIGNED.hash }];
    };
    await page.actions.redeem(record);

    const told = error === DECLINED ? "You declined it in your EVM wallet." : error?.message;
    assert.equal(page.actions.getProblem()?.message, told, name);
    if (error === DECLINED) {
      assert.deepEqual(page.store.all(), [], name);
      closePage();
      continue;
    }
    const [kept, ...others] = page.store.all();
    assert.equal(others.length, 0, name);
    const { redeem, maybe_redeemed: tried, times, error: said, ...rest } = kept!;
    assert.equal(isNow(tried), error !== null, name);
    if (!error) {
      assert.equal(redeem!.hash, record.kind === "lock" ? EVM_HASH : SIGNED.hash, name);
      assert.ok(isNow(redeem!.sent_at), name);
      const step = record.kind === "lock" ? "mint_confirm" : "release_confirm";
      assert.ok(isNow(times![step]), name);
      assert.equal(said, null, name);
    }
    const { times: _, ...before } = record;
    assert.deepEqual({ ...rest, state: before.state }, before, name);
    closePage();
  }
});

test("a wallet that was disconnected meanwhile is asked for, and nothing is sent", async () => {
  const message = "Your EVM wallet is not connected any more. Connect it and try again.";
  for (const kind of ["burn", "mint"] as const) {
    const page = await openPage({ records: kind === "mint" ? [readyLock()] : [] });
    const what = `POST /api/polygon/prepare/${kind}`;
    const prepared = page.server.answers[what]!;
    page.server.answers[what] = (asked) => {
      page.session.disconnectEvm();
      return typeof prepared === "function" ? prepared(asked) : prepared;
    };
    if (kind === "mint") await page.actions.redeem(readyLock());
    else await page.actions.burn("1", []);
    assert.deepEqual(page.actions.getProblem(), {
      during: kind,
      code: null,
      message,
      maybeSent: false,
      id: kind === "mint" ? "the-lock" : page.shown[0],
    });
    assert.deepEqual(page.provider.asked, [], kind);
    assert.deepEqual(page.store.all(), kind === "mint" ? [{ ...readyLock() }] : [], kind);
    closePage();
  }
});

test("a burn that may be out is put on the list again, too", async () => {
  // In a browser without locks it can be dismissed meanwhile, and without a hash it is removed.
  const page = await openPage();
  page.provider.user.eth_sendTransaction = async () => {
    await page.actions.dismiss(page.store.all()[0]!);
    assert.deepEqual(page.store.all(), []);
    throw UNCLEAR;
  };
  await page.actions.burn("1", []);
  const [record] = page.store.all();
  assert.deepEqual([record!.status, record!.hash, record!.nonce], ["open", null, 5]);
  assert.equal(page.actions.getProblem()!.maybeSent, true);
  await page.actions.burn("1", []);
  assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN);
});

test("a lock that is gone while it is sent is back, with what was signed", async () => {
  const unsure =
    "It is not certain that the lock was sent: The server cannot be reached. " +
    "Sending it again is safe.";
  const rows: [string, Answer, Partial<TransferRecord>][] = [
    ["sent", [200, { tx_hash: "x" }], { sent: true, error: null }],
    ["unclear", "offline", { sent: false, error: unsure }],
  ];
  for (const [name, answer, expected] of rows) {
    for (const again of [false, true]) {
      const page = await openPage({ records: again ? [lock({ sent: false })] : [] });
      page.server.answers["POST /api/polygon/send/lock"] = () => {
        page.store.remove(page.store.all()[0]!.id);
        return answer;
      };
      if (again) await page.actions.resend(page.store.get("the-lock")!);
      else await page.actions.lock("1", []);
      const [record, ...others] = page.store.all();
      assert.equal(others.length, 0, name);
      const { status, signed, hash, sent, error } = record!;
      assert.deepEqual({ status, sent, error }, { status: "open", ...expected }, name);
      assert.deepEqual(
        [signed, hash],
        again ? ["00", lock().hash] : [SIGNED.hex, SIGNED.hash],
        name,
      );
      closePage();
    }
  }
});

test("a transfer that is gone, and was found on chain again meanwhile, is listed once", async () => {
  type Page = Awaited<ReturnType<typeof openPage>>;
  const chain = {
    lock: strangersLock({ own: true, from: SAVINGS, tx_hash: SIGNED.hash, nonce: 8 }),
    burn: strangersLock({ kind: "burn", own: true, from: METAMASK, tx_hash: EVM_HASH, nonce: 5 }),
    mint: strangersLock({ own: true, from: SAVINGS, tx_hash: lock().hash!, nonce: 7 }),
  };
  const mint = ({ actions }: Page) => actions.redeem(readyLock());
  const burns = ({ actions }: Page) => actions.burn("1", []);
  const rows: [string, keyof typeof chain, (page: Page) => unknown, Error | null, object][] = [
    ["lock", "lock", ({ actions }) => actions.lock("1", []), null, { signed: SIGNED.hex }],
    ["burn", "burn", burns, null, { hash: EVM_HASH }],
    // Its record has no hash, so it is known by its number and addresses.
    ["unclear burn", "burn", burns, UNCLEAR, { hash: EVM_HASH }],
    ["mint", "mint", mint, null, { redeem: EVM_HASH }],
    ["unclear mint", "mint", mint, UNCLEAR, { tried: true }],
  ];
  for (const [name, what, ask, error, expected] of rows) {
    const page = await openPage({ records: what === "mint" ? [readyLock()] : [] });
    const found = async () => {
      page.store.remove(page.store.all()[0]!.id);
      page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [chain[what]] }];
      await page.tracker.lookUp();
      await settle();
      if (error) throw error;
    };
    page.provider.user.eth_sendTransaction = found;
    page.server.answers["POST /api/polygon/send/lock"] = async () => {
      await found();
      return [200, { tx_hash: "x" }];
    };
    await ask(page);
    const [record, ...others] = page.store.all();
    assert.deepEqual(others, [], name);
    assert.equal(record!.id, `${chain[what].kind}-${chain[what].tx_hash}`, name);
    assert.equal(record!.status, "open", name);
    const { signed, hash, redeem, maybe_redeemed: tried } = record!;
    const all = { signed, hash, redeem: redeem?.hash, tried: isNow(tried) };
    assert.deepEqual({ ...all, ...expected }, all, name);
    // The page goes on with the one that is there.
    assert.equal(page.shown.at(-1), record!.id, name);
    const state = `GET /api/polygon/${chain[what].kind}s/${chain[what].tx_hash}`;
    // Once as it was found, and again as it was sent.
    const asked = page.server.asked.filter(({ what: asked }) => asked === state);
    assert.equal(asked.length, error ? 1 : 2, name);
    closePage();
  }

  // What was found has the hash of the lock, so nothing is lost if the store fails then.
  const page = await openPage();
  page.server.answers["POST /api/polygon/send/lock"] = async () => {
    page.store.remove(page.store.all()[0]!.id);
    page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [chain.lock] }];
    await page.tracker.lookUp();
    breakStore(page);
    return [200, { tx_hash: "x" }];
  };
  assert.equal(await page.actions.lock("1", []), true);
  assert.equal(page.actions.getProblem(), null);
});

test("a burn that another tab found by its hash before the wallet named it is listed once", async () => {
  const page = await openPage({ locks: new FakeLocks() });
  const other = await openPage({ locks: new FakeLocks(), beside: page });
  const state = { phase: "pending", nonce: 5, amount_luna: 1_250_000 };
  page.server.answers["GET /api/polygon/burns/"] = [
    200,
    { ...state, burner: METAMASK, target: SAVINGS },
  ];
  let found = "";
  page.provider.user.eth_sendTransaction = async () => {
    found = await other.actions.find("burn", EVM_HASH);
  };
  assert.equal(await page.actions.burn("1", []), true);
  // One without a hash would stay open, and stop the next burn for good.
  assert.deepEqual(
    page.store.all().map(({ id, hash, status }) => [id, hash, status]),
    [[found, EVM_HASH, "open"]],
  );
  assert.equal(page.shown.at(-1), found);
  // Only who looked for it can say whether it is still wanted.
  assert.deepEqual(other.shown, []);
});

test("an unclear burn that is gone is not taken for an older one of the same number", async () => {
  // Neither of them used the number up.
  for (const status of ["failed", "dismissed"] as const) {
    const old = burn({ id: "old", nonce: 5, status, hash: "0d".repeat(32) });
    const page = await openPage({ records: [old] });
    page.provider.user.eth_sendTransaction = () => {
      page.store.remove(page.store.all().find(({ id }) => id !== "old")!.id);
      throw UNCLEAR;
    };
    await page.actions.burn("1", []);
    assert.deepEqual(page.store.get("old"), { ...old, times: {} });
    const added = page.store.all().find(({ id }) => id !== "old")!;
    assert.deepEqual([added.status, added.hash], ["open", null]);
    closePage();
  }
});

test("a burn without a hash is known by its number and its addresses", async () => {
  const same = { id: "found", hash: "0d".repeat(32), nonce: 5 };
  const rows: [string, Partial<TransferRecord>, boolean][] = [
    ["the same", {}, true],
    ["spelled otherwise", { nimiq: SAVINGS.replace(/ /g, ""), evm: METAMASK.toLowerCase() }, true],
    ["another number", { nonce: 6 }, false],
    ["of another EVM account", { evm: STRANGER_EVM }, false],
    ["for another Nimiq address", { nimiq: STRANGER }, false],
    ["a lock", { kind: "lock" }, false],
    ["completed", { status: "done" }, true],
    // These did not use the number up.
    ["failed", { status: "failed" }, false],
    ["dismissed", { status: "dismissed" }, false],
    // Whose it is was said by whoever found it. The address says who made it.
    ["taken on as a stranger's", { foreign: true }, true],
    ["a stranger's", { foreign: true, evm: STRANGER_EVM }, false],
  ];
  for (const [name, changes, isSame] of rows) {
    const page = await openPage();
    page.provider.user.eth_sendTransaction = () => {
      page.store.remove(page.store.all()[0]!.id);
      page.store.add(burn({ ...same, ...changes }));
      throw UNCLEAR;
    };
    await page.actions.burn("1", []);
    const added = page.store.all().filter(({ id }) => id !== "found");
    assert.equal(added.length, isSame ? 0 : 1, name);
    if (!isSame) assert.equal(added[0]!.hash, null, name);
    closePage();
  }
});

test("a burn for another address in the same transaction is another one", async () => {
  // As the wallet of a contract sends them.
  const other = burn({ id: "other", hash: EVM_HASH, nimiq: STRANGER, nonce: 1 });
  const page = await openPage({ records: [other] });
  assert.equal(await page.actions.burn("1", []), true);
  assert.equal(page.store.all().length, 2);
  assert.deepEqual(page.store.get("other"), { ...other, times: {} });
  const mine = page.store.all().find(({ id }) => id !== "other")!;
  assert.deepEqual([mine.hash, mine.nimiq, mine.nonce], [EVM_HASH, SAVINGS, 5]);
});

test("a transfer that was found again meanwhile keeps when it was made, and all its times", async () => {
  const made = Date.now() / 1000 - 500;
  const before = readyLock({ created_at: made, times: { lock_sign: made, mint_sign: made + 400 } });
  // Found again, the browser knew neither when it was made nor when it had crossed.
  const found: TransferRecord = {
    ...before,
    id: "found",
    created_at: made + 450,
    times: { lock_final: made + 460, mint_sign: made + 470 },
    late: ["lock_final", "mint_sign"],
  };
  for (const id of ["found", before.id]) {
    const page = await openPage({ records: [before] });
    page.provider.user.eth_sendTransaction = () => {
      page.store.remove(before.id);
      page.store.add({ ...found, id });
    };
    await page.actions.redeem(before);
    const [kept, ...others] = page.store.all();
    assert.deepEqual(others, []);
    assert.equal(kept!.id, id);
    assert.equal(kept!.created_at, made);
    const { mint_confirm: confirm, ...times } = kept!.times!;
    assert.ok(isNow(confirm));
    assert.deepEqual(times, {
      lock_sign: made,
      lock_final: made + 460,
      mint_sign: made + 400,
    });
    // The step whose time was seen is not late any more.
    assert.deepEqual(kept!.late, ["lock_final"]);
    closePage();
  }

  // What this page only saw when it looked again is still no time to count with.
  const looked = { ...before, late: ["mint_sign"] };
  for (const there of [{ late: undefined, times: {} }, { late: "damaged" as never }]) {
    const page = await openPage({ records: [looked] });
    page.provider.user.eth_sendTransaction = () => {
      page.store.remove(before.id);
      page.store.add({ ...found, ...there });
    };
    await page.actions.redeem(looked);
    assert.deepEqual(page.store.all()[0]!.late, ["mint_sign"]);
    assert.equal(page.store.all()[0]!.times!.mint_sign, made + 400);
    closePage();
  }

  // One that was there before this one was made stays older.
  const page = await openPage({ records: [looked] });
  page.provider.user.eth_sendTransaction = () => {
    page.store.remove(before.id);
    const times = { lock_sign: made - 50, mint_sign: made + 300 };
    page.store.add({ ...found, created_at: made - 50, times, late: undefined });
  };
  await page.actions.redeem(looked);
  const [older] = page.store.all();
  assert.equal(older!.created_at, made - 50);
  assert.deepEqual([older!.times!.lock_sign, older!.times!.mint_sign], [made - 50, made + 300]);
  assert.deepEqual(older!.late, []);
});

test("a burn whose record ended as another one is open again, and only about itself", async () => {
  const theirs = "0b".repeat(32);
  for (const status of ["done", "contested", "failed"] as const) {
    const page = await openPage();
    page.provider.user.eth_sendTransaction = () =>
      void page.store.patch(page.store.all()[0]!.id, {
        hash: theirs,
        status,
        finished_at: 5,
        seen: true,
        error: "About the other one.",
        state: { phase: "redeemed" },
        state_at: 5,
        redeem: { hash: "0e".repeat(32), sent_at: 5 },
        late: ["finished"],
      });
    await page.actions.burn("1", []);
    const [record, ...others] = page.store.all();
    assert.deepEqual(others, [], status);
    const { id, created_at: created, times, ...rest } = record!;
    assert.ok(id && isNow(created) && isNow(times!.burn_include), status);
    assert.deepEqual(rest, {
      kind: "burn",
      status: "open",
      nimiq: SAVINGS,
      evm: METAMASK,
      hash: EVM_HASH,
      nonce: 5,
      amount_luna: 100_000,
      wallet: "MetaMask",
      sent: true,
    });
    // The chain is asked about this one.
    assert.ok(page.server.asked.some(({ what }) => what === `GET /api/polygon/burns/${EVM_HASH}`));
    closePage();
  }

  // The same transaction has just ended.
  const page = await openPage();
  page.provider.user.eth_sendTransaction = () =>
    void page.store.patch(page.store.all()[0]!.id, { hash: EVM_HASH, status: "done" });
  await page.actions.burn("1", []);
  assert.equal(page.store.all()[0]!.status, "done");
});

test("a burn that was found on its own does not take the record of another one", async () => {
  const page = await openPage();
  const first = strangersLock({ kind: "burn", own: true, tx_hash: "0b".repeat(32), nonce: 5 });
  const second = { ...first, tx_hash: EVM_HASH, nonce: 6 };
  page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [first, second] }];
  page.provider.user.eth_sendTransaction = () => page.tracker.lookUp();
  await page.actions.burn("1", []);
  const hashes = page.store.all().map(({ hash }) => hash);
  assert.equal(hashes.length, 2);
  assert.deepEqual(new Set(hashes), new Set([first.tx_hash, EVM_HASH]));
});

test("a lock that was turned down says so, if its record is gone", async () => {
  // It never happened, so it does not come back, but nothing else would tell the user.
  for (const [again, code] of [
    [false, "invalid"],
    [true, "spent"],
  ] as const) {
    const page = await openPage({ records: again ? [lock({ sent: false })] : [] });
    page.server.answers["POST /api/polygon/send/lock"] = () => {
      page.store.remove(page.store.all()[0]!.id);
      return [409, { error: "The node says no.", code }];
    };
    if (again) await page.actions.resend(page.store.get("the-lock")!);
    else await page.actions.lock("1", []);
    assert.deepEqual(page.store.all(), []);
    assert.equal(page.actions.getProblem()!.message, "The node says no.");
    closePage();
  }
});

test("what was sent is open again if it was dismissed, and keeps its status if it has ended", async () => {
  const rows: [string, TransferRecord, Partial<TransferRecord>, Error | null, string][] = [
    ["mint", readyLock(), { status: "dismissed", finished_at: 5 }, null, "open"],
    ["unclear mint", readyLock(), { status: "dismissed", finished_at: 5 }, UNCLEAR, "open"],
    ["release", readyBurn(), { status: "dismissed", finished_at: 5 }, null, "open"],
    ["minted elsewhere", readyLock(), { status: "done", finished_at: 5 }, null, "done"],
    ["released elsewhere", readyBurn(), { status: "contested", finished_at: 5 }, null, "contested"],
  ];
  for (const [name, record, changes, error, status] of rows) {
    const page = await openPage({ records: [record] });
    const change = () => {
      page.store.patch(record.id, changes);
      if (error) throw error;
    };
    page.provider.user.eth_sendTransaction = change;
    page.hub.user = change;
    await page.actions.redeem(record);
    const kept = page.store.get(record.id)!;
    assert.equal(kept.status, status, name);
    assert.equal(kept.finished_at, status === "open" ? null : 5, name);
    assert.equal(Boolean(kept.redeem), error === null, name);
    const step = record.kind === "lock" ? "mint_confirm" : "release_confirm";
    assert.equal(isNow(kept.times![step]), status === "open" && error === null, name);
    closePage();
  }
});

/** From now on nothing can be stored. Returns what makes it work again. */
function breakStore({ storage }: Awaited<ReturnType<typeof openPage>>) {
  const write = storage.setItem;
  storage.setItem = fail(new Error("QuotaExceededError"));
  return () => {
    storage.setItem = write;
  };
}

/** What the user is told of something that was sent, and is known nowhere else. */
const unkept = (what: string, hash: string, during = what, sent = "was sent") => ({
  during,
  code: "unkept",
  message:
    `The ${what} ${sent}, but this browser could not store that. ` +
    `Note its transaction hash: ${hash}`,
  maybeSent: true,
});

test("a burn that was sent, but cannot be stored, is told with its hash and stays", async () => {
  const page = await openPage();
  let mend = () => {};
  page.provider.user.eth_sendTransaction = () => {
    mend = breakStore(page);
  };
  assert.equal(await page.actions.burn("1", []), false);
  assert.deepEqual(page.actions.getProblem(), unkept("burn", EVM_HASH));
  const [record, ...others] = page.store.all();
  assert.equal(others.length, 0);
  assert.deepEqual([record!.status, record!.hash, record!.nonce], ["open", null, 5]);

  // The next one is stopped, whether the store works again or not.
  page.server.asked = [];
  await page.actions.burn("1", []);
  assert.equal(page.actions.getProblem()!.message, NO_STORE);
  mend();
  await page.actions.burn("1", []);
  assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN);
  assert.deepEqual(page.server.posts, []);
  assert.equal(page.provider.sent.length, 1);

  // And it is found on chain.
  const onChain = strangersLock({ own: true, kind: "burn", tx_hash: EVM_HASH, nonce: 5 });
  page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [onChain] }];
  await page.tracker.lookUp();
  assert.deepEqual(
    page.store.all().map(({ id, hash }) => [id, hash]),
    [[record!.id, EVM_HASH]],
  );
});

/** A page whose burn went out, while the browser stored nothing. */
async function openUnkept(records: TransferRecord[] = []) {
  const page = await openPage({ records, locks: new FakeLocks() });
  let mend = () => {};
  page.provider.user.eth_sendTransaction = () => {
    mend = breakStore(page);
  };
  await page.actions.burn("1", []);
  page.provider.user.eth_sendTransaction = () => {};
  assert.deepEqual(page.actions.getProblem(), unkept("burn", EVM_HASH));
  const theBurn = page.store.all().find(({ kind }) => kind === "burn")!;
  return { ...page, mend, theBurn };
}

test("the hash of what could not be stored is back once a newer problem is cleared", async () => {
  const page = await openUnkept([readyLock()]);
  const told = unkept("burn", EVM_HASH);
  const newer = (during: string, message: string) => {
    const { during: at, message: text } = page.actions.getProblem()!;
    assert.deepEqual([at, text], [during, message]);
    page.actions.clearProblem();
    assert.deepEqual(page.actions.getProblem(), told);
  };

  // While the next one is asked for, and when it fails.
  const burning = page.actions.burn("1", []);
  assert.deepEqual(page.actions.getBusy(), { during: "burn", preparing: true });
  assert.deepEqual(page.actions.getProblem(), told);
  assert.equal(await burning, false);
  newer("burn", NO_STORE);
  page.hub.user = fail(new Error("Odd."));
  await page.actions.connectNimiq();
  newer("connect-nimiq", "Odd.");
  // Whoever looks for a hash is told there.
  await assert.rejects(page.actions.find("lock", "xyz"), /64 hex/);
  assert.deepEqual(page.actions.getProblem(), told);
  // A dismissal that fails, and one that does not.
  const gone = burn({ id: "gone", nonce: 9, hash: null });
  page.mend();
  page.store.add(gone);
  const mend = breakStore(page);
  await page.actions.dismiss(gone);
  assert.equal(page.actions.getProblem()!.message, NO_STORE);
  mend();
  await page.actions.dismiss(gone);
  assert.equal(page.store.get("gone"), null);
  assert.deepEqual(page.actions.getProblem(), told);
});

test("the hash of what could not be stored can be had behind a newer problem", async () => {
  const page = await openUnkept();
  assert.deepEqual(page.actions.getUnkept(), unkept("burn", EVM_HASH));
  await page.actions.burn("1", []);
  assert.notDeepEqual(page.actions.getProblem(), page.actions.getUnkept());
  assert.deepEqual(page.actions.getUnkept(), unkept("burn", EVM_HASH));
});

test("the hash of what could not be stored goes with the next transfer, or once it is found", async () => {
  // Connecting a wallet has nothing to do with it.
  let page = await openUnkept([readyLock()]);
  page.mend();
  assert.equal(await page.actions.connectNimiq(), true);
  assert.equal(await page.actions.connectEvm(page.choice), true);
  assert.deepEqual(page.actions.getProblem(), unkept("burn", EVM_HASH));
  assert.equal(await page.actions.redeem(readyLock()), true);
  assert.equal(page.actions.getProblem(), null);
  closePage();

  // Found by that very hash.
  page = await openUnkept();
  page.mend();
  page.server.answers["GET /api/polygon/burns/"] = [
    200,
    { phase: "pending", burner: METAMASK, target: SAVINGS, nonce: 5, amount_luna: 100_000 },
  ];
  const told = page.actions.getProblem();
  // Another one says nothing of it, also if it is found while that is still to be noted.
  await page.actions.find("burn", HASH);
  assert.deepEqual(page.actions.getProblem(), told);
  const before = page.told.length;
  await page.actions.find("burn", EVM_HASH);
  assert.equal(page.actions.getProblem(), null);
  assert.equal(page.told.length, before + 1);
});

test("the hash of what could not be stored stays until something else was sent", async () => {
  const refused: Answer = [400, { error: "No.", code: "refused" }];
  type Page = Awaited<ReturnType<typeof openUnkept>>;
  const rows: [string, Answer, (page: Page) => Promise<unknown>, boolean][] = [
    ["a lock", [200, {}], ({ actions }) => actions.lock("1", []), true],
    ["a lock that the node refused", refused, ({ actions }) => actions.lock("1", []), false],
    ["a lock that was perhaps sent", "offline", ({ actions }) => actions.lock("1", []), false],
    ["a stranger's transfer", [200, {}], ({ actions }) => actions.take(strangersLock()), false],
  ];
  for (const [name, answer, act, gone] of rows) {
    const page = await openUnkept();
    page.mend();
    page.server.answers["GET /api/polygon/locks/"] = [
      200,
      { phase: "pending", ...FOUND, nonce: 4 },
    ];
    page.server.answers["POST /api/polygon/send/lock"] = answer;
    await act(page);
    assert.equal(page.store.all().length, 2, name);
    const told = gone ? null : unkept("burn", EVM_HASH);
    assert.deepEqual(page.actions.getUnkept(), told, name);
    closePage();
  }
});

test("a release that fails while the next burn is shown keeps the hash of what could not be stored", async () => {
  const first = { hash: "aa".repeat(32), sent_at: Date.now() / 1000 - 100 };
  const outcomes = [...SENDS, ["not signed", null] as const];
  for (const [name, answer] of outcomes) {
    const records = [readyBurn({ redeem: first }), readyLock()];
    const page = await openPage({ records, locks: new FakeLocks() });
    let mend = () => {};
    page.provider.user.eth_sendTransaction = () => {
      mend = breakStore(page);
    };
    await page.actions.redeem(readyLock());
    mend();
    const told = unkept("mint", EVM_HASH);
    assert.deepEqual(page.actions.getUnkept(), told, name);

    const signing = pause();
    page.hub.user = async () => {
      await signing.wait();
      if (!answer) throw new Error("Connection was closed");
    };
    if (answer) page.server.answers["POST /api/polygon/send/release"] = answer;
    const releasing = page.actions.redeem(page.store.get("the-burn")!);
    await settle();
    await goOn(page, "the-burn");
    signing.go();
    await releasing;
    assert.deepEqual(page.actions.getUnkept(), name === "sent" ? null : told, name);
    closePage();
  }
});

test("the hash of what could not be stored goes once its transfer has ended, and not before", async () => {
  type Page = Awaited<ReturnType<typeof openPage>>;
  const redeemed = { status: "done", finished_at: Date.now() / 1000 } as const;
  /** What was sent, its transfer, and what then becomes of that. */
  const rows: [string, TransferRecord | null, Partial<TransferRecord>, boolean][] = [
    ["burn", null, { hash: EVM_HASH, seen: true }, false],
    ["burn", null, { hash: EVM_HASH, ...redeemed }, true],
    ["burn", null, { hash: EVM_HASH, ...redeemed, status: "failed" }, true],
    // It took the place of this one, whose hash the page alone still has.
    ["burn", null, { hash: HASH, ...redeemed }, false],
    ["mint", readyLock(), { seen: true }, false],
    ["mint", readyLock(), redeemed, true],
    ["release", readyBurn(), redeemed, true],
    // Nothing has ended on the chain, or nobody knows by which transfer.
    ["mint", readyLock(), { ...redeemed, status: "dismissed" }, false],
    ["release", readyBurn(), { ...redeemed, status: "contested" }, false],
    // That release went through, as the record is about the next burn.
    ["release", readyBurn(), { nonce: 5, amount_luna: 70_000 }, true],
  ];
  const send = (page: Page, record: TransferRecord | null) =>
    record ? page.actions.redeem(record) : page.actions.burn("1", []);
  for (const [what, record, change, gone] of rows) {
    const name = `${what}: ${JSON.stringify(change)}`;
    const page = await openPage({ records: record ? [record] : [], locks: new FakeLocks() });
    let mend = () => {};
    page.provider.user.eth_sendTransaction = () => {
      mend = breakStore(page);
    };
    page.server.answers["POST /api/polygon/send/release"] = () => {
      mend = breakStore(page);
      return [200, { tx_hash: "x" }];
    };
    await send(page, record);
    mend();
    await settle();
    const told = unkept(what, what === "release" ? SIGNED.hash : EVM_HASH);
    page.store.add(doneLock({ id: "another", hash: "77".repeat(32) }));
    assert.deepEqual(page.actions.getUnkept(), told, name);
    const before = page.told.length;
    page.store.patch(page.store.all().find(({ id }) => id !== "another")!.id, change);
    assert.deepEqual(page.actions.getUnkept(), gone ? null : told, name);
    assert.equal(page.told.length, before + Number(gone), name);
    closePage();
  }
});

test("the hash of what could not be stored goes with its transfer, under whichever id that is", async () => {
  const page = await openPage();
  let mend = () => {};
  page.server.answers["POST /api/polygon/send/lock"] = () => {
    page.store.remove(page.store.all()[0]!.id);
    mend = breakStore(page);
    return [200, { tx_hash: "x" }];
  };
  await page.actions.lock("1", []);
  mend();
  page.store.add(readyLock({ id: "found", hash: SIGNED.hash }));
  assert.deepEqual(page.actions.getUnkept(), unkept("lock", SIGNED.hash));
  page.store.patch("found", { status: "done" });
  assert.equal(page.actions.getUnkept(), null);
});

test("of two hashes that could not be stored, the one goes whose transfer has ended", async () => {
  const page = await openUnkept([readyLock()]);
  await page.actions.redeem(readyLock());
  page.mend();
  page.store.patch(page.theBurn.id, { hash: EVM_HASH, status: "done" });
  assert.deepEqual(page.actions.getUnkept(), unkept("mint", EVM_HASH));
  page.store.patch("the-lock", { status: "done" });
  assert.equal(page.actions.getUnkept(), null);
});

test("a second hash that could not be stored is told beside the first, once", async () => {
  const page = await openUnkept([readyLock()]);
  const told = unkept("burn", EVM_HASH);
  const message = `${told.message}. ${unkept("mint", EVM_HASH).message}`;
  for (let time = 0; time < 2; time++) {
    await page.actions.redeem(readyLock());
    assert.deepEqual(page.actions.getProblem(), { ...told, message });
  }
});

test("a hash that could not be stored is told at once, also if a dismissal has just failed", async () => {
  const page = await openPage({ locks: new FakeLocks() });
  page.provider.user.eth_sendTransaction = async () => {
    // The wallet is still being asked about it.
    await page.actions.dismiss(page.store.all()[0]!);
    assert.equal(page.actions.getProblem()!.during, "dismiss");
    breakStore(page);
  };
  await page.actions.burn("1", []);
  assert.deepEqual(page.actions.getProblem(), unkept("burn", EVM_HASH));
});

test("a burn that went out is not dismissed as not sent, whatever is told meanwhile", async () => {
  const page = await openUnkept();
  page.mend();
  await page.actions.dismiss(page.theBurn);
  assert.equal(page.store.get(page.theBurn.id)!.status, "open");
  const { during, message } = page.actions.getProblem()!;
  assert.deepEqual([during, message], ["dismiss", unkept("burn", EVM_HASH).message]);
});

test("a dismissal that failed is told, also if what was asked for goes through", async () => {
  const page = await openPage({ records: [THEIRS.burn], locks: new FakeLocks() });
  const { wait, go } = pause();
  page.hub.user = wait;
  const connecting = page.actions.connectNimiq();
  const mend = breakStore(page);
  await page.actions.dismiss(THEIRS.burn);
  mend();
  go();
  assert.equal(await connecting, true);
  assert.equal(page.actions.getProblem()!.during, "dismiss");
});

test("a burn whose wallet failed keeps that error, whatever the store does", async () => {
  for (const [error, told, maybeSent] of [
    [DECLINED, "You declined it in your EVM wallet.", false],
    [UNCLEAR, UNCLEAR.message, true],
  ] as const) {
    const page = await openPage();
    page.provider.user.eth_sendTransaction = () => {
      breakStore(page);
      throw error;
    };
    await page.actions.burn("1", []);
    assert.equal(page.actions.getProblem()!.message, told);
    assert.equal(page.actions.getProblem()!.maybeSent, maybeSent);
    // A declined one cannot be removed then. It can be dismissed later.
    assert.equal(page.store.all().length, 1);
    closePage();
  }
});

test("a mint or release that was sent, but cannot be stored, is told with its hash", async () => {
  const rows: ["mint" | "release", TransferRecord, Answer, string][] = [
    ["mint", readyLock(), [200, {}], "was sent"],
    ["mint", THEIRS.lock, [200, {}], "was sent"],
    ["release", readyBurn(), [200, { tx_hash: "x" }], "was sent"],
    ["release", THEIRS.burn, [200, { tx_hash: "x" }], "was sent"],
    // Whether it was is not known.
    ["release", readyBurn(), "offline", "may have been sent"],
  ];
  for (const [what, record, answer, sent] of rows) {
    const name = `${what} of ${record.id}, ${sent}`;
    const page = await openPage({ records: [record], locks: new FakeLocks() });
    let mend = () => {};
    page.provider.user.eth_sendTransaction = () => {
      mend = breakStore(page);
    };
    page.server.answers["POST /api/polygon/send/release"] = () => {
      mend = breakStore(page);
      return answer;
    };
    assert.equal(await page.actions.redeem(record), false, name);
    const hash = what === "mint" ? EVM_HASH : SIGNED.hash;
    assert.deepEqual(page.actions.getProblem(), unkept(what, hash, what, sent), name);
    const kept = page.store.get(record.id)!;
    assert.deepEqual([kept.status, kept.redeem], ["open", undefined], name);

    // The transfer itself stands in the way of the next one.
    mend();
    await settle();
    page.server.asked = [];
    await page.actions[record.kind]("1", []);
    assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN, name);
    assert.deepEqual(page.server.posts, [], name);
    closePage();
  }
});

test("a mint that its wallet left open keeps that error, whatever the store does", async () => {
  const page = await openPage({ records: [readyLock()] });
  let mend = () => {};
  page.provider.user.eth_sendTransaction = () => {
    mend = breakStore(page);
    throw UNCLEAR;
  };
  await page.actions.redeem(readyLock());
  assert.deepEqual(page.actions.getProblem(), {
    during: "mint",
    code: null,
    message: UNCLEAR.message,
    maybeSent: true,
    id: "the-lock",
  });
  assert.equal(page.store.get("the-lock")!.status, "open");
  mend();
  await page.actions.lock("1", []);
  assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN);
});

test("a lock that was sent loses nothing if the store fails, unless its record is gone", async () => {
  const rows: [string, Answer, string][] = [
    ["sent", [200, { tx_hash: "x" }], "was sent"],
    ["unclear", "offline", "may have been sent"],
  ];
  for (const [name, answer, sent] of rows) {
    for (const gone of [false, true]) {
      const page = await openPage();
      let mend = () => {};
      page.server.answers["POST /api/polygon/send/lock"] = () => {
        if (gone) page.store.remove(page.store.all()[0]!.id);
        mend = breakStore(page);
        return answer;
      };
      assert.equal(await page.actions.lock("1", []), !gone, name);
      if (gone) {
        assert.deepEqual(page.actions.getProblem(), unkept("lock", SIGNED.hash, "lock", sent));
        assert.deepEqual(page.store.all(), []);
        closePage();
        continue;
      }
      // It only does not say yet that it was sent, and sending it again is safe.
      assert.equal(page.actions.getProblem(), null, name);
      const [record] = page.store.all();
      const { status, hash, signed, sent: known, error } = record!;
      assert.deepEqual(
        { status, hash, signed, known, error },
        { status: "open", hash: SIGNED.hash, signed: SIGNED.hex, known: false, error: undefined },
      );
      mend();
      await page.actions.lock("1", []);
      assert.equal(page.actions.getProblem()!.message, ANOTHER_OPEN, name);
      closePage();
    }
  }
});

test("a refusal is told even if the store fails", async () => {
  const other = strangersLock({ own: true, from: SAVINGS });
  // Before it is signed: the server names the one that is open.
  let page = await openPage();
  page.server.answers["POST /api/polygon/prepare/lock"] = () => {
    breakStore(page);
    return [409, { error: "You have an unfinished lock.", transfers: [other] }];
  };
  assert.equal(await page.actions.lock("1", []), false);
  assert.equal(page.actions.getProblem()!.message, "You have an unfinished lock.");
  assert.equal(page.actions.getBusy(), null);
  closePage();

  // When it is sent.
  for (const again of [false, true]) {
    page = await openPage({ records: again ? [lock({ sent: false })] : [] });
    page.server.answers["POST /api/polygon/send/lock"] = () => {
      breakStore(page);
      return [409, { error: "No.", code: "unfinished", transfers: [other] }];
    };
    if (again) await page.actions.resend(page.store.get("the-lock")!);
    else await page.actions.lock("1", []);
    assert.equal(page.actions.getProblem()!.message, "No.");
    assert.equal(page.actions.getProblem()!.maybeSent, false);
    closePage();
  }

  // A clash with one's own from another device.
  page = await openPage({ records: [{ ...THEIRS.lock, nonce: other.nonce }] });
  page.server.answers["GET /api/polygon/transfers"] = () => {
    breakStore(page);
    return [200, { transfers: [other] }];
  };
  await page.actions.redeem(THEIRS.lock);
  assert.match(page.actions.getProblem()!.message, /Finish your own first\.$/);
});

test("a stranger's transfer that is being redeemed says so, also if the page is closed", async () => {
  for (const kind of ["lock", "burn"] as const) {
    const page = await openPage({ locks: new FakeLocks(), records: [THEIRS[kind]] });
    // Already when the wallet is asked for its account: from there on the page learns nothing.
    let atFirst: unknown;
    page.provider.user.eth_requestAccounts = () => {
      atFirst = page.store.get("theirs")!.maybe_redeemed;
    };
    page.provider.user.eth_sendTransaction = forever;
    page.server.answers["POST /api/polygon/send/release"] = () => {
      atFirst = page.store.get("theirs")!.maybe_redeemed;
      return new Promise(() => {});
    };
    void page.actions.redeem(THEIRS[kind]);
    await settle();
    assert.ok(isNow(atFirst), kind);

    // The page is gone, and the browser has given its turn back.
    const next = await openPage({ locks: new FakeLocks(), beside: page });
    await next.actions.dismiss(next.store.get("theirs")!);
    assert.equal(next.store.get("theirs")!.status, "open", kind);
    next.server.asked = [];
    await next.actions[kind]("1", []);
    assert.equal(next.actions.getProblem()!.message, ANOTHER_OPEN, kind);
    assert.deepEqual(next.server.posts, [], kind);
    closePage();
  }
});

test("once it is certain that nothing was redeemed, the record says what it said before", async () => {
  const closed = new Error("Connection was closed");
  const rows: ["lock" | "burn", string, (page: Awaited<ReturnType<typeof openPage>>) => void][] = [
    ["lock", "declined", (page) => (page.provider.user.eth_sendTransaction = fail(DECLINED))],
    ["lock", "another account", (page) => (page.provider.account = STRANGER_EVM)],
    ["lock", "before the send", (page) => (page.provider.user.eth_getCode = fail(UNCLEAR))],
    ["burn", "declined", (page) => (page.hub.user = fail(closed))],
    [
      "burn",
      "refused",
      (page) => (page.server.answers["POST /api/polygon/send/release"] = [400, { error: "No." }]),
    ],
  ];
  for (const [kind, name, prepare] of rows) {
    for (const earlier of [undefined, 5]) {
      const record = { ...THEIRS[kind], maybe_redeemed: earlier };
      const page = await openPage({ locks: new FakeLocks(), records: [record] });
      prepare(page);
      await page.actions.redeem(record);
      const kept = page.store.get("theirs")!;
      assert.equal(kept.maybe_redeemed, earlier, `${kind}, ${name}`);
      assert.ok(page.actions.getProblem(), name);
      if (name === "declined" && earlier === undefined) {
        const known = { selected: kept, records: [kept], problem: page.actions.getProblem() };
        const [side, nothing] =
          kind === "lock"
            ? (["evm", "Nothing was minted."] as const)
            : (["nimiq", "Nothing was released."] as const);
        assert.equal(transferView(input(known))[side].strong, nothing);
      }
      await settle();
      await page.actions.dismiss(kept);
      assert.equal(page.store.get("theirs")!.status, "dismissed", name);
      closePage();
    }
  }
});

test("a time that somebody else wrote meanwhile stands", async () => {
  const page = await openPage({ records: [THEIRS.lock] });
  const theirs = Date.now() / 1000 - 30;
  page.provider.user.eth_sendTransaction = () => {
    page.store.patch("theirs", { maybe_redeemed: theirs });
    throw DECLINED;
  };
  await page.actions.redeem(THEIRS.lock);
  assert.equal(page.store.get("theirs")!.maybe_redeemed, theirs);
});

test("what was redeemed for certain is not in doubt", async () => {
  for (const kind of ["lock", "burn"] as const) {
    const page = await openPage({ records: [THEIRS[kind]] });
    await page.actions.redeem(THEIRS[kind]);
    const { redeem, maybe_redeemed: tried } = page.store.get("theirs")!;
    assert.ok(redeem, kind);
    assert.equal(tried, undefined, kind);
    closePage();
  }
});

test("a stranger's transfer is not redeemed if that cannot be noted first", async () => {
  for (const kind of ["lock", "burn"] as const) {
    const rows: [string, (page: Awaited<ReturnType<typeof openPage>>) => void, string][] = [
      ["no store", breakStore, NO_STORE],
      [
        "gone",
        (page) => page.store.remove("theirs"),
        "This transfer is not on your list any more.",
      ],
      [
        "dismissed",
        (page) => page.store.patch("theirs", { status: "dismissed" }),
        "This transfer is not on your list any more.",
      ],
    ];
    for (const [name, change, message] of rows) {
      const page = await openPage({ records: [THEIRS[kind]] });
      const what = `POST /api/polygon/prepare/${kind === "lock" ? "mint" : "release"}`;
      const prepared = page.server.answers[what] as Answer;
      page.server.answers[what] = () => {
        change(page);
        return prepared;
      };
      await page.actions.redeem(THEIRS[kind]);
      assert.equal(page.actions.getProblem()!.message, message, `${kind}, ${name}`);
      assert.deepEqual(page.provider.asked, [], name);
      assert.deepEqual(page.server.posts, [what], name);
      closePage();
    }
  }
});

test("a declined mint says so, even if the store fails meanwhile", async () => {
  const page = await openPage({ records: [THEIRS.lock] });
  page.provider.user.eth_sendTransaction = () => {
    breakStore(page);
    throw DECLINED;
  };
  await page.actions.redeem(THEIRS.lock);
  assert.equal(page.actions.getProblem()!.message, "You declined it in your EVM wallet.");
  // Nobody can take it back then, so it passes by itself.
  assert.ok(isNow(page.store.get("theirs")!.maybe_redeemed));
});

test("a stranger's transfer is not sent once one's own with its number is known", async () => {
  const clash = /has the same number as your own unfinished one.* Finish your own first\.$/;
  for (const kind of ["lock", "burn"] as const) {
    const own = strangersLock({ kind, own: true, from: "", tx_hash: "0c".repeat(32) });
    own.nonce = THEIRS[kind].nonce!;
    // Where the user's time goes: until the call is prepared, and for a release until it is signed.
    for (const at of kind === "lock" ? ["prepare"] : ["prepare", "hub"]) {
      for (const tabs of [1, 2]) {
        const name = `${kind}, ${at}, ${tabs} tabs`;
        const page = await openPage({ locks: new FakeLocks(), records: [THEIRS[kind]] });
        const { wait, go } = pause();
        const what = `POST /api/polygon/prepare/${kind === "lock" ? "mint" : "release"}`;
        const prepared = page.server.answers[what] as Answer;
        if (at === "hub") page.hub.user = wait;
        else
          page.server.answers[what] = async () => {
            await wait();
            return prepared;
          };
        const other = tabs === 2 ? await openPage({ locks: new FakeLocks(), beside: page }) : page;
        const redeeming = page.actions.redeem(THEIRS[kind]);
        await settle();
        assert.deepEqual(page.server.posts, [what], name);

        // It was made on another device, and is on chain now.
        page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [own] }];
        await other.tracker.lookUp();
        assert.equal(page.store.all().length, 2, name);
        go();
        assert.equal(await redeeming, false, name);

        assert.match(page.actions.getProblem()!.message, clash, name);
        assert.deepEqual(page.server.posts, [what], name);
        assert.deepEqual(page.provider.asked, [], name);
        const kept = page.store.get("theirs")!;
        assert.deepEqual([kept.maybe_redeemed, kept.redeem], [undefined, undefined], name);
        closePage();
      }
    }
  }
});

test("a stranger's mint is stopped by what is found while its wallet unlocks or switches", async () => {
  const own = strangersLock({ own: true, from: "", tx_hash: "0c".repeat(32) });
  const clash = /has the same number as your own unfinished one.* Finish your own first\.$/;
  const rows: [string, (page: Awaited<ReturnType<typeof openPage>>) => unknown, RegExp][] = [
    [
      "one's own is found",
      (page) => {
        page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [own] }];
        return page.tracker.lookUp();
      },
      clash,
    ],
    ["it ended", (page) => page.store.patch("theirs", { status: "done" }), /has ended already/],
  ];
  // The first and the last thing that a wallet is asked before it sends.
  for (const at of ["eth_requestAccounts", "eth_getCode"]) {
    for (const before of [undefined, 400]) {
      for (const [name, happens, message] of rows) {
        const about = `${name}, ${at}`;
        const theirs = { ...THEIRS.lock, maybe_redeemed: before };
        const page = await openPage({ locks: new FakeLocks(), records: [theirs] });
        let marked: unknown;
        page.provider.user[at] = () => {
          marked = page.store.get("theirs")!.maybe_redeemed;
          return happens(page);
        };
        assert.equal(await page.actions.redeem(theirs), false, about);
        assert.ok(isNow(marked), about);
        const problem = page.actions.getProblem()!;
        assert.match(problem.message, message, about);
        assert.deepEqual([problem.code, problem.maybeSent], [null, false], about);
        assert.deepEqual(page.provider.sent, [], about);
        const kept = page.store.get("theirs")!;
        assert.deepEqual([kept.maybe_redeemed, kept.redeem], [before, undefined], about);
        closePage();
      }
    }
  }

  // One's own is not held up by that: it can be redeemed whatever else is open.
  const page = await openPage({ records: [readyLock()] });
  page.provider.user.eth_getCode = () => void page.store.patch("the-lock", { status: "done" });
  assert.equal(await page.actions.redeem(readyLock()), true);
});

test("a release is not sent if its transfer changed while the Hub was open", async () => {
  const gone = "This transfer is not on your list any more.";
  const rows: [string, Partial<TransferRecord>, string][] = [
    ["dismissed", { status: "dismissed" }, gone],
    ["ended", { status: "done" }, "This transfer has ended already."],
    ["redeemed", { redeem: { hash: EVM_HASH, sent_at: 5 } }, "The release was sent already."],
  ];
  for (const [name, changes, message] of rows) {
    const page = await openPage({ records: [THEIRS.burn] });
    page.hub.user = () => void page.store.patch("theirs", changes);
    await page.actions.redeem(THEIRS.burn);
    assert.equal(page.actions.getProblem()!.message, message, name);
    assert.deepEqual(page.server.sent("POST /api/polygon/send/release"), [], name);
    assert.equal(page.store.get("theirs")!.maybe_redeemed, undefined, name);
    closePage();
  }
});

test("one's own transfer is not marked: redeeming it twice costs nothing", async () => {
  const page = await openPage({ records: [readyLock(), readyBurn()] });
  const seen: unknown[] = [];
  page.provider.user.eth_sendTransaction = () =>
    void seen.push(page.store.get("the-lock")!.maybe_redeemed);
  page.server.answers["POST /api/polygon/send/release"] = () => {
    seen.push(page.store.get("the-burn")!.maybe_redeemed);
    return [200, {}];
  };
  await page.actions.redeem(readyLock());
  await page.actions.redeem(readyBurn());
  assert.deepEqual(seen, [undefined, undefined]);
});

test("an account that is disconnected right after the click does not confuse the search", async () => {
  const page = await openPage({ locks: new FakeLocks(), records: [THEIRS.lock] });
  const redeeming = page.actions.redeem(THEIRS.lock);
  page.session.disconnectNimiq();
  await redeeming;
  assert.equal(page.actions.getProblem(), null);
  const { query } = page.server.asked.find(({ what }) => what === "GET /api/polygon/transfers")!;
  assert.deepEqual(query, { nimiq: SAVINGS, evm: METAMASK });
});

// ── Off the list ───────────────────────────────────────────────────────

test("a dismissed transfer is kept if it has a hash, and one that must stay stays", async () => {
  const page = await openPage({
    records: [
      burn({ id: "unsure", hash: null }),
      burn({ id: "gone" }),
      readyBurn({ id: "ready" }),
      readyLock({ id: "theirs", foreign: true }),
      lock({ id: "sent" }),
    ],
  });
  for (const record of page.store.all()) await page.actions.dismiss(record);
  assert.deepEqual(Object.fromEntries(page.store.all().map(({ id, status }) => [id, status])), {
    gone: "dismissed",
    ready: "open",
    theirs: "dismissed",
    sent: "open",
  });
  assert.ok(isNow(page.store.get("gone")!.finished_at));
  assert.equal(page.actions.getProblem(), null);
});

test("a transfer is not dismissed while a wallet is asked about one like it", async () => {
  const page = await openPage({ locks: new FakeLocks() });
  page.provider.user.eth_sendTransaction = forever;
  void page.actions.burn("1", []);
  await settle();
  page.told.length = 0;
  const [record] = page.store.all();
  await page.actions.dismiss(record!);
  assert.equal(page.store.get(record!.id)!.status, "open");
  const message = "A wallet is still asking you about a transfer like this. Answer it there first.";
  const problem = { during: "dismiss", code: null, message, maybeSent: false, id: record!.id };
  assert.deepEqual(page.actions.getProblem(), problem);
  // The wallet is still asked, and it was not the dismissal that made the page busy.
  assert.deepEqual(page.told, [{ busy: "burn", problem: message }]);
});

test("a dismissal that succeeds clears the problem of one that failed, and no other", async () => {
  const page = await openPage({ records: [burn({ hash: null }), burn({ id: "second" })] });
  const [first, second] = page.store.all();
  const mend = breakStore(page);
  await page.actions.dismiss(first!);
  assert.equal(page.actions.getProblem()!.during, "dismiss");
  mend();
  page.told.length = 0;
  await page.actions.dismiss(first!);
  assert.equal(page.actions.getProblem(), null);
  assert.deepEqual(page.told, [{ busy: null, problem: null }]);

  // Nor does that of another transfer.
  page.store.add(first!);
  const again = breakStore(page);
  await page.actions.dismiss(first!);
  again();
  page.store.add(burn({ id: "third", hash: null }));
  await page.actions.dismiss(page.store.get("third")!);
  assert.equal(page.store.get("third"), null);
  assert.equal(page.actions.getProblem()!.id, first!.id);
  await page.actions.dismiss(first!);
  assert.equal(page.actions.getProblem(), null);

  // One of a wallet stays until something else is asked for.
  page.hub.user = fail(new Error("Odd."));
  await page.actions.connectNimiq();
  await page.actions.dismiss(second!);
  assert.equal(page.store.get("second")!.status, "dismissed");
  assert.equal(page.actions.getProblem()!.message, "Odd.");
});

test("a dismissal never rejects, and needs no address", async () => {
  // As an old page may have left it.
  const old = burn({ hash: null, nimiq: undefined });
  const page = await openPage({ locks: new FakeLocks(), records: [old] });
  const write = page.storage.setItem;
  page.storage.setItem = fail(new Error("QuotaExceededError"));
  await page.actions.dismiss(old);
  assert.equal(page.actions.getProblem()!.message, NO_STORE);
  assert.equal(page.store.all().length, 1);
  await settle();

  page.storage.setItem = write;
  await page.actions.dismiss(old);
  assert.deepEqual(page.store.all(), []);
});

// ── By hash ────────────────────────────────────────────────────────────

test("a transfer is found by its hash, and whose it is", async () => {
  const page = await openPage();
  page.server.answers["GET /api/polygon/locks/"] = [200, { phase: "mintable", ...FOUND }];
  const id = await page.actions.find("lock", ` 0x${HASH.toUpperCase()} `);
  assert.deepEqual(page.shown, []);
  const { created_at: created, ...record } = page.store.get(id)!;
  assert.ok(isNow(created));
  assert.deepEqual(record, {
    id,
    kind: "lock",
    status: "open",
    times: {},
    hash: HASH,
    nonce: 7,
    amount_luna: 5,
    nimiq: SAVINGS,
    evm: METAMASK,
    foreign: false,
    sent: true,
    seen: true,
    state: { phase: "mintable", ...FOUND },
  });

  // Known by now.
  page.server.asked = [];
  assert.equal(await page.actions.find("lock", HASH), id);
  assert.deepEqual(page.server.asked, []);
  closePage();

  const burns = await openPage();
  burns.server.answers["GET /api/polygon/burns/"] = [
    200,
    { phase: "releasable", burner: STRANGER_EVM, target: SAVINGS, nonce: 4, amount_luna: 6 },
  ];
  const burnId = await burns.actions.find("burn", HASH);
  assert.deepEqual(burns.server.asked[0]!.query, { target: SAVINGS });
  const theirs = burns.store.get(burnId)!;
  assert.deepEqual(
    [theirs.nimiq, theirs.evm, theirs.foreign, theirs.amount_luna],
    [SAVINGS, STRANGER_EVM, true, 6],
  );
});

/** The first request for `what` waits for `go`; those after it are answered at once. */
function holdFirst({ server }: Awaited<ReturnType<typeof openPage>>, what: string, answer: Answer) {
  const { wait, go } = pause();
  let first = true;
  server.answers[what] = async () => {
    if (first) {
      first = false;
      await wait();
    }
    return answer;
  };
  return go;
}

const THEIRS_ON_CHAIN: Answer = [
  200,
  { phase: "mintable", ...FOUND, sender: STRANGER, head: 41_208_605, mintable_at: 41_208_420 },
];

test("a look at the chain does not write over what another tab did meanwhile", async () => {
  const off = { ...THEIRS.lock, status: "dismissed", finished_at: 5 } as const;
  const page = await openPage({ locks: new FakeLocks(), records: [off] });
  const go = holdFirst(page, "GET /api/polygon/locks/", THEIRS_ON_CHAIN);
  const finding = page.actions.find("lock", off.hash!);
  await settle();

  // The other tab takes the same one, and mints it.
  const other = await openPage({ locks: new FakeLocks(), beside: page });
  await other.actions.take(strangersLock({ tx_hash: off.hash! }));
  await other.actions.redeem(other.store.get("theirs")!);
  await settle();
  const minted = other.store.get("theirs")!;
  assert.equal(minted.redeem!.hash, EVM_HASH);

  go();
  assert.equal(await finding, "theirs");
  assert.deepEqual(page.store.all(), [minted]);
  assert.deepEqual(page.shown, []);
  await page.actions.dismiss(page.store.get("theirs")!);
  assert.equal(page.store.get("theirs")!.status, "open");
});

test("a transfer that is found on chain while its hash is looked up is listed once", async () => {
  // Whatever the answer about the hash is: the record knows better.
  for (const answer of [
    [200, { phase: "mintable", ...FOUND }],
    [200, { phase: "unknown", head: 9 }],
  ] as Answer[]) {
    const page = await openPage();
    const go = holdFirst(page, "GET /api/polygon/locks/", answer);
    const finding = page.actions.find("lock", HASH);
    await settle();
    const own = strangersLock({ own: true, from: SAVINGS, tx_hash: HASH });
    page.server.answers["GET /api/polygon/transfers"] = [200, { transfers: [own] }];
    await page.tracker.lookUp();
    const [known] = page.store.all();
    assert.equal(known!.hash, HASH);
    go();
    assert.equal(await finding, known!.id);
    assert.equal(page.store.all().length, 1);
    assert.deepEqual(page.shown, []);
    closePage();
  }
});

test("a transfer that was off the list is only opened again", async () => {
  const before = {
    ...THEIRS.lock,
    status: "dismissed",
    finished_at: 900,
    created_at: 100,
    times: { mint_sign: 200 },
    late: ["mint_sign"],
    redeem: { hash: "0d".repeat(32), sent_at: 300 },
    maybe_redeemed: 400,
    error: "Before.",
    state: { phase: "final", head: 5 } as TransferRecord["state"],
    state_at: 250,
  } as const;
  const page = await openPage({ records: [{ ...before, late: [...before.late] }] });
  page.server.answers["GET /api/polygon/locks/"] = THEIRS_ON_CHAIN;
  await page.actions.take(strangersLock({ tx_hash: before.hash! }));
  const after = page.store.get("theirs")!;
  assert.deepEqual([after.status, after.finished_at, after.error], ["open", null, null]);
  for (const key of [
    "redeem",
    "maybe_redeemed",
    "created_at",
    "nimiq",
    "evm",
    "foreign",
  ] as const) {
    assert.deepEqual(after[key], before[key], key);
  }
  assert.equal(after.times!.mint_sign, 200);
  assert.ok(after.late!.includes("mint_sign"));
  // What the chain says is new, and from now.
  assert.equal(after.state!.phase, "mintable");
  assert.ok(isNow(after.state_at));
  assert.equal(page.store.all().length, 1);
  closePage();

  // An old record may lack its addresses, and could not be redeemed without.
  const { evm: _, nonce: __, ...old } = before;
  const bare = await openPage({ records: [{ ...old, late: [] }] });
  bare.server.answers["GET /api/polygon/locks/"] = THEIRS_ON_CHAIN;
  await bare.actions.take(strangersLock({ tx_hash: before.hash! }));
  const filled = bare.store.get("theirs")!;
  assert.deepEqual([filled.evm, filled.nonce, filled.nimiq], [METAMASK, 7, STRANGER]);
});

test("what a transfer is comes from the chain, not from a record with its hash", async () => {
  const said = { phase: "releasable", burner: METAMASK, target: SAVINGS, nonce: 5, amount_luna: 6 };
  const wrong = { evm: STRANGER_EVM, nonce: 1, amount_luna: 2 };
  const off = { id: "known", hash: HASH, status: "dismissed" } as const;
  const page = await openPage({ records: [burn({ ...off, ...wrong })] });
  page.server.answers["GET /api/polygon/burns/"] = [200, said];
  assert.equal(await page.actions.find("burn", HASH), "known");
  const { evm, nimiq, nonce, amount_luna: luna, foreign, status } = page.store.get("known")!;
  assert.deepEqual([evm, nimiq, nonce, luna], [METAMASK, SAVINGS, 5, 6]);
  assert.deepEqual([foreign, status], [false, "open"]);
});

test("a known record with that hash, but for another address, is another transfer", async () => {
  // The wallet of a contract can burn for several addresses in one transaction.
  const said = { phase: "releasable", burner: METAMASK, target: SAVINGS, nonce: 5, amount_luna: 6 };
  for (const status of ["open", "done", "dismissed"] as const) {
    const other = burn({ id: "other", hash: HASH, nimiq: STRANGER, nonce: 1, status });
    const page = await openPage({ records: [other] });
    page.server.answers["GET /api/polygon/burns/"] = [200, said];
    const id = await page.actions.find("burn", HASH);
    assert.notEqual(id, "other", status);
    assert.deepEqual(page.shown, [], status);
    assert.deepEqual(page.store.get("other"), { ...other, times: {} }, status);
    const { nimiq, nonce, amount_luna: luna } = page.store.get(id)!;
    assert.deepEqual([nimiq, nonce, luna], [SAVINGS, 5, 6], status);

    // Both are on the list now, and the one for this address is meant.
    page.server.asked = [];
    assert.equal(await page.actions.find("burn", HASH), id, status);
    assert.deepEqual(page.server.asked, [], status);
    closePage();
  }
});

test("a transfer taken on by another account of the user is a stranger's, and the other way round", async () => {
  for (const [was, sender] of [
    [false, STRANGER],
    [true, SAVINGS],
  ] as const) {
    const off = { ...THEIRS.lock, foreign: was, status: "dismissed" } as const;
    const page = await openPage({ records: [off] });
    page.server.answers["GET /api/polygon/locks/"] = [200, { phase: "mintable", ...FOUND, sender }];
    await page.actions.find("lock", off.hash!);
    assert.equal(page.store.get("theirs")!.foreign, !was);
    closePage();
  }
});

test("a hash that leads to nothing says why, to the one who asked", async () => {
  const strangers = { ...FOUND, sender: STRANGER };
  const rows: [string, string, unknown, RegExp][] = [
    ["nothing", " ", {}, /^Error: Enter the transaction hash first\.$/],
    ["no hash", "xyz", {}, /A transaction hash is 64 hex characters\./],
    ["not on chain", HASH, { phase: "unknown" }, /not on chain, or not yet\./],
    ["redeemed", HASH, { phase: "redeemed", ...FOUND }, /redeemed already\./],
    [
      "for another account",
      HASH,
      { phase: "mintable", ...FOUND, destination: STRANGER_EVM },
      /^Error: Only 0x51D2c7A90b3E4f8861aD05C2e97B3f64A81d07Fe can mint this\./,
    ],
    ["of one's own number", HASH, { phase: "mintable", ...strangers }, /Finish your own first\./],
  ];
  for (const [name, hash, state, reason] of rows) {
    const records = name === "of one's own number" ? [lock()] : [];
    const page = await openPage({ records });
    page.server.answers["GET /api/polygon/locks/"] = [200, state];
    await assert.rejects(page.actions.find("lock", hash), reason, name);
    assert.equal(page.actions.getProblem(), null, name);
    assert.equal(page.actions.getBusy(), null, name);
    assert.equal(page.store.all().length, records.length, name);
    assert.deepEqual(page.shown, [], name);
    closePage();
  }
});

test("a stranger's transfer is taken on from the list, or the page says why not", async () => {
  const page = await openPage();
  const theirs = strangersLock();
  page.server.answers["GET /api/polygon/transfers"] = [
    200,
    { transfers: [theirs, strangersLock({ tx_hash: "f3".repeat(32), next: false })] },
  ];
  await page.tracker.lookUp();
  assert.deepEqual(page.tracker.foreignTransfers()[0], theirs);

  await page.actions.take(theirs);
  const problem = page.actions.getProblem()!;
  assert.equal(problem.during, "find");
  assert.equal(problem.message, "That transaction is not on chain, or not yet.");

  page.server.answers["GET /api/polygon/locks/"] = [
    200,
    { phase: "mintable", ...FOUND, sender: STRANGER },
  ];
  await page.actions.take(theirs);
  const [record] = page.store.all();
  assert.equal(record!.foreign, true);
  assert.equal(record!.hash, theirs.tx_hash);
  assert.deepEqual(page.shown, [record!.id]);
});
