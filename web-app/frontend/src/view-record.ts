// The Transfer page of a transfer that exists, or did: its state, its times, and its two sides.

import { comeBack, duration, explorerLink, lunaToNim, shortAddress } from "./format.ts";
import {
  about,
  canDismiss,
  progressOf,
  REDEEM,
  redeemFailed,
  STEPS,
  type Step,
} from "./progress.ts";
import { destinationOf, otherWay, sameAddress } from "./store.ts";
import type { BurnState, Chain, Kind, LockState, TransferRecord } from "./types.ts";
import {
  accountOn,
  announce,
  connectOn,
  hasNoGas,
  namesOf,
  openIn,
  otherNetworkOn,
  red,
  seeWhy,
  shoreOn,
  strangersStrip,
  switchButtons,
  tell,
  type Wrong,
} from "./view-shared.ts";
import {
  addGas,
  ago,
  answerWords,
  approveIn,
  ASKED,
  balanceOf,
  CHECK_WALLET,
  comeBackIn,
  DISMISS,
  labelsOf,
  NO_NAME,
  PREPARING,
  SEND_AGAIN,
  sentences,
  takingLong,
  upTo,
  waitingFor,
  WORDS,
  type Names,
  type Trouble,
} from "./view-words.ts";
import type {
  Border,
  Button,
  During,
  Input,
  RecordState,
  Shore,
  ShoreNumber,
  ShoreStep,
  Strip,
  View,
} from "./view.ts";

// ── What its record says ───────────────────────────────────────────────

/** A wait for the proof that is longer than this is worth leaving for. */
const LONG_WAIT_SECONDS = 600;

/** A burn that was just sent cannot be taken off the list this long: it may still get in a block. */
const SENT_BURN_SECONDS = 180;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const textOr = <T>(value: unknown, otherwise: T) => (typeof value === "string" ? value : otherwise);

const numberOr = <T>(value: unknown, otherwise: T) =>
  Number.isFinite(value) ? (value as number) : otherwise;

const onlyNumbers = (value: unknown): Record<string, number> =>
  Object.fromEntries(
    Object.entries(isObject(value) ? value : {}).filter(([, one]) => Number.isFinite(one)),
  ) as Record<string, number>;

/**
 * A record as localStorage has it, without what cannot be right: older pages wrote them too, and
 * anybody can. Null if it does not say which way it goes, as then there is nothing to say about it.
 */
export function readRecord(raw: unknown): TransferRecord | null {
  if (!isObject(raw) || (raw.kind !== "lock" && raw.kind !== "burn")) return null;
  const { amount_luna: luna, redeem, state } = raw;
  return {
    id: textOr(raw.id, ""),
    kind: raw.kind,
    status: textOr(raw.status, "open") as TransferRecord["status"],
    created_at: numberOr(raw.created_at, Number.NaN),
    finished_at: numberOr(raw.finished_at, null),
    hash: textOr(raw.hash, null),
    amount_luna: Number.isSafeInteger(luna) && (luna as number) >= 0 ? (luna as number) : undefined,
    nimiq: textOr(raw.nimiq, undefined),
    evm: textOr(raw.evm, undefined),
    // Null has a meaning of its own: the page threw the signed transaction away.
    signed: raw.signed === null ? null : textOr(raw.signed, undefined),
    sent: Boolean(raw.sent),
    seen: Boolean(raw.seen),
    foreign: Boolean(raw.foreign),
    expires_at_block: numberOr(raw.expires_at_block, undefined),
    // One without a time may be sent anew, as it cannot pay twice.
    redeem: isObject(redeem)
      ? { hash: textOr(redeem.hash, ""), sent_at: numberOr(redeem.sent_at, 0) }
      : null,
    times: onlyNumbers(raw.times),
    error: textOr(raw.error, null),
    state: isObject(state)
      ? ({ ...onlyNumbers(state), phase: textOr(state.phase, "unknown") } as LockState | BurnState)
      : undefined,
    state_at: numberOr(raw.state_at, undefined),
    late: Array.isArray(raw.late) ? raw.late.filter((key) => typeof key === "string") : [],
    wallet: textOr(raw.wallet, undefined),
    maybe_redeemed: numberOr(raw.maybe_redeemed, undefined),
  };
}

