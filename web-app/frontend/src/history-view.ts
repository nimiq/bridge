// What the History page lists, down to the last word: a pure function of this browser's records.

import {
  clockTime,
  dateTime,
  dateWithYear,
  explorerLink,
  isSameDay,
  isSameYear,
  lunaToNim,
  shortHash,
  type ExplorerConfig,
} from "./format.ts";
import { REDEEM } from "./progress.ts";
import { isFinished } from "./store.ts";
import type { Chain, Config, TransferRecord } from "./types.ts";
import { borderOf, milestonesOf, readRecord, stateOf, timeBetween } from "./view-record.ts";
import { labelsOf, WORDS, type Words } from "./view-words.ts";
import type { RecordState } from "./view.ts";

export interface HistoryView {
  rows: Row[];
  /** There are older ones, to be asked for. */
  more: boolean;
  /** The ids of those that "Clear finished" would remove, also of the ones not listed yet. */
  clearable: string[];
}

export interface Row {
  id: string;
  direction: "to-evm" | "to-nimiq";
  sign: "arrow" | "failed" | "unclear";
  /** The sign in words: "To Polygon, failed". */
  way: string;
  nimiq: Cell;
  evm: Cell;
  /** When it was made, or "Found …" if this browser only knows when it came across it. */
  when: string;
  /** "Took 12:20" or "Open for 7:18", if this browser saw both ends of that. */
  took: string | null;
  status: string;
  /** A line below the status. */
  note: string | null;
  /** The status is red. */
  alarm: boolean;
  /** Where the row has its button "Show". */
  show: "always" | "phone";
  /** What a phone shows in place of the two cells, the status and the times. */
  phone: { title: string; status: string; when: string };
}

/** One chain's half of a transfer. If it has both a text and a hash, the text comes first. */
export interface Cell {
  title: string;
  text: string | null;
  hash: { short: string; full: string; url: string | null } | null;
}

/** The last moment that a `Date` can hold, in epoch seconds. */
const LAST_SECOND = 8.64e12;

function hashOn(
  chain: Chain,
  hash: string | null | undefined,
  config: ExplorerConfig,
): Cell["hash"] {
  if (!hash) return null;
  return {
    short: shortHash(chain, hash),
    full: chain === "evm" ? `0x${hash.replace(/^0x/i, "")}` : hash,
    url: explorerLink(chain, hash, config)?.url ?? null,
  };
}

/**
 * Why it failed, and what did not happen. The errors that end with the latter are the page's own.
 * Any other is the server's and may be long, so it is left to the Transfer page.
 */
function failureOf({ kind, error }: TransferRecord): { why: string; undone: string | null } {
  const { gone, sentUnit } = WORDS[kind];
  const undone = `No ${sentUnit} was ${gone.toLowerCase()}`;
  const end = `. ${undone}.`;
  return error?.endsWith(end)
    ? { why: error.slice(0, -end.length), undone }
    : { why: `The ${kind} failed`, undone: null };
}

/** What stands below the amount where the transfer arrives. */
function arrivalOf(state: RecordState, words: Words): string | null {
  switch (state) {
    case "again":
    case "unsure":
      return labelsOf(state, words).received;
    case "crossing":
    case "long":
    case "ready":
    case "retry":
      return words.notRedeemed;
    case "unclear":
      return "May not have arrived";
    // The transaction says it, if it is known.
    default:
      return null;
  }
}

function statusOf(state: RecordState, record: TransferRecord, words: Words): string {
  switch (state) {
    case "again":
    case "unsure":
      return labelsOf(state, words).sent;
    // "Not minted yet" already stands below the amount.
    case "retry":
      return borderOf(state, record.kind).label;
    case "done":
      return "Completed";
    case "unclear":
      return "Unclear";
    case "failed":
      return "Failed";
    default:
      return labelsOf(state, words).received;
  }
}

