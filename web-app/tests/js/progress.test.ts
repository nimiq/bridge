import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  about,
  applyState,
  canDismiss,
  progressOf,
  redeemFailed,
  stampSteps,
  STEPS,
} from "../../frontend/src/progress.ts";
import type {
  BurnPhase,
  BurnState,
  LockPhase,
  LockState,
  TransferRecord,
} from "../../frontend/src/types.ts";

const NOW = 10_000;
// The fixtures leave out what a test is not about, such as the id and the state's head.
const lock = (changes: Partial<TransferRecord> = {}) =>
  ({
    kind: "lock",
    status: "open",
    hash: "a1",
    signed: "00",
    sent: true,
    created_at: NOW,
    expires_at_block: 500,
    ...changes,
  }) as TransferRecord;
const burn = (changes: Partial<TransferRecord> = {}) =>
  ({
    kind: "burn",
    status: "open",
    hash: "b1",
    sent: true,
    created_at: NOW,
    ...changes,
  }) as TransferRecord;
const at = (
  record: TransferRecord,
  phase: LockPhase | BurnPhase,
  more: Record<string, number> = {},
) => ({ ...record, state: { phase, ...more } }) as TransferRecord;
const step = (record: TransferRecord) => progressOf(record, NOW).step;

test("every phase has its step", () => {
  const wait = { head: 10, mintable_at: 20, provable_until: 80 };
  assert.deepEqual(
    (["unknown", "included", "final", "mintable"] as const).map((phase) =>
      step(at(lock(), phase, wait)),
    ),
    ["lock_include", "lock_final", "lock_relay", "mint_sign"],
  );
  assert.deepEqual(
    (["unknown", "pending", "confirmed", "final", "proven", "releasable"] as const).map((phase) =>
      step(at(burn(), phase)),
    ),
    ["burn_include", "burn_include", "burn_final", "burn_relay", "burn_relay", "release_sign"],
  );
  for (const [kind, record] of [
    ["lock", lock],
    ["burn", burn],
  ] as const) {
    const keys = STEPS[kind].map(({ key }) => key);
    for (const phase of ["unknown", "final", "mintable", "releasable"] as const) {
      assert.ok(keys.includes(step(at(record(), phase))!));
    }
  }
});

test("the user is called when it is their turn, and only then", () => {
  assert.equal(progressOf(at(lock(), "mintable"), NOW).action, "redeem");
  assert.equal(progressOf(at(burn(), "releasable"), NOW).action, "redeem");
  assert.equal(progressOf(at(burn(), "final"), NOW).action, null);
});

test("a redeeming transaction is waited for, then may be sent anew", () => {
  const sent = at(lock({ redeem: { hash: "c1", sent_at: NOW } }), "mintable");
  assert.deepEqual([step(sent), progressOf(sent, NOW).action], ["mint_confirm", null]);
  assert.equal(progressOf(sent, NOW + 91).action, "redeem");
});

test("a mint that failed can be tried again", () => {
  const record = lock({ redeem: { hash: "c1", sent_at: NOW } });
  const after = {
    ...record,
    ...applyState(record, { phase: "mintable" } as LockState, "failed", NOW),
  };
  assert.equal(after.redeem, null);
  assert.equal(progressOf(after, NOW).action, "redeem");
});

test("a lock that may not have been sent can be sent again, as may one that was dropped", () => {
  assert.equal(progressOf(lock({ sent: false }), NOW).action, "resend");
  assert.equal(progressOf(lock(), NOW).action, null);
  assert.equal(progressOf(lock(), NOW + 121).action, "resend");
  // One found on chain by another device has no signed transaction here.
  assert.equal(progressOf(lock({ signed: undefined }), NOW + 121).action, null);
});

test("a lock fails only once it can no longer be included", () => {
  const status = (record: TransferRecord, head: number) =>
    applyState(record, { phase: "unknown", head }, null, NOW).status;
  assert.equal(status(lock(), 500), undefined);
  assert.equal(status(lock(), 501), "failed");
  // It was there before: a node that lost it is no proof.
  assert.equal(status(lock({ seen: true }), 501), undefined);
  assert.equal(status(burn(), 501), undefined);
});