const phaseOf = ({ state }: TransferRecord) => state?.phase ?? "unknown";

/** Its progress, or what that was when the user took it off the list. */
const progressIn = (record: TransferRecord, now: number) =>
  progressOf({ ...record, status: "open" }, now);

/**
 * When the server named the head of a lock, which may be long ago. Records of older pages do not
 * say, but it was not before they were last stamped.
 */
function askedAt({ state_at, times = {}, created_at: created }: TransferRecord, now: number) {
  if (state_at !== undefined) return state_at;
  const stamps = Object.values(times);
  return stamps.length ? Math.max(...stamps) : Number.isNaN(created) ? now : created;
}

/** The seconds until a lock can be proven, and until its proof gets harder to get. */
function waitsOf(
  record: TransferRecord,
  now: number,
): { proof: number; until: number | null } | null {
  const { kind, state } = record;
  if (kind !== "lock" || (state?.phase !== "included" && state?.phase !== "final")) return null;
  const { head, mintable_at: from, provable_until: until } = state as Partial<LockState>;
  if (head === undefined || from === undefined) return null;
  const reached = head + Math.max(0, now - askedAt(record, now));
  return { proof: from - reached, until: until === undefined ? null : until - reached };
}

function stateIn(record: TransferRecord, now: number): RecordState {
  const { kind, status, error, foreign } = record;
  if (status === "done" || status === "failed") return status;
  if (status === "contested") return "unclear";
  const unseen = phaseOf(record) === "unknown";
  // Taken off the list as it was not sent, or is gone.
  if (status === "dismissed" && unseen && !foreign) return kind === "lock" ? "again" : "unsure";

  const { step, action } = progressIn(record, now);
  // The page throws a signed lock away once it must not be sent any more.
  const givenUp = kind === "lock" && unseen && record.signed === null;
  if (action === "resend" || givenUp) return "again";
  if (step === "burn_sign") return "unsure";
  const { kind: redeem } = REDEEM[kind];
  if (step === `${redeem}_confirm`) return "redeeming";
  // Any other error is from before the transfer was on chain.
  if (step === `${redeem}_sign`) return error === redeemFailed(kind) ? "retry" : "ready";
  return (waitsOf(record, now)?.proof ?? 0) > LONG_WAIT_SECONDS ? "long" : "crossing";
}

/** What is known of a transfer, and no more than that. */
export function stateOf(record: TransferRecord, now: number): RecordState {
  const known = readRecord(record);
  return known ? stateIn(known, now) : "unclear";
}

// ── Its times ──────────────────────────────────────────────────────────

/**
 * The whole second at which a step was reached, or the transfer "finished": whole, so that the
 * steps add up to their total. Not if this browser only saw it when it looked again.
 */
function stampOf({ times = {}, late = [], finished_at: finished }: TransferRecord, key: string) {
  const time = key === "finished" ? finished : times[key];
  return time == null || late.includes(key) ? null : Math.floor(time);
}

/** A step that is over: it has both times or none, as with one the page would count on. */
const over = (from: number | null, to: number | null) =>
  from !== null && to !== null && from <= to ? { from, to } : { from: null, to: null };

/** When it was signed, had crossed, and was finished, as far as that is known. */
export const milestonesOf = (record: TransferRecord) => ({
  signed: stampOf(record, `${record.kind}_sign`),
  crossed: stampOf(record, `${REDEEM[record.kind].kind}_sign`),
  finished: stampOf(record, "finished"),
});

/** "7:18" from one time to the other, or null if that is not known. */
export function timeBetween(from: number | null, to: number | null): string | null {
  const { from: start, to: end } = over(from, to);
  return start === null || end === null ? null : duration(end - start);
}

/** "Crossed in 7:18", or without the time if it is not known. */
function took(what: string, from: number | null, to: number | null) {
  const time = timeBetween(from, to);
  return time === null ? what : `${what} in ${time}`;
}

