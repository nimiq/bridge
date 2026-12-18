import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { ASKING, statusView, type Relay } from "../../frontend/src/status-view.ts";
import type { Status } from "../../frontend/src/types.ts";
import { CONFIG, ETHEREUM } from "./view-fixtures.ts";

/** What the server says in `T-status`. */
const STATUS: Status = {
  connections: { nimiq: true, evm: true, relay: true },
  nimiq: { block_height: 41_208_812 },
  evm: {
    ...CONFIG.evm,
    served_chain_id: 137,
    block_height: 80_114_506,
    oracle_latest_height: 41_208_780,
    oracle_header_interval: 60,
  },
  relayer: {
    mismatches: [],
    refuses: false,
    submitted_height: 41_208_780,
    backlog: 0,
    record_count: 1_204,
    evm_scanned_block: 80_114_501,
    evm_final_block: 80_114_501,
    evm_finality_age: 7,
    evm_finality_lag: 5,
    evm_finality_stalled: false,
    deep_reorg_alarms: [],
  },
  index: { complete: true, percent: 100 },
  errors: {},
};

type Changes = { [Part in keyof Status]?: Partial<Status[Part]> };

/** `STATUS` with other values in some of its parts. */
const changed = (changes: Changes) =>
  Object.fromEntries(
    Object.entries(STATUS).map(([part, values]) => [
      part,
      { ...values, ...changes[part as keyof Status] },
    ]),
  ) as unknown as Status;

const shown = (changes: Changes = {}, config = CONFIG) => statusView(changed(changes), config);

const GOOD = { word: "On time", tone: "good" } as const;
const DELAYED = { word: "Delayed", tone: "bad" } as const;
const ATTENTION = { word: "Needs attention", tone: "bad" } as const;
const UNKNOWN = { word: "Unknown", tone: "none" } as const;

const WRONG_BRIDGE =
  "The relayer and this page do not work on the same bridge. The bridge’s operator has to fix this.";
const WAITING = "New transfers and the progress of open ones have to wait. Your funds are safe.";
const ORACLE_BEHIND =
  "Polygon knows Nimiq only up to block 41,204,460. Newer locks can be minted once the relayer " +
  "has caught up. Moving NIM back from Polygon is not affected.";
const STALLED =
  "Polygon has not made new blocks final for a while. Burns can be released once it has. " +
  "Moving NIM to Polygon is not affected.";
const SCAN_BEHIND =
  "Burns can be released once the relayer has caught up. Moving NIM to Polygon is not affected.";
const REORG =
  "Polygon changed a block that was already final, so recent burns may be missing. The bridge’s " +
  "operator has to check this by hand.";

test("the screen where everything works", () => {
  assert.deepEqual(shown(), {
    level: "ok",
    sign: "Working",
    reading: false,
    heading: "Everything works",
    text: "Both chains and the relayer are reachable, and the relayer is up to date.",
    short: "Both chains and the relayer are reachable, and the relayer is up to date.",
    nimiq: { word: "Reachable", head: "41,208,812" },
    evm: { word: "Reachable", head: "80,114,506" },
    left: { number: "41,208,780", ...GOOD },
    right: { number: "1,204", ...GOOD },
  });
});

const DOWN = { connections: { nimiq: false, evm: true, relay: true } };
const NO_RELAYER: Changes = {
  connections: { ...STATUS.connections, relay: false },
  errors: { relayer: "…" },
};
const REORGED: Changes = { relayer: { deep_reorg_alarms: [{ block: 1 }] } };
const BEHIND: Changes = { evm: { oracle_latest_height: 41_204_460 } };
const READING: Changes = { index: { complete: false, percent: 43 } };

type Word = Omit<Relay, "number">;

test("the sign says that something cannot be reached only if it is a chain, or the server", () => {
  const signOf = (changes: Changes) => shown(changes).sign;
  assert.equal(signOf(REORGED), "Needs attention");
  assert.equal(signOf(BEHIND), "Delayed");
  assert.equal(signOf(READING), "Almost ready");
  assert.equal(signOf(DOWN), "Not reachable");
  assert.equal(statusView(null, CONFIG).sign, "Not reachable");
  assert.equal(signOf(NO_RELAYER), "Not everything could be checked");
  assert.equal(signOf({ evm: { oracle_latest_height: null } }), "Not everything could be checked");
});

