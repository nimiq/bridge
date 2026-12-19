import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { clockTime, comeBack, duration } from "../../frontend/src/format.ts";
import { applyState, REDEEM, redeemFailed, stampSteps } from "../../frontend/src/progress.ts";
import type { Chain, Kind, LockState, Session, TransferRecord } from "../../frontend/src/types.ts";
import {
  stateOf,
  transferView,
  type During,
  type Input,
  type RecordState,
  type View,
} from "../../frontend/src/view.ts";
import type { WalletCode } from "../../frontend/src/wallets.ts";
import {
  at,
  burn,
  CONFIG,
  crossingBurn,
  crossingLock,
  doneBurn,
  doneLock,
  ETHEREUM,
  input,
  lock,
  LOCK_HEIGHTS,
  LONG_HEIGHTS,
  longLock,
  look,
  METAMASK,
  MINT_HASH,
  NOW,
  readyBurn,
  readyLock,
  RELEASE_HASH,
  SAVINGS,
  STRANGER,
  STRANGER_EVM,
  strangersBurn,
  strangersLock,
  timesOf,
  unclearError,
} from "./view-fixtures.ts";
import {
  alarm,
  ATTENTION,
  BOTH,
  BUSY,
  CODES,
  CONNECTED,
  DURING,
  effects,
  ELSE,
  FOREIGN_WORDS,
  isUnkept,
  HUB_BLOCKED,
  labels,
  NO_EVM,
  NO_GAS,
  NO_NIMIQ,
  NOBODY,
  OTHER_NETWORK,
  READING,
  REFUSED,
  UNNAMED,
  wordsOf,
  WRONG_NETWORK,
} from "./view-helpers.ts";

// ── The states of a transfer that exists ─────────────────────────────

const show = (selected: TransferRecord, changes: Partial<Input> = {}) =>
  transferView(input({ selected, records: [selected], ...changes }));

const steps = (view: View, name: Chain) =>
  view[name].steps.map(({ label, detail, from, to }) => [
    detail ? `${label} ${detail}` : label,
    from === null ? null : to === null ? "counts" : to - from,
  ]);

const retryLock = () => readyLock({ error: redeemFailed("lock") });

const retryBurn = () => readyBurn({ error: redeemFailed("burn") });

const MINTING = { hash: MINT_HASH, sent_at: NOW - 10 };

const STUCK = { hash: MINT_HASH, sent_at: NOW - 91 };

const unclearLock = (changes: Partial<TransferRecord> = {}) =>
  doneLock({ status: "contested", error: unclearError("lock", 7), ...changes });

const unclearBurn = (changes: Partial<TransferRecord> = {}) =>
  doneBurn({ status: "contested", error: unclearError("burn", 4), ...changes });

const LOCK_FAILED = "The lock failed on Nimiq. No NIM was locked.";

const BURN_FAILED = "The burn failed. No wNIM was burned.";

const failedLock = () => lock({ status: "failed", error: LOCK_FAILED, finished_at: NOW });

const failedBurn = () => burn({ status: "failed", error: BURN_FAILED, finished_at: NOW });

const GIVEN_UP =
  "Another lock to the same address has taken the number of this one, so it was not sent " +
  "again. It closes by itself once it can no longer be included.";

test("every record has its state", () => {
  const rows: [TransferRecord, RecordState][] = [
    [lock({ sent: false }), "again"],
    [burn({ hash: null }), "unsure"],
    [at(lock(), "included"), "crossing"],
    [at(lock(), "final", { head: 0, mintable_at: 34_800, provable_until: 121_200 }), "long"],
    [at(lock(), "mintable"), "ready"],
    [at(lock({ error: "The mint failed. Your funds are safe: try again." }), "mintable"), "retry"],
    [at(lock({ redeem: { hash: "c1", sent_at: NOW } }), "mintable"), "redeeming"],
    [lock({ status: "done" }), "done"],
    [lock({ status: "contested" }), "unclear"],
    [lock({ status: "failed" }), "failed"],

    [lock(), "crossing"],
    [at(lock(), "unknown", { head: 1 }), "crossing"],
    // Sent more than two minutes ago, and Nimiq does not know it.
    [lock({ created_at: NOW - 121 }), "again"],
    [crossingLock(), "crossing"],
    [longLock(), "long"],
    [at(lock({ redeem: STUCK }), "mintable"), "redeeming"],
    [at(burn(), "unknown"), "crossing"],
    [at(burn(), "pending"), "crossing"],
    [at(burn(), "confirmed"), "crossing"],
    [at(burn(), "final"), "crossing"],
    [at(burn(), "proven"), "crossing"],
    [at(burn(), "releasable"), "ready"],
    [retryBurn(), "retry"],
    [readyBurn({ redeem: { hash: "c1", sent_at: NOW } }), "redeeming"],
    // Redeemed, perhaps by the transaction from here: the receipt will say.
    [at(lock({ redeem: MINTING }), "redeemed", { contested: true }), "redeeming"],
    [burn({ status: "done" }), "done"],
    [burn({ status: "contested" }), "unclear"],
    [burn({ status: "failed" }), "failed"],
  ];
  for (const [record, state] of rows) {
    assert.equal(stateOf(record, NOW), state, JSON.stringify(record));
    assert.equal(show(record).state, state);
  }
});

test("each state looks as the spec's table says", () => {
  // Lean and active side, the sign, and what is sent and received: label, look, size, red or not.
  type Number = [string, string, string, boolean];
  const rows: [TransferRecord, string, string, string, string, Number, Number][] = [
    [
      lock({ sent: false }),
      "nimiq",
      "nimiq",
      "unclear",
      "Unclear",
      ["Maybe not sent, in NIM", "outline", "big", true],
      ["Not on its way yet, in wNIM", "muted", "small", false],
    ],
    [
      burn({ hash: null }),
      "evm",
      "evm",
      "unclear",
      "Unclear",
      ["Maybe not sent, in wNIM", "outline", "big", true],
      ["Not on its way yet, in NIM", "muted", "small", false],
    ],
    [
      crossingLock(),
      "even",
      "both",
      "to-evm",
      "Crossing",
      ["Locked, in NIM", "muted", "mid", false],
      ["On its way, in wNIM", "outline", "mid", false],
    ],
    [
      crossingBurn(),
      "even",
      "both",
      "to-nimiq",
      "Crossing",
      ["Burned, in wNIM", "muted", "mid", false],
      ["On its way, in NIM", "outline", "mid", false],
    ],
    [
      longLock(),
      "even",
      "both",
      "to-evm",
      "Crossing",
      ["Locked, in NIM", "muted", "mid", false],
      ["On its way, in wNIM", "outline", "mid", false],
    ],
    [
      readyLock(),
      "evm",
      "evm",
      "done",
      "Crossed",
      ["Locked, in NIM", "muted", "small", false],
      ["Ready to mint, in wNIM", "plain", "big", false],
    ],
    [
      readyBurn(),
      "nimiq",
      "nimiq",
      "done",
      "Crossed",
      ["Burned, in wNIM", "muted", "small", false],
      ["Ready to release, in NIM", "plain", "big", false],
    ],
    [
      retryLock(),
      "evm",
      "evm",
      "failed",
      "The mint failed",
      ["Locked, in NIM", "muted", "small", false],
      ["Not minted yet, in wNIM", "plain", "big", true],
    ],
    [
      retryBurn(),
      "nimiq",
      "nimiq",
      "failed",
      "The release failed",
      ["Burned, in wNIM", "muted", "small", false],
      ["Not released yet, in NIM", "plain", "big", true],
    ],
    [
      readyLock({ redeem: MINTING }),
      "evm",
      "evm",
      "done",
      "Crossed",
      ["Locked, in NIM", "muted", "small", false],
      ["Being minted, in wNIM", "outline", "big", false],
    ],
    [
      readyBurn({ redeem: MINTING }),
      "nimiq",
      "nimiq",
      "done",
      "Crossed",
      ["Burned, in wNIM", "muted", "small", false],
      ["Being released, in NIM", "outline", "big", false],
    ],
    [
      doneLock(),
      "evm-done",
      "evm",
      "done",
      "Crossed",
      ["Locked, in NIM", "muted", "small", false],
      ["You received, in wNIM", "plain", "big", false],
    ],
    [
      doneBurn(),
      "nimiq-done",
      "nimiq",
      "done",
      "Crossed",
      ["Burned, in wNIM", "muted", "small", false],
      ["You received, in NIM", "plain", "big", false],
    ],
    [
      unclearLock(),
      "even",
      "evm",
      "unclear",
      "Outcome unclear",
      ["Locked, in NIM", "muted", "mid", false],
      ["Unclear if it arrived, in wNIM", "outline", "mid", true],
    ],
    [
      unclearBurn(),
      "even",
      "nimiq",
      "unclear",
      "Outcome unclear",
      ["Burned, in wNIM", "muted", "mid", false],
      ["Unclear if it arrived, in NIM", "outline", "mid", true],
    ],
    [
      failedLock(),
      "nimiq",
      "nimiq",
      "failed",
      "The lock failed",
      ["Not locked, in NIM", "plain", "big", true],
      ["Nothing to mint, in wNIM", "muted", "small", false],
    ],
    [
      failedBurn(),
      "evm",
      "evm",
      "failed",
      "The burn failed",
      ["Not burned, in wNIM", "plain", "big", true],
      ["Nothing to release, in NIM", "muted", "small", false],
    ],
  ];
  for (const [record, lean, active, kind, label, sent, received] of rows) {
    const view = show(record);
    const name = `${view.state} of a ${record.kind}`;
    assert.deepEqual([view.lean, view.active], [lean, active], name);
    assert.deepEqual(view.border, { kind, label }, name);
    const [from, to] = record.kind === "lock" ? [view.nimiq, view.evm] : [view.evm, view.nimiq];
    const look = ({ number }: View["nimiq"]) => [
      number.label,
      number.look,
      number.size,
      number.alarm,
    ];
    assert.deepEqual([look(from), look(to)], [sent, received], name);
    const amount = record.kind === "lock" ? "12,500" : "2,500";
    assert.deepEqual([from.number.text, to.number.text], [amount, amount], name);
    assert.deepEqual([from.number.error, to.number.error], [null, null], name);
  }
});

test("a lock that crosses, down to the last field", () => {
  const start = NOW - 251;
  assert.deepEqual(show(crossingLock()), {
    state: "crossing",
    lean: "even",
    active: "both",
    border: { kind: "to-evm", label: "Crossing" },
    id: "the-lock",
    announcement: "Crossing. On its way, in wNIM: 12,500.",
    busy: false,
    nimiq: {
      account: {
        name: "Savings",
        address: "NQ07 K3TB … T2GY",
        text: "Savings, NQ07 K3TB … T2GY",
        title: `Savings, ${SAVINGS}`,
        balance: "48,250.5 NIM",
        hint: null,
      },
      number: {
        label: "Locked, in NIM",
        text: "12,500",
        look: "muted",
        size: "mid",
        alarm: false,
        error: null,
        invalid: false,
        placeholder: null,
      },
      summary: null,
      underway: null,
      heading: null,
      strong: null,
      bold: null,
      texts: [],
      textsFirst: false,
      connects: false,
      steps: [
        {
          key: "lock_sign",
          label: "You signed the lock",
          detail: null,
          from: start,
          to: start + 21,
        },
        {
          key: "lock_include",
          label: "Nimiq included it",
          detail: "in block 41,208,377",
          from: start + 21,
          to: start + 23,
        },
        {
          key: "lock_final",
          label: "Final",
          detail: "in block 41,208,420",
          from: start + 23,
          to: start + 66,
        },
        {
          key: "lock_relay",
          label: "The relayer proves it to Polygon",
          detail: null,
          from: start + 66,
          to: null,
        },
      ],
      check: null,
      buttons: [],
    },
    evm: {
      account: {
        name: "MetaMask",
        address: "0x7c4E … 91aB",
        text: "MetaMask, 0x7c4E … 91aB",
        title: `MetaMask, ${METAMASK}`,
        balance: "3,000 wNIM and 2.4183 POL for gas",
        hint: "Switch accounts in MetaMask. This page follows.",
      },
      number: {
        label: "On its way, in wNIM",
        text: "12,500",
        look: "outline",
        size: "mid",
        alarm: false,
        error: null,
        invalid: false,
        placeholder: null,
      },
      summary: null,
      underway: {
        step: {
          key: "lock_relay",
          label: "The relayer proves it to Polygon",
          detail: null,
          from: start + 66,
          to: null,
        },
        texts: [
          "Not yet. The relayer can take up to a minute. " +
            "You can close this page and finish later.",
        ],
      },
      heading: null,
      strong: null,
      bold: null,
      texts: [
        "Not yet. The relayer can take up to a minute. " +
          "You can close this page and finish later.",
      ],
      textsFirst: false,
      connects: false,
      steps: [],
      check: null,
      buttons: [
        { label: "Mint wNIM", look: "later", does: null },
        { label: "Burn wNIM meanwhile", look: "plain", does: "meanwhile" },
      ],
    },
    strips: [],
  });
});