/** The steps until it has crossed, and the place of the open one among them. */
function crossingSteps(record: TransferRecord, now: number) {
  const specs = STEPS[record.kind].slice(0, 4);
  const open = specs.findIndex(({ key }) => key === progressIn(record, now).step);
  return { specs, open: open < 0 ? 1 : open };
}

/** Who made somebody else's transfer. */
function signedBy({ kind, nimiq, evm }: TransferRecord) {
  const maker = kind === "lock" ? nimiq : evm;
  return `Signed by ${maker ? shortAddress(maker) : "somebody else"}`;
}

function stepsIn(input: Input, record: TransferRecord, state: RecordState): ShoreStep[] {
  if (state === "again" || state === "unsure" || state === "failed") return [];
  const { kind, state: chain = {}, status, foreign } = record;
  const words = WORDS[kind];
  if (state === "done") {
    const { signed, crossed, finished } = milestonesOf(record);
    return [
      { key: "crossed", label: "Crossed", detail: null, ...over(signed, crossed) },
      { key: "redeemed", label: words.redeemed, detail: null, ...over(crossed, finished) },
    ];
  }

  const { specs, open } = crossingSteps(record, input.now);
  // While it waits for hours nothing is going on, and once it has crossed all of them are done.
  const last = state === "crossing" ? open : state === "long" ? open - 1 : specs.length - 1;
  const keys = STEPS[kind].map(({ key }) => key);
  const { block_number: included, final_at: final } = chain as Partial<LockState>;
  const blocks = [undefined, included, kind === "lock" ? final : undefined, undefined];
  return words
    .steps(namesOf(input))
    .slice(0, last + 1)
    .map((step, index) => {
      const key = keys[index]!;
      const from = stampOf(record, key);
      if (state === "crossing" && index === open) {
        // Nobody looks after one that is off the list, so it does not count on.
        const time =
          status === "open" ? { from, to: null } : over(from, stampOf(record, "finished"));
        return { key, label: step.open, detail: null, ...time };
      }
      const block = input.phone ? undefined : blocks[index];
      return {
        key,
        label:
          index === 0 && foreign
            ? signedBy(record)
            : block === undefined
              ? step.done
              : step.inBlock,
        detail: block === undefined ? null : `in block ${block.toLocaleString("en-US")}`,
        // Until the very next step: the time until a later one is not this one's alone.
        ...over(from, stampOf(record, keys[index + 1]!)),
      };
    });
}

/** How long it can still take until the second half, in words. */
function upToIn({ config, now, phone }: Input, record: TransferRecord): string {
  const { specs, open } = crossingSteps(record, now);
  const chain: Record<string, number> = config.evm.step_seconds;
  const typical = ({ key, budget_seconds: budget = 0 }: Step) => chain[key] ?? budget;
  const left = specs.slice(open);
  const relay = left.find(({ key }) => key === "lock_relay");
  let seconds = left.filter((step) => step !== relay).reduce((sum, step) => sum + typical(step), 0);
  // A lock is proven once the oracle has a header past it, which may come later than that.
  if (relay) seconds = Math.max(seconds, waitsOf(record, now)?.proof ?? 0) + typical(relay);
  // To the nearest minute: these are what it usually takes, not the most.
  return upTo(Math.max(1, Math.round(seconds / 60)), open === specs.length - 1, phone);
}

// ── What is wrong ──────────────────────────────────────────────────────

/** The same names, but with the wallet that was asked for this burn. Another may be connected. */
const askedNames = (input: Input, { wallet }: TransferRecord): Names => ({
  ...namesOf(input),
  wallet: wallet || NO_NAME,
});

/** The states in which the second half can be asked for, if it was not just sent. */
const canRedeem = (record: TransferRecord, now: number) =>
  record.status === "open" && progressIn(record, now).action === "redeem";