test("the first problem that applies is told", () => {
  const rows: [Changes, string, string, string, Word, Word][] = [
    [
      {},
      "ok",
      "Everything works",
      "Both chains and the relayer are reachable, and the relayer is up to date.",
      GOOD,
      GOOD,
    ],
    [REORGED, "attention", "Wait before you transfer", REORG, GOOD, ATTENTION],
    [
      { relayer: { mismatches: ["EVM bridge: …"] } },
      "attention",
      "Wait before you transfer",
      WRONG_BRIDGE,
      ATTENTION,
      ATTENTION,
    ],
    // The server names the refusal as an error of the relayer's, too.
    [
      { relayer: { refuses: true }, errors: { relayer: "The relayer refuses its bridge: …" } },
      "attention",
      "Wait before you transfer",
      WRONG_BRIDGE,
      ATTENTION,
      ATTENTION,
    ],
    [
      { relayer: { refuses: true } },
      "attention",
      "Wait before you transfer",
      WRONG_BRIDGE,
      ATTENTION,
      ATTENTION,
    ],
    [
      { evm: { served_chain_id: 1 } },
      "attention",
      "Wait before you transfer",
      WRONG_BRIDGE,
      ATTENTION,
      ATTENTION,
    ],
    [DOWN, "down", "Nimiq cannot be reached", WAITING, UNKNOWN, GOOD],
    [
      { connections: { nimiq: true, evm: false, relay: true } },
      "down",
      "Polygon cannot be reached",
      WAITING,
      UNKNOWN,
      GOOD,
    ],
    [
      { connections: { nimiq: false, evm: false, relay: true } },
      "down",
      "Nimiq and Polygon cannot be reached",
      WAITING,
      UNKNOWN,
      GOOD,
    ],
    [
      NO_RELAYER,
      "down",
      "The relayer cannot be reached",
      "Transfers that are on their way arrive once it is back. Your funds are safe.",
      UNKNOWN,
      UNKNOWN,
    ],
    [
      READING,
      "reading",
      "Almost ready",
      "The server is still reading past burns, 43 % so far. New transfers can start once it is " +
        "done.",
      GOOD,
      GOOD,
    ],
    [BEHIND, "delayed", "Minting is delayed", ORACLE_BEHIND, DELAYED, GOOD],
    [
      { relayer: { evm_finality_stalled: true } },
      "delayed",
      "Releasing is delayed",
      STALLED,
      GOOD,
      DELAYED,
    ],
    [
      { relayer: { evm_scanned_block: 80_113_500 } },
      "delayed",
      "Releasing is delayed",
      SCAN_BEHIND,
      GOOD,
      DELAYED,
    ],
    // Finality has to resume before the relayer can go on.
    [
      { relayer: { evm_scanned_block: 80_113_500, evm_finality_stalled: true } },
      "delayed",
      "Releasing is delayed",
      STALLED,
      GOOD,
      DELAYED,
    ],
  ];
  for (const [changes, level, heading, text, left, right] of rows) {
    const view = shown(changes);
    const name = JSON.stringify(changes);
    assert.deepEqual([view.level, view.heading, view.text], [level, heading, text], name);
    const { number: _left, ...leftWord } = view.left;
    const { number: _right, ...rightWord } = view.right;
    assert.deepEqual([leftWord, rightWord], [left, right], name);
  }
});

