import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "vite-plus/test";

import { clockTime, dateTime } from "../../frontend/src/format.ts";
import { historyView, type HistoryView, type Row } from "../../frontend/src/history-view.ts";
import { redeemFailed } from "../../frontend/src/progress.ts";
import { reconcile, Store } from "../../frontend/src/store.ts";
import type { Config, TransferRecord } from "../../frontend/src/types.ts";
import { transferView } from "../../frontend/src/view.ts";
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
  longLock,
  look,
  METAMASK,
  MINT_HASH,
  readyBurn,
  readyLock,
  SAVINGS,
  strangersLock,
  unclearError,
} from "./view-fixtures.ts";

const NBSP = " ";

/** The screens are from 16 December 2026, in whatever zone the reader is. */
const local = (day: number, hour: number, minute: number, second = 0) =>
  new Date(2026, 11, day, hour, minute, second).getTime() / 1000;

/** `B-lock-ready` is drawn at the same moment: the lock of 12:04 has been open for 7:18. */
const NOW = local(16, 12, 11, 18);

const hash = (start: string, end: string) =>
  start + "0".repeat(64 - start.length - end.length) + end;

const MINUTES = 60;

/** A lock that was signed at `signed`, with the stamp that the page gives it. */
const signedLock = (signed: number, changes: Partial<TransferRecord> = {}) =>
  lock({ created_at: signed, times: { lock_sign: signed }, ...changes });

const signedBurn = (signed: number, changes: Partial<TransferRecord> = {}) =>
  burn({ created_at: signed, times: { burn_sign: signed }, ...changes });

/** The five transfers of `T-history`, the oldest first. */
const SCREEN = (() => {
  const unclear = signedLock(local(9, 8, 2), {
    id: "unclear",
    hash: hash("6d25f09a", "b81c3e70"),
    amount_luna: 30_000_000,
    nonce: 4,
    status: "contested",
    finished_at: local(9, 8, 2) + 10 * MINUTES + 47,
    error: unclearError("lock", 4),
  });
  const failed = look(
    signedLock(local(12, 21, 15), {
      id: "failed",
      hash: hash("e3480c7d", "05a9b1f4"),
      amount_luna: 120_000_000,
    }),
    { phase: "failed" },
    local(12, 21, 15) + 8,
  );
  const minted = signedLock(local(14, 9, 41), {
    id: "minted",
    hash: hash("91ba03d6", "7fe2c518"),
    amount_luna: 800_000_000,
    status: "done",
    finished_at: local(14, 9, 41) + 9 * MINUTES + 33,
    redeem: { hash: hash("27fa", "d93e"), sent_at: local(14, 9, 50) },
  });
  const released = signedBurn(local(15, 18, 20), {
    id: "released",
    hash: hash("8be4", "61c0"),
    amount_luna: 250_000_000,
    status: "done",
    finished_at: local(15, 18, 20) + 12 * MINUTES + 20,
    redeem: { hash: hash("c07e51b9", "2d4480af"), sent_at: local(15, 18, 32) },
  });
  const ready = at(
    signedLock(local(16, 12, 4), { id: "ready", hash: hash("4f1c8ae2", "9b07d3e5") }),
    "mintable",
  );
  return [unclear, failed, minted, released, ready];
})();

/** Those of them that "Clear finished" removes: not the one whose outcome is unclear. */
const FINISHED = ["failed", "minted", "released"];

const view = (records: unknown[], shown = 10, config: Config = CONFIG, now = NOW): HistoryView =>
  historyView(records as TransferRecord[], config, shown, now);

/** The only row of a record. */
function row(record: TransferRecord, now = NOW): Row {
  const { rows } = view([record], 10, CONFIG, now);
  assert.equal(rows.length, 1);
  return rows[0]!;
}

const onNimiq = (start: string, end: string) => ({
  short: `${start}${NBSP}…${NBSP}${end}`,
  full: hash(start, end),
  url: `https://v2.nimiqwatch.com/tx/${hash(start, end)}`,
});