/** What went wrong at something that was asked for, if it belongs to this transfer. */
function answerAbout(
  input: Input,
  record: TransferRecord,
  state: RecordState,
  chain: Chain,
): Trouble | null {
  const { problem, phone, now } = input;
  if (!problem) return null;
  const { during, code, message } = problem;
  const { sent, received } = WORDS[record.kind];
  const names = namesOf(input);
  const words = (undone?: null, asked = names) => answerWords(problem, asked, phone, undone);
  const alone = message ? { error: null, strong: null, text: message } : null;
  // Whatever is shown, as the hash of what was sent stands nowhere else.
  if (code === "unkept") return ASKED[during].at === chain ? words() : null;
  switch (during) {
    case "connect-nimiq":
    case "connect-evm":
    case "switch-evm":
      return ASKED[during].at === chain ? words() : null;
    case "resend":
      return chain === sent && state === "again" ? words() : null;
    case "mint":
    case "release":
      if (during !== REDEEM[record.kind].kind || chain !== received) return null;
      if (!canRedeem(record, now)) return null;
      // One that was sent before, or may have been, can still arrive.
      return state === "redeeming" || record.maybe_redeemed !== undefined ? words(null) : words();
    case "lock":
    case "burn":
    case "find":
      // It led to this transfer, and is nothing against it: another one was open, or the wallet
      // may have sent the burn all the same. So no word of what did or did not happen.
      if (during !== "find" && during !== record.kind) return null;
      if (chain !== (during === "find" ? received : sent)) return null;
      if (code === "evm-busy") return words(null, askedNames(input, record));
      return alone;
    case "dismiss": {
      const at = state === "again" || state === "unsure" ? sent : received;
      return chain === at && dismissButtons(input, record, state).length ? alone : null;
    }
  }
}

/** Whether the account that is connected where a transfer arrives is the one it is for. */
function isForAccount({ session }: Input, record: TransferRecord): boolean {
  const destination = destinationOf(record);
  const account = record.kind === "lock" ? session.evm : session.nimiq?.address;
  return !destination || sameAddress(destination, account);
}

/** What keeps the account from the second half, or will. */
function notYetAble(input: Input, record: TransferRecord, now: boolean): Trouble | null {
  const words = WORDS[record.kind];
  const names = namesOf(input);
  if (!accountOn(words.received, input)) return null;
  if (!isForAccount(input, record)) {
    if (!now) return null;
    const text = words.onlyAccount(shortAddress(destinationOf(record)!), names);
    return { error: "Another account is connected", strong: null, text };
  }
  const network = otherNetworkOn(input, words.received);
  if (network) return network;
  if (words.received !== "evm" || !hasNoGas(input)) return null;
  return { error: words.noGas(names), strong: null, text: addGas(names.gas, "mint") };
}

/** The bridge's warning comes first, then what is wrong here. Whatever loses the line is told. */
function wrongWith(lines: string[], troubles: (Trouble | null)[], warned = false): Wrong {
  const first = troubles.find((trouble) => trouble?.error)?.error;
  return { redLine: warned ? seeWhy("Wait before you transfer.") : red(first), lines, troubles };
}

// ── Its two sides ──────────────────────────────────────────────────────

/** How each state looks. The words of its numbers are in view-words.ts. */
interface Look {
  lean: "sent" | "received" | "even" | "done";
  active: "sent" | "received" | "both";
  sent: Pick<ShoreNumber, "look" | "size" | "alarm">;
  received: Pick<ShoreNumber, "look" | "size" | "alarm">;
}

const look = (
  numberLook: ShoreNumber["look"],
  size: ShoreNumber["size"],
  alarm = false,
): Look["sent"] => ({ look: numberLook, size, alarm });

const NOT_SENT: Look = {
  lean: "sent",
  active: "sent",
  sent: look("outline", "big", true),
  received: look("muted", "small"),
};

const ON_ITS_WAY: Look = {
  lean: "even",
  active: "both",
  sent: look("muted", "mid"),
  received: look("outline", "mid"),
};

const READY: Look = {
  lean: "received",
  active: "received",
  sent: look("muted", "small"),
  received: look("plain", "big"),
};

const LOOKS: Record<RecordState, Look> = {
  again: NOT_SENT,
  unsure: NOT_SENT,
  crossing: ON_ITS_WAY,
  long: ON_ITS_WAY,
  ready: READY,
  retry: { ...READY, received: look("plain", "big", true) },
  redeeming: { ...READY, received: look("outline", "big") },
  done: { ...READY, lean: "done" },
  unclear: { ...ON_ITS_WAY, active: "received", received: look("outline", "mid", true) },
  failed: { ...NOT_SENT, sent: look("plain", "big", true) },
};