test("several problems: the heading is the first one's, and each word has its own", () => {
  // Each with all that come after it in the spec's table.
  const all: Changes[] = [
    { relayer: { evm_finality_stalled: true } },
    BEHIND,
    READING,
    NO_RELAYER,
    DOWN,
    { relayer: { mismatches: ["EVM bridge: …"] } },
    REORGED,
  ];
  const headings: string[] = [];
  const sum: Record<string, Record<string, unknown>> = {};
  for (const changes of all) {
    for (const [part, values] of Object.entries(changes)) {
      sum[part] = { ...sum[part], ...values };
    }
    // The relayer stays away once it is, whichever chain goes next.
    if (changes === DOWN) sum.connections = { nimiq: false, evm: true, relay: false };
    headings.push(shown(sum as Changes).heading);
  }
  assert.deepEqual(headings, [
    "Releasing is delayed",
    "Minting is delayed",
    "Almost ready",
    "The relayer cannot be reached",
    "Nimiq cannot be reached",
    "Wait before you transfer",
    "Wait before you transfer",
  ]);
  const last = shown(sum as Changes);
  assert.equal(last.text, REORG);
  assert.equal(last.reading, true);

  // The oracle is behind, whoever may catch up.
  const both = shown({ ...NO_RELAYER, ...BEHIND });
  assert.equal(both.heading, "The relayer cannot be reached");
  assert.deepEqual([both.left.word, both.right.word], ["Delayed", "Unknown"]);
});

test("the other direction is only called unaffected if it is", () => {
  const behind =
    "Polygon knows Nimiq only up to block 41,204,460. Newer locks can be minted once the " +
    "relayer has caught up.";
  const both = shown({ ...BEHIND, relayer: { evm_finality_stalled: true } });
  assert.equal(both.heading, "Minting is delayed");
  assert.equal(both.text, behind);
  assert.deepEqual([both.left.word, both.right.word], ["Delayed", "Delayed"]);
  assert.equal(shown({ ...BEHIND, relayer: { evm_finality_stalled: null } }).text, behind);

  const stalled = shown({
    relayer: { evm_finality_stalled: true },
    evm: { oracle_latest_height: null },
    errors: { evm_oracle: "…" },
  });
  assert.equal(stalled.heading, "Releasing is delayed");
  assert.equal(
    stalled.text,
    "Polygon has not made new blocks final for a while. Burns can be released once it has.",
  );
});

test("a phone has a shorter text where its screen has one", () => {
  const caughtUp = "Newer locks can be minted once the relayer has caught up.";
  assert.equal(shown(BEHIND).short, `${caughtUp} Moving NIM back is not affected.`);
  assert.equal(
    shown({ ...BEHIND, relayer: { evm_finality_stalled: true } }).short,
    caughtUp,
    "moving NIM back is affected, too",
  );
  assert.equal(shown({ ...BEHIND, relayer: { evm_finality_stalled: null } }).short, caughtUp);
  // The others have one text for both.
  for (const changes of [
    {},
    REORGED,
    { relayer: { refuses: true } },
    DOWN,
    NO_RELAYER,
    READING,
    { relayer: { evm_finality_stalled: true } },
    { relayer: { evm_finality_stalled: null } },
  ]) {
    const { text, short } = shown(changes);
    assert.equal(short, text);
  }
});

test("the server still reads past burns, whatever else is wrong", () => {
  const reading = (changes: Changes) => {
    const { level, reading } = shown({ ...READING, ...changes });
    return [level, reading];
  };
  assert.deepEqual(reading({}), ["reading", true]);
  assert.deepEqual(reading(REORGED), ["attention", true]);
  assert.deepEqual(reading(DOWN), ["down", true]);
  assert.deepEqual(reading(NO_RELAYER), ["down", true]);
  assert.deepEqual(reading(BEHIND), ["reading", true]);
  assert.equal(shown().reading, false);
  assert.equal(shown(REORGED).reading, false);
  // It can start from nothing.
  assert.equal(
    shown({ index: { complete: false, percent: 0 } }).text,
    "The server is still reading past burns, 0 % so far. New transfers can start once it is done.",
  );
  assert.equal(
    shown({ index: { complete: false, percent: undefined } }).text,
    "The server is still reading past burns. New transfers can start once it is done.",
  );
});

test("an oracle that stores a header every half day is not late after an hour", () => {
  const halfDay = (behind: number) =>
    shown({
      evm: { oracle_header_interval: 43_200, oracle_latest_height: 41_208_812 - behind },
    });
  const hour = halfDay(3_600);
  assert.equal(hour.level, "ok");
  assert.deepEqual(hour.left, { number: "41,205,212", ...GOOD });
  assert.equal(halfDay(44_200).left.word, "On time");
  assert.equal(halfDay(44_201).left.word, "Delayed");
  assert.equal(halfDay(44_201).heading, "Minting is delayed");
});