test("chains have the last word", () => {
  const done = applyState(lock({ error: "odd" }), { phase: "redeemed" }, null, NOW);
  assert.deepEqual([done.status, done.error, done.finished_at], ["done", null, NOW]);
  const failed = applyState(burn(), { phase: "failed" }, null, NOW);
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /No wNIM was burned/);
  assert.equal(
    applyState(lock({ sent: false }), { phase: "included" } as LockState, null, NOW).sent,
    true,
  );
});

test("a burn's number and amount are what the chain says", () => {
  const its = { nonce: 4, amount_luna: 70 };
  const after = (record: TransferRecord, state: Partial<BurnState | LockState>) => {
    const { nonce, amount_luna: luna } = {
      ...record,
      ...applyState(record, { phase: "releasable", ...state } as BurnState, null, NOW),
    };
    return [nonce, luna];
  };
  assert.deepEqual(after(burn({ nonce: 4, amount_luna: 250 }), its), [4, 70]);
  assert.deepEqual(after(burn(), its), [4, 70]);
  // The wallet of a contract has burned several times in one transaction: the next one counts.
  assert.deepEqual(after(burn({ nonce: 5, amount_luna: 250 }), its), [4, 70]);
  // All of them are released: the chain speaks of the last one, and this one was the first.
  const done = { phase: "redeemed", nonce: 5, amount_luna: 250 } as const;
  assert.deepEqual(after(burn(its), done), [4, 70]);
  assert.deepEqual(after(burn({ nonce: 5, amount_luna: 9 }), done), [5, 250]);
  // Nothing is said of it yet, or nothing that could be it.
  const typed = burn({ nonce: 4, amount_luna: 250 });
  for (const state of [{}, { nonce: 4 }, { amount_luna: 70 }, { nonce: "4", amount_luna: 0.5 }]) {
    assert.deepEqual(after(typed, state as BurnState), [4, 250]);
  }
  // A lock's hash is of what was signed here, with its amount.
  const locked = lock({ nonce: 7, amount_luna: 250 });
  assert.deepEqual(after(locked, { nonce: 8, value_luna: 70 } as Partial<LockState>), [7, 250]);
});

test("the next burn of a transaction has nothing of the release of the one before", () => {
  const times = { burn_sign: NOW - 900, burn_relay: NOW - 400 };
  const released = burn({
    nonce: 4,
    amount_luna: 250,
    redeem: { hash: "c1", sent_at: NOW - 100 },
    maybe_redeemed: NOW - 110,
    error: redeemFailed("burn"),
    times: { ...times, release_sign: NOW - 200, release_confirm: NOW - 100 },
    late: ["burn_relay", "release_sign"],
    state_at: NOW - 5,
  });
  const next = { phase: "releasable", nonce: 5, amount_luna: 70 } as BurnState;
  // Whatever became of the earlier one's release, also that it is in a block, or has failed.
  for (const phase of [null, "unknown", "pending", "included", "failed"]) {
    const moved = { ...released, ...applyState(released, next, phase, NOW) };
    assert.deepEqual(
      [moved.nonce, moved.redeem, moved.maybe_redeemed, moved.error, moved.status],
      [5, null, undefined, null, "open"],
      String(phase),
    );
    assert.deepEqual([moved.times, moved.late], [times, ["burn_relay"]]);
    const { step, action } = progressOf(moved, NOW);
    assert.deepEqual([step, action], ["release_sign", "redeem"]);
    // It could be released from now on, as the one before it had to go first.
    assert.equal(stampSteps(moved, NOW).release_sign, NOW);
  }
  // Nobody knows since when, if nobody has looked for a while.
  const closed = { ...released, state_at: NOW - 9_000 };
  assert.deepEqual(applyState(closed, next, null, NOW).late, ["burn_relay", "release_sign"]);
  // The same burn keeps all of it, as does a record that did not say which one it is.
  for (const nonce of [5, undefined]) {
    const same = { ...released, nonce };
    const kept = { ...same, ...applyState(same, next, "pending", NOW) };
    assert.deepEqual(
      [kept.redeem, kept.maybe_redeemed, kept.times, kept.late, kept.error],
      [same.redeem, same.maybe_redeemed, same.times, same.late, same.error],
    );
  }
});