/** The sign of a transfer in `state`, here and in the history. */
export function borderOf(state: RecordState, kind: Kind): Border {
  switch (state) {
    case "again":
    case "unsure":
      return { kind: "unclear", label: "Unclear" };
    case "crossing":
    case "long":
      return { kind: WORDS[kind].arrow, label: "Crossing" };
    case "ready":
    case "redeeming":
    case "done":
      return { kind: "done", label: "Crossed" };
    case "retry":
      return { kind: "failed", label: `The ${REDEEM[kind].kind} failed` };
    case "unclear":
      return { kind: "unclear", label: "Outcome unclear" };
    case "failed":
      return { kind: "failed", label: `The ${kind} failed` };
  }
}

const NEW_TRANSFER = { label: "New transfer", does: "new" } as const;

/** A transfer's amount in a unit, or without one. */
const amountIn = ({ amount_luna: luna }: TransferRecord, unit = "") => lunaToNim(luna, unit).trim();

/** The texts and buttons of a side, with a red line if it needs one. */
type Below = Partial<
  Pick<Shore, "heading" | "strong" | "texts" | "bold" | "textsFirst" | "connects" | "buttons">
> & {
  error?: ShoreNumber["error"];
  /** How many of the texts are about the step that is open, if not all of them. */
  aboutStep?: number;
};

/** The red line and all that stands below the buttons, so that neither goes without the other. */
const say = (wrong: Wrong, otherwise: string[] = []): Below => ({
  error: wrong.redLine,
  ...tell(wrong, otherwise),
});

/** The way off the list, for a transfer that cannot come back or is somebody else's. */
function dismissButtons(input: Input, record: TransferRecord, state: RecordState): Button[] {
  const { now } = input;
  const { kind, foreign, created_at: created } = record;
  if (!canDismiss(record, now)) return [];
  // A burn that was just sent gets the time that it may take into a block.
  if (kind === "burn" && !foreign && state === "crossing" && now - created <= SENT_BURN_SECONDS) {
    return [];
  }
  const own = kind === "lock" ? DISMISS.lock : DISMISS.burn(askedNames(input, record));
  return [
    {
      label: state === "unsure" ? "It was not sent" : "Take it off the list",
      look: "plain",
      does: "dismiss",
      confirm: foreign ? DISMISS.foreign : own,
    },
  ];
}

/** A new transfer the other way, if there is room for one. */
function meanwhileButtons(input: Input, kind: Kind, buttonLook: "plain" | "outline"): Button[] {
  const other = otherWay(kind);
  // Also one to another account, or while none is connected: it is to be finished first.
  const own = input.records.some(
    (record) => record.kind === other && record.status === "open" && !record.foreign,
  );
  if (own || openIn(other, input.records, input.session)) return [];
  return [{ label: `${WORDS[other].start} meanwhile`, look: buttonLook, does: "meanwhile" }];
}

/** Whether a transfer is being asked about, and not another one. */
const isAskedFor = ({ busy }: Input, during: During, { id }: TransferRecord) =>
  busy?.during === during && (busy.id === undefined || busy.id === id);

/** Below the number on the side the transfer left. */
function belowSent(input: Input, record: TransferRecord, state: RecordState): Below {
  const { kind, error } = record;
  const { busy, now } = input;
  const answer = answerAbout(input, record, state, WORDS[kind].sent);
  if (state === "failed") {
    return {
      heading: `The ${kind} failed`,
      ...say(wrongWith(error ? [error] : [], [answer])),
      buttons: [{ ...NEW_TRANSFER, look: "go" }],
    };
  }
  if (state === "unsure") {
    const names = askedNames(input, record);
    // It was sent, and only the record does not say so. Dismissing it would free its number.
    const sent = input.problem?.code === "unkept" && input.problem.during === "burn";
    const wrong = wrongWith(sent ? [] : [CHECK_WALLET.text(names)], [answer]);
    return {
      heading: CHECK_WALLET.heading(names),
      ...say(wrong),
      buttons: sent ? [] : dismissButtons(input, record, state),
    };
  }
  if (state === "again") {
    const action = progressIn(record, now).action;
    const lines = action
      ? [sentences(SEND_AGAIN.unconfirmed, SEND_AGAIN.safe), ...(error ? [error] : [])]
      : [error || SEND_AGAIN.unconfirmed];
    const warned = action !== null && input.health?.level === "attention";
    const wrong = wrongWith(lines, [answer], warned);
    const send: Button = isAskedFor(input, "resend", record)
      ? { label: "Sending…", look: "waiting", does: null }
      : busy
        ? { label: "Send it again", look: "later", does: null }
        : { label: "Send it again", look: "go", does: "resend" };
    return {
      heading: action ? SEND_AGAIN.heading : null,
      ...say(wrong),
      buttons: [...(action ? [send] : []), ...dismissButtons(input, record, state)],
    };
  }
  return say(wrongWith([], [answer]));
}