test("a screen reader hears where a transfer is, on the side that matters", () => {
  const rows: [TransferRecord, string][] = [
    [lock({ sent: false }), "Unclear. Maybe not sent, in NIM: 12,500."],
    [readyLock(), "Crossed. Ready to mint, in wNIM: 12,500."],
    [doneLock(), "Crossed. You received, in wNIM: 12,500."],
    [doneBurn(), "Crossed. You received, in NIM: 2,500."],
    [failedBurn(), "The burn failed. Not burned, in wNIM: 2,500."],
  ];
  for (const [record, heard] of rows) assert.equal(show(record).announcement, heard);
  // What is there to press has changed, though it is the same state.
  const minting = "Crossed. Being minted, in wNIM: 12,500.";
  assert.equal(show(readyLock({ redeem: MINTING })).announcement, minting);
  assert.equal(
    show(readyLock({ redeem: STUCK })).announcement,
    `${minting} The mint is taking long. You can safely try it again.`,
  );
  assert.equal(
    show(readyBurn({ redeem: STUCK })).announcement,
    "Crossed. Being released, in NIM: 2,500. The release is taking long. You can safely try it again.",
  );
  const problem = { during: "mint", code: "evm-declined", message: "", maybeSent: false } as const;
  assert.equal(
    show(readyLock(), { problem }).announcement,
    "Crossed. Ready to mint, in wNIM: 12,500. Nothing was minted. You declined it in MetaMask.",
  );
});

// ── The steps ────────────────────────────────────────────────────────

test("the steps stand on the side the transfer left", () => {
  const crossing = show(crossingLock());
  assert.deepEqual(steps(crossing, "nimiq"), [
    ["You signed the lock", 21],
    ["Nimiq included it in block 41,208,377", 2],
    ["Final in block 41,208,420", 43],
    ["The relayer proves it to Polygon", "counts"],
  ]);
  assert.deepEqual(crossing.evm.steps, []);

  const crossed = [
    ["You signed the lock", 21],
    ["Nimiq included it in block 41,208,377", 2],
    ["Final in block 41,208,420", 43],
    ["The relayer proved it to Polygon", 372],
  ];
  for (const record of [readyLock(), retryLock(), readyLock({ redeem: MINTING }), unclearLock()]) {
    const view = show(record);
    assert.deepEqual(steps(view, "nimiq"), crossed, view.state);
    assert.deepEqual(view.evm.steps, [], view.state);
  }
  assert.deepEqual(steps(show(doneLock()), "nimiq"), [
    ["Crossed", 438],
    ["Minted", 44],
  ]);

  const burning = show(crossingBurn());
  assert.deepEqual(steps(burning, "evm"), [
    ["You signed the burn", 18],
    ["Polygon included it in block 80,114,506", 6],
    ["Final on Polygon", 210],
    ["The relayer proves it to Nimiq", "counts"],
  ]);
  assert.deepEqual(burning.nimiq.steps, []);
  assert.deepEqual(steps(show(readyBurn()), "evm")[3], ["The relayer proved it to Nimiq", 465]);
  assert.deepEqual(steps(show(doneBurn()), "evm"), [
    ["Crossed", 699],
    ["Released", 41],
  ]);
});

test("the open step is the last one, whichever it is", () => {
  const signed = { times: timesOf("lock", [21], 5) };
  assert.deepEqual(steps(show(lock(signed)), "nimiq"), [
    ["You signed the lock", 21],
    ["Nimiq includes it", "counts"],
  ]);
  const included = at(lock({ times: timesOf("lock", [21, 2], 5) }), "included", LOCK_HEIGHTS);
  assert.deepEqual(steps(show(included), "nimiq"), [
    ["You signed the lock", 21],
    ["Nimiq included it in block 41,208,377", 2],
    ["Nimiq makes it final", "counts"],
  ]);
  const pending = at(burn({ times: timesOf("burn", [18], 5) }), "pending");
  assert.deepEqual(steps(show(pending), "evm"), [
    ["You signed the burn", 18],
    ["Polygon includes it", "counts"],
  ]);
  const confirmed = at(burn({ times: timesOf("burn", [18, 6], 5) }), "confirmed", {
    block_number: 80_114_506,
  });
  assert.deepEqual(steps(show(confirmed), "evm"), [
    ["You signed the burn", 18],
    ["Polygon included it in block 80,114,506", 6],
    ["Polygon makes it final", "counts"],
  ]);
  // Hours away from the proof, nothing is going on.
  assert.deepEqual(steps(show(longLock()), "nimiq"), [
    ["You signed the lock", 21],
    ["Nimiq included it in block 41,208,377", 2],
    ["Final in block 41,208,420", 43],
  ]);
  // What did not happen, or is not known to have, has no steps.
  for (const record of [lock({ sent: false }), burn({ hash: null }), failedLock(), failedBurn()]) {
    const view = show(record);
    assert.deepEqual([view.nimiq.steps, view.evm.steps], [[], []], view.state);
  }
});

test("the open step is also said where the transfer is going, for phones", () => {
  for (const [record, from, to] of [
    [crossingLock(), "nimiq", "evm"],
    [crossingBurn(), "evm", "nimiq"],
  ] as const) {
    const view = show(record);
    assert.ok(view[to].underway);
    assert.deepEqual(view[to].underway!.step, view[from].steps.at(-1));
    assert.deepEqual(view[to].underway!.texts, view[to].texts);
    assert.equal(view[from].underway, null);

    // What is said about connecting belongs to its button, and not to the step.
    for (const phone of [false, true]) {
      const off = show(record, { phone, session: NOBODY });
      const { texts, underway } = off[to];
      assert.equal(texts.length, 2);
      assert.match(texts[0]!, /up to a minute/i);
      assert.deepEqual(underway!.texts, texts.slice(0, 1));
    }
  }
  // Nothing is going on while it waits for hours, nor once it has crossed.
  for (const record of [longLock(), readyLock(), retryBurn(), doneLock(), unclearLock()]) {
    const { nimiq, evm } = show(record);
    assert.deepEqual([nimiq.underway, evm.underway], [null, null]);
  }
});

test("a phone's steps have no block numbers", () => {
  assert.deepEqual(steps(show(crossingLock(), { phone: true }), "nimiq"), [
    ["You signed the lock", 21],
    ["Nimiq included it", 2],
    ["Final on Nimiq", 43],
    ["The relayer proves it to Polygon", "counts"],
  ]);
  assert.deepEqual(steps(show(crossingBurn(), { phone: true }), "evm"), [
    ["You signed the burn", 18],
    ["Polygon included it", 6],
    ["Final on Polygon", 210],
    ["The relayer proves it to Nimiq", "counts"],
  ]);
});

test("a time that is not known is none, and never counts", () => {
  // Found on chain by another device, while the relayer was at it.
  const found = at(lock({ signed: undefined, times: { lock_relay: NOW - 30 } }), "final", {
    ...LOCK_HEIGHTS,
  });
  assert.deepEqual(steps(show(found), "nimiq"), [
    ["You signed the lock", null],
    ["Nimiq included it in block 41,208,377", null],
    ["Final in block 41,208,420", null],
    ["The relayer proves it to Polygon", "counts"],
  ]);
  for (const step of show(found).nimiq.steps.slice(0, 3)) {
    assert.deepEqual([step.from, step.to], [null, null], step.key);
  }
  // A step that came and went between two looks at the chains: the one before it ended nobody
  // knows when.
  const { lock_include: _, ...times } = crossingLock().times!;
  assert.deepEqual(steps(show(crossingLock({ times })), "nimiq"), [
    ["You signed the lock", null],
    ["Nimiq included it in block 41,208,377", null],
    ["Final in block 41,208,420", 43],
    ["The relayer proves it to Polygon", "counts"],
  ]);
  // Records of the page before this one have no times, and old ones no end.
  for (const changes of [{ times: undefined }, { times: {} }, { finished_at: undefined }]) {
    const view = show(doneLock(changes));
    const minted = view.nimiq.steps[1]!;
    assert.deepEqual([minted.label, minted.from, minted.to], ["Minted", null, null]);
    assert.deepEqual(view.evm.texts, ["Completed."]);
  }
  assert.deepEqual(steps(show(doneLock({ times: {} })), "nimiq"), [
    ["Crossed", null],
    ["Minted", null],
  ]);
  // It was minted before this browser saw that it had crossed.
  const { mint_sign: crossed, ...rest } = doneLock().times!;
  const quick = show(doneLock({ times: { ...rest, mint_confirm: crossed! } }));
  assert.deepEqual(steps(quick, "nimiq"), [
    ["Crossed", null],
    ["Minted", null],
  ]);
  assert.deepEqual(quick.evm.texts, ["Completed in 8:02."]);
  // The end of the transfer is not that of the relayer's step.
  assert.deepEqual(steps(show(unclearLock({ times: rest })), "nimiq")[3], [
    "The relayer proved it to Polygon",
    null,
  ]);
  // Nor do times that make no sense.
  const odd = { lock_sign: NOW, lock_include: NOW - 5, lock_final: "soon", lock_relay: null };
  const broken = crossingLock({ times: odd as unknown as Record<string, number> });
  assert.deepEqual(steps(show(broken), "nimiq"), [
    ["You signed the lock", null],
    ["Nimiq included it in block 41,208,377", null],
    ["Final in block 41,208,420", null],
    ["The relayer proves it to Polygon", null],
  ]);
});

// ── Times that this browser saw, or did not ──────────────────────────

/** When the lock or burn of the next tests gets to each phase, in seconds from its signature. */
const COURSE: Record<Kind, [number, string][]> = {
  lock: [
    [0, "unknown"],
    [12.4, "included"],
    [55.1, "final"],
    [431.8, "mintable"],
  ],
  burn: [
    [0, "pending"],
    [9.3, "confirmed"],
    [219.6, "final"],
    [684.2, "releasable"],
  ],
};
const SIGNED = NOW + 0.83;
const made = (kind: Kind): TransferRecord =>
  (kind === "lock" ? lock : burn)({ created_at: SIGNED, times: { [`${kind}_sign`]: SIGNED } });
/** What the server says of it `after` seconds. */
const answer = (kind: Kind, after: number) => {
  const phase = COURSE[kind].findLast(([begins]) => begins <= after)![1];
  return kind === "lock" ? { phase, ...LOCK_HEIGHTS } : { phase, block_number: 80_114_506 };
};
/** The page asks every `every` seconds, from `from` to `to`. */
function watch(record: TransferRecord, from: number, to: number, every = 5.37): TransferRecord {
  for (let after = from; after <= to; after += every) {
    record = look(record, answer(record.kind, after), SIGNED + after);
  }
  return record;
}
/** The second half is sent `after` seconds, as the page keeps it, and noticed `later`. */
function redeemed(record: TransferRecord, after: number, later: number): TransferRecord {
  const now = SIGNED + after;
  const sent = { ...record, redeem: { hash: MINT_HASH, sent_at: now } };
  const kept = { ...sent, times: stampSteps(sent, now) };
  return look(kept, { ...answer(record.kind, after), phase: "redeemed" }, now + later, "included");
}
const secondsOf = (view: View, name: Chain) => steps(view, name).map(([, seconds]) => seconds);

test("a page that was open all the time knows every time, and they add up", () => {
  for (const kind of ["lock", "burn"] as const) {
    const [from, to] = kind === "lock" ? (["nimiq", "evm"] as const) : (["evm", "nimiq"] as const);
    // Selected, in the list, and at odd moments.
    for (const every of [5.37, 4.91, 31.7]) {
      const ready = watch(made(kind), 5.2, 900, every);
      assert.equal(ready.late, undefined, `${kind}, every ${every} s`);
      const view = show(ready, { now: SIGNED + 900 });
      assert.equal(view.state, "ready");
      const seconds = secondsOf(view, from);
      // The user takes their time, and the page stays open.
      const done = redeemed(watch(ready, 905, 1_500, every), 1_500.6, 7.9);
      assert.equal(done.late, undefined, `${kind}, every ${every} s`);
      const end = show(done, { now: SIGNED + 1_600 });
      assert.equal(end.state, "done");
      const [crossed, second] = secondsOf(end, from);
      // At this pace a look may miss a short step, but never a total.
      if (every < 10) {
        assert.equal(seconds.length, 4);
        for (const one of seconds) assert.equal(typeof one, "number", `${kind}, ${every}`);
        assert.equal(
          seconds.reduce<number>((sum, one) => sum + Number(one), 0),
          crossed,
        );
      }
      assert.ok(Number.isInteger(crossed) && Number.isInteger(second));
      const total = Number(crossed) + Number(second);
      assert.ok(total >= 1_507 && total <= 1_510, `${total}`);
      assert.deepEqual(end[to].texts, [`Completed in ${duration(total)}.`]);
      assert.equal(view[from].summary!.text, `Crossed in ${duration(Number(crossed))}`);
    }
  }
});

test("a page that was closed while the lock got into a block blames nobody for hours", () => {
  const closed = watch(made("lock"), 5.2, 6);
  const hours = 5 * 3_600;
  const back = watch(closed, hours, hours + 20);
  assert.deepEqual(back.late, ["mint_sign"]);
  const ready = show(back, { now: SIGNED + hours + 20 });
  assert.equal(ready.state, "ready");
  // The signature is the only one whose beginning and end were seen.
  assert.deepEqual(secondsOf(ready, "nimiq"), [6, null, null, null]);
  assert.equal(ready.nimiq.summary!.text, "Crossed");
  // The total needs only its own two ends, and both were seen.
  const done = show(redeemed(back, hours + 30, 5), { now: SIGNED + hours + 60 });
  assert.deepEqual(steps(done, "nimiq"), [
    ["Crossed", null],
    ["Minted", null],
  ]);
  assert.deepEqual(done.evm.texts, [`Completed in ${duration(hours + 35)}.`]);
});