test("an oracle is late by more than its interval and 1,000 blocks", () => {
  const left = (behind: number, interval: number | null = 60) =>
    shown({
      evm: { oracle_header_interval: interval, oracle_latest_height: 41_208_812 - behind },
    }).left.word;
  assert.equal(left(0), "On time");
  assert.equal(left(1_060), "On time");
  assert.equal(left(1_061), "Delayed");
  // The EVM node can know a newer block than the Nimiq node that the server asks.
  assert.equal(left(-5), "On time");
  // Without an interval there are only the 1,000.
  assert.equal(left(1_000, null), "On time");
  assert.equal(left(1_001, null), "Delayed");
});

test("an oracle far ahead of the Nimiq node means that the node is out of sync", () => {
  const ahead = (blocks: number) => shown({ evm: { oracle_latest_height: 41_208_812 + blocks } });
  assert.equal(ahead(1_000).left.word, "On time");
  assert.equal(ahead(1_000).level, "ok");
  const { level, sign, heading, text, left, right } = ahead(1_001);
  assert.deepEqual({ level, sign, heading, text }, PARTLY);
  assert.deepEqual(left, { number: "41,209,813", ...UNKNOWN });
  assert.equal(right.word, "On time");
});

test("what the relayer read of the EVM chain counts for ten minutes", () => {
  const right = (relayer: Changes["relayer"]) => shown({ relayer }).right.word;
  assert.equal(right({ evm_finality_age: 0 }), "On time");
  assert.equal(right({ evm_finality_age: 600 }), "On time");
  assert.equal(right({ evm_finality_age: 601 }), "Unknown");
  assert.equal(right({ evm_finality_age: null }), "Unknown");
  const { level, sign, heading, text } = shown({ relayer: { evm_finality_age: 601 } });
  assert.deepEqual({ level, sign, heading, text }, PARTLY);

  // Nor does anything else that it said then.
  for (const then of [{ evm_finality_stalled: true }, { evm_scanned_block: 1 }]) {
    assert.equal(right(then), "Delayed");
    assert.equal(right({ ...then, evm_finality_age: 601 }), "Unknown");
    assert.equal(right({ ...then, evm_finality_age: undefined }), "Unknown");
    const old = shown({ relayer: { ...then, evm_finality_age: 86_400 } });
    assert.equal(old.heading, PARTLY.heading);
  }
  // An alarm stays until an operator has looked at it.
  const alarm = { deep_reorg_alarms: [{ block: 1 }], evm_finality_age: 86_400 };
  assert.equal(right(alarm), "Needs attention");
  assert.equal(shown({ relayer: alarm }).heading, "Wait before you transfer");
  // Minting does not depend on it.
  assert.equal(shown({ relayer: { evm_finality_age: 601 } }).left.word, "On time");
});

test("a relayer that has not scanned the final blocks carries no burns", () => {
  const scanned = (block: number | null, more: Changes["relayer"] = {}) =>
    shown({ relayer: { evm_scanned_block: block, ...more } });
  assert.equal(scanned(80_113_501).right.word, "On time");
  assert.equal(scanned(80_113_500).right.word, "Delayed");
  // Another node may have named a newer final block before.
  assert.equal(scanned(80_114_600).right.word, "On time");
  assert.equal(scanned(null).right.word, "Unknown");
  assert.equal(scanned(80_114_501, { evm_final_block: null }).right.word, "Unknown");
  // That finality has stalled is known without them.
  assert.equal(scanned(null, { evm_finality_stalled: true }).right.word, "Delayed");

  const alone = "Burns can be released once the relayer has caught up.";
  const both = shown({
    relayer: { evm_scanned_block: 1 },
    evm: { oracle_latest_height: null },
    errors: { evm_oracle: "…" },
  });
  assert.equal(both.text, alone, "it is not known whether minting works");
  assert.equal(both.short, alone);
});