/** Below the number on the side the transfer goes to. */
function belowReceived(input: Input, record: TransferRecord, state: RecordState): Below {
  const { kind, error } = record;
  const { phone, now, session } = input;
  const words = WORDS[kind];
  const names = namesOf(input);
  const chain = words.received;
  const connected = chain === "evm" ? session.evm : session.nimiq;
  const answer = answerAbout(input, record, state, chain);
  const later: Button[] = [{ label: words.redeem, look: "later", does: null }];

  switch (state) {
    case "failed":
      return say(wrongWith([], [answer]));
    case "again":
    case "unsure":
    case "crossing": {
      const lines = state === "crossing" ? [upToIn(input, record)] : [];
      const wrong = wrongWith(lines, [notYetAble(input, record, false), answer]);
      const below: Below = connected
        ? {
            ...say(wrong, state === "crossing" ? [] : [words.second(names)]),
            buttons: [...switchButtons(input, chain), ...later],
          }
        : { error: wrong.redLine, ...connectOn(chain, input, wrong), aboutStep: lines.length };
      const more =
        state === "crossing"
          ? [...meanwhileButtons(input, kind, "plain"), ...dismissButtons(input, record, state)]
          : [];
      return { ...below, buttons: [...(below.buttons ?? []), ...more] };
    }
    case "long": {
      // `long` is only told from `crossing` by these.
      const { proof, until } = waitsOf(record, now)!;
      const text = comeBackIn(about(proof), until === null ? null : comeBack(until, now));
      const wrong = wrongWith([text], [notYetAble(input, record, false), answer]);
      return {
        heading: `Come back around ${comeBack(proof, now)}`,
        ...say(wrong),
        buttons: [
          ...switchButtons(input, chain),
          ...meanwhileButtons(input, kind, "outline"),
          ...dismissButtons(input, record, state),
        ],
      };
    }
    case "ready":
    case "retry":
    case "redeeming":
      return belowRedeem(input, record, state, answer);
    case "done": {
      const { signed, finished } = milestonesOf(record);
      const wrong = wrongWith([`${took("Completed", signed, finished)}.`], [answer]);
      const link = redeemLink(input, record) ?? (kind === "burn" ? walletLink(input) : null);
      return {
        heading: phone ? `Your ${words.receivedUnit} arrived` : null,
        ...say(wrong),
        buttons: [
          { ...NEW_TRANSFER, look: "go" },
          ...(link ? [{ ...link, look: "plain" } as const] : []),
        ],
      };
    }
    case "unclear": {
      const address = destinationOf(record);
      const other = connected && address && !isForAccount(input, record);
      const whose = other ? [balanceOf(shortAddress(address))] : [];
      const wrong = wrongWith([...whose, ...(error ? [error] : [])], [answer]);
      const link = redeemLink(input, record);
      return {
        heading: `Check your ${words.receivedUnit} balance`,
        ...say(wrong),
        buttons: link
          ? [
              { ...link, look: "go" },
              { ...NEW_TRANSFER, look: "plain" },
            ]
          : [{ ...NEW_TRANSFER, look: "go" }],
      };
    }
  }
}