test("a page that was closed while the relayer was at it says so of no step", () => {
  for (const [kind, from] of [
    ["lock", "nimiq"],
    ["burn", "evm"],
  ] as const) {
    const during = kind === "lock" ? 100 : 300;
    const closed = watch(made(kind), 5.2, during);
    const open = show(closed, { now: SIGNED + during });
    assert.equal(open.state, "crossing");
    assert.deepEqual(steps(open, from).at(-1)![1], "counts");
    const back = watch(closed, 7_200, 7_230);
    const { kind: redeem } = REDEEM[kind];
    // No stamp is missing, so only this tells.
    assert.ok(back.times![`${kind}_relay`] && back.times![`${redeem}_sign`]);
    assert.deepEqual(back.late, [`${redeem}_sign`]);
    const ready = show(back, { now: SIGNED + 7_230 });
    const seconds = secondsOf(ready, from);
    assert.ok(seconds.slice(0, 3).every((one) => one !== null));
    assert.equal(seconds[3], null);
    assert.equal(ready[from].summary!.text, "Crossed");
  }
});

test("a step that was open when the page came back does not count from then", () => {
  const closed = watch(made("burn"), 5.2, 12);
  const back = watch(closed, 400, 420);
  assert.deepEqual(back.late, ["burn_relay"]);
  const view = show(back, { now: SIGNED + 420 });
  assert.equal(view.state, "crossing");
  assert.deepEqual(steps(view, "evm").at(-1), ["The relayer proves it to Nimiq", null]);
  // What was found on chain was under way before, too.
  const { times: _, ...unknown } = made("lock");
  const found = watch({ ...unknown, signed: undefined }, 60, 70);
  assert.deepEqual(steps(show(found, { now: SIGNED + 70 }), "nimiq").at(-1), [
    "The relayer proves it to Polygon",
    null,
  ]);
});

test("minted from another device while the page was closed", () => {
  const ready = watch(made("lock"), 5.2, 500);
  const back = look(ready, { ...LOCK_HEIGHTS, phase: "redeemed" }, SIGNED + 9_000);
  assert.deepEqual(back.late, ["finished"]);
  const view = show(back, { now: SIGNED + 9_001 });
  assert.equal(view.state, "done");
  const [crossed, minted] = secondsOf(view, "nimiq");
  assert.ok(Number(crossed) > 430 && Number(crossed) < 440);
  assert.equal(minted, null);
  assert.deepEqual(view.evm.texts, ["Completed."]);
  assert.equal(show(back, { phone: true }).evm.heading, "Your wNIM arrived");
});

test("a record of the page before this one, which did not keep when it asked", () => {
  const before = { lock_sign: NOW - 4_000, lock_include: NOW - 3_995, lock_final: NOW - 3_980 };
  const old = at(lock({ created_at: NOW - 4_000, times: before }), "included", LOCK_HEIGHTS);
  const back = look(old, { ...LOCK_HEIGHTS, phase: "mintable" }, NOW);
  assert.deepEqual(back.late, ["mint_sign"]);
  assert.equal(back.state_at, NOW);
  const view = show(back);
  assert.deepEqual(secondsOf(view, "nimiq"), [5, 15, null, null]);
  assert.equal(view.nimiq.summary!.text, "Crossed");
  // Until the server answers, the step that was open is still open.
  assert.deepEqual(secondsOf(show(old), "nimiq"), [5, 15, "counts"]);
});

test("the seconds of the steps are whole ones, and add up", () => {
  const times = {
    lock_sign: NOW - 100.1,
    lock_include: NOW - 90.9,
    lock_final: NOW - 80.2,
    lock_relay: NOW - 70.95,
    mint_sign: NOW - 60.05,
  };
  const view = show(readyLock({ times }));
  assert.deepEqual(secondsOf(view, "nimiq"), [10, 10, 10, 10]);
  assert.equal(view.nimiq.summary!.text, "Crossed in 0:40");
  const done = show(doneLock({ times, finished_at: NOW - 0.9 }));
  assert.deepEqual(secondsOf(done, "nimiq"), [40, 60]);
  assert.deepEqual(done.evm.texts, ["Completed in 1:40."]);
});

test("a stranger's transfer was not signed by the user", () => {
  const theirs = readyLock({ foreign: true, nimiq: STRANGER, signed: undefined, times: {} });
  assert.deepEqual(steps(show(theirs), "nimiq")[0], ["Signed by NQ31 8V2C … 8HKE", null]);
  const back = readyBurn({ foreign: true, evm: STRANGER_EVM, times: {} });
  assert.deepEqual(steps(show(back), "evm")[0], ["Signed by 0x51D2 … 07Fe", null]);
  const nobody = readyLock({ foreign: true, nimiq: undefined });
  assert.equal(steps(show(nobody), "nimiq")[0]![0], "Signed by somebody else");
});

// ── How long it takes ────────────────────────────────────────────────

const CLOSE = "You can close this page and finish later.";

test("how long it can still take, as it usually does on each chain", () => {
  // Polygon is final within seconds, Ethereum after two epochs.
  const rows: [TransferRecord, string, string][] = [
    // 62 seconds are a minute, 92 two.
    [lock(), "This can take up to a minute.", "This can take up to 2 minutes."],
    [at(lock(), "included"), "This can take up to a minute.", "This can take up to 2 minutes."],
    [
      crossingLock(),
      "The relayer can take up to a minute.",
      "The relayer can take up to a minute.",
    ],
    [at(burn(), "pending"), "This can take up to a minute.", "This can take up to 16 minutes."],
    [at(burn(), "confirmed"), "This can take up to a minute.", "This can take up to 16 minutes."],
    [
      crossingBurn(),
      "The relayer can take up to a minute.",
      "The relayer can take up to a minute.",
    ],
    [
      at(burn(), "proven"),
      "The relayer can take up to a minute.",
      "The relayer can take up to a minute.",
    ],
  ];
  for (const [record, polygon, ethereum] of rows) {
    const to = record.kind === "lock" ? "evm" : "nimiq";
    for (const [config, said] of [
      [CONFIG, polygon],
      [ETHEREUM, ethereum],
    ] as const) {
      const name = `${record.kind}, ${record.state?.phase}, ${config.evm.name}`;
      assert.deepEqual(show(record, { config })[to].texts, [`Not yet. ${said} ${CLOSE}`], name);
      const phone = `Up${said.slice(said.indexOf(" up to ") + 3)}`;
      assert.deepEqual(
        show(record, { config, phone: true })[to].texts,
        [`${phone} ${CLOSE}`],
        name,
      );
    }
  }
});

test("a lock that waits for the oracle's next header takes that long, and the relay", () => {
  const waiting = at(lock(), "final", { ...LONG_HEIGHTS, mintable_at: LONG_HEIGHTS.head + 300 });
  assert.equal(show(waiting).state, "crossing");
  assert.deepEqual(show(waiting).evm.texts, [
    `Not yet. The relayer can take up to 6 minutes. ${CLOSE}`,
  ]);
});

test("a wait of hours says when to come back", () => {
  const view = show(longLock(), { config: ETHEREUM });
  const back = comeBack(34_800, NOW);
  const until = comeBack(121_200, NOW);
  assert.equal(view.evm.heading, `Come back around ${back}`);
  assert.match(view.evm.heading!, /^Come back around \d/);
  assert.deepEqual(view.evm.texts, [
    "That is in about 9 h 40 min. You can close this page until then. " +
      `Mint before about ${until}: after that the proof is harder to get.`,
  ]);
  assert.notEqual(back, until);
  assert.equal(view.evm.textsFirst, true);
  assert.deepEqual(view.evm.buttons, [
    { label: "Burn wNIM meanwhile", look: "outline", does: "meanwhile" },
  ]);
  assert.deepEqual([view.nimiq.heading, view.nimiq.texts, view.nimiq.buttons], [null, [], []]);

  // The heights are there before the lock is final.
  const included = show(at(lock(), "included", LONG_HEIGHTS));
  assert.equal(included.state, "long");
  assert.equal(included.evm.heading, `Come back around ${back}`);
  // Ten minutes are no reason to leave.
  const waits = (mintable_at: number) =>
    show(at(lock(), "final", { ...LONG_HEIGHTS, mintable_at })).state;
  assert.equal(waits(LONG_HEIGHTS.head + 600), "crossing");
  assert.equal(waits(LONG_HEIGHTS.head + 601), "long");
  // Without the last height nothing is said about it.
  const { provable_until: _, ...heights } = LONG_HEIGHTS;
  assert.deepEqual(show(at(lock(), "final", heights)).evm.texts, [
    "That is in about 9 h 40 min. You can close this page until then.",
  ]);
});

test("a wait of hours ends at the same time, however old the answer is", () => {
  const fresh = show(longLock()).evm;
  const hours = 2 * 3600;
  const old = show(longLock(), { now: NOW + hours }).evm;
  assert.equal(old.heading, `Come back around ${comeBack(34_800 - hours, NOW + hours)}`);
  // The same clock times; only "tomorrow" may have become today.
  for (const { heading, texts } of [fresh, old]) {
    assert.ok(heading!.startsWith(`Come back around ${clockTime(NOW + 34_800)}`), heading!);
    assert.ok(texts[0]!.includes(`Mint before about ${clockTime(NOW + 121_200)}`), texts[0]);
  }
  assert.deepEqual(old.texts, [
    "That is in about 7 h 40 min. You can close this page until then. " +
      `Mint before about ${comeBack(121_200 - hours, NOW + hours)}: ` +
      "after that the proof is harder to get.",
  ]);
  // Ten minutes before the proof it is one to wait for, with an old head too.
  assert.equal(stateOf(longLock(), NOW + 34_199), "long");
  assert.equal(stateOf(longLock(), NOW + 34_200), "crossing");
  // A clock that was set back makes no wait longer.
  assert.equal(
    show(longLock(), { now: NOW - 60 }).evm.texts[0]!.slice(0, 29),
    "That is in about 9 h 40 min. ",
  );
  // As the tracker keeps it.
  const { state_at: _, ...before } = longLock();
  const kept = { ...before, ...applyState(before, before.state as LockState, null, NOW) };
  assert.deepEqual(show(kept, { now: NOW + hours }).evm.texts, old.texts);
});

test("an answer without a time is as old as what the record saw last", () => {
  const { state_at: _, ...old } = longLock({
    created_at: NOW - 9_000,
    times: timesOf("lock", [21, 2, 43], 7_200),
  });
  const left = 34_800 - 7_200;
  assert.equal(show(old).evm.heading, `Come back around ${comeBack(left, NOW)}`);
  assert.match(show(old).evm.texts[0]!, /^That is in about 7 h 40 min\. /);
  const bare = show({ ...old, times: undefined });
  assert.match(bare.evm.texts[0]!, /^That is in about 7 h 10 min\. /);
  // Long enough ago, there is nothing left to wait for.
  assert.equal(stateOf({ ...old, times: {}, created_at: NOW - 34_200 }, NOW), "crossing");
});

test("the other direction stays open while one is crossing", () => {
  assert.deepEqual(labels(show(crossingLock()), "evm"), [
    "later: Mint wNIM",
    "plain: Burn wNIM meanwhile",
  ]);
  assert.deepEqual(labels(show(crossingBurn()), "nimiq"), [
    "later: Release NIM",
    "plain: Lock NIM meanwhile",
  ]);
  assert.deepEqual(effects(show(crossingBurn()), "nimiq"), [null, "meanwhile"]);

  const crossing = [crossingLock(), crossingBurn()];
  assert.deepEqual(labels(show(crossingLock(), { records: crossing }), "evm"), [
    "later: Mint wNIM",
  ]);
  assert.deepEqual(labels(show(crossingBurn(), { records: crossing }), "nimiq"), [
    "later: Release NIM",
  ]);
  assert.deepEqual(labels(show(longLock(), { records: [longLock(), readyBurn()] }), "evm"), []);
  // Also if its destination is not connected, or another one is.
  const onlyMint = ["later: Mint wNIM"];
  const elsewhere = [crossingLock(), crossingBurn({ nimiq: STRANGER })];
  assert.deepEqual(labels(show(crossingLock(), { records: elsewhere }), "evm"), onlyMint);
  assert.deepEqual(
    labels(show(crossingLock(), { records: crossing, session: NO_NIMIQ }), "evm"),
    onlyMint,
  );
  assert.deepEqual(labels(show(crossingBurn(), { records: crossing, session: NO_EVM }), "nimiq"), [
    "later: Release NIM",
  ]);
  // A stranger's that was taken on has the number of the next one, too.
  const taken = [crossingLock(), crossingBurn({ foreign: true })];
  assert.deepEqual(labels(show(crossingLock(), { records: taken }), "evm"), onlyMint);
  // A finished one is in nobody's way, nor is a stranger's to an address that is not connected.
  for (const other of [doneBurn(), crossingBurn({ nimiq: STRANGER, foreign: true })]) {
    const view = show(crossingLock(), { records: [crossingLock(), other] });
    assert.equal(view.evm.buttons.length, 2);
  }
});

// ── The second half ──────────────────────────────────────────────────