test("the words are those of the chain", () => {
  const onEthereum = (changes: Changes) =>
    shown({ ...changes, evm: { served_chain_id: 1, ...changes.evm } }, ETHEREUM);
  assert.equal(onEthereum({}).heading, "Everything works");
  assert.equal(
    onEthereum({ connections: { nimiq: true, evm: false, relay: true } }).heading,
    "Ethereum cannot be reached",
  );
  for (const changes of [REORGED, BEHIND, { relayer: { evm_finality_stalled: true } }]) {
    const { text } = onEthereum(changes);
    assert.match(text, /^Ethereum /);
    assert.doesNotMatch(text, /Polygon/);
  }
});

test("no answer at all", () => {
  const nothing = {
    level: "down",
    sign: "Not reachable",
    reading: false,
    heading: "The bridge cannot be reached",
    text: "Check your connection, then refresh.",
    short: "Check your connection, then refresh.",
    nimiq: { word: "Unknown", head: "—" },
    evm: { word: "Unknown", head: "—" },
    left: { number: "—", ...UNKNOWN },
    right: { number: "—", ...UNKNOWN },
  };
  assert.deepEqual(statusView(null, CONFIG), nothing);
  for (const answer of [undefined, "", "down", 7, true]) {
    assert.deepEqual(statusView(answer as unknown as Status, CONFIG), nothing);
  }
});

test("before the first answer nothing is said to work, nor not to", () => {
  const { level, sign, reading, heading, nimiq, evm, left, right, ...texts } = ASKING;
  assert.equal(sign, null);
  assert.equal(level, null);
  assert.equal(reading, false);
  assert.equal(heading, "Asking the bridge…");
  assert.deepEqual(texts, {
    text: "This takes a few seconds.",
    short: "This takes a few seconds.",
  });
  for (const node of [nimiq, evm]) assert.deepEqual(node, { word: "Unknown", head: "—" });
  for (const part of [left, right]) assert.deepEqual(part, { number: "—", ...UNKNOWN });
});

test("a node that the answer does not mention is not called down", () => {
  const view = statusView({ connections: { evm: true } } as Status, CONFIG);
  assert.deepEqual(view.nimiq, { word: "Unknown", head: "—" });
  assert.deepEqual(view.evm, { word: "Reachable", head: "—" });
});

test("an EVM node that is down says nothing against the relayer", () => {
  // As the server has it: what only the node knows is null then.
  const view = shown({
    connections: { nimiq: true, evm: false, relay: true },
    evm: {
      served_chain_id: null,
      block_height: null,
      oracle_latest_height: null,
      oracle_header_interval: null,
    },
    errors: { evm: "…" },
  });
  assert.equal(view.heading, "Polygon cannot be reached");
  assert.deepEqual(view.evm, { word: "Not reachable", head: "—" });
  assert.deepEqual(view.left, { number: "—", ...UNKNOWN });
  assert.deepEqual(view.right, { number: "1,204", ...GOOD });
});

test("what cannot be reached has no numbers", () => {
  const view = shown({
    connections: { nimiq: false, evm: false, relay: false },
    nimiq: { block_height: null },
    evm: {
      served_chain_id: null,
      block_height: null,
      oracle_latest_height: null,
      oracle_header_interval: null,
    },
    relayer: {
      submitted_height: undefined,
      record_count: undefined,
      evm_finality_stalled: undefined,
      evm_finality_age: null,
      evm_final_block: undefined,
      evm_scanned_block: undefined,
      deep_reorg_alarms: undefined,
    },
    errors: { nimiq: "…", evm: "…", relayer: "…" },
  });
  assert.deepEqual(view, {
    level: "down",
    sign: "Not reachable",
    reading: false,
    heading: "Nimiq and Polygon cannot be reached",
    text: WAITING,
    short: WAITING,
    nimiq: { word: "Not reachable", head: "—" },
    evm: { word: "Not reachable", head: "—" },
    left: { number: "—", ...UNKNOWN },
    right: { number: "—", ...UNKNOWN },
  });
});

const PARTLY = {
  level: "down",
  sign: "Not everything could be checked",
  heading: "Not everything could be checked",
  text: "A part of the bridge’s status is missing or out of date. Refresh to ask for it again.",
};