const onPolygon = (start: string, end: string) => ({
  short: `0x${start}${NBSP}…${NBSP}${end}`,
  full: `0x${hash(start, end)}`,
  url: `https://polygonscan.com/tx/0x${hash(start, end)}`,
});

test("the five rows of the screen", () => {
  const { rows, more, clearable } = view(SCREEN);
  assert.deepEqual(rows, [
    {
      id: "ready",
      direction: "to-evm",
      sign: "arrow",
      way: "To Polygon",
      nimiq: { title: "12,500 NIM", text: null, hash: onNimiq("4f1c8ae2", "9b07d3e5") },
      evm: { title: "12,500 wNIM", text: "Not minted yet", hash: null },
      when: `Today, ${clockTime(local(16, 12, 4))}`,
      took: "Open for 7:18",
      status: "Ready to mint",
      note: null,
      alarm: false,
      show: "always",
      phone: {
        title: "12,500 NIM",
        status: "Ready to mint",
        when: `Today, ${clockTime(local(16, 12, 4))}`,
      },
    },
    {
      id: "released",
      direction: "to-nimiq",
      sign: "arrow",
      way: "To Nimiq",
      nimiq: { title: "2,500 NIM", text: null, hash: onNimiq("c07e51b9", "2d4480af") },
      evm: { title: "2,500 wNIM", text: null, hash: onPolygon("8be4", "61c0") },
      when: dateTime(local(15, 18, 20)),
      took: "Took 12:20",
      status: "Completed",
      note: null,
      alarm: false,
      show: "phone",
      phone: {
        title: "2,500 NIM",
        status: "Completed",
        when: `${dateTime(local(15, 18, 20))}, took 12:20`,
      },
    },
    {
      id: "minted",
      direction: "to-evm",
      sign: "arrow",
      way: "To Polygon",
      nimiq: { title: "8,000 NIM", text: null, hash: onNimiq("91ba03d6", "7fe2c518") },
      evm: { title: "8,000 wNIM", text: null, hash: onPolygon("27fa", "d93e") },
      when: dateTime(local(14, 9, 41)),
      took: "Took 9:33",
      status: "Completed",
      note: null,
      alarm: false,
      show: "phone",
      phone: {
        title: "8,000 NIM",
        status: "Completed",
        when: `${dateTime(local(14, 9, 41))}, took 9:33`,
      },
    },
    {
      id: "failed",
      direction: "to-evm",
      sign: "failed",
      way: "To Polygon, failed",
      nimiq: { title: "1,200 NIM", text: null, hash: onNimiq("e3480c7d", "05a9b1f4") },
      evm: { title: "Nothing minted", text: "The lock failed on Nimiq", hash: null },
      when: dateTime(local(12, 21, 15)),
      took: "Took 0:08",
      status: "Failed",
      note: "No NIM was locked",
      alarm: true,
      // The spec gives it a button, as there is something to read; the screen has none.
      show: "always",
      phone: {
        title: "1,200 NIM",
        status: "Failed, nothing locked",
        when: dateTime(local(12, 21, 15)),
      },
    },
    {
      id: "unclear",
      direction: "to-evm",
      sign: "unclear",
      way: "To Polygon, unclear",
      nimiq: { title: "300 NIM", text: null, hash: onNimiq("6d25f09a", "b81c3e70") },
      evm: { title: "300 wNIM", text: "May not have arrived", hash: null },
      when: dateTime(local(9, 8, 2)),
      took: "Took 10:47",
      status: "Unclear",
      note: null,
      alarm: true,
      show: "always",
      phone: {
        title: "300 NIM",
        status: "Unclear",
        when: dateTime(local(9, 8, 2)),
      },
    },
  ]);
  assert.equal(more, false);
  assert.deepEqual(clearable.toSorted(), FINISHED);
});

/**
 * What `when` says of a lock signed at `signed`, and of one that was found then: in a process of
 * its own, as zone and locale are those of the process.
 */