/** Either side of a transfer that was taken off the list. `here` is said so, and a new one offered. */
function belowOffList(
  input: Input,
  record: TransferRecord,
  state: RecordState,
  chain: Chain,
  here: boolean,
): Below {
  const answer = answerAbout(input, record, state, chain);
  return {
    ...say(wrongWith(here ? ["You took this transfer off the list."] : [], [answer])),
    buttons: here ? [{ ...NEW_TRANSFER, look: "go" }] : [],
  };
}

/**
 * Where released NIM can be seen without an explorer. Not at the transaction: the wallet may not
 * know it yet when it opens.
 */
function walletLink({ config }: Input) {
  const url = config.nimiq.wallet_url;
  return url ? { label: "Open Nimiq Wallet", href: url } : null;
}

/** The transaction of the second half, if it is from here and its chain has an explorer. */
function redeemLink({ config }: Input, { kind, redeem }: TransferRecord) {
  const link = redeem && explorerLink(REDEEM[kind].chain, redeem.hash, config);
  return link ? { label: `View on ${link.name}`, href: link.url } : null;
}

/** The second half: to be asked for, being asked for, sent, or to be tried again. */
function belowRedeem(
  input: Input,
  record: TransferRecord,
  state: "ready" | "retry" | "redeeming",
  answer: Trouble | null,
): Below {
  const { kind } = record;
  const { busy, health, now, phone, session } = input;
  const words = WORDS[kind];
  const names = namesOf(input);
  const { kind: redeem, chain, label, again } = REDEEM[kind];
  if (!progressIn(record, now).action) {
    const block = kind === "lock" ? input.config.evm.step_seconds.burn_include : 2;
    const wrong = wrongWith([words.including(names, block)], [answer]);
    return {
      ...say(wrong),
      buttons: [{ label: words.redeemingButton, look: "waiting", does: null }],
    };
  }
  if (isAskedFor(input, redeem, record)) {
    if (busy?.preparing)
      return { texts: [], buttons: [{ label: PREPARING, look: "loading", does: null }] };
    return {
      texts: [approveIn(chain, redeem, names)],
      buttons: [{ label: waitingFor(chain, names), look: "waiting", does: null }],
    };
  }

  // "The mint failed" is its heading, and what follows its text.
  const [failed, ...safe] = redeemFailed(kind).split(". ");
  const lines =
    state === "retry" ? [safe.join(". ")] : state === "redeeming" ? [takingLong(redeem)] : [];
  const trouble = notYetAble(input, record, true);
  const wrong = wrongWith(lines, [trouble, answer], health?.level === "attention");
  const heading = state === "retry" ? failed! : null;
  const dismiss = dismissButtons(input, record, state);
  if (!(chain === "evm" ? session.evm : session.nimiq)) {
    const connect = connectOn(chain, input, wrong);
    const buttons = [...connect.buttons, ...dismiss];
    return { heading, error: wrong.redLine, ...connect, buttons };
  }

  const name = state === "ready" ? label : again;
  const change: Button[] =
    chain !== "nimiq" || isForAccount(input, record)
      ? []
      : busy?.during === "connect-nimiq"
        ? [{ label: waitingFor(chain, names), look: "waiting", does: null }]
        : [{ label: "Change account", look: "outline", does: "connect-nimiq" }];
  return {
    heading,
    ...say(wrong, lines.length ? [] : [words.secondNow(names, phone)]),
    bold: isForAccount(input, record) ? null : shortAddress(destinationOf(record)!),
    buttons: [
      ...switchButtons(input, chain),
      trouble || busy
        ? { label: name, look: "later", does: null }
        : { label: name, look: "go", does: "redeem" },
      ...change,
      ...dismiss,
    ],
  };
}

// ── The view ───────────────────────────────────────────────────────────