test("ready: the second half is asked for", () => {
  const mint = show(readyLock());
  assert.deepEqual(mint.evm.texts, ["Second approval, in MetaMask. Minting costs gas."]);
  assert.deepEqual(mint.evm.buttons, [{ label: "Mint wNIM", look: "go", does: "redeem" }]);
  assert.deepEqual([mint.nimiq.texts, mint.nimiq.buttons], [[], []]);
  assert.deepEqual(show(readyLock(), { phone: true }).evm.texts, [
    "Second approval, in MetaMask. Costs gas.",
  ]);

  const release = show(readyBurn());
  assert.deepEqual(release.nimiq.texts, ["Second approval, in the Nimiq Hub."]);
  assert.deepEqual(release.nimiq.buttons, [{ label: "Release NIM", look: "go", does: "redeem" }]);
  assert.deepEqual([release.evm.texts, release.evm.buttons], [[], []]);
});

test("a second half that failed can be tried again", () => {
  const mint = show(retryLock()).evm;
  assert.deepEqual(
    [mint.heading, mint.texts, mint.textsFirst],
    ["The mint failed", ["Your funds are safe: try again."], true],
  );
  assert.deepEqual(mint.buttons, [{ label: "Mint again", look: "go", does: "redeem" }]);
  const release = show(retryBurn()).nimiq;
  assert.deepEqual(
    [release.heading, release.texts, release.textsFirst],
    ["The release failed", ["Your funds are safe: try again."], true],
  );
  assert.deepEqual(release.buttons, [{ label: "Release again", look: "go", does: "redeem" }]);
});

test("an error from before the transfer was on chain is out of date", () => {
  const error = "It is not certain that the lock was sent: HTTP 502 Sending it again is safe.";
  assert.deepEqual(show(readyLock({ error })), show(readyLock()));
  assert.deepEqual(show(crossingLock({ error })), show(crossingLock()));
  // The whole text counts, not its start.
  const other = redeemFailed("lock").replace("safe", "gone");
  assert.equal(stateOf(readyLock({ error: other }), NOW), "ready");
  assert.equal(stateOf(readyLock({ error: redeemFailed("burn") }), NOW), "ready");
});

test("a second half that takes long can be repeated", () => {
  const rows = [
    [
      readyLock,
      "evm",
      "Polygon is including the mint. This only takes a few seconds.",
      "waiting: Minting…",
      "The mint is taking long. You can safely try it again.",
      "go: Mint again",
    ],
    [
      readyBurn,
      "nimiq",
      "Nimiq is including the release. This only takes a few seconds.",
      "waiting: Releasing…",
      "The release is taking long. You can safely try it again.",
      "go: Release again",
    ],
  ] as const;
  for (const [ready, at, text, waiting, long, again] of rows) {
    for (const ago of [0, 90]) {
      const view = show(ready({ redeem: { hash: MINT_HASH, sent_at: NOW - ago } }));
      assert.deepEqual(view[at].texts, [text]);
      assert.deepEqual(labels(view, at), [waiting]);
      assert.deepEqual(effects(view, at), [null]);
    }
    const view = show(ready({ redeem: STUCK }));
    assert.equal(view.state, "redeeming");
    assert.deepEqual(view[at].texts, [long]);
    assert.deepEqual(labels(view, at), [again]);
    assert.deepEqual(effects(view, at), ["redeem"]);
    // Sent at a time that nobody knows, so nobody is kept waiting.
    const redeem = { hash: MINT_HASH } as NonNullable<TransferRecord["redeem"]>;
    assert.deepEqual(labels(show(ready({ redeem })), at), [again]);
  }
});

test("a mint takes what a transaction takes on its chain", () => {
  const redeem = { hash: MINT_HASH, sent_at: NOW };
  assert.deepEqual(show(readyLock({ redeem }), { config: ETHEREUM }).evm.texts, [
    "Ethereum is including the mint. This can take up to a minute.",
  ]);
});

test("only the right account is asked", () => {
  const other = "0xA41d0C55b1E9e2B77f3a6D0482cF61b9E3a57E02";
  const session = { ...CONNECTED, evm: other };
  const error = redeemFailed("lock");
  const only = "Only 0x7c4E … 91aB can mint this. Switch to it in MetaMask.";
  const red = alarm("Another account is connected");
  const ready = show(readyLock(), { session });
  assert.equal(ready.evm.account!.text, "MetaMask, 0xA41d … 7E02");
  assert.deepEqual(ready.evm.number.error, red);
  assert.deepEqual(ready.evm.texts, [only]);
  assert.equal(ready.evm.bold, "0x7c4E … 91aB".replaceAll(" ", "\u00a0"));
  assert.equal(show(readyLock()).evm.bold, null);
  assert.deepEqual(ready.evm.buttons, [{ label: "Mint wNIM", look: "later", does: null }]);

  const retry = show(readyLock({ error }), { session });
  assert.deepEqual(retry.evm.number.error, red);
  assert.deepEqual(retry.evm.texts, ["Your funds are safe: try again.", only]);
  assert.deepEqual(labels(retry, "evm"), ["later: Mint again"]);
  const stuck = show(readyLock({ redeem: STUCK }), { session });
  assert.deepEqual(stuck.evm.number.error, red);
  assert.deepEqual(stuck.evm.texts, [
    "The mint is taking long. You can safely try it again.",
    only,
  ]);
  assert.deepEqual(labels(stuck, "evm"), ["later: Mint again"]);
  // Its gas is nobody's business, and nobody is asked for anything before it is time.
  assert.deepEqual(show(readyLock(), { session, balances: NO_GAS }).evm.texts, [only]);
  for (const record of [crossingLock(), readyLock({ redeem: MINTING }), doneLock()]) {
    assert.equal(show(record, { session, balances: NO_GAS }).evm.number.error, null);
  }
  // However the address is written.
  const lower = { ...CONNECTED, evm: METAMASK.toLowerCase() };
  assert.deepEqual(labels(show(readyLock(), { session: lower }), "evm"), ["go: Mint wNIM"]);

  const nimiq = { address: STRANGER, label: "Other" };
  const release = show(readyBurn(), { session: { ...CONNECTED, nimiq } });
  assert.deepEqual(release.nimiq.number.error, red);
  assert.deepEqual(release.nimiq.texts, [
    "Only NQ07 K3TB … T2GY can release this. Change to it in the Nimiq Hub.",
  ]);
  assert.deepEqual(release.nimiq.buttons, [
    { label: "Release NIM", look: "later", does: null },
    { label: "Change account", look: "outline", does: "connect-nimiq" },
  ]);
  const changing = show(readyBurn(), {
    session: { ...CONNECTED, nimiq },
    busy: { during: "connect-nimiq" },
  });
  assert.deepEqual(changing.nimiq.buttons, [
    { label: "Release NIM", look: "later", does: null },
    { label: "Waiting for the Nimiq Hub…", look: "waiting", does: null },
  ]);
});

test("a side that is not connected asks where its next button would be", () => {
  const pays = "It pays the gas on Polygon and holds your wNIM.";
  const choose = "Choose the account you send from or receive on.";
  const mint = show(readyLock(), { session: NO_EVM });
  assert.equal(mint.evm.account, null);
  assert.deepEqual(labels(mint, "evm"), ["go: Connect MetaMask"]);
  assert.deepEqual(effects(mint, "evm"), ["connect-evm"]);
  assert.deepEqual(mint.evm.texts, [pays]);
  const release = show(readyBurn(), { session: NO_NIMIQ });
  assert.deepEqual(labels(release, "nimiq"), ["go: Connect Nimiq Hub"]);
  assert.deepEqual(release.nimiq.texts, [choose]);

  const crossing = show(crossingLock(), { session: NO_EVM });
  assert.deepEqual(labels(crossing, "evm"), ["go: Connect MetaMask", "plain: Burn wNIM meanwhile"]);
  assert.deepEqual(crossing.evm.texts, [
    `Not yet. The relayer can take up to a minute. ${CLOSE}`,
    pays,
  ]);
  const retry = show(retryBurn(), { session: NO_NIMIQ });
  assert.equal(retry.nimiq.heading, "The release failed");
  assert.deepEqual(retry.nimiq.texts, ["Your funds are safe: try again.", choose]);
  assert.deepEqual(labels(retry, "nimiq"), ["go: Connect Nimiq Hub"]);
  const again = show(lock({ sent: false }), { session: NO_EVM });
  assert.deepEqual(labels(again, "evm"), ["go: Connect MetaMask"]);
  assert.deepEqual(again.evm.summary, {
    title: "12,500 wNIM, not on its way yet",
    account: null,
    text: null,
  });

  // A side with nothing to do asks for nothing.
  for (const record of [
    longLock(),
    readyLock({ redeem: MINTING }),
    doneLock(),
    unclearLock(),
    failedLock(),
  ]) {
    const view = show(record, { session: NOBODY });
    assert.deepEqual([view.nimiq.account, view.evm.account], [null, null], view.state);
    for (const button of [...view.nimiq.buttons, ...view.evm.buttons]) {
      assert.doesNotMatch(button.label, /Connect/, view.state);
    }
  }
  assert.deepEqual(show(readyLock(), { session: NO_NIMIQ }).nimiq.buttons, []);
  // Sending a signed lock again takes no account.
  assert.deepEqual(labels(show(lock({ sent: false }), { session: NOBODY }), "nimiq"), [
    "go: Send it again",
  ]);
});

test("a wallet on another network for the mint", () => {
  const session = WRONG_NETWORK;
  const line = alarm(OTHER_NETWORK);
  const ready = show(readyLock(), { session });
  assert.deepEqual(ready.evm.number.error, line);
  assert.deepEqual(ready.evm.texts, ["The bridge is on Polygon."]);
  assert.deepEqual(labels(ready, "evm"), ["go: Switch to Polygon", "later: Mint wNIM"]);
  assert.deepEqual(effects(ready, "evm"), ["switch-evm", null]);

  // It can switch while the lock crosses.
  const crossing = show(crossingLock(), { session });
  assert.deepEqual(crossing.evm.number.error, line);
  assert.deepEqual(effects(crossing, "evm")[0], "switch-evm");
  assert.deepEqual(effects(show(longLock(), { session }), "evm")[0], "switch-evm");

  // The release asks no EVM wallet, and a mint under way or over asks it no more.
  for (const record of [readyBurn(), crossingBurn(), readyLock({ redeem: MINTING }), doneLock()]) {
    const view = show(record, { session });
    assert.equal(view.evm.number.error, null, view.state);
    assert.ok(!effects(view, "evm").includes("switch-evm"), view.state);
  }
});

test("no gas for the mint", () => {
  const line = alarm("You need POL to mint");
  const text = "This account has no POL for gas. Add some before you mint.";
  const balances = NO_GAS;
  const ready = show(readyLock(), { balances });
  assert.deepEqual(ready.evm.number.error, line);
  assert.deepEqual(ready.evm.texts, [text]);
  assert.deepEqual(ready.evm.buttons, [{ label: "Mint wNIM", look: "later", does: null }]);

  // There is time to get some while it crosses.
  const crossing = show(crossingLock(), { balances });
  assert.deepEqual(crossing.evm.number.error, line);
  // A phone says so where the account would be.
  const again = show(lock({ sent: false }), { balances }).evm;
  assert.deepEqual([again.number.error, again.texts, again.summary!.text], [line, [text], null]);
  assert.deepEqual(crossing.evm.texts, [
    `Not yet. The relayer can take up to a minute. ${CLOSE}`,
    text,
  ]);
  assert.deepEqual(show(longLock(), { balances }).evm.number.error, line);
  assert.deepEqual(show(retryLock(), { balances }).evm.texts, [
    "Your funds are safe: try again.",
    text,
  ]);
  // The release costs the EVM account nothing, and what is under way or over needs no more.
  for (const record of [
    readyBurn(),
    crossingBurn(),
    readyLock({ redeem: MINTING }),
    doneLock(),
    unclearLock(),
    failedLock(),
  ]) {
    const view = show(record, { balances });
    assert.deepEqual([view.nimiq.number.error, view.evm.number.error], [null, null], view.state);
  }
});

// ── Asking for the second half ───────────────────────────────────────

test("a wallet is asked for the second half", () => {
  const mint = show(readyLock(), { busy: { during: "mint" } });
  assert.deepEqual([mint.state, mint.busy], ["ready", true]);
  assert.deepEqual(mint.evm.buttons, [
    { label: "Waiting for MetaMask…", look: "waiting", does: null },
  ]);
  assert.deepEqual(mint.evm.texts, ["Approve the mint in MetaMask. Decline it there to cancel."]);
  // Until the server has prepared it, the wallet is not asked yet.
  const preparing = show(readyLock(), { busy: { during: "mint", preparing: true } });
  assert.deepEqual([preparing.state, preparing.busy], ["ready", true]);
  assert.deepEqual(preparing.evm.buttons, [{ label: "Preparing…", look: "loading", does: null }]);
  assert.deepEqual(preparing.evm.texts, []);
  const release = show(retryBurn(), { busy: { during: "release" } });
  assert.deepEqual(release.nimiq.buttons, [
    { label: "Waiting for the Nimiq Hub…", look: "waiting", does: null },
  ]);
  assert.deepEqual(
    [release.nimiq.heading, release.nimiq.texts],
    [null, ["Approve the release in the Hub."]],
  );
  // Asked for something else, it cannot be asked for this.
  for (const during of ["burn", "find", "connect-evm", "connect-nimiq"] as const) {
    const view = show(readyLock(), { busy: { during } });
    assert.deepEqual(view.evm.buttons, [{ label: "Mint wNIM", look: "later", does: null }], during);
  }
});