function whenIn(zone: string, locale: string, signed: Record<string, number>, now: number) {
  const module = JSON.stringify(
    new URL("../../frontend/src/history-view.ts", import.meta.url).href,
  );
  const script = `
    import { historyView } from ${module};
    const record = (id, created_at, times) =>
      ({ id, kind: "lock", status: "open", created_at, times });
    const records = Object.entries(${JSON.stringify(signed)}).flatMap(([id, time]) => [
      record(id, time, { lock_sign: time }),
      record("found " + id, time),
    ]);
    const { rows } = historyView(records, ${JSON.stringify(CONFIG)}, 10, ${now});
    console.log(JSON.stringify(Object.fromEntries(rows.map(({ id, when }) => [id, when]))));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, TZ: zone, LC_ALL: locale },
      encoding: "utf8",
    }),
  ) as Record<string, string>;
}

const utc = (...parts: [number, number, number, number, number]) => Date.UTC(...parts) / 1000;

test("the time is the reader's, in the reader's words", () => {
  // Noon in Berlin on 16 December, and the evening before.
  const signed = { today: utc(2026, 11, 16, 11, 4), before: utc(2026, 11, 15, 17, 20) };
  const now = signed.today + 438;
  assert.deepEqual(whenIn("Europe/Berlin", "en_GB.UTF-8", signed, now), {
    today: "Today, 12:04",
    before: "15 Dec, 18:20",
    "found today": "Found today, 12:04",
    "found before": "Found 15 Dec, 18:20",
  });
  // It is already the 17th there, and was the 16th "before".
  assert.deepEqual(whenIn("Pacific/Kiritimati", "en_GB.UTF-8", signed, now), {
    today: "Today, 01:04",
    before: "16 Dec, 07:20",
    "found today": "Found today, 01:04",
    "found before": "Found 16 Dec, 07:20",
  });
  assert.deepEqual(whenIn("America/New_York", "en_US.UTF-8", signed, now), {
    today: "Today, 06:04 AM",
    before: "Dec 15, 12:20 PM",
    "found today": "Found today, 06:04 AM",
    "found before": "Found Dec 15, 12:20 PM",
  });
});

test("a date in another year names the year instead of the time", () => {
  const signed = {
    "a year ago": utc(2025, 11, 15, 17, 20),
    "before midnight": utc(2026, 11, 31, 22, 30),
    "after midnight": utc(2026, 11, 31, 23, 30),
  };
  // In Berlin it is New Year's Day since 23:00 UTC.
  const berlin = (now: number, locale = "en_US.UTF-8") =>
    whenIn("Europe/Berlin", locale, signed, now);
  assert.deepEqual(berlin(utc(2026, 11, 31, 23, 45)), {
    "a year ago": "Dec 15, 2025",
    "found a year ago": "Found Dec 15, 2025",
    "before midnight": "Dec 31, 2026",
    "found before midnight": "Found Dec 31, 2026",
    "after midnight": "Today, 12:30 AM",
    "found after midnight": "Found today, 12:30 AM",
  });
  const eve = berlin(utc(2026, 11, 31, 22, 45));
  assert.equal(eve["a year ago"], "Dec 15, 2025");
  assert.equal(eve["before midnight"], "Today, 11:30 PM");
  // A clock that was set back into the old year.
  assert.equal(eve["after midnight"], "Jan 1, 2027");
  // The same year, but another day.
  assert.equal(berlin(utc(2027, 5, 1, 12, 0))["after midnight"], "Jan 1, 12:30 AM");
  // As the locale writes it.
  assert.equal(berlin(utc(2027, 5, 1, 12, 0), "en_GB.UTF-8")["a year ago"], "15 Dec 2025");
  assert.equal(berlin(utc(2027, 5, 1, 12, 0), "de_DE.UTF-8")["a year ago"], "15. Dez. 2025");
});

test("every state has its words, in both directions", () => {
  const minting = { hash: MINT_HASH, sent_at: NOW - 10 };
  const failedLock = look(lock(), { phase: "failed" }, NOW);
  const failedBurn = look(burn(), { phase: "failed" }, NOW);
  const expired = look(lock({ expires_at_block: 5 }), { phase: "unknown", head: 6 }, NOW);
  const refused = lock({
    status: "failed",
    error: "The node says: no. Really. ",
    finished_at: NOW,
  });
  const unclearLock = doneLock({
    status: "contested",
    error: unclearError("lock", 7),
    redeem: null,
  });
  const unclearBurn = doneBurn({
    status: "contested",
    error: unclearError("burn", 4),
    redeem: null,
  });
  const NIM = "12,500 NIM";
  const WNIM = "12,500 wNIM";
  const BURNED = "2,500 wNIM";
  const FREED = "2,500 NIM";
  const EXPIRED = "The lock was not included in time, and no longer can be";

  // The sign, the title and text where it arrives, the status and its note, red or not, "Show".
  type Said = [Row["sign"], string, string | null, string, string | null, boolean, Row["show"]];
  const said: [string, TransferRecord, Said][] = [
    [
      "a lock that may not have been sent",
      lock({ sent: false }),
      ["unclear", WNIM, "Not on its way yet", "Maybe not sent", null, true, "always"],
    ],
    [
      "a burn whose wallet did not say",
      burn({ hash: null }),
      ["unclear", FREED, "Not on its way yet", "Maybe not sent", null, true, "always"],
    ],
    [
      "a lock on its way",
      crossingLock(),
      ["arrow", WNIM, "Not minted yet", "On its way", null, false, "always"],
    ],
    [
      "a burn on its way",
      crossingBurn(),
      ["arrow", FREED, "Not released yet", "On its way", null, false, "always"],
    ],
    [
      "a lock with hours to go",
      longLock(),
      ["arrow", WNIM, "Not minted yet", "On its way", null, false, "always"],
    ],
    [
      "a lock to mint",
      readyLock(),
      ["arrow", WNIM, "Not minted yet", "Ready to mint", null, false, "always"],
    ],
    [
      "a burn to release",
      readyBurn(),
      ["arrow", FREED, "Not released yet", "Ready to release", null, false, "always"],
    ],
    [
      "a mint that failed",
      readyLock({ error: redeemFailed("lock") }),
      ["failed", WNIM, "Not minted yet", "The mint failed", null, true, "always"],
    ],
    [
      "a release that failed",
      readyBurn({ error: redeemFailed("burn") }),
      ["failed", FREED, "Not released yet", "The release failed", null, true, "always"],
    ],
    [
      "a mint that was sent",
      readyLock({ redeem: minting }),
      ["arrow", WNIM, null, "Being minted", null, false, "always"],
    ],
    [
      "a release that was sent",
      readyBurn({ redeem: minting }),
      ["arrow", FREED, null, "Being released", null, false, "always"],
    ],
    ["a minted lock", doneLock(), ["arrow", WNIM, null, "Completed", null, false, "phone"]],
    ["a released burn", doneBurn(), ["arrow", FREED, null, "Completed", null, false, "phone"]],
    [
      "a lock that may not have arrived",
      unclearLock,
      ["unclear", WNIM, "May not have arrived", "Unclear", null, true, "always"],
    ],
    [
      "a burn that may not have arrived",
      unclearBurn,
      ["unclear", FREED, "May not have arrived", "Unclear", null, true, "always"],
    ],
    [
      "a lock that failed on Nimiq",
      failedLock,
      [
        "failed",
        "Nothing minted",
        "The lock failed on Nimiq",
        "Failed",
        "No NIM was locked",
        true,
        "always",
      ],
    ],
    [
      "a burn that failed",
      failedBurn,
      [
        "failed",
        "Nothing released",
        "The burn failed",
        "Failed",
        "No wNIM was burned",
        true,
        "always",
      ],
    ],
    [
      "a lock that expired",
      expired,
      ["failed", "Nothing minted", EXPIRED, "Failed", "No NIM was locked", true, "always"],
    ],
    // The server's own words, which can be long: the Transfer page has them.
    [
      "a lock that was turned down",
      refused,
      ["failed", "Nothing minted", "The lock failed", "Failed", null, true, "always"],
    ],
    [
      "a failure without a reason",
      burn({ status: "failed" }),
      ["failed", "Nothing released", "The burn failed", "Failed", null, true, "always"],
    ],
  ];
  for (const [name, record, expected] of said) {
    const { sign, nimiq, evm, status, note, alarm, show, direction } = row(record);
    const isLock = record.kind === "lock";
    const [sent, received] = isLock ? [nimiq, evm] : [evm, nimiq];
    assert.deepEqual(
      [sign, received.title, received.text, status, note, alarm, show],
      expected,
      name,
    );
    assert.equal(direction, isLock ? "to-evm" : "to-nimiq", name);
    assert.equal(sent.title, isLock ? NIM : BURNED, name);
    assert.equal(sent.text, null, name);
  }
});

test("a phone names the amount in NIM, and what did not happen", () => {
  const FAILED_LOCK = "Failed, nothing locked";
  const FAILED_BURN = "Failed, nothing burned";
  for (const [record, title, status] of [
    [lock({ sent: false }), "12,500 NIM", "Maybe not sent"],
    [crossingBurn(), "2,500 NIM", "On its way"],
    [readyBurn(), "2,500 NIM", "Ready to release"],
    [readyLock({ error: redeemFailed("lock") }), "12,500 NIM", "The mint failed"],
    [doneBurn(), "2,500 NIM", "Completed"],
    [doneLock({ status: "contested" }), "12,500 NIM", "Unclear"],
    [readyBurn({ status: "dismissed" }), "2,500 NIM", "Dismissed"],
    [look(lock(), { phase: "failed" }, NOW), "12,500 NIM", FAILED_LOCK],
    [look(burn(), { phase: "failed" }, NOW), "2,500 NIM", FAILED_BURN],
    [burn({ status: "failed", error: "The server’s own words." }), "2,500 NIM", FAILED_BURN],
    [crossingLock({ amount_luna: undefined }), "—", "On its way"],
    [burn({ status: "failed", amount_luna: undefined }), "—", FAILED_BURN],
  ] as const) {
    const { phone } = row(record);
    assert.deepEqual([phone.title, phone.status], [title, status], JSON.stringify(record));
  }
});

test("a phone says how long only of completed transfers, and only if it is known", () => {
  const signed = local(15, 18, 20);
  const ended = { finished_at: signed + 740 };
  const when = dateTime(signed);
  for (const [record, expected] of [
    [signedBurn(signed, { ...ended, status: "done" }), `${when}, took 12:20`],
    [signedBurn(signed, { ...ended, status: "done", late: ["finished"] }), when],
    [signedBurn(signed, { ...ended, status: "failed" }), when],
    [signedBurn(signed, { ...ended, status: "contested" }), when],
    [signedBurn(signed, { ...ended, status: "dismissed" }), when],
    [signedBurn(signed), when],
    [signedBurn(signed, { ...ended, status: "done", times: {} }), `Found ${when}`],
  ] as const) {
    const { phone } = row(record);
    assert.equal(phone.when, expected, JSON.stringify(record));
  }
});

test("the transactions of both halves are named where they happened", () => {
  const minting = row(readyLock({ redeem: { hash: MINT_HASH, sent_at: NOW } }));
  assert.equal(minting.evm.hash?.full, `0x${MINT_HASH}`);
  // It did not go through for certain, but it is what there is to look at.
  const unclear = row(doneLock({ status: "contested", error: unclearError("lock", 7) }));
  assert.equal(unclear.evm.text, "May not have arrived");
  assert.equal(unclear.evm.hash?.url, `https://polygonscan.com/tx/0x${MINT_HASH}`);
  // Minted from another device: nobody here knows by which transaction.
  const elsewhere = row(doneLock({ redeem: null }));
  assert.deepEqual(elsewhere.evm, { title: "12,500 wNIM", text: null, hash: null });
  assert.equal(elsewhere.status, "Completed");
});