function whenOf({ created_at: created }: TransferRecord, found: boolean, now: number): string {
  if (!(created > 0 && created <= LAST_SECOND)) return "—";
  if (isSameDay(created, now)) return `${found ? "Found today" : "Today"}, ${clockTime(created)}`;
  const date = isSameYear(created, now) ? dateTime(created) : dateWithYear(created);
  return `${found ? "Found " : ""}${date}`;
}

/** From its signature to its end, if this browser saw both. */
function durationOf(record: TransferRecord): string | null {
  const { signed, finished } = milestonesOf(record);
  return timeBetween(signed, finished);
}

function tookOf(record: TransferRecord, now: number): string | null {
  switch (record.status) {
    case "open": {
      const age = timeBetween(milestonesOf(record).signed, now);
      return age && `Open for ${age}`;
    }
    case "done":
    case "failed":
    case "contested": {
      const time = durationOf(record);
      return time && `Took ${time}`;
    }
    // Taking it off the list was not its end.
    default:
      return null;
  }
}

function rowOf(record: TransferRecord, config: Config, now: number): Row {
  const { id, kind, amount_luna: luna, hash, redeem } = record;
  const words = WORDS[kind];
  const state = stateOf(record, now);
  const off = record.status === "dismissed";
  const failure = state === "failed" ? failureOf(record) : null;

  const sent: Cell = {
    title: lunaToNim(luna, words.sentUnit),
    text: null,
    hash: hashOn(words.sent, hash, config),
  };
  const received: Cell = {
    title: failure
      ? `Nothing ${words.redeemed.toLowerCase()}`
      : lunaToNim(luna, words.receivedUnit),
    text: failure ? failure.why : arrivalOf(state, words),
    hash: hashOn(REDEEM[kind].chain, redeem?.hash, config),
  };

  const { kind: border } = borderOf(state, kind);
  const when = whenOf(record, milestonesOf(record).signed === null, now);
  const time = state === "done" ? durationOf(record) : null;
  const status = off ? "Dismissed" : statusOf(state, record, words);
  const sign = !off && (border === "failed" || border === "unclear") ? border : "arrow";
  return {
    id,
    direction: kind === "lock" ? "to-evm" : "to-nimiq",
    sign,
    way: `To ${kind === "lock" ? config.evm.short_label : "Nimiq"}${sign === "arrow" ? "" : `, ${sign}`}`,
    nimiq: kind === "lock" ? sent : received,
    evm: kind === "lock" ? received : sent,
    when,
    took: tookOf(record, now),
    status,
    note: failure?.undone ?? null,
    alarm: sign !== "arrow",
    show: off || state === "done" ? "phone" : "always",
    phone: {
      title: lunaToNim(luna),
      status: failure ? `${status}, nothing ${words.gone.toLowerCase()}` : status,
      when: time ? `${when}, took ${time}` : when,
    },
  };
}

/** The newest first, and those without a time last. */
const byAge = (a: TransferRecord, b: TransferRecord) =>
  (Number.isNaN(a.created_at) ? 1 : 0) - (Number.isNaN(b.created_at) ? 1 : 0) ||
  b.created_at - a.created_at ||
  0;

/**
 * The open transfers, then the newest of the others.
 *
 * @param shown  how many of the others
 * @param now  epoch seconds
 */
export function historyView(
  records: TransferRecord[],
  config: Config,
  shown: number,
  now: number,
): HistoryView {
  const known = records
    .map(readRecord)
    .filter((record) => record !== null)
    // Without an id it could not be opened.
    .filter(({ id }) => id !== "")
    .sort(byAge);
  const open = known.filter(({ status }) => status === "open");
  const others = known.filter(({ status }) => status !== "open");
  return {
    rows: [...open, ...others.slice(0, shown)].map((record) => rowOf(record, config, now)),
    more: others.length > shown,
    clearable: others.filter(({ status }) => isFinished(status)).map(({ id }) => id),
  };
}