test("what the wallet answered about the second half", () => {
  const ask = (during: During, code: WalletCode | null, record: TransferRecord) =>
    show(record, { problem: { during, code, message: "The server said no.", maybeSent: false } });
  const declined = ask("mint", "evm-declined", readyLock());
  assert.equal(declined.evm.strong, "Nothing was minted.");
  assert.deepEqual(declined.evm.texts, ["You declined it in MetaMask."]);
  assert.deepEqual(labels(declined, "evm"), ["go: Mint wNIM"]);
  const closed = ask("release", "hub-closed", readyBurn());
  assert.equal(closed.nimiq.strong, "Nothing was released.");
  assert.deepEqual(closed.nimiq.texts, ["You canceled the Nimiq Hub before signing."]);
  const network = ask("mint", "evm-network", readyLock());
  assert.deepEqual(network.evm.number.error, alarm(OTHER_NETWORK));
  assert.deepEqual(network.evm.texts, [
    "Switch it to Polygon, then mint again. Nothing was minted.",
  ]);
  const failed = ask("mint", null, retryLock());
  assert.deepEqual(failed.evm.number.error, alarm(ELSE));
  assert.deepEqual(failed.evm.texts, ["Your funds are safe: try again.", "The server said no."]);

  // One was sent before, so nobody knows that nothing was minted.
  const stuck = "The mint is taking long. You can safely try it again.";
  const second = ask("mint", "evm-declined", readyLock({ redeem: STUCK }));
  assert.equal(second.evm.strong, null);
  assert.deepEqual(second.evm.texts, [stuck, "You declined it in MetaMask."]);
  assert.deepEqual(ask("mint", "evm-network", readyLock({ redeem: STUCK })).evm.texts, [
    stuck,
    "Switch it to Polygon, then mint again.",
  ]);
  assert.deepEqual(ask("release", "hub-closed", readyBurn({ redeem: STUCK })).nimiq.texts, [
    "The release is taking long. You can safely try it again.",
    "You canceled the Nimiq Hub before signing.",
  ]);
  // What became of the transfer has overtaken the answer, or it was about another one.
  for (const record of [crossingLock(), doneLock(), unclearLock(), failedLock()]) {
    assert.deepEqual(ask("mint", "evm-declined", record), show(record));
  }
  assert.deepEqual(ask("mint", "evm-declined", readyBurn()), show(readyBurn()));
  assert.deepEqual(ask("release", "hub-closed", readyLock()), show(readyLock()));
  assert.deepEqual(ask("burn", null, readyLock()), show(readyLock()));
  assert.deepEqual(ask("resend", null, readyLock()), show(readyLock()));
});

test("a mint that may have been sent is not said to have failed", () => {
  // What was sent for certain, but could not be stored, is the next test.
  const all = [...(Object.keys(CODES) as WalletCode[]), null];
  const codes = all.filter((code) => code !== "unkept");
  const problem = (during: During, code: WalletCode | null, maybeSent: boolean) => ({
    problem: { during, code, message: "The server said no.", maybeSent },
  });
  const line = "It is not certain that the mint was sent";
  const text =
    "MetaMask did not say. If it sent it, your wNIM arrive by themselves. " +
    "You can safely try it again.";
  const open = "MetaMask is already asking you something. Open it to answer.";
  for (const code of codes) {
    const told = code === "evm-busy" ? `${open} ${text}` : text;
    const ready = show(readyLock(), problem("mint", code, true));
    assert.equal(ready.state, "ready");
    assert.deepEqual(ready.evm.number.error, alarm(line), `${code}`);
    assert.deepEqual([ready.evm.strong, ready.evm.texts], [null, [told]], `${code}`);
    assert.deepEqual(ready.evm.buttons, [{ label: "Mint wNIM", look: "go", does: "redeem" }]);
    const retry = show(retryLock(), problem("mint", code, true));
    assert.deepEqual(retry.evm.number.error, alarm(line), `${code}`);
    assert.deepEqual(retry.evm.texts, ["Your funds are safe: try again.", told], `${code}`);
    assert.deepEqual(retry.evm.buttons, [{ label: "Mint again", look: "go", does: "redeem" }]);
    for (const view of [ready, retry]) {
      for (const words of wordsOf(view)) {
        assert.doesNotMatch(words, /did not work|Nothing was minted/, `${code}`);
      }
    }
    // What loses the red line is told in full.
    assert.deepEqual(
      show(readyLock(), { ...problem("mint", code, true), health: ATTENTION }).evm.texts,
      [`${line}.`, told],
    );
    // Only a mint leaves nothing behind that says so: a burn is kept, and a release counts as sent.
    for (const [during, record] of [
      ["release", readyBurn()],
      ["burn", burn({ hash: null })],
      ["lock", lock({ sent: false })],
      ["resend", lock({ sent: false })],
    ] as const) {
      assert.deepEqual(
        show(record, problem(during, code, true)),
        show(record, problem(during, code, false)),
        `${code} during ${during}`,
      );
    }
  }

  // One that was certainly not sent is told as before.
  const rows: [WalletCode | null, string | null, string | null, string][] = [
    ["hub-closed", null, "Nothing was minted.", "You canceled the Nimiq Hub before signing."],
    [
      "hub-blocked",
      HUB_BLOCKED,
      null,
      "Allow pop-ups for this page, then click\u00a0again. Nothing was minted.",
    ],
    ["hub-unopened", "The Nimiq Hub did not open", null, "Try again. Nothing was minted."],
    ["evm-declined", null, "Nothing was minted.", "You declined it in MetaMask."],
    [
      "evm-network",
      OTHER_NETWORK,
      null,
      "Switch it to Polygon, then mint again. Nothing was minted.",
    ],
    ["evm-account", ELSE, null, "The server said no."],
    ["evm-busy", BUSY, null, "Open it to answer."],
    [
      "evm-unauthorized",
      REFUSED,
      null,
      "Try disconnecting and reconnecting MetaMask. Nothing was minted.",
    ],
    [null, ELSE, null, "The server said no."],
  ];
  assert.equal(rows.length, codes.length);
  for (const [code, error, strong, answer] of rows) {
    const { evm } = show(readyLock(), problem("mint", code, false));
    assert.deepEqual(evm.number.error, error && alarm(error), `${code}`);
    assert.deepEqual([evm.strong, evm.texts], [strong, [answer]], `${code}`);
  }

  const nameless = show(readyLock(), { ...problem("mint", null, true), session: UNNAMED });
  assert.match(nameless.evm.texts[0]!, /^Your EVM wallet did not say\. /);
});

test("what was sent but could not be stored is told in every state, with its hash", () => {
  const rows: [During, Chain, string][] = [
    ["lock", "nimiq", "lock"],
    ["resend", "nimiq", "lock"],
    ["burn", "evm", "burn"],
    ["mint", "evm", "mint"],
    ["release", "nimiq", "release"],
  ];
  const message = `It was sent, but this browser could not store that: ${MINT_HASH}`;
  const off = { status: "dismissed", finished_at: NOW } as const;
  for (const [during, at, what] of rows) {
    const line = `This browser could not store the ${what}`;
    const problem = { during, code: "unkept", message, maybeSent: true } as const;
    const views: View[] = [];
    for (const phone of [false, true]) {
      for (const health of [null, ATTENTION]) {
        for (const session of [CONNECTED, NO_EVM, NO_NIMIQ]) {
          const known = { phone, health, session, problem };
          for (const record of [...EVERY.lock, ...EVERY.burn, crossingLock(off), burn(off)]) {
            views.push(show(record, known));
          }
          // Its record may be gone, and the page set to either direction.
          for (const direction of ["lock", "burn"] as const) {
            for (const foreign of [[], [strangersLock(), strangersBurn()]]) {
              for (const welcomed of [true, false]) {
                views.push(transferView(input({ ...known, direction, foreign, welcomed })));
              }
            }
          }
        }
      }
    }
    for (const view of views) {
      const name = `${during} in ${view.state}`;
      const { number, texts, strong } = view[at];
      // The red line is the bridge's or the missing gas's first. Then it is told below.
      assert.ok(number.error?.text === line || texts.some((text) => text === `${line}.`), name);
      assert.equal(texts.filter((text) => text === message).length, 1, name);
      assert.equal(strong?.includes("Nothing was") ?? false, false, name);
      for (const text of wordsOf(view))
        assert.doesNotMatch(text, /did not work|Nothing was /, name);
      assert.ok(
        !wordsOf({ ...view, [at]: view[at === "evm" ? "nimiq" : "evm"] }).includes(message),
      );
    }
  }
});

test("a burn that was sent is not said to be in doubt, though its record is", () => {
  const message = "The burn was sent, but this browser could not store that.";
  const problem = { during: "burn", code: "unkept", message, maybeSent: true } as const;
  const { evm } = show(burn({ hash: null, wallet: "MetaMask" }), { problem });
  assert.deepEqual(evm.number.error, alarm("This browser could not store the burn"));
  assert.deepEqual(evm.texts, [message]);
  // "It was not sent" would free its number.
  assert.deepEqual(evm.buttons, []);
});

test("a first half that was asked for leads to the transfer that is open", () => {
  const open = "Another transfer in this direction is open. Finish it first.";
  const problem = { during: "lock", code: null, message: open, maybeSent: false } as const;
  const view = show(readyLock(), { problem });
  // It says nothing against the one that is shown.
  assert.equal(view.nimiq.number.error, null);
  assert.deepEqual(view.nimiq.texts, [open]);
  assert.deepEqual(view.nimiq.summary, { title: "Locked 12,500 NIM", account: null, text: null });
  assert.deepEqual(view.evm, show(readyLock()).evm);
  // A stranger's was to be taken on, and one's own has its number.
  const clash = {
    during: "find",
    code: null,
    message: "Finish your own first.",
    maybeSent: false,
  } as const;
  assert.deepEqual(show(readyLock(), { problem: clash }).evm.texts, ["Finish your own first."]);
  assert.equal(show(readyLock(), { problem: clash }).evm.number.error, null);

  // The wallet failed, and may have sent the burn: not "Nothing was burned".
  const asked = burn({ hash: null, wallet: "MetaMask" });
  const unsure = (code: WalletCode | null) =>
    show(asked, {
      problem: { during: "burn", code, message: "It broke.", maybeSent: true },
    }).evm;
  const check = show(asked).evm.texts;
  assert.deepEqual(unsure(null).texts, [...check, "It broke."]);
  assert.equal(unsure(null).number.error, null);
  assert.deepEqual(unsure("evm-busy").number.error, alarm(BUSY));
  assert.deepEqual(unsure("evm-busy").texts, [...check, "Open it to answer."]);
});

test("connecting did not work, with a transfer on the page", () => {
  const blocked = {
    during: "connect-nimiq",
    code: "hub-blocked",
    message: "",
    maybeSent: false,
  } as const;
  const release = show(readyBurn(), { session: NO_NIMIQ, problem: blocked });
  assert.deepEqual(release.nimiq.number.error, alarm(HUB_BLOCKED));
  assert.deepEqual(release.nimiq.texts, ["Allow pop-ups for this page, then click again."]);
  const closed = {
    during: "connect-nimiq",
    code: "hub-closed",
    message: "",
    maybeSent: false,
  } as const;
  const passive = show(readyLock(), { problem: closed });
  assert.deepEqual(passive.nimiq.texts, ["You canceled the Nimiq Hub before choosing an account."]);
  const declined = {
    during: "connect-evm",
    code: "evm-declined",
    message: "",
    maybeSent: false,
  } as const;
  assert.deepEqual(show(readyLock(), { session: NO_EVM, problem: declined }).evm.texts, [
    "You declined it in your EVM wallet.",
  ]);
});

test("an answer about connecting gets lost in no state", () => {
  for (const selected of [...EVERY.lock, ...EVERY.burn]) {
    for (const [during, at, line] of [
      ["connect-nimiq", "nimiq", "Your browser blocked the Nimiq Hub"],
      ["connect-evm", "evm", "MetaMask is already asking you something"],
    ] as const) {
      const code = during === "connect-evm" ? "evm-busy" : "hub-blocked";
      const problem = { during, code, message: "", maybeSent: false } as const;
      for (const health of [null, ATTENTION]) {
        const { number, texts } = show(selected, { problem, health })[at];
        const name = `${during}: ${JSON.stringify(selected)}`;
        assert.ok(number.error?.text === line || texts.includes(`${line}.`), name);
        const text = at === "evm" ? "Open it to answer." : "Allow pop-ups for this page, then ";
        assert.ok(texts.at(-1)!.startsWith(text), name);
      }
    }
  }
});

test("the bridge needs attention: a redeem is warned of, and stays possible", () => {
  const line = { text: "Wait before you transfer. See why", link: "status" };
  const health = ATTENTION;
  for (const [record, at, label] of [
    [readyLock(), "evm", "go: Mint wNIM"],
    [readyBurn(), "nimiq", "go: Release NIM"],
    [retryLock(), "evm", "go: Mint again"],
    [readyLock({ redeem: STUCK }), "evm", "go: Mint again"],
    [lock({ sent: false }), "nimiq", "go: Send it again"],
  ] as const) {
    const view = show(record, { health });
    assert.deepEqual(view[at].number.error, line, view.state);
    assert.deepEqual(view[at].texts, show(record)[at].texts, view.state);
    assert.deepEqual(labels(view, at), [label], view.state);
  }
  // What loses the line stands below the button.
  const session = { ...CONNECTED, evm: STRANGER_EVM };
  const other = show(readyLock(), { health, session });
  assert.deepEqual(other.evm.number.error, line);
  assert.deepEqual(other.evm.texts, [
    "Another account is connected.",
    "Only 0x7c4E … 91aB can mint this. Switch to it in MetaMask.",
  ]);
  const problem = { during: "mint", code: null, message: "It broke.", maybeSent: false } as const;
  const gas = show(readyLock(), { health, balances: NO_GAS, problem });
  assert.deepEqual(gas.evm.number.error, line);
  assert.deepEqual(gas.evm.texts, [
    "You need POL to mint.",
    "This account has no POL for gas. Add some before you mint.",
    "That did not work.",
    "It broke.",
  ]);
  // Nothing is to be done on these, so there is nothing to wait with. And a server that still
  // reads past burns refuses new transfers only.
  for (const record of [crossingLock(), longLock(), doneLock(), unclearLock(), failedLock()]) {
    assert.deepEqual(show(record, { health }), show(record));
  }
  const given = lock({ signed: null, error: GIVEN_UP });
  assert.deepEqual(show(given, { health }), show(given));
  assert.deepEqual(show(readyLock(), { health: READING }), show(readyLock()));
});

