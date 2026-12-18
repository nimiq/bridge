// How far a transfer is: pure functions from its record and what the chains say.

import type { BurnState, Chain, Kind, LockState, TransferRecord } from "./types.ts";

/** One step of a transfer. What it is called is in view-words.ts. */
export interface Step {
  key: string;
  /**
   * What the wait usually takes, on Nimiq's side, until the transfer has crossed. The EVM chain's
   * steps take what its `step_seconds` say. Nothing is added up for a step that waits for the
   * user, or for the second half.
   */
  budget_seconds?: number;
}

/** A redeeming transaction the node does not know after this many seconds may be sent anew. */
const REDEEM_RETRY_SECONDS = 90;

/** A lock that is not on chain this long after it was sent may have been dropped. */
const RESEND_SECONDS = 120;

/** An open page asks at least every 30 s. After a longer pause a step began nobody knows when. */
const LATE_SECONDS = 60;

/**
 * A burn's unchanged state renews its time this often, as each change is written and drawn. Less
 * than the 30 s between two questions, so that each of them counts.
 */
const STATE_AT_SECONDS = 20;

/** A mint that may have been sent can still take its number for this long. */
const MAYBE_REDEEMED_SECONDS = 600;

/** A lock found on chain and then gone again is past its validity window by then, for certain. */
const GONE_SECONDS = 3 * 3600;

/** The steps of each direction. */
export const STEPS: Record<Kind, Step[]> = {
  lock: [
    { key: "lock_sign" },
    // A block a second, and in one within two on average.
    { key: "lock_include", budget_seconds: 2 },
    // By the next macro block, half a minute later on average.
    { key: "lock_final", budget_seconds: 30 },
    { key: "lock_relay" },
    { key: "mint_sign" },
    { key: "mint_confirm" },
  ],
  burn: [
    { key: "burn_sign" },
    { key: "burn_include" },
    { key: "burn_final" },
    { key: "burn_relay" },
    { key: "release_sign" },
    { key: "release_confirm" },
  ],
};

/** What redeems each kind, on which chain. */
export const REDEEM: Record<
  Kind,
  { kind: "mint" | "release"; chain: Chain; label: string; again: string }
> = {
  lock: { kind: "mint", chain: "evm", label: "Mint wNIM", again: "Mint again" },
  burn: { kind: "release", chain: "nimiq", label: "Release NIM", again: "Release again" },
};

const STEP_OF_PHASE: Record<Kind, Record<string, string> & { unknown: string }> = {
  lock: {
    unknown: "lock_include",
    included: "lock_final",
    final: "lock_relay",
    mintable: "mint_sign",
    redeemed: "mint_sign",
  },
  burn: {
    unknown: "burn_include",
    pending: "burn_include",
    confirmed: "burn_final",
    final: "burn_relay",
    proven: "burn_relay",
    releasable: "release_sign",
    redeemed: "release_sign",
  },
};

/** The error of a record whose redeeming transaction failed. It can be sent anew. */
export const redeemFailed = (kind: Kind) =>
  `The ${REDEEM[kind].kind} failed. Your funds are safe: try again.`;

/** `blocks` Nimiq blocks as a rough time, at a block a second. */
export function about(blocks: number) {
  const minutes = Math.max(1, Math.round(blocks / 60));
  const hours = Math.floor(minutes / 60);
  return hours ? `about ${hours} h ${minutes % 60} min` : `about ${minutes} min`;
}

/**
 * The changes that news from the chains make to a record.
 *
 * @param state  the server's answer for the lock or burn
 * @param redeemPhase  what became of the transaction that redeems it, if one was sent
 */
export function applyState(
  record: TransferRecord,
  state: LockState | BurnState,
  redeemPhase: string | null | undefined,
  now = Date.now() / 1000,
): Partial<TransferRecord> {
  const isNext =
    record.kind === "burn" && isAnother(record, state as BurnState) && state.phase !== "redeemed";
  const cleared = isNext ? withoutRelease(record) : {};
  const before = { ...record, ...cleared };
  const changes = { ...cleared, ...newsOf(before, state, isNext ? null : redeemPhase, now) };
  const { state_at: asked, maybe_redeemed: tried } = before;
  // The waits of a lock are counted from its head, so it matters how old that is. A time in the
  // future is from before the clock was set back.
  if (record.kind === "lock" || asked == null || Math.abs(now - asked) >= STATE_AT_SECONDS) {
    changes.state_at = now;
  }
  // So is this one. It was just now, and has to pass from here on.
  if (isTime(tried) && tried > now) changes.maybe_redeemed = now;
  return withLate(before, changes, now);
}

