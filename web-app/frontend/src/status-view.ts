// What the Status page shows, down to the last word: a pure function of the server's answer.
//
// What the answer leaves out is unknown, and never counts as good.

import type { Config, Status } from "./types.ts";
import { isObject } from "./view-record.ts";
import type { HealthLevel } from "./view.ts";

export interface StatusView {
  /** Null as long as the server has not answered for the first time. */
  level: HealthLevel | null;
  /** The sign on the border, in words. Null while there is none. */
  sign: string | null;
  /** The server still reads past burns, whatever the level, and refuses new transfers. */
  reading: boolean;
  heading: string;
  text: string;
  /** `text` for phones, which is shorter where their screens have less room. */
  short: string;
  nimiq: ChainNode;
  evm: ChainNode;
  /** The newest Nimiq block that the EVM oracle knows. */
  left: Relay;
  /** The burns carried to Nimiq. */
  right: Relay;
}

/** A chain's node. `head` is the number of its newest block. */
export interface ChainNode {
  word: "Reachable" | "Not reachable" | "Unknown";
  head: string;
}

export interface Relay {
  number: string;
  word: "On time" | "Delayed" | "Needs attention" | "Unknown";
  tone: "good" | "bad" | "none";
}

/**
 * How far the EVM oracle may trail the Nimiq head beyond the distance between two headers it
 * stores, before the relayer is behind. That distance is a minute or half a day, by chain.
 */
const ORACLE_LAG_SLACK = 1000;

/** If the oracle knows blocks so far past the Nimiq node's head, that node is out of sync. */
const ORACLE_LEAD = 1000;

/** How old the relayer's last look at the EVM chain may be. It looks every few seconds. */
const FINALITY_AGE = 600;

/** How many final EVM blocks may wait for the relayer to scan them for burns. */
const SCAN_LAG = 1000;

const partOf = (value: unknown) => (isObject(value) ? value : {});

const countOf = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;

const inWords = (count: number | null) => count?.toLocaleString("en-US") ?? "—";

const relay = (number: number | null, word: Relay["word"]): Relay => ({
  number: inWords(number),
  word,
  tone: word === "On time" ? "good" : word === "Unknown" ? "none" : "bad",
});

const nodeOf = (up: unknown, head: number | null): ChainNode => ({
  word: up === true ? "Reachable" : up === false ? "Not reachable" : "Unknown",
  head: inWords(head),
});

/** What the answer says. Each "no" in it is a no that the server said. */
function factsOf(status: Record<string, unknown>, config: Config) {
  const [connections, nimiq, evm, relayer, index] = [
    partOf(status.connections),
    partOf(status.nimiq),
    partOf(status.evm),
    partOf(status.relayer),
    partOf(status.index),
  ];
  const up = {
    nimiq: connections.nimiq === true,
    evm: connections.evm === true,
    relayer: connections.relay === true,
  };
  const nimiqHead = up.nimiq ? countOf(nimiq.block_height) : null;
  const evmHead = up.evm ? countOf(evm.block_height) : null;
  const oracle = countOf(evm.oracle_latest_height);
  const burns = countOf(relayer.record_count);

  const { mismatches, refuses, deep_reorg_alarms: alarms } = relayer;
  const served = countOf(evm.served_chain_id);
  const wrong =
    (Array.isArray(mismatches) && mismatches.length > 0) ||
    refuses === true ||
    (served !== null && served !== config.evm.chain_id);
  // The list of mismatches is empty, too, if the relayer did not say what it serves. The error
  // tells. An EVM node that is down says no chain either, which is told on its own.
  const rightBridge =
    !wrong &&
    up.relayer &&
    Array.isArray(mismatches) &&
    refuses === false &&
    isObject(status.errors) &&
    status.errors.relayer === undefined &&
    (served !== null || !up.evm);

  const distance = nimiqHead === null || !up.evm || oracle === null ? null : nimiqHead - oracle;
  const lag = distance === null || distance < -ORACLE_LEAD ? null : distance;
  const reorg = Array.isArray(alarms) && alarms.length > 0;
  const behind =
    lag !== null && lag > (countOf(evm.oracle_header_interval) ?? 0) + ORACLE_LAG_SLACK;

  // What the relayer last read stays there if it cannot read the EVM node any more.
  const age = countOf(relayer.evm_finality_age);
  const fresh = age !== null && age <= FINALITY_AGE;
  const stalled = fresh && relayer.evm_finality_stalled === true;
  const [scanned, final] = [countOf(relayer.evm_scanned_block), countOf(relayer.evm_final_block)];
  const unscanned = !fresh || scanned === null || final === null ? null : final - scanned;
  const scanBehind = unscanned !== null && unscanned > SCAN_LAG;

  const left: Relay["word"] = wrong
    ? "Needs attention"
    : behind
      ? "Delayed"
      : rightBridge && lag !== null
        ? "On time"
        : "Unknown";
  const right: Relay["word"] =
    wrong || reorg
      ? "Needs attention"
      : stalled || scanBehind
        ? "Delayed"
        : rightBridge &&
            Array.isArray(alarms) &&
            relayer.evm_finality_stalled === false &&
            unscanned !== null &&
            burns !== null
          ? "On time"
          : "Unknown";

  return {
    up,
    said: connections,
    nimiqHead,
    evmHead,
    down: {
      nimiq: connections.nimiq === false,
      evm: connections.evm === false,
      relayer: connections.relay === false,
    },
    oracle,
    burns,
    reorg,
    wrong,
    complete: index.complete,
    percent: countOf(index.percent),
    behind,
    stalled,
    scanBehind,
    left,
    right,
  };
}