test("a chain without an explorer has hashes without links", () => {
  const devnet: Config = {
    ...CONFIG,
    evm: { ...CONFIG.evm, explorer_url: null, explorer_name: null },
    nimiq: {
      suffix: "Devnet",
      explorer_url: null,
      explorer_name: null,
      wallet_url: null,
      faucet_url: null,
    },
  };
  const { rows } = view(SCREEN, 10, devnet);
  const released = rows.find(({ id }) => id === "released")!;
  assert.deepEqual(released.nimiq.hash, { ...onNimiq("c07e51b9", "2d4480af"), url: null });
  assert.deepEqual(released.evm.hash, { ...onPolygon("8be4", "61c0"), url: null });
  // The chain's own explorer otherwise.
  const [minted] = view([doneLock()], 10, ETHEREUM).rows;
  assert.equal(minted!.evm.hash?.url, `https://etherscan.io/tx/0x${MINT_HASH}`);
});

test("open transfers come first, then the newest of the others", () => {
  const ids = (records: TransferRecord[], shown?: number) =>
    view(records, shown).rows.map(({ id }) => id);
  const old = crossingLock({ id: "old and open", created_at: local(1, 9, 0) });
  const newer = crossingBurn({ id: "newer and open", created_at: local(2, 9, 0) });
  assert.deepEqual(ids([...SCREEN, old, newer]), [
    "ready",
    "newer and open",
    "old and open",
    "released",
    "minted",
    "failed",
    "unclear",
  ]);
  // One without a time is the last of its kind, and does not mix up the others.
  const timeless = doneLock({ id: "timeless", created_at: Number.NaN });
  assert.deepEqual(ids([timeless, ...SCREEN]), [
    "ready",
    "released",
    "minted",
    "failed",
    "unclear",
    "timeless",
  ]);
  // The store's list stays as it is.
  const records = [...SCREEN];
  view(records);
  assert.deepEqual(records, SCREEN);
});