// ── The ends ─────────────────────────────────────────────────────────

test("completed, with and without an explorer", () => {
  const view = show(doneLock());
  assert.deepEqual(view.evm.texts, ["Completed in 8:02."]);
  assert.deepEqual(view.evm.buttons, [
    { label: "New transfer", look: "go", does: "new" },
    {
      label: "View on Polygonscan",
      look: "plain",
      href: `https://polygonscan.com/tx/0x${MINT_HASH}`,
    },
  ]);
  assert.deepEqual([view.evm.heading, view.evm.textsFirst], [null, false]);
  assert.deepEqual([view.nimiq.texts, view.nimiq.buttons], [[], []]);

  const devnet = {
    ...CONFIG,
    evm: { ...CONFIG.evm, explorer_url: null, explorer_name: null },
  };
  const go = ["go: New transfer"];
  assert.deepEqual(labels(show(doneLock(), { config: devnet }), "evm"), go);
  // Minted from another browser.
  assert.deepEqual(labels(show(doneLock({ redeem: null })), "evm"), go);

  const back = show(doneBurn());
  assert.deepEqual(back.nimiq.texts, ["Completed in 12:20."]);
  assert.deepEqual(back.nimiq.buttons, [
    { label: "New transfer", look: "go", does: "new" },
    {
      label: "View on Nimiq Watch",
      look: "plain",
      href: `https://v2.nimiqwatch.com/tx/${RELEASE_HASH}`,
    },
  ]);
  // Without an explorer, the wallet shows what arrived. It is not sent to the transaction, which
  // it may not know yet.
  const wallet = "https://wallet.bridge.nimiq-devnet.com";
  const bridgeDevnet = (wallet_url: string | null) => ({
    ...CONFIG,
    nimiq: {
      suffix: "Devnet",
      explorer_url: null,
      explorer_name: null,
      wallet_url,
      faucet_url: null,
    },
  });
  const open = { label: "Open Nimiq Wallet", look: "plain", href: wallet };
  for (const record of [doneBurn(), doneBurn({ redeem: null })]) {
    assert.deepEqual(show(record, { config: bridgeDevnet(wallet) }).nimiq.buttons, [
      { label: "New transfer", look: "go", does: "new" },
      open,
    ]);
  }
  assert.deepEqual(labels(show(doneBurn(), { config: bridgeDevnet(null) }), "nimiq"), go);
  // Released from another browser, with an explorer: there is no transaction to show, but a wallet.
  assert.deepEqual(labels(show(doneBurn({ redeem: null })), "nimiq"), [
    ...go,
    "plain: Open Nimiq Wallet",
  ]);
});

test("completed, on a phone", () => {
  const lock = show(doneLock(), { phone: true });
  assert.deepEqual(
    [lock.evm.heading, lock.evm.texts, lock.evm.textsFirst],
    ["Your wNIM arrived", ["Completed in 8:02."], true],
  );
  const burn = show(doneBurn(), { phone: true });
  assert.deepEqual(
    [burn.nimiq.heading, burn.nimiq.texts, burn.nimiq.textsFirst],
    ["Your NIM arrived", ["Completed in 12:20."], true],
  );
});

test("unclear is no success", () => {
  const view = show(unclearLock());
  assert.equal(view.evm.heading, "Check your wNIM balance");
  assert.equal(view.evm.textsFirst, true);
  assert.deepEqual(view.evm.texts, [
    "Another transfer to the same address carried the same number, 7, and only one of them was " +
      "redeemed. If your wNIM did not arrive, it was the other one, and this one cannot be " +
      "redeemed any more.",
  ]);
  assert.deepEqual(view.evm.buttons, [
    {
      label: "View on Polygonscan",
      look: "go",
      href: `https://polygonscan.com/tx/0x${MINT_HASH}`,
    },
    { label: "New transfer", look: "plain", does: "new" },
  ]);

  const burn = show(unclearBurn());
  assert.equal(burn.nimiq.heading, "Check your NIM balance");
  assert.deepEqual(burn.nimiq.texts, [unclearError("burn", 4)]);
  assert.deepEqual(burn.nimiq.buttons, [
    {
      label: "View on Nimiq Watch",
      look: "go",
      href: `https://v2.nimiqwatch.com/tx/${RELEASE_HASH}`,
    },
    { label: "New transfer", look: "plain", does: "new" },
  ]);

  // Without an explorer, or if it was redeemed elsewhere, there is nothing to look at.
  const nimiq = {
    suffix: "Testnet",
    explorer_url: null,
    explorer_name: null,
    wallet_url: null,
    faucet_url: null,
  };
  const testnet = { ...CONFIG, nimiq };
  assert.deepEqual(labels(show(unclearBurn(), { config: testnet }), "nimiq"), ["go: New transfer"]);
  assert.deepEqual(labels(show(unclearLock({ redeem: null })), "evm"), ["go: New transfer"]);
  for (const record of [unclearLock(), unclearBurn()]) {
    for (const text of wordsOf(show(record)))
      assert.doesNotMatch(text, /^(You received|Completed)/);
  }
});

test("failed says what is certain", () => {
  const lock = show(failedLock());
  assert.deepEqual(
    [lock.nimiq.heading, lock.nimiq.texts, lock.nimiq.textsFirst],
    ["The lock failed", [LOCK_FAILED], true],
  );
  assert.deepEqual(lock.nimiq.buttons, [{ label: "New transfer", look: "go", does: "new" }]);
  assert.deepEqual([lock.evm.texts, lock.evm.buttons], [[], []]);
  assert.deepEqual(lock.evm.summary, { title: "Nothing to mint", account: null, text: null });
  const burn = show(failedBurn());
  assert.deepEqual([burn.evm.heading, burn.evm.texts], ["The burn failed", [BURN_FAILED]]);
  assert.deepEqual(burn.evm.buttons, [{ label: "New transfer", look: "go", does: "new" }]);
  assert.deepEqual(burn.nimiq.summary, { title: "Nothing to release", account: null, text: null });
});

// ── Not sure that it was sent ────────────────────────────────────────

test("the lock may not have been sent, as W5", () => {
  const text =
    "Nimiq has not confirmed that it got your lock. Sending it again is safe: it is the same " +
    "transaction, so it cannot lock twice.";
  const view = show(lock({ sent: false }));
  assert.equal(view.nimiq.heading, "Send the lock again");
  assert.deepEqual([view.nimiq.texts, view.nimiq.textsFirst], [[text], true]);
  assert.deepEqual(view.nimiq.buttons, [{ label: "Send it again", look: "go", does: "resend" }]);
  assert.deepEqual(view.evm.texts, [
    "Second approval, in MetaMask, once the lock has crossed. Minting costs gas.",
  ]);
  assert.deepEqual(view.evm.buttons, [{ label: "Mint wNIM", look: "later", does: null }]);
  assert.deepEqual(view.evm.summary, {
    title: "12,500 wNIM, not on its way yet",
    account: "MetaMask, 0x7c4E … 91aB",
    text: "",
  });

  const error = "It is not certain that the lock was sent: HTTP 502 Sending it again is safe.";
  assert.deepEqual(show(lock({ sent: false, error })).nimiq.texts, [text, error]);
  const sending = show(lock({ sent: false }), { busy: { during: "resend" } });
  assert.deepEqual(sending.nimiq.buttons, [{ label: "Sending…", look: "waiting", does: null }]);
  const asked = show(lock({ sent: false }), { busy: { during: "burn" } });
  assert.deepEqual(labels(asked, "nimiq"), ["later: Send it again"]);
  const problem = { during: "resend", code: null, message: "It broke.", maybeSent: false } as const;
  const failed = show(lock({ sent: false }), { problem });
  assert.deepEqual(failed.nimiq.number.error, alarm(ELSE));
  assert.deepEqual(failed.nimiq.texts, [text, "It broke."]);
});

test("a lock that was given up on is not called locked", () => {
  // Whether it was sent before or not.
  for (const sent of [true, false]) {
    for (const created_at of [NOW, NOW - 500]) {
      const given = at(lock({ signed: null, sent, created_at, error: GIVEN_UP }), "unknown", {
        head: 41_208_300,
      });
      const view = show(given);
      assert.equal(view.state, "again");
      assert.equal(view.nimiq.number.label, "Maybe not sent, in NIM");
      assert.deepEqual([view.nimiq.heading, view.nimiq.texts], [null, [GIVEN_UP]]);
      assert.deepEqual(view.nimiq.buttons, []);
    }
  }
  // Found on chain by this browser, so it never had the signed transaction.
  const found = at(lock({ signed: undefined, seen: true }), "unknown", { head: 41_208_300 });
  assert.equal(show(found).state, "crossing");
  // It turned up after all.
  const there = at(lock({ signed: null, error: GIVEN_UP }), "final", LOCK_HEIGHTS);
  assert.equal(show(there).state, "crossing");
  assert.deepEqual(show(there).nimiq.texts, []);
  assert.equal(stateOf({ ...there, status: "done" }, NOW), "done");
});

test("what can be dismissed, and only after asking", () => {
  const unsure = show(burn({ hash: null, wallet: "MetaMask" })).evm;
  assert.equal(unsure.heading, "Check MetaMask");
  assert.equal(unsure.textsFirst, true);
  assert.deepEqual(unsure.texts, [
    "MetaMask was asked to burn, but did not say whether it sent it. If it did, the burn shows " +
      "up here by itself.",
  ]);
  assert.deepEqual(unsure.buttons, [
    {
      label: "It was not sent",
      look: "plain",
      does: "dismiss",
      confirm: "Yes, MetaMask did not send it and is not asking me to",
    },
  ]);
  const nameless = show(burn({ hash: null })).evm;
  assert.equal(nameless.heading, "Check your EVM wallet");
  assert.match(nameless.texts[0]!, /^Your EVM wallet was asked to burn/);
  assert.equal(
    nameless.buttons[0]!.confirm,
    "Yes, your EVM wallet did not send it and is not asking me to",
  );

  const offList = { label: "Take it off the list", look: "plain", does: "dismiss" };
  const taken = { ...offList, confirm: "Yes, take it off the list" };
  const theirs = { foreign: true, nimiq: STRANGER };
  assert.deepEqual(show(readyLock(theirs)).evm.buttons, [
    { label: "Mint wNIM", look: "go", does: "redeem" },
    taken,
  ]);
  assert.deepEqual(show(crossingLock(theirs)).evm.buttons.at(-1), taken);
  // While it is being minted it uses its number up.
  for (const redeem of [MINTING, STUCK]) {
    const { buttons } = show(readyLock({ ...theirs, redeem })).evm;
    assert.equal(buttons.length, 1);
  }
  assert.equal(show(readyLock(theirs), { busy: { during: "mint" } }).evm.buttons.length, 1);

  for (const record of [crossingLock(), crossingBurn(), longLock(), readyLock(), readyBurn()]) {
    const view = show(record);
    assert.ok(![...effects(view, "nimiq"), ...effects(view, "evm")].includes("dismiss"));
  }

  // A burn that no node knows would stand in the way of every other one, but it gets its time.
  const unseen = (ago: number) =>
    show(at(burn({ created_at: NOW - ago, wallet: "MetaMask" }), "unknown")).nimiq.buttons.slice(2);
  assert.deepEqual(unseen(180), []);
  assert.deepEqual(unseen(181), [
    { ...offList, confirm: "Yes, MetaMask did not send it and is not asking me to" },
  ]);
  const theirBurn = show(at(burn({ foreign: true }), "unknown")).nimiq;
  assert.deepEqual(theirBurn.buttons.slice(2), [taken]);
  // As would a lock that was there, and can never come back.
  const gone = (head: number, signed?: string) =>
    show(at(lock({ seen: true, signed, created_at: NOW - 500 }), "unknown", { head }));
  const yes = { ...offList, confirm: "Yes, it is gone from Nimiq" };
  assert.deepEqual(gone(41_215_577).evm.buttons.slice(2), []);
  assert.deepEqual(gone(41_215_578).evm.buttons.slice(2), [yes]);
  assert.deepEqual(gone(41_215_578, "00").nimiq.buttons, [
    { label: "Send it again", look: "go", does: "resend" },
    yes,
  ]);
});