test("a wait is told in hours and minutes, and is never none", () => {
  assert.equal(about(3 * 3600), "about 3 h 0 min");
  assert.equal(about(90 * 60), "about 1 h 30 min");
  assert.equal(about(30), "about 1 min");
  assert.equal(about(0), "about 1 min");
});

test("only what cannot come back may be dismissed", () => {
  assert.equal(canDismiss(burn({ hash: null })), true);
  assert.equal(canDismiss(at(burn(), "unknown")), true);
  assert.equal(canDismiss(at(burn(), "confirmed")), false);
  assert.equal(canDismiss(lock({ sent: false })), false);
  assert.equal(canDismiss(at(lock({ foreign: true }), "mintable")), true);
  const minting = lock({ foreign: true, redeem: { hash: "c1", sent_at: NOW } });
  assert.equal(canDismiss(at(minting, "mintable")), false);
  assert.equal(canDismiss(burn({ hash: null, status: "done" })), false);
});

test("a step keeps the time it was first reached", () => {
  let record = at(lock({ times: { lock_include: NOW - 60 } }), "included", { block_number: 7 });
  record = { ...record, times: stampSteps(record, NOW) };
  assert.deepEqual(record.times, { lock_include: NOW - 60, lock_final: NOW });
  assert.deepEqual(stampSteps(record, NOW + 5), record.times);
});

test("a transfer that has ended stays at its step, and nothing can be done about it", () => {
  const failed = lock({ status: "failed", sent: false });
  assert.deepEqual(progressOf(failed, NOW), { step: "lock_include", action: null });
  const contested = at(lock({ status: "contested" }), "mintable");
  assert.deepEqual(progressOf(contested, NOW), { step: "mint_sign", action: null });
  const done = at(lock({ status: "done" }), "redeemed");
  assert.deepEqual(progressOf(done, NOW), { step: null, action: null });
});

test("a lock that was there and is gone can be dismissed once it cannot come back", () => {
  const gone = (head: number, changes: Partial<TransferRecord> = {}) =>
    at(lock({ seen: true, ...changes }), "unknown", { head });
  assert.equal(canDismiss(gone(500), NOW), false);
  assert.equal(canDismiss(gone(501), NOW), true);
  // Found on chain by this browser, so it does not know when it expires.
  const found = gone(501, { expires_at_block: undefined });
  assert.equal(canDismiss(found, NOW + 3600), false);
  assert.equal(canDismiss(found, NOW + 4 * 3600), true);
});

test("a number that another transfer may have used up is no success", () => {
  const state = { phase: "redeemed", nonce: 4, contested: true } as LockState;
  const other = applyState(lock(), state, null, NOW);
  assert.equal(other.status, "contested");
  assert.match(other.error!, /same number, 4/);

  const minted = lock({ redeem: { hash: "c1", sent_at: NOW } });
  assert.equal(applyState(minted, state, "included", NOW).status, "done");
  assert.equal(applyState(minted, state, "failed", NOW).status, "contested");
  // The node may show the count before the receipt.
  assert.equal(applyState(minted, state, "pending", NOW).status, undefined);
  assert.equal(applyState(minted, state, "pending", NOW + 91).status, "contested");
  assert.equal(applyState(lock(), { ...state, contested: false }, null, NOW).status, "done");
});