test("only the finished ones are counted, and the rest can be asked for", () => {
  const finished = Array.from({ length: 12 }, (_, index) =>
    doneLock({ id: `done ${index}`, created_at: NOW - index }),
  );
  const open = Array.from({ length: 11 }, (_, index) =>
    crossingLock({ id: `open ${index}`, created_at: NOW - 1000 - index }),
  );
  const first = view([...finished, ...open], 10);
  assert.equal(first.rows.length, 21);
  assert.equal(first.more, true);
  assert.deepEqual(
    first.rows.slice(0, 11).map(({ id }) => id),
    open.map(({ id }) => id),
  );
  assert.equal(first.rows.at(-1)!.id, "done 9");
  const all = view([...finished, ...open], 20);
  assert.equal(all.rows.length, 23);
  assert.equal(all.more, false);
  // Exactly as many as are shown: there are no older ones.
  assert.equal(view(finished.slice(0, 10), 10).more, false);
  assert.equal(view(finished.slice(0, 11), 10).more, true);
  assert.equal(view(open, 10).more, false);
});

test("what is off the list is dismissed, whatever its state", () => {
  const off = { status: "dismissed", finished_at: NOW } as const;
  for (const record of [
    readyLock({ ...off, foreign: true }),
    crossingBurn({ ...off, foreign: true }),
    at(lock({ ...off, seen: true }), "unknown"),
    at(burn(off), "unknown"),
    readyLock({ ...off, error: redeemFailed("lock") }),
  ]) {
    const { status, note, alarm, sign, show, took } = row(record);
    assert.deepEqual(
      { status, note, alarm, sign, show, took },
      { status: "Dismissed", note: null, alarm: false, sign: "arrow", show: "phone", took: null },
      JSON.stringify(record),
    );
  }
  // It counts as one of the others, and can be cleared.
  const { rows, clearable } = view([readyLock({ ...off, id: "off" }), ...SCREEN]);
  assert.equal(rows[0]!.id, "ready");
  assert.deepEqual(clearable.toSorted(), [...FINISHED, "off"].toSorted());
});