test("a dismissal that failed says why where its button stands, and nowhere else", () => {
  const message = "A wallet is still asking you about a transfer like this. Answer it there first.";
  const problem = { during: "dismiss", code: null, message, maybeSent: false } as const;
  const theirs = { foreign: true, nimiq: STRANGER };
  const gone = { head: 41_215_578 };
  const rows: [string, TransferRecord, Chain, string[], Partial<Input>?][] = [
    ["unsure", burn({ hash: null, wallet: "MetaMask" }), "evm", [message]],
    ["again", at(lock({ seen: true, created_at: NOW - 500 }), "unknown", gone), "nimiq", [message]],
    ["crossing", crossingLock(theirs), "evm", [message]],
    ["long", longLock(theirs), "evm", [message]],
    ["ready", readyLock(theirs), "evm", [message]],
    ["retry", readyLock({ ...theirs, error: redeemFailed("lock") }), "evm", [message]],
    ["ready", readyBurn({ foreign: true, evm: STRANGER_EVM }), "nimiq", [message]],
    ["ready", readyLock(theirs), "evm", [message], { session: NO_EVM }],
  ];
  for (const phone of [false, true]) {
    for (const [state, record, name, texts, more] of rows) {
      const before = show(record, { ...more, phone });
      const view = show(record, { ...more, phone, problem });
      const about = `${state} on ${name}, ${phone ? "phone" : "desktop"}`;
      assert.equal(view.state, state, about);
      assert.ok(effects(view, name).includes("dismiss"), about);
      assert.deepEqual(view[name].texts.slice(-1), texts, about);
      assert.deepEqual(view[name].number.error, null, about);
      assert.equal(view.busy, false, about);
      const other = name === "evm" ? "nimiq" : "evm";
      assert.deepEqual(view[other], before[other], about);
      assert.deepEqual(view[name].buttons, before[name].buttons, about);
    }
  }

  // Nothing can be dismissed here, so nobody asked for it.
  const without: [TransferRecord, Partial<Input>?][] = [
    [crossingLock()],
    [burn({ created_at: NOW - 5 })],
    [longLock()],
    [readyLock()],
    [readyLock({ ...theirs, redeem: STUCK })],
    [readyLock(theirs), { busy: { during: "mint" } }],
    [doneLock()],
    [unclearLock()],
    [failedLock()],
    [burn({ hash: null, status: "dismissed" })],
  ];
  for (const [record, more] of without) {
    assert.deepEqual(show(record, { ...more, problem }), show(record, more), record.status);
  }
  for (const direction of ["lock", "burn"] as const) {
    for (const more of [{}, { session: NOBODY, balances: {}, welcomed: false }]) {
      const known = { direction, ...more };
      const view = transferView(input({ ...known, problem }));
      assert.deepEqual(view, transferView(input(known)));
    }
  }
});

test("the wallet that was asked to burn is named, not the one that is connected", () => {
  const rabby = { ...CONNECTED, walletName: "Rabby" };
  const asked = burn({ hash: null, wallet: "MetaMask" });
  const unseen = at(burn({ created_at: NOW - 500, wallet: "MetaMask" }), "unknown");
  const confirms = (view: View) =>
    [...view.nimiq.buttons, ...view.evm.buttons].flatMap(({ confirm }) => confirm ?? []);
  for (const session of [rabby, CONNECTED, UNNAMED, NO_EVM, NOBODY]) {
    const view = show(asked, { session });
    assert.equal(view.evm.heading, "Check MetaMask");
    assert.match(view.evm.texts[0]!, /^MetaMask was asked to burn, /);
    for (const one of [view, show(unseen, { session })]) {
      assert.deepEqual(confirms(one), ["Yes, MetaMask did not send it and is not asking me to"]);
    }
    // The connected one is named nowhere, not even if the account is the same.
    for (const wallet of [undefined, ""]) {
      const nameless = show({ ...asked, wallet }, { session });
      assert.equal(nameless.evm.heading, "Check your EVM wallet");
      assert.match(nameless.evm.texts[0]!, /^Your EVM wallet was asked to burn, /);
      for (const one of [nameless, show({ ...unseen, wallet }, { session })]) {
        assert.deepEqual(confirms(one), [
          "Yes, your EVM wallet did not send it and is not asking me to",
        ]);
      }
    }
  }
  const problem = { during: "burn", code: "evm-busy", message: "", maybeSent: true } as const;
  assert.deepEqual(show(asked, { session: rabby, problem }).evm.number.error, alarm(BUSY));
  // The mint is asked of the one that is connected.
  assert.deepEqual(show(readyLock({ wallet: "MetaMask" }), { session: rabby }).evm.texts, [
    "Second approval, in Rabby. Minting costs gas.",
  ]);
});

test("unclear, with another account connected: whose balance to check", () => {
  const evm = show(unclearLock(), { session: { ...CONNECTED, evm: STRANGER_EVM } }).evm;
  assert.equal(evm.heading, "Check your wNIM balance");
  assert.deepEqual(evm.texts, [
    "That is the balance of 0x7c4E\u00a0…\u00a091aB. Another account is connected.",
    unclearError("lock", 7),
  ]);
  const nimiq = { address: STRANGER, label: "Other" };
  assert.deepEqual(show(unclearBurn(), { session: { ...CONNECTED, nimiq } }).nimiq.texts, [
    "That is the balance of NQ07\u00a0K3TB\u00a0…\u00a0T2GY. Another account is connected.",
    unclearError("burn", 4),
  ]);
  // Nobody is connected, or nobody knows whose it is.
  assert.deepEqual(show(unclearLock(), { session: NOBODY }).evm.texts, [unclearError("lock", 7)]);
  assert.deepEqual(show(unclearLock({ evm: undefined })).evm.texts, [unclearError("lock", 7)]);
});

test("what is wrong before it is time comes before a wallet's answer", () => {
  const busy = { during: "connect-evm", code: "evm-busy", message: "", maybeSent: false } as const;
  const told = [
    "This account has no POL for gas. Add some before you mint.",
    "MetaMask is already asking you something.",
    "Open it to answer.",
  ];
  const wait = `Not yet. The relayer can take up to a minute. ${CLOSE}`;
  for (const [record, texts] of [
    [lock({ sent: false }), told],
    [crossingLock(), [wait, ...told]],
  ] as const) {
    const { number, ...evm } = show(record, { balances: NO_GAS, problem: busy }).evm;
    assert.deepEqual(number.error, alarm("You need POL to mint"));
    assert.deepEqual(evm.texts, texts);
  }
  // Another account is no matter yet, and a release costs no gas: the answer has the line.
  const others = {
    ...CONNECTED,
    nimiq: { address: STRANGER, label: "" },
    evm: STRANGER_EVM,
  };
  const hub = { ...busy, during: "connect-nimiq", code: "hub-blocked" } as const;
  for (const record of [burn({ hash: null }), crossingBurn()]) {
    const { number, texts } = show(record, {
      session: others,
      balances: NO_GAS,
      problem: hub,
    }).nimiq;
    assert.deepEqual(number.error, alarm(HUB_BLOCKED));
    assert.equal(texts.at(-1), "Allow pop-ups for this page, then click\u00a0again.");
  }
  for (const record of [lock({ sent: false }), crossingLock()]) {
    const { number } = show(record, { session: others, balances: NO_GAS, problem: busy }).evm;
    assert.deepEqual(number.error, alarm(BUSY));
  }
});

test("a stranger's transfer can be taken off the list without the receiving side", () => {
  const off = {
    label: "Take it off the list",
    look: "plain",
    does: "dismiss",
    confirm: "Yes, take it off the list",
  };
  const mint = show(readyLock({ foreign: true }), { session: NO_EVM }).evm.buttons;
  assert.deepEqual(mint.slice(1), [off]);
  assert.equal(mint[0]!.label, "Connect MetaMask");
  const release = show(readyBurn({ foreign: true }), { session: NO_NIMIQ }).nimiq.buttons;
  assert.deepEqual(release.slice(1), [off]);
  assert.equal(release[0]!.label, "Connect Nimiq Hub");
});

test("a stranger's transfer that may be being minted stays on the list for ten minutes", () => {
  const theirs = (ago: number) => readyLock({ foreign: true, maybe_redeemed: NOW - ago });
  assert.deepEqual(labels(show(theirs(599)), "evm"), ["go: Mint wNIM"]);
  assert.deepEqual(labels(show(theirs(600)), "evm"), [
    "go: Mint wNIM",
    "plain: Take it off the list",
  ]);
  assert.equal(show(theirs(599), { session: NO_EVM }).evm.buttons.length, 1);
});

test("after a mint that may have been sent, nobody says that nothing was minted", () => {
  const declined = {
    during: "mint",
    code: "evm-declined",
    message: "",
    maybeSent: false,
  } as const;
  for (const record of [readyLock(), retryLock()]) {
    const { evm } = show({ ...record, maybe_redeemed: NOW - 5 }, { problem: declined });
    assert.equal(evm.strong, null);
    assert.equal(evm.texts.at(-1), "You declined it in MetaMask.");
    const network = { ...declined, code: "evm-network" } as const;
    assert.equal(
      show({ ...record, maybe_redeemed: NOW - 5 }, { problem: network }).evm.texts.at(-1),
      "Switch it to Polygon, then mint again.",
    );
    // Without an answer it looks as ever.
    assert.deepEqual(show({ ...record, maybe_redeemed: NOW - 5 }), show(record));
  }
  // For as long as the time is there, however old it is.
  for (const maybe_redeemed of [NOW - 9_000_000, 0, NOW + 60]) {
    const { evm } = show(readyLock({ maybe_redeemed }), { problem: declined });
    assert.equal(evm.strong, null, `${maybe_redeemed}`);
  }
  for (const junk of [undefined, null, "x", true, Number.NaN]) {
    const broken = readyLock({ maybe_redeemed: junk as unknown as number });
    assert.equal(show(broken, { problem: declined }).evm.strong, "Nothing was minted.");
  }
  const closed = { ...declined, during: "release", code: "hub-closed" } as const;
  assert.equal(
    show(readyBurn({ maybe_redeemed: NOW - 5 }), { problem: closed }).nimiq.strong,
    null,
  );
});

test("a transfer that was taken off the list can still be looked at", () => {
  const off = { status: "dismissed", finished_at: NOW - 3 } as const;
  const text = "You took this transfer off the list.";
  const only = [{ label: "New transfer", look: "go", does: "new" }];
  const rows: [TransferRecord, RecordState, Chain][] = [
    [burn({ ...off, hash: null }), "unsure", "evm"],
    // The user said that this was not sent.
    [at(burn(off), "unknown"), "unsure", "evm"],
    [at(lock({ ...off, seen: true, signed: undefined }), "unknown"), "again", "nimiq"],
    // Somebody else's was on chain, whatever this browser last heard of it.
    [burn({ ...off, foreign: true }), "crossing", "nimiq"],
    [readyLock({ ...off, foreign: true }), "ready", "evm"],
    [readyBurn({ ...off, foreign: true }), "ready", "nimiq"],
    [retryLock(), "retry", "evm"],
    [crossingLock({ ...off, foreign: true }), "crossing", "evm"],
    [longLock({ ...off, foreign: true }), "long", "evm"],
  ];
  // Nothing is wrong with it any more: it keeps the words of its state, but not the red.
  const words: Record<string, [string, string]> = {
    "lock again": ["Maybe not sent, in NIM", "Not on its way yet, in wNIM"],
    "lock crossing": ["Locked, in NIM", "On its way, in wNIM"],
    "lock long": ["Locked, in NIM", "On its way, in wNIM"],
    "lock ready": ["Locked, in NIM", "Ready to mint, in wNIM"],
    "lock retry": ["Locked, in NIM", "Not minted yet, in wNIM"],
    "burn unsure": ["Not on its way yet, in NIM", "Maybe not sent, in wNIM"],
    "burn crossing": ["On its way, in NIM", "Burned, in wNIM"],
    "burn ready": ["Ready to release, in NIM", "Burned, in wNIM"],
  };
  for (const [record, state, at] of rows) {
    const dismissed = { ...record, ...off };
    const view = show(dismissed);
    assert.equal(view.state, state);
    const other = at === "evm" ? "nimiq" : "evm";
    assert.deepEqual(
      [view[at].heading, view[at].texts, view[at].buttons],
      [null, [text], only],
      state,
    );
    assert.deepEqual([view[other].texts, view[other].buttons], [[], []], state);
    assert.deepEqual(
      [view.nimiq.number.label, view.evm.number.label],
      words[`${record.kind} ${state}`],
      state,
    );
    assert.deepEqual([view.nimiq.number.alarm, view.evm.number.alarm], [false, false], state);
    assert.deepEqual(
      view.border,
      record.kind === "lock"
        ? { kind: "to-evm", label: "To Polygon" }
        : { kind: "to-nimiq", label: "To Nimiq" },
      state,
    );
    // Whoever is connected, and whatever is wrong.
    const alone = show(dismissed, { session: NOBODY, balances: NO_GAS, health: ATTENTION });
    assert.deepEqual([alone[at].buttons, alone[at].number.error], [only, null], state);
  }
  // Nobody looks after it any more, so its last step does not go on.
  const theirs = { ...off, foreign: true };
  assert.deepEqual(steps(show(crossingLock(theirs)), "nimiq")[3], [
    "The relayer proves it to Polygon",
    182,
  ]);
  const last = show(crossingLock({ ...theirs, finished_at: null })).nimiq.steps[3]!;
  assert.deepEqual([last.from, last.to], [null, null]);
});

// ── Besides the one that is shown ────────────────────────────────────