test("a record says when the server last answered", () => {
  const made = { times: { lock_sign: NOW, lock_include: NOW, lock_final: NOW } };
  const included = { phase: "included", head: 480, block_number: 470 } as LockState;
  assert.deepEqual(applyState(lock(made), included, null, NOW), {
    state: included,
    state_at: NOW,
    seen: true,
    sent: true,
  });
  // Also of one that is not on chain yet, and one that ends with it.
  const unknown = { phase: "unknown", head: 480 } as LockState;
  assert.deepEqual(applyState(lock(made), unknown, null, NOW), { state: unknown, state_at: NOW });
  assert.equal(applyState(lock(made), { ...unknown, head: 501 }, null, NOW).state_at, NOW);
  assert.equal(
    applyState(lock({ ...made, state_at: NOW }), unknown, null, NOW + 5).state_at,
    NOW + 5,
  );

  // A burn's state can stay the same for long. Each change is written, and redraws the page, so
  // the time alone changes it every 20 s at most.
  const confirmed = { phase: "confirmed", block_number: 7 } as const;
  const burnt = burn({ times: { burn_sign: NOW, burn_include: NOW, burn_final: NOW } });
  const first = { ...burnt, ...applyState(burnt, confirmed, null, NOW) };
  assert.equal(first.state_at, NOW);
  const after = (seconds: number) => ({
    ...first,
    ...applyState(first, confirmed, null, NOW + seconds),
  });
  assert.deepEqual(after(5), first);
  assert.deepEqual(after(19.9), first);
  assert.deepEqual(after(20), { ...first, state_at: NOW + 20 });
  // A time in the future is from before the clock was set back, and would stay for long.
  assert.deepEqual(after(-19), first);
  assert.deepEqual(after(-3_600), { ...first, state_at: NOW - 3_600 });
});

test("a burn that is asked about every half a minute loses no time", () => {
  const phases = ["pending", "confirmed", "final", "releasable"] as const;
  // To the second, and as timers and the network have it.
  for (const pauses of [[29.8], [29.8, 30.3], [30.2, 29.7, 30.1]]) {
    // Whichever look finds the next step.
    for (let shift = 0; shift < 3; shift += 1) {
      let record = burn({ times: { burn_sign: NOW } });
      let now = NOW + 1;
      for (let poll = 0; now <= NOW + 301; poll += 1) {
        const phase = phases[Math.min(3, Math.floor((poll + shift) / 3))]!;
        const next = { ...record, ...applyState(record, { phase }, null, now) };
        record = { ...next, times: stampSteps(next, now) };
        assert.equal(record.state_at, now, `${pauses.join()}: poll ${poll}`);
        assert.equal(record.late, undefined, `${pauses.join()}: poll ${poll}`);
        now += pauses[poll % pauses.length]!;
      }
      assert.equal(record.state!.phase, "releasable");
    }
  }
});

test("a stranger's transfer stays while its mint may be on the way", () => {
  const theirs = (changes: Partial<TransferRecord> = {}) =>
    at(lock({ foreign: true, ...changes }), "mintable", { head: 9 });
  const tried = (ago: number) => theirs({ maybe_redeemed: NOW - ago });
  assert.equal(canDismiss(theirs(), NOW), true);
  assert.equal(canDismiss(tried(0), NOW), false);
  assert.equal(canDismiss(tried(599.9), NOW), false);
  assert.equal(canDismiss(tried(600), NOW), true);
  // A recorded one keeps it, however old either is.
  const redeem = { hash: "c1", sent_at: NOW - 9_000 };
  assert.equal(canDismiss(theirs({ redeem, maybe_redeemed: NOW - 9_000 }), NOW), false);
  // It matters for a stranger's only: one's own has its other rules.
  assert.equal(canDismiss(burn({ hash: null, maybe_redeemed: NOW }), NOW), true);

  // The clock was set back: it was just now, and from the server's next answer on it counts.
  const ahead = tried(-7_200);
  assert.equal(canDismiss(ahead, NOW), false);
  const state = ahead.state as LockState;
  const healed = { ...ahead, ...applyState(ahead, state, null, NOW + 5) };
  assert.equal(healed.maybe_redeemed, NOW + 5);
  assert.equal(canDismiss(healed, NOW + 604.9), false);
  assert.equal(canDismiss(healed, NOW + 605), true);
  // Any other time stays as it is.
  assert.equal("maybe_redeemed" in applyState(tried(5), state, null, NOW), false);
  assert.equal("maybe_redeemed" in applyState(theirs(), state, null, NOW), false);

  // What is no time keeps nobody from it.
  for (const junk of [null, "", "x", "99999999999", true, Number.NaN, {}, []]) {
    const broken = theirs({ maybe_redeemed: junk as unknown as number });
    assert.equal(canDismiss(broken, NOW), true, JSON.stringify(junk));
    assert.equal("maybe_redeemed" in applyState(broken, state, null, NOW), false);
  }
});