/** The changes that end a record of which the server says, in `error`, that it is no transfer. */
export const endImpossible = (
  record: TransferRecord,
  error: string,
  now = Date.now() / 1000,
): Partial<TransferRecord> => withLate(record, { status: "failed", error, finished_at: now }, now);

/** `changes` that the server's answer makes to a record, with what of them was noticed late. */
function withLate(
  record: TransferRecord,
  changes: Partial<TransferRecord>,
  now: number,
): Partial<TransferRecord> {
  const late = lateIn(record, { ...record, ...changes }, now);
  return late ? { ...changes, late } : changes;
}

/** Whether a record has this time: anybody can write there. */
const isTime = (time: unknown): time is number => Number.isFinite(time);

/**
 * The steps that were noticed late, if `next`, which the server's answer made of `record`, adds
 * one: the step that `stampSteps` stamps now, or the end.
 */
function lateIn(record: TransferRecord, next: TransferRecord, now: number): string[] | null {
  const key = next.status === "open" ? progressOf(next, now).step : "finished";
  // A step keeps the time it was first reached, so only a new one can be late.
  if (key === null || record.times?.[key]) return null;
  // Before the first answer, a transfer that was made here is known since it was signed. One that
  // was found on chain may have been there for long.
  const made = record.times?.[`${record.kind}_sign`] != null;
  const seen = record.state_at ?? (made ? record.created_at : Number.NaN);
  if (now - seen <= LATE_SECONDS) return null;
  return [...(Array.isArray(record.late) ? record.late : []), key];
}

/** Whether the answer says which burn it is about, and how much that was. */
const saysBurn = ({ nonce, amount_luna }: BurnState) =>
  Number.isSafeInteger(nonce) && Number.isSafeInteger(amount_luna);

/** Whether the answer is about another burn than the record, as far as both say. */
const isAnother = ({ nonce }: TransferRecord, state: BurnState) =>
  saysBurn(state) && Number.isSafeInteger(nonce) && nonce !== state.nonce;

/**
 * The number and the amount of a burn, if the answer says them: what the page shows is then what is
 * released. They differ from the record if that was wrong, and if the wallet of a contract has
 * burned several times in one transaction: the answer is about the one that is released next. Once
 * all of them are, it is about the last one, so the record keeps the one that it was about.
 */
function burnedOf(record: TransferRecord, state: BurnState): Partial<TransferRecord> {
  const { phase, nonce, amount_luna } = state;
  if (!saysBurn(state) || (phase === "redeemed" && isAnother(record, state))) return {};
  return { nonce, amount_luna };
}

/** What a record no longer says once it is about the next burn: the release of the one before. */
function withoutRelease({ times, late }: TransferRecord): Partial<TransferRecord> {
  const isOther = (step: string) => step !== "release_sign" && step !== "release_confirm";
  return {
    redeem: null,
    maybe_redeemed: undefined,
    error: null,
    times: Object.fromEntries(Object.entries(times ?? {}).filter(([step]) => isOther(step))),
    ...(Array.isArray(late) && { late: late.filter(isOther) }),
  };
}