test("two transfers: the other one is a strip", () => {
  const other = crossingBurn({ times: { burn_sign: NOW - 250 } });
  const view = show(readyLock(), { records: [readyLock(), other] });
  assert.deepEqual(view.strips, [
    {
      id: "the-burn",
      direction: null,
      nimiq: { title: "2,500 NIM", text: "On its way to Nimiq" },
      evm: { title: "2,500 wNIM", text: "Burned 4 min ago" },
      towards: "nimiq",
      label: "Show",
    },
  ]);
  // Beside a new one, too.
  assert.deepEqual(transferView(input({ records: [other] })).strips, view.strips);

  // Finished ones give none, nor does the one that is shown.
  const over = [doneBurn(), failedBurn(), unclearBurn(), burn({ status: "dismissed" })].map(
    (record, index) => ({ ...record, id: `over-${index}` }),
  );
  assert.deepEqual(show(readyLock(), { records: [readyLock(), ...over] }).strips, []);
});

test("a strip says no more than is known", () => {
  // This browser may have found them just now.
  const locked = { times: { lock_sign: NOW - 7_300 } };
  const burned = (ago: number) => ({ times: { burn_sign: NOW - ago } });
  const rows: [TransferRecord, string, string][] = [
    [crossingLock(locked), "Locked 2 h ago", "On its way to Polygon"],
    [longLock(locked), "Locked 2 h ago", "On its way to Polygon"],
    [readyLock(locked), "Locked 2 h ago", "Ready to mint"],
    [readyLock({ ...locked, error: redeemFailed("lock") }), "Locked 2 h ago", "Not minted yet"],
    [readyLock({ ...locked, redeem: MINTING }), "Locked 2 h ago", "Being minted"],
    [lock({ sent: false }), "Maybe not sent", "Not on its way yet"],
    [burn({ hash: null }), "Maybe not sent", "Not on its way yet"],
    [readyBurn(burned(7_300)), "Burned 2 h ago", "Ready to release"],
    [crossingBurn(burned(59)), "Burned just now", "On its way to Nimiq"],
    [crossingBurn(burned(60)), "Burned 1 min ago", "On its way to Nimiq"],
    [crossingBurn(burned(86_400)), "Burned 1 day ago", "On its way to Nimiq"],
    [crossingBurn(burned(172_800)), "Burned 2 days ago", "On its way to Nimiq"],
    // Found on chain: the record is new, the transfer may be old.
    [crossingLock({ times: {} }), "Locked", "On its way to Polygon"],
    [readyBurn({ times: { release_sign: NOW } }), "Burned", "Ready to release"],
  ];
  for (const [record, sent, received] of rows) {
    const selected = doneLock({ id: "shown" });
    const [strip] = show(selected, { records: [record] }).strips;
    const texts = [strip!.nimiq.text, strip!.evm.text];
    assert.deepEqual(record.kind === "lock" ? texts : texts.reverse(), [sent, received]);
    assert.equal(strip!.towards, record.kind === "lock" ? "evm" : "nimiq");
  }
});

test("one's own transfers come before strangers', of which only those the other way are named", () => {
  // Two locks to different addresses are open at once.
  const second = crossingLock({ id: "second", evm: STRANGER_EVM });
  const foreign = [strangersBurn(), strangersLock()];
  const view = show(readyLock(), { records: [readyLock(), second], foreign });
  assert.deepEqual(
    view.strips.map(({ id, direction }) => [id, direction]),
    [
      ["second", null],
      [null, "burn"],
    ],
  );
  assert.equal(view.strips[1]!.nimiq.text, "Waiting for you on Nimiq");
  // The direction of the page does not matter then, but that of the transfer.
  const turned = show(readyLock(), {
    records: [readyLock(), second],
    foreign,
    direction: "burn",
  });
  assert.deepEqual(turned, view);
});

test("phones say who made a stranger's transfer, as wide screens do", () => {
  const theirs = { foreign: true, nimiq: STRANGER } as const;
  const signed = "Signed by NQ31\u00a08V2C\u00a0…\u00a08HKE";
  for (const record of [readyLock(theirs), { ...retryLock(), ...theirs }, unclearLock(theirs)]) {
    const { nimiq } = show(record);
    assert.equal(nimiq.summary!.account, signed);
    assert.equal(nimiq.steps[0]!.label, signed);
  }
  const back = show(readyBurn({ foreign: true, evm: STRANGER_EVM }));
  assert.equal(back.evm.summary!.account, "Signed by 0x51D2\u00a0…\u00a007Fe");
  // One's own, and one that is done, which says it nowhere.
  for (const record of [readyLock(), doneLock(), doneLock(theirs)]) {
    assert.equal(show(record).nimiq.summary!.account, null);
  }
});

test("phones get a summary of the passive side", () => {
  const ready = show(readyLock());
  assert.deepEqual(ready.nimiq.summary, {
    title: "Locked 12,500 NIM",
    account: null,
    text: "Crossed in 7:18",
  });
  assert.equal(ready.evm.summary, null);
  const release = show(readyBurn());
  assert.deepEqual(release.evm.summary, {
    title: "Burned 2,500 wNIM",
    account: null,
    text: "Crossed in 11:39",
  });
  assert.equal(release.nimiq.summary, null);
  for (const record of [retryLock(), readyLock({ redeem: MINTING }), unclearLock(), doneLock()]) {
    assert.deepEqual(show(record).nimiq.summary, ready.nimiq.summary);
  }
  assert.deepEqual(show(readyLock({ times: {} })).nimiq.summary, {
    title: "Locked 12,500 NIM",
    account: null,
    text: "Crossed",
  });
  // Both sides are there while it crosses.
  for (const record of [crossingLock(), crossingBurn(), longLock()]) {
    assert.deepEqual([show(record).nimiq.summary, show(record).evm.summary], [null, null]);
  }
  const fresh = transferView(input());
  assert.deepEqual(fresh.evm.summary, {
    title: "You receive 12,500 wNIM",
    account: "MetaMask, 0x7c4E … 91aB",
    text: "Second approval: mint them here.",
  });
});

// ── Records as they may be ───────────────────────────────────────────

test("what the current page has stored can be shown", () => {
  for (const status of ["open", "done", "failed", "contested"] as const) {
    const view = transferView(
      input({
        selected: {
          id: "x",
          kind: "lock",
          status,
          hash: "a1",
          created_at: NOW,
          nimiq: SAVINGS,
          evm: METAMASK,
        },
      }),
    );
    assert.equal(view.nimiq.number.text, "—");
    assert.equal(view.evm.number.text, "—");
  }
});

test("a damaged record gives a view, not an exception, and no nonsense", () => {
  const whole = [
    lock({ sent: false }),
    lock(),
    crossingLock(),
    longLock(),
    readyLock(),
    retryLock(),
    readyLock({ redeem: STUCK }),
    doneLock(),
    unclearLock(),
    failedLock(),
    burn({ hash: null }),
    burn(),
    crossingBurn(),
    readyBurn(),
    doneBurn(),
    unclearBurn(),
    readyLock({ foreign: true }),
    readyLock({ status: "dismissed" }),
  ];
  const junk = [undefined, null, "", "x", 0, -1, Number.NaN, 1.5, true, {}, [], { phase: "odd" }];
  const keys = [
    "status",
    "created_at",
    "finished_at",
    "hash",
    "amount_luna",
    "nimiq",
    "evm",
    "signed",
    "sent",
    "seen",
    "foreign",
    "expires_at_block",
    "redeem",
    "times",
    "error",
    "state",
    "state_at",
    "wallet",
    "late",
    "maybe_redeemed",
    "id",
    "kind",
    "nonce",
  ];
  const heights = ["phase", ...Object.keys(LOCK_HEIGHTS), "finalized_block"];
  const damaged: unknown[] = [{}, null, "x", 7, [], { kind: "lock" }, { kind: "burn" }];
  for (const record of whole) {
    for (const value of junk) {
      for (const key of keys) damaged.push({ ...record, [key]: value });
      for (const key of heights) {
        damaged.push({ ...record, state: { ...record.state, [key]: value } });
      }
      for (const key of Object.keys(record.times ?? {})) {
        damaged.push({ ...record, times: { ...record.times, [key]: value } });
      }
      damaged.push({ ...record, redeem: { hash: value, sent_at: value } });
      damaged.push({ ...record, late: [value, "lock_relay"] });
    }
  }
  assert.ok(damaged.length > 5_000);
  for (const one of damaged) {
    const broken = one as TransferRecord;
    for (const changes of [
      { selected: broken },
      { records: [broken, crossingBurn()] },
      { selected: doneLock({ id: "shown" }), records: [broken] },
    ]) {
      for (const phone of [false, true]) {
        const name = JSON.stringify(one);
        const view = transferView(input({ ...changes, phone }));
        for (const text of wordsOf(view)) {
          assert.equal(typeof text, "string", name);
          assert.doesNotMatch(text, /undefined|null|NaN|Invalid|Infinity|\[object/, name);
        }
        for (const step of [...view.nimiq.steps, ...view.evm.steps]) {
          assert.ok(step.from === null || Number.isFinite(step.from), name);
          assert.ok(step.to === null || (step.from !== null && step.to >= step.from), name);
        }
      }
    }
  }
  // Without a kind it is no transfer.
  const nothing = { ...lock(), kind: "x" } as unknown as TransferRecord;
  assert.deepEqual(show(nothing), transferView(input()));
});

// ── Every state ──────────────────────────────────────────────────────

/** A transfer of each direction in every state, and as many ways to get there as there are. */
const EVERY: Record<Kind, TransferRecord[]> = {
  lock: [
    lock({ sent: false }),
    lock({
      signed: null,
      error: GIVEN_UP,
    }),
    lock(),
    at(lock(), "included"),
    crossingLock(),
    longLock(),
    readyLock(),
    retryLock(),
    readyLock({ redeem: MINTING }),
    readyLock({ redeem: STUCK }),
    doneLock(),
    failedLock(),
    unclearLock(),
    unclearLock({ redeem: null }),
    readyLock({
      foreign: true,
      nimiq: STRANGER,
    }),
    crossingLock({ foreign: true }),
    at(
      lock({
        seen: true,
        signed: "00",
        created_at: 0,
      }),
      "unknown",
      { head: 99999999 },
    ),
    readyLock({ status: "dismissed" }),
    lock({ status: "dismissed" }),
  ],
  burn: [
    burn({ hash: null }),
    burn(),
    burn({ created_at: 0 }),
    at(burn(), "confirmed"),
    crossingBurn(),
    at(burn(), "proven"),
    readyBurn(),
    retryBurn(),
    readyBurn({ redeem: MINTING }),
    readyBurn({ redeem: STUCK }),
    doneBurn(),
    failedBurn(),
    unclearBurn(),
    unclearBurn({ redeem: null }),
    readyBurn({
      foreign: true,
      evm: STRANGER_EVM,
    }),
    crossingBurn({ foreign: true }),
    readyBurn({ status: "dismissed" }),
    burn({ status: "dismissed" }),
  ],
};

// Some hundred thousand views: 3 s on an idle machine, and more than the usual limit on a busy one.
test("no word of the other direction in any state of a transfer", { timeout: 30_000 }, () => {
  const states: Record<RecordState, true> = {
    again: true,
    unsure: true,
    crossing: true,
    long: true,
    ready: true,
    retry: true,
    redeeming: true,
    done: true,
    unclear: true,
    failed: true,
  };
  const met = new Set<string>();
  const during = Object.keys(DURING) as During[];
  const codes = [...(Object.keys(CODES) as WalletCode[]), null];
  const asked: Partial<Input>[] = [
    {},
    ...during.map((one) => ({ busy: { during: one } })),
    ...during.flatMap((one) =>
      codes.flatMap((code) =>
        [false, true].map((maybeSent) => ({
          problem: { during: one, code, message: "It broke.", maybeSent },
        })),
      ),
    ),
  ];
  const OTHERS: Session = {
    nimiq: { address: STRANGER, label: "" },
    evm: STRANGER_EVM,
    walletName: "Rabby",
    wrongNetwork: false,
  };
  for (const kind of ["lock", "burn"] as const)
    for (const selected of EVERY[kind])
      for (const what of asked)
        for (const session of [CONNECTED, UNNAMED, OTHERS, NO_NIMIQ, NO_EVM])
          for (const balances of [input().balances, NO_GAS])
            for (const health of [null, BOTH])
              for (const phone of [false, true]) {
                // The direction of the page is the other one, to see that it does not matter.
                const direction = kind === "lock" ? "burn" : "lock";
                const known = { selected, direction, session, balances, health, phone } as const;
                const view = transferView(input({ ...what, ...known }));
                // A burn's second view while its wallet is asked is the test above.
                met.add(`${kind} ${view.state}`);
                // Only this button speaks of the other direction, as it leads there.
                for (const shore of [view.nimiq, view.evm]) {
                  shore.buttons = shore.buttons.filter(
                    (button) => !("does" in button && button.does === "meanwhile"),
                  );
                }
                for (const text of wordsOf(view)) {
                  if (!FOREIGN_WORDS[kind].test(text) || isUnkept(text)) continue;
                  assert.fail(`"${text}" in a ${kind}: ${JSON.stringify({ ...what, ...known })}`);
                }
              }
  for (const state of Object.keys(states)) {
    // Only a lock can be sent again or wait for hours, and only a burn be in doubt by its wallet.
    const kinds = { again: ["lock"], long: ["lock"], unsure: ["burn"] }[state] ?? ["lock", "burn"];
    for (const kind of kinds) assert.ok(met.has(`${kind} ${state}`), `${kind} ${state}`);
  }
});