test("a step that was noticed late is named", () => {
  const signed = { lock_sign: NOW, lock_include: NOW + 5 };
  const unknown = { phase: "unknown", head: 1 } as LockState;
  const included = { phase: "included", head: 2 } as LockState;
  const final = { phase: "final", head: 3 } as LockState;
  const asked = lock({ times: signed, state: unknown, state_at: NOW + 100 });
  const late = (record: TransferRecord, state: LockState | BurnState, now: number) =>
    applyState(record, state, null, now).late;
  // An answer a minute ago is recent enough to say when the step began.
  assert.equal(late(asked, included, NOW + 160), undefined);
  assert.deepEqual(late(asked, included, NOW + 160.1), ["lock_final"]);
  // The step is still the same.
  assert.equal(late(asked, unknown, NOW + 9_000), undefined);
  // Those before it stay.
  const before = { ...asked, state: included, late: ["lock_final"] };
  assert.deepEqual(late(before, final, NOW + 9_000), ["lock_final", "lock_relay"]);
  assert.equal(late(before, final, NOW + 120), undefined);
  // One that was reached before, with its time, as after a reorg.
  const back = { ...asked, state: final, times: { ...signed, lock_final: NOW + 20 } };
  assert.equal(late(back, included, NOW + 9_000), undefined);

  // The end, whichever it is.
  const redeemed = { phase: "redeemed", head: 4 } as LockState;
  const ready = { ...asked, state: { phase: "mintable", head: 3 } as LockState };
  assert.deepEqual(late(ready, redeemed, NOW + 9_000), ["finished"]);
  assert.equal(late(ready, redeemed, NOW + 110), undefined);
  const contested = { ...redeemed, contested: true, nonce: 4 };
  assert.deepEqual(late(ready, contested, NOW + 9_000), ["finished"]);
  assert.deepEqual(late(asked, { phase: "failed", head: 4 } as LockState, NOW + 9_000), [
    "finished",
  ]);

  // Without an answer so far it counts from when it was made, if it was made here.
  const fresh = lock({ times: { lock_sign: NOW } });
  assert.equal(late(fresh, unknown, NOW + 5), undefined);
  assert.equal(late(fresh, included, NOW + 60), undefined);
  assert.deepEqual(late(fresh, included, NOW + 61), ["lock_final"]);
  // Its first step may be noticed late, too, though it was the open one all the time.
  assert.deepEqual(late(fresh, unknown, NOW + 9_000), ["lock_include"]);
  // One that was found on chain began nobody knows when.
  assert.deepEqual(late(lock({ signed: undefined }), final, NOW + 1), ["lock_relay"]);
  assert.deepEqual(late(burn({ state: { phase: "final" } }), { phase: "final" }, NOW + 1), [
    "burn_relay",
  ]);
});

test("the text of a second half that failed can be told from any other", () => {
  assert.equal(redeemFailed("lock"), "The mint failed. Your funds are safe: try again.");
  assert.equal(redeemFailed("burn"), "The release failed. Your funds are safe: try again.");
  const redeem = { hash: "c1", sent_at: NOW };
  const mint = applyState(lock({ redeem }), { phase: "mintable", head: 9 }, "failed", NOW);
  assert.equal(mint.error, redeemFailed("lock"));
  const release = applyState(burn({ redeem }), { phase: "releasable" }, "failed", NOW);
  assert.equal(release.error, redeemFailed("burn"));
});