/** What the answer says about the transfer itself. */
function newsOf(
  record: TransferRecord,
  state: LockState | BurnState,
  redeemPhase: string | null | undefined,
  now: number,
): Partial<TransferRecord> {
  const lock = record.kind === "lock";
  const changes: Partial<TransferRecord> = {
    state,
    ...(!lock && burnedOf(record, state as BurnState)),
  };
  if (!["unknown", "pending"].includes(state.phase)) {
    changes.seen = true;
    changes.sent = true;
  }

  if (state.phase === "redeemed" && state.contested && redeemPhase !== "included") {
    // The number was redeemed, but for which of the transfers that carry it? Ours if the
    // transaction from here did it, which may take another look to see.
    const waiting = ["unknown", "pending"].includes(redeemPhase as string);
    // A redeem phase of "unknown" or "pending" is only there if a redeeming transaction was sent.
    if (waiting && now - record.redeem!.sent_at <= REDEEM_RETRY_SECONDS) return changes;
    const error =
      `Another transfer to the same address carried the same number, ${state.nonce}, and only ` +
      `one of them was redeemed. If your ${lock ? "wNIM" : "NIM"} did not arrive, it was the ` +
      "other one, and this one cannot be redeemed any more.";
    return { ...changes, status: "contested", error, finished_at: now };
  }
  if (state.phase === "redeemed") {
    return { ...changes, status: "done", error: null, finished_at: now };
  }
  if (state.phase === "failed") {
    const what = lock
      ? "lock failed on Nimiq. No NIM was locked."
      : "burn failed. No wNIM was burned.";
    return { ...changes, status: "failed", error: `The ${what}`, finished_at: now };
  }
  if (
    lock &&
    state.phase === "unknown" &&
    !record.seen &&
    record.expires_at_block &&
    (state as LockState).head > record.expires_at_block
  ) {
    const error = "The lock was not included in time, and no longer can be. No NIM was locked.";
    return { ...changes, status: "failed", error, finished_at: now };
  }
  if (record.redeem && redeemPhase === "failed") {
    return { ...changes, redeem: null, error: redeemFailed(record.kind) };
  }
  return changes;
}

/**
 * How far a record is, and what its user can do about it: redeem it, also once more, or send its
 * signed lock again.
 *
 * `step` is the open one; null once all are done.
 */
export function progressOf(
  record: TransferRecord,
  now = Date.now() / 1000,
): { step: string | null; action: "redeem" | "resend" | null } {
  if (record.status === "done") return { step: null, action: null };
  const phase = record.state?.phase ?? "unknown";
  const step = STEP_OF_PHASE[record.kind][phase] ?? STEP_OF_PHASE[record.kind].unknown;
  if (record.status !== "open") return { step, action: null };

  if (step === "mint_sign" || step === "release_sign") {
    if (!record.redeem) return { step, action: "redeem" };
    // Both carry the same nonce, so a second one can at worst fail.
    const stuck = now - record.redeem.sent_at > REDEEM_RETRY_SECONDS;
    return { step: `${REDEEM[record.kind].kind}_confirm`, action: stuck ? "redeem" : null };
  }
  // The wallet was asked, but did not say whether it sent it.
  if (record.kind === "burn" && !record.hash) return { step: "burn_sign", action: null };

  const dropped = record.sent && now - record.created_at > RESEND_SECONDS;
  const canResend =
    phase === "unknown" && record.kind === "lock" && record.signed && (!record.sent || dropped);
  return { step, action: canResend ? "resend" : null };
}

/**
 * Whether the user may take a record off the list while it is open.
 *
 * Not a lock that could still be included: it holds its number until it expires, and then goes by
 * itself. Nor one of somebody else that is being redeemed, as that uses its number up, or may be:
 * that would cost the user the lock or burn that they make next. After a while it may go, so that
 * nobody is stuck with it.
 */
export function canDismiss(record: TransferRecord, now = Date.now() / 1000) {
  if (record.status !== "open") return false;
  if (record.foreign) {
    const { redeem, maybe_redeemed: tried } = record;
    return !redeem && !(isTime(tried) && now - tried < MAYBE_REDEEMED_SECONDS);
  }
  if ((record.state?.phase ?? "unknown") !== "unknown") return false;
  if (record.kind === "burn") return true;
  // It was on chain, and is gone: a reorg, or a node that does not keep its history.
  const expires = record.expires_at_block;
  return Boolean(
    record.seen &&
    // A record without a state has no head, which is no later than any block.
    (expires
      ? ((record.state as LockState | undefined)?.head as number) > expires
      : now - record.created_at > GONE_SECONDS),
  );
}

/** Note when a step was first reached, for the timers. */
export function stampSteps(record: TransferRecord, now = Date.now() / 1000) {
  const { step } = progressOf(record, now);
  const times = record.times ?? {};
  return step === null || times[step] ? times : { ...times, [step]: now };
}