type Facts = ReturnType<typeof factsOf>;

type Verdict = Pick<StatusView, "heading" | "text"> &
  Partial<Pick<StatusView, "short" | "sign">> & { level: HealthLevel };

const SIGNS: Record<HealthLevel, string> = {
  ok: "Working",
  attention: "Needs attention",
  delayed: "Delayed",
  down: "Not reachable",
  reading: "Almost ready",
};

/** The sign if something is missing, but both chains can be reached. */
const UNCHECKED = "Not everything could be checked";

/** The first problem that applies. */
function verdictOf(facts: Facts, evm: string): Verdict {
  const { up, down, left, right } = facts;
  if (facts.reorg) {
    return {
      level: "attention",
      heading: "Wait before you transfer",
      text:
        `${evm} changed a block that was already final, so recent burns may be missing. The ` +
        "bridge’s operator has to check this by hand.",
    };
  }
  if (facts.wrong) {
    return {
      level: "attention",
      heading: "Wait before you transfer",
      text:
        "The relayer and this page do not work on the same bridge. The bridge’s operator has to " +
        "fix this.",
    };
  }
  if (down.nimiq || down.evm) {
    const chains = [...(down.nimiq ? ["Nimiq"] : []), ...(down.evm ? [evm] : [])];
    return {
      level: "down",
      heading: `${chains.join(" and ")} cannot be reached`,
      text: "New transfers and the progress of open ones have to wait. Your funds are safe.",
    };
  }
  if (down.relayer) {
    return {
      level: "down",
      sign: UNCHECKED,
      heading: "The relayer cannot be reached",
      text: "Transfers that are on their way arrive once it is back. Your funds are safe.",
    };
  }
  if (facts.complete === false) {
    const soFar = facts.percent === null ? "" : `, ${facts.percent} % so far`;
    return {
      level: "reading",
      heading: "Almost ready",
      text:
        `The server is still reading past burns${soFar}. New transfers can start once it is ` +
        "done.",
    };
  }
  // That the other direction is not affected is only said if it is on time.
  if (facts.behind) {
    const other = (from: string) =>
      right === "On time" ? ` Moving NIM back${from} is not affected.` : "";
    const caughtUp = "Newer locks can be minted once the relayer has caught up.";
    return {
      level: "delayed",
      heading: "Minting is delayed",
      text:
        `${evm} knows Nimiq only up to block ${inWords(facts.oracle)}. ` +
        `${caughtUp}${other(` from ${evm}`)}`,
      short: `${caughtUp}${other("")}`,
    };
  }
  if (facts.stalled || facts.scanBehind) {
    const why = facts.stalled
      ? `${evm} has not made new blocks final for a while. Burns can be released once it has.`
      : "Burns can be released once the relayer has caught up.";
    const other = left === "On time" ? ` Moving NIM to ${evm} is not affected.` : "";
    return {
      level: "delayed",
      heading: "Releasing is delayed",
      text: `${why}${other}`,
    };
  }
  const good =
    up.nimiq &&
    up.evm &&
    facts.evmHead !== null &&
    facts.complete === true &&
    left === "On time" &&
    right === "On time";
  return good
    ? {
        level: "ok",
        heading: "Everything works",
        text: "Both chains and the relayer are reachable, and the relayer is up to date.",
      }
    : {
        level: "down",
        sign: UNCHECKED,
        heading: "Not everything could be checked",
        text: "A part of the bridge’s status is missing or out of date. Refresh to ask for it again.",
      };
}

/** What is known without an answer: nothing. */
const NOTHING = {
  reading: false,
  nimiq: nodeOf(undefined, null),
  evm: nodeOf(undefined, null),
  left: relay(null, "Unknown"),
  right: relay(null, "Unknown"),
};

/** Before the server has answered for the first time, or has not. */
export const ASKING: StatusView = {
  ...NOTHING,
  level: null,
  sign: null,
  heading: "Asking the bridge…",
  text: "This takes a few seconds.",
  short: "This takes a few seconds.",
};

/** @param status  null if the server did not answer */
export function statusView(status: Status | null, config: Config): StatusView {
  const answer: unknown = status;
  if (!isObject(answer)) {
    const text = "Check your connection, then refresh.";
    return {
      ...NOTHING,
      level: "down",
      sign: SIGNS.down,
      heading: "The bridge cannot be reached",
      text,
      short: text,
    };
  }
  const facts = factsOf(answer, config);
  const verdict = verdictOf(facts, config.evm.short_label);
  return {
    ...verdict,
    sign: verdict.sign ?? SIGNS[verdict.level],
    short: verdict.short ?? verdict.text,
    reading: facts.complete === false,
    nimiq: nodeOf(facts.said.nimiq, facts.nimiqHead),
    evm: nodeOf(facts.said.evm, facts.evmHead),
    left: relay(facts.oracle, facts.left),
    right: relay(facts.burns, facts.right),
  };
}