test("only what is finished can be cleared, as the store does it", () => {
  assert.deepEqual(view([readyLock(), crossingBurn()]).clearable, []);
  assert.deepEqual(view([readyLock(), doneBurn()]).clearable, [doneBurn().id]);

  const kept = new Map<string, string>();
  const store = new Store(
    {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    },
    "test",
  );
  for (const record of SCREEN) store.add(record);
  store.clearFinished(view(store.all()).clearable);
  const left = view(store.all());
  assert.deepEqual(
    left.rows.map(({ id }) => id),
    ["ready", "unclear"],
  );
  assert.deepEqual(left.clearable, []);
});

test("nothing to list", () => {
  assert.deepEqual(view([]), { rows: [], more: false, clearable: [] });
});

test("a time is only given if this browser saw both ends of it", () => {
  const signed = local(16, 11, 0);
  const done = signedLock(signed, { status: "done", finished_at: signed + 600 });
  assert.equal(row(done).took, "Took 10:00");
  for (const [name, record] of [
    ["the end was noticed late", { ...done, late: ["finished"] }],
    ["the end has no time", { ...done, finished_at: null }],
    ["the signature has no time", { ...done, times: {} }],
    ["the signature was noticed late", { ...done, late: ["lock_sign"] }],
    ["the end is before the start", { ...done, finished_at: signed - 1 }],
  ] as const) {
    assert.equal(row(record as TransferRecord).took, null, name);
  }
  // Steps in between that were noticed late are nothing against it.
  assert.equal(row({ ...done, late: ["lock_relay", "mint_sign"] }).took, "Took 10:00");

  // Minted while the page was closed, and noticed hours later.
  const sent = signedLock(signed, { state_at: signed });
  const noticed = look(sent, { phase: "redeemed" }, signed + 4 * 3600);
  assert.equal(noticed.status, "done");
  assert.equal(row(noticed).took, null);

  // Both count from the signature, not from when the record was made.
  const open = signedLock(signed, { created_at: signed - 500 });
  assert.equal(row(open, signed + 5025).took, "Open for 1:23:45");
  assert.equal(row(open, signed + 59.9).took, "Open for 0:59");
  // A clock that was set back.
  assert.equal(row(open, signed - 60).took, null);
});