/** A transfer that exists, or did. */
export function recordView(known: Input, record: TransferRecord): View {
  const { kind, status } = record;
  // Whatever the page is set to, the words are those of the transfer.
  const input = { ...known, direction: kind };
  const words = WORDS[kind];
  const state = stateIn(record, input.now);
  const labels = labelsOf(state, words);
  const { lean, active, ...looks } = LOOKS[state];
  const off = status === "dismissed";
  // What is said of one that is off the list stands where its next step would be.
  const offAt = active === "sent" ? "sent" : "received";

  const shore = (side: "sent" | "received"): Shore => {
    const { alarm, ...number } = looks[side];
    const unit = side === "sent" ? words.sentUnit : words.receivedUnit;
    const base = shoreOn(words[side], input, {
      label: `${labels[side]}, in ${unit}`,
      text: amountIn(record),
      ...number,
    });
    const {
      error = null,
      aboutStep,
      ...below
    }: Below = off
      ? belowOffList(input, record, state, words[side], side === offAt)
      : side === "sent"
        ? belowSent(input, record, state)
        : belowReceived(input, record, state);
    return {
      ...base,
      ...below,
      number: { ...base.number, alarm: alarm && !off, error },
      underway:
        open && side === "received"
          ? { step: open, texts: below.texts?.slice(0, aboutStep) ?? [] }
          : null,
      textsFirst: Boolean(below.heading || below.textsFirst),
    };
  };

  const steps = stepsIn(input, record, state);
  // Only then one of them is open.
  const open = state === "crossing" ? steps.at(-1) : undefined;
  const sent = { ...shore("sent"), steps };
  const received = shore("received");
  if (active === "received") {
    const { signed, crossed } = milestonesOf(record);
    const amount = record.amount_luna === undefined ? "" : `${amountIn(record)} `;
    sent.summary = {
      title: `${words.gone} ${amount}${words.sentUnit}`,
      // Phones do not show the steps of this side, the first of which says it.
      account: record.foreign && state !== "done" ? signedBy(record) : null,
      text: sent.strong || sent.texts.length ? null : took("Crossed", signed, crossed),
    };
  } else if (state === "failed") {
    received.summary = { title: words.nothing, account: null, text: null };
  } else if (active === "sent") {
    const wrong =
      received.number.error !== null || answerAbout(input, record, state, words.received);
    received.summary = {
      title:
        record.amount_luna === undefined
          ? labels.received
          : `${amountIn(record, words.receivedUnit)}, not on its way yet`,
      account: received.account?.text ?? null,
      text: wrong || !received.account ? null : "",
    };
  }

  const [nimiq, evm] = words.sent === "nimiq" ? [sent, received] : [received, sent];
  // Whatever was wrong with one that is off the list, nobody has to look at it any more.
  const border = off
    ? { kind: words.arrow, label: words.arrowLabel(namesOf(input)) }
    : borderOf(state, kind);
  const { label, text } = (active === "sent" ? sent : received).number;
  // It takes so long that the button is back, in the same state: nothing else would tell.
  const isLate = !off && state === "redeeming" && progressIn(record, input.now).action !== null;
  const late = isLate ? ` ${takingLong(REDEEM[kind].kind)}` : "";
  return {
    state,
    lean: lean === "done" ? `${words.received}-done` : lean === "even" ? lean : words[lean],
    active: active === "both" ? active : words[active],
    border,
    id: record.id,
    announcement: announce(`${border.label}. ${label}: ${text}.${late}`, sent, received),
    busy: input.busy !== null,
    nimiq,
    evm,
    strips: [...ownStrips(input, record.id), ...strangersStrip(input)],
  };
}

/** The user's other open transfers, besides the one that is shown. */
export function ownStrips(input: Input, shown: string | null): Strip[] {
  return input.records
    .filter(({ id, status }) => status === "open" && id !== shown)
    .map((record) => {
      const words = WORDS[record.kind];
      const state = stateIn(record, input.now);
      const labels = labelsOf(state, words);
      const left =
        labels.sent === words.gone
          ? sentences(words.gone, ago(input.now - (record.times?.[`${record.kind}_sign`] ?? NaN)))
          : labels.sent;
      const arrives =
        state === "crossing" || state === "long"
          ? `On its way to ${words.receivedOn(namesOf(input))}`
          : labels.received;
      const [nimiq, evm] = words.sent === "nimiq" ? [left, arrives] : [arrives, left];
      return {
        id: record.id,
        direction: null,
        nimiq: { title: amountIn(record, "NIM"), text: nimiq },
        evm: { title: amountIn(record, "wNIM"), text: evm },
        towards: words.received,
        label: "Show",
      };
    });
}