test("what the server could not find out is unknown, and not good", () => {
  const rows: [string, Changes, string, string][] = [
    [
      "the oracle could not be read",
      {
        evm: { oracle_latest_height: null, oracle_header_interval: null },
        errors: { evm_oracle: "…" },
      },
      "Unknown",
      "On time",
    ],
    // The server's list of mismatches is empty then, as it was never filled.
    [
      "the relayer did not say which bridge it serves",
      { errors: { relayer: "500" } },
      "Unknown",
      "Unknown",
    ],
    [
      "the EVM node did not say which chain it serves",
      { evm: { served_chain_id: null }, errors: { evm: "…" } },
      "Unknown",
      "Unknown",
    ],
    [
      "the relayer has not looked at finality yet",
      { relayer: { evm_finality_stalled: null } },
      "On time",
      "Unknown",
    ],
    [
      "the relayer did not say how many burns it carried",
      { relayer: { record_count: undefined } },
      "On time",
      "Unknown",
    ],
    [
      "the relayer does not know of alarms",
      { relayer: { deep_reorg_alarms: undefined } },
      "On time",
      "Unknown",
    ],
  ];
  for (const [name, changes, left, right] of rows) {
    const view = shown(changes);
    const { level, sign, heading, text } = view;
    assert.deepEqual({ level, sign, heading, text }, PARTLY, name);
    assert.deepEqual([view.left.word, view.right.word], [left, right], name);
  }
  assert.equal(shown({ relayer: { record_count: undefined } }).right.number, "—");
  // None yet is a number.
  assert.deepEqual(shown({ relayer: { record_count: 0 } }).right, { number: "0", ...GOOD });
});

test("a malformed answer never throws, and never counts as good", () => {
  const junk = [undefined, null, "", "x", -1, Number.NaN, 1.5, {}, [null], () => 1];
  // Without these nobody can say that everything works. An interval only makes the oracle later.
  const needed: { [Part in keyof Status]?: string[] } = {
    connections: ["nimiq", "evm", "relay"],
    nimiq: ["block_height"],
    evm: ["served_chain_id", "block_height", "oracle_latest_height"],
    relayer: [
      "mismatches",
      "refuses",
      "record_count",
      "evm_finality_stalled",
      "evm_finality_age",
      "evm_final_block",
      "evm_scanned_block",
      "deep_reorg_alarms",
    ],
    index: ["complete"],
  };
  const good = (view: ReturnType<typeof statusView>) =>
    view.level === "ok" || view.heading === "Everything works";
  const check = (answer: unknown, name: string) => {
    const view = statusView(answer as Status, CONFIG);
    const { left, right, nimiq, evm, heading, text, short } = view;
    for (const one of [left.number, right.number, nimiq.head, evm.head, heading, text, short]) {
      assert.ok(typeof one === "string" && one !== "", name);
      assert.doesNotMatch(one, /undefined|null|NaN|Infinity|\[object/, name);
    }
    for (const { word, tone } of [left, right]) {
      assert.equal(tone === "good", word === "On time", name);
    }
    assert.equal(good(view), false, name);
    return view;
  };
  for (const value of junk) {
    for (const [part, keys] of Object.entries(needed)) {
      const name = `${part}: ${String(JSON.stringify(value))}`;
      check({ ...STATUS, [part]: value }, name);
      for (const key of keys) {
        const values = STATUS[part as keyof Status];
        check({ ...STATUS, [part]: { ...values, [key]: value } }, `${key} in ${name}`);
      }
    }
  }
  // The relayer's errors tell whether its empty list of mismatches was ever filled.
  for (const errors of [undefined, null, "", "x", 7, { relayer: null }]) {
    check({ ...STATUS, errors }, `errors: ${JSON.stringify(errors)}`);
  }
  check({}, "an empty answer");
  check([], "a list");
  // What is no "no" is none: the server did not say that it still reads.
  assert.equal(check({ ...STATUS, index: undefined }, "no index").reading, false);
  assert.equal(check({ ...STATUS, index: { complete: "no" } }, "an odd index").reading, false);
  // A chain that nobody spoke of is not called unreachable.
  const { heading } = check({ ...STATUS, connections: undefined }, "no connections");
  assert.equal(heading, PARTLY.heading);
});
