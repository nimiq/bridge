import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import type { TransferRecord } from "../../frontend/src/types.ts";
import { transferView, type During, type Input } from "../../frontend/src/view.ts";
import {
  burn,
  crossingBurn,
  crossingLock,
  doneLock,
  input,
  lock,
  readyBurn,
  readyLock,
  STRANGER_EVM,
} from "./view-fixtures.ts";
import { CONNECTED, record } from "./view-helpers.ts";

test("a wallet is still being asked once the transfer is kept", () => {
  // A burn is kept before the wallet is asked, and shown at once.
  const burn = record({ kind: "burn", hash: null });
  const asked = input({ direction: "burn", busy: { during: "burn" }, records: [burn] });
  assert.equal(transferView(asked).state, "waiting");
  assert.equal(transferView({ ...asked, selected: burn }).state, "waiting");
});

test("an open transfer of one's own is never hidden behind a new one", () => {
  const selected = transferView(input({ selected: crossingLock() }));
  assert.equal(selected.state, "crossing");
  assert.deepEqual(transferView(input({ records: [crossingLock()] })), selected);
  // What is selected comes first, whatever the direction of the page.
  const both = input({ records: [crossingLock(), readyBurn()], selected: readyBurn() });
  assert.equal(transferView(both).nimiq.number.label, "Ready to release, in NIM");
  // One in the other direction leaves room for a new one, and has its strip.
  const other = transferView(input({ records: [crossingBurn()] }));
  assert.equal(other.state, "new");
  assert.deepEqual(
    other.strips.map((strip) => strip.id),
    ["the-burn"],
  );
  // A finished one is shown when it is selected, and does not stand in the way otherwise.
  assert.equal(transferView(input({ records: [doneLock()] })).state, "new");
  assert.equal(transferView(input({ selected: doneLock() })).state, "done");
});

/** What can be asked about a transfer, with one that it can be asked about, and one like it. */
const ABOUT: [During, TransferRecord, TransferRecord][] = [
  ["mint", readyLock(), readyLock({ id: "another" })],
  ["release", readyBurn(), readyBurn({ id: "another" })],
  ["resend", lock({ sent: false }), lock({ id: "another", sent: false })],
  ["dismiss", burn({ hash: null }), burn({ id: "another", hash: null })],
  ["burn", burn({ hash: null }), burn({ id: "another", hash: null })],
  ["lock", crossingLock(), crossingLock({ id: "another" })],
];

test("what is asked about one transfer, or was answered, is not said at another", () => {
  for (const [during, asked, another] of ABOUT) {
    const { id } = asked;
    const on = (selected: TransferRecord, changes: Partial<Input>) =>
      transferView(input({ selected, records: [asked, another], ...changes }));
    const problem = { during, code: null, message: "Odd.", maybeSent: false };
    const here = on(asked, { problem });
    assert.match(JSON.stringify(here), /Odd\./, during);
    assert.deepEqual(on(asked, { problem: { ...problem, id } }), here, during);
    assert.deepEqual(on(another, { problem: { ...problem, id } }), on(another, {}), during);

    if (during === "dismiss") continue;
    const direction = asked.kind;
    const busy = { during };
    assert.deepEqual(
      on(asked, { direction, busy: { during, id } }),
      on(asked, { direction, busy }),
      during,
    );
    // There it is like anything else that is asked for: nothing else can be, until it is over.
    const view = on(another, { direction, busy: { during, id } });
    assert.equal(view.busy, true, during);
    assert.deepEqual(view, on(another, { direction, busy: { during: "find" } }), during);
  }
});

test("what is asked about a transfer is said there, whichever account is connected by now", () => {
  const session = { ...CONNECTED, evm: STRANGER_EVM };
  const busy = { during: "lock", id: "the-lock" } as const;
  const sending = input({ session, busy, records: [lock()], selected: lock() });
  assert.equal(transferView(sending).state, "waiting");
  // Its record is gone, and the wallet asks all the same.
  assert.equal(transferView({ ...sending, records: [], selected: null }).state, "waiting");
});

test("a transfer that has ended is not waited for, whatever its wallet still asks", () => {
  const busy = { during: "lock", id: "the-lock" } as const;
  for (const status of ["done", "failed", "contested"] as const) {
    const ended = doneLock({ id: "the-lock", status });
    const on = { selected: ended, records: [ended], busy };
    const view = transferView(input(on));
    assert.equal(view.state, status === "contested" ? "unclear" : status);
    assert.equal(view.busy, true, status);
  }
});

test("before a transfer, an answer is told only if its record is gone", () => {
  // A burn's record goes if the wallet has declined it.
  const problem = { during: "burn", code: "evm-declined", message: "", maybeSent: false } as const;
  const asked = input({ direction: "burn", problem });
  assert.equal(transferView(asked).evm.strong, "Nothing was burned.");
  const gone = { ...asked, problem: { ...problem, id: "the-burn" } };
  assert.deepEqual(transferView(gone), transferView(asked));
  // One to another account is still there, and says it itself.
  const records = [burn({ nimiq: "NQ00 ANOTHER" })];
  assert.deepEqual(
    transferView({ ...gone, records }),
    transferView({ ...asked, records, problem: null }),
  );
});