test("the time is the one of the Transfer page", () => {
  for (const seconds of [0.2, 59.5, 438, 5025.7]) {
    const signed = NOW - 0.6 - seconds;
    const record = doneLock({ times: { lock_sign: signed }, finished_at: signed + seconds });
    const [text] = transferView(input({ selected: record, now: NOW })).evm.texts;
    assert.equal(text, `${row(record).took!.replace("Took", "Completed in")}.`);
  }
});

test("a transfer that was found says when it was found, and no age", () => {
  const { add } = reconcile([], [strangersLock({ own: true })], { nimiq: SAVINGS, evm: METAMASK });
  const found = { status: "open", created_at: NOW - 60, times: {}, ...add[0]! } as TransferRecord;
  const { when, took } = row(found);
  assert.equal(when, `Found today, ${clockTime(NOW - 60)}`);
  assert.equal(took, null);
  // Still so once it is over, and on another day.
  const over = row({ ...found, created_at: local(9, 8, 2), status: "done", finished_at: NOW });
  assert.equal(over.when, `Found ${dateTime(local(9, 8, 2))}`);
  assert.equal(over.took, null);
});

test("a time that cannot be right is none", () => {
  for (const created_at of [0, -1, Number.NaN, 1e300]) {
    assert.equal(row(signedLock(NOW, { created_at })).when, "—");
    assert.equal(row(lock({ created_at })).when, "—");
  }
  // A clock that was set back by a day: this is not today.
  const tomorrow = local(17, 12, 4);
  assert.equal(row(signedLock(tomorrow)).when, dateTime(tomorrow));
});

test("a record without a hash or an amount", () => {
  const { nimiq, evm, when, status } = row(burn({ hash: null, amount_luna: undefined }));
  assert.deepEqual(evm, { title: "—", text: null, hash: null });
  assert.deepEqual(nimiq, { title: "—", text: "Not on its way yet", hash: null });
  assert.equal(status, "Maybe not sent");
  assert.notEqual(when, "—");
  const failed = row(lock({ hash: null, amount_luna: undefined, status: "failed" }));
  assert.deepEqual(failed.nimiq, { title: "—", text: null, hash: null });
  assert.equal(failed.evm.title, "Nothing minted");
  // The smallest and the largest amounts.
  assert.equal(row(lock({ amount_luna: 1 })).nimiq.title, "0.00001 NIM");
  assert.equal(
    row(lock({ amount_luna: Number.MAX_SAFE_INTEGER })).evm.title,
    "90,071,992,547.40991 wNIM",
  );
});

test("a damaged record gives a row or none, and no nonsense", () => {
  const whole = [
    ...SCREEN,
    lock({ sent: false }),
    longLock(),
    readyLock({ error: redeemFailed("lock") }),
    readyLock({ redeem: { hash: MINT_HASH, sent_at: NOW } }),
    burn({ hash: null }),
    crossingBurn(),
    readyBurn({ status: "dismissed", finished_at: NOW }),
    doneBurn(),
  ];
  const junk = [undefined, null, "", "x", 0, -1, Number.NaN, 1.5, 1e300, true, {}, [], [null]];
  const damaged: unknown[] = [{}, null, "x", 7, [], { kind: "lock" }, { kind: "burn" }];
  for (const record of whole) {
    const keys = new Set([...Object.keys(record), "late", "state", "redeem", "error", "times"]);
    for (const value of junk) {
      for (const key of keys) damaged.push({ ...record, [key]: value });
      damaged.push({ ...record, state: { ...record.state, phase: value } });
      damaged.push({ ...record, times: { lock_sign: value, burn_sign: value } });
      damaged.push({ ...record, redeem: { hash: value, sent_at: value } });
    }
  }
  assert.ok(damaged.length > 2_000);
  for (const one of damaged) {
    const name = JSON.stringify(one);
    const { rows } = view([one]);
    const { id, kind } = (one ?? {}) as Partial<TransferRecord>;
    const listed = (kind === "lock" || kind === "burn") && typeof id === "string" && id !== "";
    assert.equal(rows.length, listed ? 1 : 0, name);
    for (const { nimiq, evm, when, took, status, note, phone } of rows) {
      for (const text of [nimiq.title, evm.title, when, status, ...Object.values(phone)]) {
        assert.ok(typeof text === "string" && text !== "", name);
      }
      const texts = [nimiq, evm].flatMap(({ title, text, hash: one }) => [
        title,
        text,
        one?.short,
        one?.url,
      ]);
      for (const text of [...texts, when, took, status, note, ...Object.values(phone)]) {
        assert.doesNotMatch(text ?? "", /undefined|null|NaN|Invalid|Infinity|\[object/, name);
      }
    }
    // Nor does it take the others with it.
    const among = view([...SCREEN, one]).rows.map(({ id }) => id);
    for (const { id } of SCREEN) assert.ok(among.includes(id), name);
  }
});

test("a record without an id cannot be opened, so it is not listed", () => {
  const nameless = { id: undefined } as unknown as Partial<TransferRecord>;
  for (const record of [doneLock({ id: "" }), doneLock(nameless), readyLock({ id: "" })]) {
    assert.deepEqual(view([record]), { rows: [], more: false, clearable: [] });
  }
  // Nor is it counted.
  assert.equal(view([doneLock({ id: "" }), doneLock()], 1).more, false);
});

test("a status that nobody knows hides nothing", () => {
  const odd = readyLock({ status: "odd" as TransferRecord["status"] });
  const { show, took, status } = row(odd);
  assert.deepEqual([show, took, status], ["always", null, "Ready to mint"]);
});
