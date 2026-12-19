// Everything that asks a wallet, or changes a transfer because the user wants it to.
//
// The page calls these from a click and draws what comes of it: `getBusy` while something is asked
// for, `getProblem` if it failed, and the records in the store. One thing at a time.

import * as api from "./api.ts";
import { readBurnRecord } from "./burn.ts";
import { getContext } from "./context.ts";
import { exclusive } from "./exclusive.ts";
import { lunaToNim, parseNim } from "./format.ts";
import { applyState, canDismiss, REDEEM, stampSteps } from "./progress.ts";
import * as session from "./session.ts";
import { accounts, getHub, getWallet } from "./session.ts";
import { destinationOf, openTransfer, sameAddress, type Store } from "./store.ts";
import * as tracker from "./tracker.ts";
import type {
  BurnState,
  Kind,
  LockState,
  PreparedLock,
  Transfer,
  TransferRecord,
} from "./types.ts";
import type { During, Input } from "./view.ts";
import {
  LeavingError,
  OtherBurnError,
  requireBurn,
  requireMint,
  WalletError,
  type AskedRelease,
  type Kept,
  type Returned,
  type Signed,
  type WalletChoice,
} from "./wallets.ts";

/** What these need of the page that shows them. */
export interface Page {
  /** Put a transfer on the page. */
  show(id: string): void;
  /** What `getBusy` or `getProblem` say is new. */
  changed(): void;
  /**
   * Put the amount of a transfer back in its field, as the user typed it: the page has loaded anew
   * while the Hub was asked about it.
   */
  refill(kind: Kind, amount: string): void;
}

/** What is thrown here: by the server's API, by a wallet or the Hub, or by this module. */
type Failure = Error & {
  code?: string;
  transfers?: Transfer[];
  refused?: boolean;
  maybeSent?: boolean;
  unkept?: Unkept;
};

/** Something that was sent, or may have been, and could not be stored: its hash stands nowhere else. */
interface Unkept {
  what: Kind | "mint" | "release";
  hash: string;
  /** The transfer it is about. Its record may be gone, or come back under another id. */
  transfer: Pick<TransferRecord, "id" | "hash" | "nonce">;
  message: string;
}

/**
 * What only the page knows, and no store: the Hub takes it along when it opens in place of the
 * page, and hands it over again once it is back. See `resume`.
 */
interface Memory {
  unkept: Unkept[];
  /** The entries of `burnsSent`. */
  burnsSent: [id: string, told: string][];
}

/** Every field a state of either kind may have. */
type StateFields = Partial<Omit<LockState, "phase"> & Omit<BurnState, "phase">>;

const CONNECT_BOTH = "Connect both wallets first.";

/**
 * How long the page may take to leave for the Hub, where that opens in place of it. A page that is
 * still here then says so: the user has stopped it, or the browser has.
 */
const LEAVE_MS = 20_000;

// Set by `init`, before anything is asked for.
let store: Store = null!;
let page: Page = null!;
/** What the user is being asked to approve right now; one thing at a time. */
let busy: Input["busy"] = null;
let problem: Input["problem"] = null;
/** What the Hub sent the user back with, if that went wrong: see `isFromHub`. */
let fromHub: Input["problem"] = null;
/** What was sent and could not be stored, oldest first. */
let unkept: Unkept[] = [];
/** The burns of which that is so, by their records' ids, with what the user was told. */
const burnsSent = new Map<string, string>();

export function init(theStore: Store, thePage: Page) {
  store = theStore;
  page = thePage;
  store.onChange(() => forgetUnkept(transferHasEnded));
}

export const getBusy = () => busy;

/**
 * Why the last thing that was asked for failed. If that is cleared, it is again what was sent and
 * could not be stored ("unkept"), if there is any: until something else was sent, or its transfer
 * has ended.
 */
export const getProblem = () => problem ?? getUnkept();

/** What was sent and could not be stored, also while there is a newer problem. */
export function getUnkept(): Input["problem"] {
  const [first] = unkept;
  if (!first) return null;
  const message = unkept.map((one) => one.message).join(". ");
  return { during: first.what, code: "unkept", message, maybeSent: true };
}

/**
 * Whether the newest problem is of what the Hub sent the user back with, in place of the page. That
 * one is about the accounts of the last visit, which the page may still be waiting for: so it is not
 * about another account when they come.
 */
export const isFromHub = () => problem !== null && problem === fromHub;

/** Forget the newest problem, as when it is about another account. The page is not told: it knows. */
export function clearProblem() {
  problem = null;
}

/** Forget those of what could not be stored that need not be told any more. */
function forgetUnkept(isKnown: (one: Unkept) => boolean) {
  const left = unkept.filter((one) => !isKnown(one));
  if (left.length === unkept.length) return;
  unkept = left;
  page.changed();
}

/**
 * Whether the transfer that this is about has ended on the chain, so that nobody needs the hash. One
 * whose outcome is unclear has not: the hash may tell it.
 */
function transferHasEnded({ what, transfer }: Unkept): boolean {
  // A burn may have got its hash since, or that of another one, which took its place.
  const its = store
    .all()
    .filter(({ id, hash }) => (hash ? hash === transfer.hash : id === transfer.id));
  const hasEnded = ({ status, nonce }: TransferRecord) =>
    status === "done" ||
    status === "failed" ||
    // Released, as the record has gone on to the next burn of its transaction.
    (what === "release" && isOtherNumber(nonce, transfer.nonce));
  return its.length > 0 && its.every(hasEnded);
}

const isOtherNumber = (a: unknown, b: unknown) =>
  Number.isSafeInteger(a) && Number.isSafeInteger(b) && a !== b;

/**
 * Tell why something failed. A second hash that could not be stored is added to the first.
 *
 * @param id  the record it is about. It may be gone by now, as that of a burn that was declined
 */
function setProblem(during: During, error: unknown, id: string | undefined) {
  const { unkept: next } = error as Failure;
  if (!next) {
    problem = { ...problemOf(during, error), ...(id !== undefined && { id }) };
    return;
  }
  // This one is told wherever the user is, and not only at its record.
  problem = null;
  if (!unkept.some(({ message }) => message === next.message)) unkept = [...unkept, next];
}

const problemOf = (during: During, error: unknown): NonNullable<Input["problem"]> => ({
  during,
  code: error instanceof WalletError ? error.code : null,
  message: (error as Failure).message,
  maybeSent: (error as Failure).maybeSent ?? false,
});

/**
 * A transaction was sent, and its hash is kept where it is needed. Only then is the one that could
 * not be stored forgotten: whoever sends another one has seen it. Nothing else says so, as a wallet
 * that was connected, a transfer that was taken on, or what was refused.
 */
function wasSent() {
  unkept = [];
}

/** The server has prepared it: from now on the wallet is asked. */
function askWallet() {
  if (!busy?.preparing) return;
  const { preparing: _, ...asking } = busy;
  busy = asking;
  page.changed();
}

/** From now on it is this record that a wallet, or the server, is asked about. */
function askAbout(id: string) {
  if (!busy) return;
  busy = { ...busy, id };
  page.changed();
}

/**
 * Run something that asks a wallet. `work` starts at once, within the user's click.
 *
 * @param id  the record it is about, if there is one already
 * @param preparing  the server is asked first, and the wallet only once `askWallet` says so
 * @param back  the Hub has sent the user back with it, and nobody has just asked for it
 *
 * Returns whether it ended without a failure to tell: false also if something else is being asked
 * for, or if the page leaves for the Hub. That does not mean that anything was sent: see `wasSent`.
 */
async function withWallet(
  during: During,
  work: () => Promise<unknown>,
  id?: string,
  preparing = false,
  back = false,
): Promise<boolean> {
  if (busy) return false;
  // Those that it is about, whichever are connected when it fails.
  const who = accounts();
  busy = { during, ...(id !== undefined && { id }), ...(preparing && { preparing: true }) };
  clearProblem();
  const working = work();
  page.changed();
  let done = false;
  try {
    // The failure of a dismissal meanwhile stays, as it is about something else.
    await working;
    done = true;
  } catch (error) {
    if (error instanceof LeavingError && busy) return waitToLeave(busy);
    const { transfers } = error as Failure;
    if (transfers?.length && who) quietly(() => tracker.adopt(transfers, who, true));
    setProblem(during, error, busy?.id);
    if (back) fromHub = problem;
  }
  finish();
  return done;
}

/** What was asked for is over. */
function finish() {
  busy = null;
  page.changed();
}

/**
 * The page is on its way to the Hub, which opens in place of it. Whatever right it held to make a
 * transfer is given back by now, as no page holds one while it is away. It stays busy until it is
 * gone, so that nothing else is asked for; but a page that does not go would wait for ever. Once it
 * waits no longer, it does not go either: see `Hub.stay`.
 */
function waitToLeave(asked: NonNullable<Input["busy"]>): false {
  setTimeout(() => {
    // The same question still: nothing else can have been asked meanwhile.
    if (busy !== asked) return;
    getHub()!.stay();
    const error = new WalletError("The Nimiq Hub did not open. Try again.", "hub-unopened");
    setProblem(asked.during, error, asked.id);
    finish();
  }, LEAVE_MS);
  return false;
}

// ── What the page can ask for ────────────────────────────────────────
// None of these rejects but `find`: the others leave the reason in `getProblem`.

/**
 * Lock NIM.
 *
 * @param ignore  the hashes of the strangers' transfers that the user agreed to give up
 */
export const lock = (amount: string, ignore: string[]) =>
  withWallet("lock", () => makeLock(amount, ignore));

/** Burn wNIM. `ignore` is as for `lock`. */
export const burn = (amount: string, ignore: string[]) =>
  withWallet("burn", () => makeBurn(amount, ignore), undefined, true);

/** Mint or release what a transfer brought over. */
export const redeem = (record: TransferRecord) => {
  const { kind } = REDEEM[record.kind];
  // The Hub opens at once for a release, and waits for the server itself.
  return withWallet(kind, () => sendRedeem(record), record.id, kind === "mint");
};

/** Send a signed lock once more. */
export const resend = (record: TransferRecord) =>
  withWallet("resend", () => sendLock(record), record.id);

/** Take on a transfer that somebody else made to the user. */
export const take = (transfer: Transfer) =>
  withWallet("find", async () => page.show(await finishByHash(transfer.kind, transfer.tx_hash)));

/**
 * Find a transfer by the hash of its first transaction. Returns the record's id, and shows nothing:
 * only who asked knows whether it is still wanted.
 *
 * No wallet is asked, so it may run beside what is. See `finishByHash` for why that is safe.
 */
export async function find(kind: Kind, hash: string): Promise<string> {
  const id = await finishByHash(kind, hash);
  // If this is a hash that only the page knew, the store has it now.
  const found = store.get(id)?.hash;
  forgetUnkept((one) => one.hash === found);
  return id;
}

export const connectNimiq = () => withWallet("connect-nimiq", session.connectNimiq);

export const connectEvm = (wallet: WalletChoice) =>
  withWallet("connect-evm", () => session.connectEvm(wallet));

/** Ask the EVM wallet to go to the bridge's network. */
export const switchEvm = () => withWallet("switch-evm", session.switchEvm);

/**
 * Go on where the page left for the Hub, if it opened in place of the page and has sent the user
 * back: as if its popup had answered. From now on the Hub also takes along what only the page
 * knows, and that is back with its answer.
 *
 * Call it once, as the page starts and before the user can ask for anything: after `init`, and
 * once `session.restore` has the accounts of the last visit, as far as the page waits for them.
 * What goes wrong here is told for the accounts that are connected then.
 */
export async function resume() {
  const hub = getHub()!;
  hub.takeAlong((): Memory => ({ unkept, burnsSent: [...burnsSent] }));
  const returned = await hub.returned();
  if (!returned) return;
  recall(returned.memory);
  switch (returned.method) {
    case "chooseAddress": {
      const work = async () => session.useNimiq(givenBy(returned));
      return withWallet("connect-nimiq", work, undefined, false, true);
    }
    case "signBridgeLock": {
      // The Hub was asked for exactly that amount: see `Hub.signLock`.
      page.refill("lock", lunaToNim(returned.kept.prepared.value_luna, "").trim());
      const work = async () => resumeLock(returned.kept, givenBy(returned));
      return withWallet("lock", work, undefined, false, true);
    }
    case "signBridgeRelease": {
      const { record } = returned.kept;
      const { kind } = REDEEM[record.kind];
      // As the page loaded it may have taken up another transfer, and this one is told at its own.
      page.show(record.id);
      const work = async () => resumeRelease(returned.kept, givenBy(returned));
      return withWallet(kind, work, record.id, false, true);
    }
  }
}

/**
 * Have again what the page that left for the Hub knew, and no store. Its popup would have left that
 * where it was: what was sent and could not be stored is still told, until something else is sent,
 * and such a burn is still not dismissed. Each of the three ways on tells the page.
 */
function recall(memory: unknown) {
  const { unkept: told, burnsSent: burns } = (memory ?? {}) as Partial<Memory>;
  const isTold = (one: Partial<Unkept> | null) =>
    typeof one?.message === "string" && typeof one.hash === "string" && Boolean(one.transfer);
  // Another tab may have seen its transfer end meanwhile.
  if (Array.isArray(told)) unkept = told.filter((one) => isTold(one) && !transferHasEnded(one));
  for (const [id, message] of Array.isArray(burns) ? burns : []) burnsSent.set(id, message);
}

/** What the Hub gave, or why it gave nothing: thrown, as from its popup. */
function givenBy<R extends Returned>({ given, error }: R): NonNullable<R["given"]> {
  if (error) throw error;
  return given!;
}

// ── Starting ─────────────────────────────────────────────────────────

const now = () => Date.now() / 1000;
const newId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

/** The EVM wallet, which the user may have disconnected since the click. */
function connectedWallet() {
  const wallet = getWallet();
  if (!wallet) {
    throw new Error("Your EVM wallet is not connected any more. Connect it and try again.");
  }
  return wallet;
}

/** The bridge of this page, to compare with what the server prepares. */
function theBridge() {
  const { evm, contracts } = getContext()!;
  return { ...contracts, evm_chain_id: evm.chain_id };
}

const ANOTHER_OPEN = "Another transfer in this direction is open. Finish it first.";

/** Refuse if a transfer is open whose number the next one of `kind` to `who` would take. */
function requireNoneOpen(kind: Kind, who: { nimiq: string; evm: string }) {
  if (openTransfer(store.all(), kind, kind === "lock" ? who.evm : who.nimiq)) {
    throw new Error(ANOTHER_OPEN);
  }
}

/**
 * The same for a burn that has its own record already: refuse if another one with its number has
 * turned up since, as from another device. One that was found by itself has taken that record over,
 * with its hash, and one that was looked up has a record of its own. The reason is told there.
 */
function requireOnlyBurn({ id, nimiq }: TransferRecord) {
  const others = store.all().filter((one) => one.id !== id);
  const other = store.get(id)?.hash ? id : openTransfer(others, "burn", nimiq)?.id;
  if (other === undefined) return;
  askAbout(other);
  throw new Error(`${ANOTHER_OPEN} Nothing was burned.`);
}

/**
 * Whether two transfers with the same hash are the same: the wallet of a contract can burn for
 * several addresses in one transaction. An old record may lack its address.
 */
const sameDestination = (a: string | undefined, b: string | undefined) =>
  !a || !b || sameAddress(a, b);

/**
 * A transfer as the store has it. If its record is gone, it may be there under another id, as
 * `lookUp` adds what it finds on chain: with the same hash, or, for a burn whose hash nobody has
 * said, with the same number and addresses. One that failed or was dismissed is another one then,
 * as neither used its number up. Whether it counts as a stranger's does not matter: the address
 * says who made it.
 */
function inStore(record: TransferRecord, hash = record.hash): TransferRecord | null {
  const all = store.all();
  const same = all.find(({ id }) => id === record.id);
  if (hash && same?.hash !== hash) {
    const hasIt = (one: TransferRecord) =>
      one.hash === hash && sameDestination(destinationOf(one), destinationOf(record));
    return all.find(hasIt) ?? same ?? null;
  }
  if (same || hash || record.kind !== "burn") return same ?? null;
  const isSame = (one: TransferRecord) =>
    one.kind === "burn" &&
    one.nonce === record.nonce &&
    sameAddress(one.nimiq, record.nimiq) &&
    sameAddress(one.evm, record.evm) &&
    (one.status === "open" || one.status === "done");
  return all.find(isSame) ?? null;
}

/**
 * When a transfer was made and reached its steps, from what the store has of it and the record
 * that the page went on with: the earlier of both. One that was found on chain meanwhile knows only
 * when that was.
 */
function earliest(
  there: TransferRecord,
  record: TransferRecord,
): Pick<TransferRecord, "created_at" | "times" | "late"> {
  const times = { ...there.times };
  const lateIn = ({ late }: TransferRecord) => (Array.isArray(late) ? late : []);
  const late = new Set(lateIn(there));
  for (const [step, time] of Object.entries(record.times ?? {})) {
    if (times[step]! <= time) continue;
    times[step] = time;
    if (lateIn(record).includes(step)) late.add(step);
    else late.delete(step);
  }
  const { created_at: made } = record;
  return {
    created_at: made < there.created_at ? made : there.created_at,
    times,
    ...((there.late || record.late) && { late: [...late] }),
  };
}

/**
 * A record with news of something that was sent, or may have been. If it is gone from the store, it
 * is as it was last. One that was dismissed is open again, as it holds its number after all; one
 * that has ended otherwise stays as it is, unless it ended as another burn: then nothing of that
 * is about this one, which the chain has to decide on.
 */
function withNews(record: TransferRecord, news: Partial<TransferRecord>): TransferRecord {
  const there = inStore(record, news.hash ?? record.hash);
  if (!there) return { ...record, ...news };
  const { id, status, hash } = there;
  const another = news.hash && hash && news.hash !== hash;
  if (another && status !== "open" && status !== "dismissed") return { ...record, id, ...news };
  const current = {
    ...(id === record.id ? there : { ...record, ...there }),
    ...earliest(there, record),
  };
  const reopened = { status: "open", finished_at: null } as const;
  return {
    ...current,
    ...(status === "dismissed" && reopened),
    // With its own hash it is no longer the burn from elsewhere that had taken its place.
    ...(another && { nonce: record.nonce, amount_luna: record.amount_luna }),
    ...news,
  };
}

/**
 * Keep such news, in place of what the store has of the transfer, or anew if it has nothing. The
 * page goes on with the record that is returned, whose id may be another one.
 */
function keep(record: TransferRecord, news: Partial<TransferRecord>): TransferRecord {
  const kept = store.add(withNews(record, news));
  if (kept.id !== record.id) {
    askAbout(kept.id);
    page.show(kept.id);
    // A burn's own record that never got the hash is about nothing now, and would stay open.
    quietly(() => {
      if (kept.hash && store.get(record.id)?.hash === null) store.remove(record.id);
    });
  }
  return kept;
}

/**
 * What the user is told if something was sent and the browser does not store its hash: the page is
 * the only one to know it.
 *
 * @param transfer  the one it is about, with the hash of its first transaction
 * @param certain  false if it may not have been sent after all
 */
function unkeptError(
  transfer: Unkept["transfer"],
  what: Unkept["what"],
  hash: string,
  certain: boolean,
): Failure {
  const message =
    `The ${what} ${certain ? "was" : "may have been"} sent, but this browser could not store ` +
    `that. Note its transaction hash: ${hash}`;
  const unkept = { what, hash, transfer, message };
  return Object.assign(new WalletError(message, "unkept"), { maybeSent: true, unkept });
}

/**
 * Keep the hash of a burn, mint or release that was sent, with the time of the step that this
 * reaches. If that fails, the store has what it had before, and the user gets the hash.
 */
function keepSent(
  record: TransferRecord,
  { what, hash, certain }: { what: "burn" | "mint" | "release"; hash: string; certain: boolean },
  news: Partial<TransferRecord>,
): TransferRecord {
  try {
    return keep(record, { ...news, times: stampSteps(withNews(record, news)) });
  } catch {
    const { id, nonce } = record;
    const transfer = { id, nonce, hash: what === "burn" ? hash : record.hash };
    const error = unkeptError(transfer, what, hash, certain);
    if (what === "burn") burnsSent.set(record.id, error.message);
    throw error;
  }
}

/**
 * Keep news of a signed lock. If that fails, its record still has the hash and what was signed, so
 * nothing is lost: it offers to send the lock again, which is safe. Only without that record the
 * user has to get the hash.
 */
function keepLock(
  record: TransferRecord,
  news: Partial<TransferRecord>,
  certain: boolean,
): TransferRecord {
  try {
    return keep(record, news);
  } catch {
    const there = inStore(record);
    if (!there) throw unkeptError(record, "lock", record.hash!, certain);
    return there;
  }
}

/** For a write without which nothing is lost: if it fails, what has just happened is still told. */
function quietly(write: () => unknown) {
  try {
    write();
  } catch {
    // The store does not work, which the next transfer says before it starts.
  }
}

/**
 * Note in the record why it was not sent. If there is none to note it in, as one that is gone does
 * not come back for that, the page has to say it.
 */
function noteRefusal(record: TransferRecord, changes: Partial<TransferRecord>, error: Failure) {
  let noted: TransferRecord | null = null;
  quietly(() => {
    noted = store.patch(record.id, changes);
  });
  // Without the transfers that the error may name: they are on the list already.
  if (!noted) throw new Error(error.message);
}

/** Lock NIM: sign in the Hub, remember the signed transaction, send it. */
async function makeLock(amount: string, ignore: string[]) {
  const who = accounts();
  if (!who) throw new Error(CONNECT_BOTH);
  store.probe();
  const turn = exclusive("lock", who.evm);
  let record: TransferRecord;
  try {
    const prepared: Promise<PreparedLock> = turn.held.then(() => {
      requireNoneOpen("lock", who);
      return api.prepare("lock", { ...who, amount, ignore });
    });
    // Called at once, for the popup; the Hub waits for `prepared` by itself.
    const signed = await getHub()!.signLock(prepared, { ...who, luna: parseNim(amount) });
    record = addLock(who, await prepared, signed);
  } finally {
    turn.release();
  }
  await sendFirstLock(record);
}

/** The same, once the Hub is back in place of the page, with the lock that the user signed there. */
async function resumeLock({ prepared, nimiq, evm }: Kept["signBridgeLock"], signed: Signed) {
  const who = { nimiq, evm };
  // The page left while it held the right, which it has to take again.
  const turn = exclusive("lock", evm);
  let record: TransferRecord;
  try {
    await turn.held;
    record = addLock(who, prepared, signed);
  } finally {
    turn.release();
  }
  await sendFirstLock(record);
}

/** Remember a lock that the Hub signed. Call it while holding the right to make it. */
function addLock(
  who: { nimiq: string; evm: string },
  { nonce, value_luna: luna, expires_at_block: expires }: PreparedLock,
  signed: Signed,
): TransferRecord {
  // One may have been found on chain while the user was signing. This one is not sent then.
  requireNoneOpen("lock", who);
  return store.add({
    id: newId(),
    kind: "lock",
    ...who,
    hash: signed.hash,
    nonce,
    amount_luna: luna,
    signed: signed.hex,
    expires_at_block: expires,
    sent: false,
    times: { lock_sign: now() },
  });
}

async function sendFirstLock(record: TransferRecord) {
  askAbout(record.id);
  page.show(record.id);
  await sendLock(record, true);
}

/**
 * Send a signed lock. Harmless to repeat: it is the same transaction each time, and the server
 * does not send it once its number is used.
 *
 * The store has the lock before, with its hash and what was signed, so it can be sent again
 * whatever happens here.
 */
async function sendLock(record: TransferRecord, first = false) {
  let error: Failure | null = null;
  try {
    // It was signed here: no other record can be sent.
    await api.send("lock", record.signed!);
  } catch (caught) {
    error = caught as Failure;
  }

  if (error?.transfers?.length) {
    // The server was asked about the two addresses of the lock.
    const { transfers } = error;
    const who = { nimiq: record.nimiq!, evm: record.evm! };
    quietly(() => tracker.adopt(transfers, who, true));
  }
  let kept: TransferRecord;
  if (!error) {
    kept = keepLock(record, { sent: true, error: null }, true);
    wasSent();
  } else if (!first && ["spent", "unfinished"].includes(error.code ?? "")) {
    // Another one took its number meanwhile. If it was sent before, it is past help; if not, it
    // must not be, so the signed transaction goes. Once it has expired, the record closes.
    const note =
      "Another lock to the same address has taken the number of this one, so it was not sent " +
      "again. It closes by itself once it can no longer be included.";
    return noteRefusal(record, { signed: null, error: note }, error);
  } else if (first && error.refused) {
    // The node turned it down and nobody else has it, so it never happened.
    const failed = { status: "failed", error: error.message, finished_at: now() } as const;
    return noteRefusal(record, failed, error);
  } else {
    const unsure = `It is not certain that the lock was sent: ${error.message} Sending it again is safe.`;
    kept = keepLock(record, { error: unsure }, false);
  }
  void tracker.follow(kept.id);
}

/** Burn wNIM: the EVM wallet signs and sends in one go. */
async function makeBurn(amount: string, ignore: string[]) {
  const who = accounts();
  if (!who) throw new Error(CONNECT_BOTH);
  store.probe();
  const turn = exclusive("burn", who.nimiq);
  try {
    await turn.held;
    requireNoneOpen("burn", who);
    const call = await api.prepare("burn", { ...who, amount, ignore });
    requireBurn(call, { ...who, luna: parseNim(amount) }, theBridge());
    requireNoneOpen("burn", who);
    // Remembered before the wallet is asked: if the page closes meanwhile, the burn may go out.
    const record = store.add({
      id: newId(),
      kind: "burn",
      ...who,
      hash: null,
      nonce: call.nonce,
      amount_luna: call.amount_luna,
      wallet: session.getSession().walletName ?? undefined,
      times: { burn_sign: now() },
    });
    askAbout(record.id);
    page.show(record.id);
    askWallet();
    let hash: string;
    try {
      hash = await connectedWallet().send(call, () => requireOnlyBurn(record));
    } catch (error) {
      quietly(() => {
        // It may be out: then it stays, and is found on chain if it is.
        if ((error as Failure).maybeSent) keep(record, {});
        // Unless it was found to be a burn from elsewhere meanwhile, which has a hash.
        else if (!store.get(record.id)?.hash) store.remove(record.id);
      });
      throw error;
    }
    // Without its hash the record stays as it is, stops the next burn, and is found on chain.
    const kept = keepSent(record, { what: "burn", hash, certain: true }, { hash, sent: true });
    wasSent();
    void tracker.follow(kept.id);
  } finally {
    turn.release();
  }
}

/** Take a transfer off the list, unless a wallet is still being asked about it. */
export async function dismiss(record: TransferRecord) {
  // An old record may lack its address. No other transfer is like it then.
  const turn = exclusive(record.kind, destinationOf(record) ?? "");
  try {
    await turn.held;
    const current = store.get(record.id);
    if (!current || !canDismiss(current)) return;
    // Its record does not say that it was sent, so it would go, and free its number.
    const sent = burnsSent.get(record.id);
    if (!current.hash && sent) throw new Error(sent);
    if (current.hash) store.patch(record.id, { status: "dismissed", finished_at: now() });
    else store.remove(record.id);
    if (problem?.during === "dismiss" && problem.id === record.id) {
      // An earlier attempt failed, and that is over.
      problem = null;
      page.changed();
    }
  } catch (error) {
    setProblem("dismiss", error, record.id);
    page.changed();
  } finally {
    turn.release();
  }
  void tracker.lookUp();
}

// ── Redeeming ────────────────────────────────────────────────────────

/** The side that redeems is enough, but for somebody else's transfer: see `requireNoClash`. */
function requireAccount(record: TransferRecord) {
  if (record.foreign && !accounts()) throw new Error(CONNECT_BOTH);
  const { nimiq, evm } = session.getSession();
  const [needed, has] = record.kind === "lock" ? [record.evm, evm] : [record.nimiq, nimiq?.address];
  if (!has || !sameAddress(needed, has)) {
    throw new Error(`Only ${needed} can ${REDEEM[record.kind].kind} this. Connect that account.`);
  }
}

/** Refuse if the record has changed since the page drew it, and is not to be redeemed any more. */
function requireRedeemable(record: TransferRecord) {
  const current = store.get(record.id);
  if (!current || current.status === "dismissed") {
    throw new Error("This transfer is not on your list any more.");
  }
  if (current.status !== "open") throw new Error("This transfer has ended already.");
  // The one that the page knew of may be repeated.
  if (current.redeem && current.redeem.hash !== record.redeem?.hash) {
    throw new Error(`The ${REDEEM[record.kind].kind} was sent already.`);
  }
}

/**
 * Refuse to redeem somebody else's transfer while the user has one with the same number: theirs
 * could never be redeemed then.
 *
 * @param own  the user's accounts when it was asked for
 */
async function requireNoClash(record: TransferRecord, own: { nimiq: string; evm: string }) {
  const { kind, nonce, hash } = record;
  const here = ownTransfer(kind, destinationOf(record));
  const { transfers } = here ? { transfers: [] } : await api.getOpenTransfers(own.nimiq, own.evm);
  const elsewhere = transfers.find(
    (other) => other.own && other.kind === kind && other.nonce === nonce && other.tx_hash !== hash,
  );
  if (elsewhere) quietly(() => tracker.adopt([elsewhere], own, true));
  if (here || elsewhere) throw new Error(clashMessage(record));
}

const clashMessage = ({ kind }: { kind: Kind }) =>
  `This ${kind} was made by somebody else, and has the same number as your own unfinished one. ` +
  "Redeeming it would lose yours. Finish your own first.";

/** The user's own open transfer of `kind` to `destination`, as far as this browser knows. */
const ownTransfer = (kind: Kind, destination: string | undefined) =>
  openTransfer(
    store.all().filter((record) => !record.foreign),
    kind,
    destination,
  );

async function sendRedeem(record: TransferRecord) {
  requireAccount(record);
  if (!record.foreign) return mintOrRelease(record, Promise.resolve());
  // It uses up the number of the user's next transfer. So until its outcome is kept, none is
  // started, and it stays on the list, in other tabs too.
  const own = accounts()!;
  const turn = exclusive(record.kind, destinationOf(record)!);
  const checked = turn.held.then(() => {
    requireRedeemable(record);
    return requireNoClash(record, own);
  });
  try {
    await mintOrRelease(record, checked);
  } finally {
    turn.release();
  }
}

/**
 * Refuse if a stranger's transfer may not be redeemed any more, as far as this browser knows by
 * now: since `requireNoClash` the user has taken their time in the Hub or in the EVM wallet, and one
 * of their own may have been found on chain.
 */
function requireStillFree(record: TransferRecord) {
  if (!record.foreign) return;
  requireRedeemable(record);
  if (ownTransfer(record.kind, destinationOf(record))) throw new Error(clashMessage(record));
}

/**
 * Before a stranger's transfer is redeemed: look once more whether it may be, and note in it that
 * it is from now on. Throws if it may not, or if that cannot be noted.
 *
 * If the page is closed later, nobody else says that this one uses up the number of the user's
 * next. Nothing is awaited in here, nor between this and the sending of a release or the first
 * question to the EVM wallet, which looks again before it sends.
 *
 * Returns the change that takes it back once the outcome is certain, unless another tab has
 * written a time of its own meanwhile. A record that is about the next burn by now is not changed.
 */
function noteAttempt(record: TransferRecord): () => Partial<TransferRecord> {
  if (!record.foreign) return () => ({});
  requireStillFree(record);
  if (hasMovedOn(record)) return () => ({});
  const before = store.get(record.id)?.maybe_redeemed;
  const attempt = now();
  store.patch(record.id, { maybe_redeemed: attempt });
  return () => (store.get(record.id)?.maybe_redeemed === attempt ? { maybe_redeemed: before } : {});
}

/**
 * What the page shows of a burn, to compare with what the server prepares. An old record may lack
 * some of it.
 *
 * Own burns have what was typed, until the chain says what was burned: see `applyState`. A record
 * that is wrong is put right by that, and not by what the server prepares.
 */
function shownOf(record: TransferRecord): Omit<AskedRelease, "nimiq"> {
  const numberOf = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);
  return { nonce: numberOf(record.nonce), luna: numberOf(record.amount_luna) };
}

/**
 * Whether what the store has of a burn is about another one of the same transaction by now: the
 * wallet of a contract can burn several times in one, and the record goes on to the next once one is
 * released. Nothing that came of that release is true of the next one, so after anything is awaited
 * this has to be asked before it is written down.
 */
function hasMovedOn(record: TransferRecord): boolean {
  return isOtherNumber(record.nonce, inStore(record)?.nonce);
}

/**
 * Let the Hub sign the release of a burn. The Hub is called at once, for its popup.
 *
 * @returns also the number of the burn that was signed, which an old record may lack
 */
async function signRelease(record: TransferRecord, checked: Promise<void>) {
  const prepared = checked.then(() =>
    api.prepare("release", { tx_hash: record.hash!, nimiq: record.nimiq! }),
  );
  try {
    const asked = { nimiq: record.nimiq!, ...shownOf(record) };
    // Those that `checked` is about, for a stranger's burn: this runs as soon as it was asked for.
    const own = record.foreign ? accounts() : null;
    const signed = await getHub()!.signRelease(prepared, asked, record, own);
    const burn = readBurnRecord((await prepared).burn_record);
    return { ...signed, nonce: Number(burn!.nonce) };
  } catch (error) {
    if (error instanceof OtherBurnError) {
      // Perhaps it is the record that is wrong. Then the page shows soon what the chain says, and
      // the next press is about that. The list needs both accounts, and one is enough to release.
      void tracker.follow(record.id);
      void tracker.lookUp();
    }
    throw error;
  }
}

/** @param checked  rejects if it must not be redeemed. Nothing is prepared before. */
const mintOrRelease = (record: TransferRecord, checked: Promise<void>) =>
  record.kind === "lock" ? mint(record, checked) : release(record, checked);

async function mint(record: TransferRecord, checked: Promise<void>) {
  await checked;
  // What can be redeemed is on chain, so it has a hash.
  const call = await api.prepare("mint", { tx_hash: record.hash!, evm: record.evm! });
  requireMint(call, record.evm!, theBridge());
  const wallet = connectedWallet();
  const takeBack = noteAttempt(record);
  askWallet();
  let hash: string;
  try {
    hash = await wallet.send(call, () => requireStillFree(record));
  } catch (error) {
    quietly(() => {
      // It can still use up its number then, for some time from now.
      if ((error as Failure).maybeSent) keep(record, { maybe_redeemed: now() });
      else store.patch(record.id, takeBack());
    });
    throw error;
  }
  keepRedeem(record, { what: "mint", hash, certain: true }, takeBack());
}

const release = (record: TransferRecord, checked: Promise<void>) =>
  sendRelease(record, () => signRelease(record, checked));

/**
 * The same, once the Hub is back in place of the page, with the release that the user signed there.
 * What was checked before is not checked again, as after the popup; but the page left while it held
 * the right to redeem a stranger's transfer, which it has to take again.
 *
 * And beside the popup, the page went on looking for transfers of the user's own, which
 * `requireStillFree` then knows of. Here nobody did, and what the page asks as it loads is not
 * answered yet: so the server is asked once more whether they have one with the number of a
 * stranger's burn, for the accounts that it was asked for with.
 */
async function resumeRelease({ prepared, record, own }: Kept["signBridgeRelease"], signed: Signed) {
  const turn = record.foreign ? exclusive(record.kind, destinationOf(record)!) : null;
  try {
    await sendRelease(record, async () => {
      await turn?.held;
      if (record.foreign) {
        if (!own) throw new Error(CONNECT_BOTH);
        requireRedeemable(record);
        await requireNoClash(record, own);
      }
      // The Hub was asked only for the release of a burn: see `Hub.signRelease`.
      return { ...signed, nonce: Number(readBurnRecord(prepared.burn_record)!.nonce) };
    });
  } finally {
    turn?.release();
  }
}

/**
 * Send a release, and keep what came of it.
 *
 * @param signing  resolves to the signed release, with the number of the burn that it is of
 */
async function sendRelease(
  record: TransferRecord,
  signing: () => Promise<Signed & { nonce: number }>,
) {
  // The burn that is released, whatever the store has by now.
  let burn = record;
  try {
    const { nonce, ...signed } = await signing();
    burn = { ...record, nonce };
    const takeBack = noteAttempt(burn);
    let certain = true;
    try {
      await api.send("release", signed.hex);
    } catch (error) {
      if ((error as Failure).refused) {
        quietly(() => store.patch(record.id, takeBack()));
        throw error;
      }
      // It may have gone out. The chain tells, and a second release cannot pay twice.
      certain = false;
    }
    if (!hasMovedOn(burn)) {
      keepRedeem(burn, { what: "release", hash: signed.hash, certain }, takeBack());
      return;
    }
    if (certain) wasSent();
  } catch (error) {
    // The page is about another burn by now, mostly as this one got released after all. Beside that
    // one it would be wrong that nothing was released. But a page that leaves for the Hub says so.
    if (error instanceof LeavingError || !hasMovedOn(burn)) throw error;
  }
  void tracker.follow(inStore(burn)!.id);
}

/** Keep the hash of a mint or release that was sent, and ask the chains about it at once. */
function keepRedeem(
  record: TransferRecord,
  sent: { what: "mint" | "release"; hash: string; certain: boolean },
  takenBack: Partial<TransferRecord>,
) {
  const redeem = { hash: sent.hash, sent_at: now() };
  const kept = keepSent(record, sent, { redeem, error: null, ...takenBack });
  if (sent.certain) wasSent();
  void tracker.follow(kept.id);
}

// ── Finishing by hash ────────────────────────────────────────────────

/**
 * Put a transfer on the list that this browser does not know. Returns its id there.
 *
 * It writes only right after its last look at the list, with nothing awaited in between, as the
 * tracker does, which adds what it finds at any time, too. Whoever asks a wallet meanwhile looks
 * at the list once more before anything is stored or sent.
 */
async function finishByHash(kind: Kind, rawHash: string): Promise<string> {
  if (!rawHash.trim()) throw new Error("Enter the transaction hash first.");
  const own = accounts();
  if (!own) throw new Error(CONNECT_BOTH);
  const hash = rawHash.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("A transaction hash is 64 hex characters.");
  // One for another address is another transfer, whatever its hash.
  const onList = () =>
    store.all().find((record) => {
      const address = record.kind === "lock" ? own.evm : own.nimiq;
      return record.hash === hash && sameDestination(destinationOf(record), address);
    });
  const before = onList();
  if (before?.status === "open") return before.id;

  const state = kind === "lock" ? await api.getLock(hash) : await api.getBurn(hash, own.nimiq);
  // It may have been found or taken on meanwhile, here or in another tab, and be redeemed already.
  // From here to the write nothing is awaited.
  const known = onList();
  if (known?.status === "open") return known.id;
  const its: StateFields = state;
  if (its.nonce == null) throw new Error("That transaction is not on chain, or not yet.");
  const [from, to] = kind === "lock" ? [its.sender, its.destination] : [its.burner, its.target];
  const [me, mine] = kind === "lock" ? [own.nimiq, own.evm] : [own.evm, own.nimiq];
  if (state.phase === "redeemed") throw new Error("That transfer is redeemed already.");
  if (!sameAddress(to, mine)) {
    throw new Error(`Only ${to} can ${REDEEM[kind].kind} this. Connect that account.`);
  }

  const foreign = !sameAddress(from, me);
  if (foreign && ownTransfer(kind, to)) throw new Error(clashMessage({ kind }));
  const facts = {
    kind,
    hash,
    nonce: its.nonce,
    amount_luna: its.value_luna ?? its.amount_luna,
    nimiq: kind === "lock" ? from : to,
    evm: kind === "lock" ? to : from,
  };
  // The chain knows better than any record what these are.
  if (known) return reopen({ ...known, ...facts }, foreign, state).id;
  const record = { id: newId(), ...facts, foreign, sent: true, seen: true, state };
  return store.add(record).id;
}

/** Put a transfer back that was off the list or had ended, with what it was known for. */
function reopen(known: TransferRecord, foreign: boolean, state: LockState | BurnState) {
  const open = { ...known, status: "open", finished_at: null, error: null, foreign } as const;
  // As if it had been followed all the time. What became of a redeem is not known yet.
  const next = { ...open, ...applyState(open, state, known.redeem ? "unknown" : null) };
  return store.patch(known.id, { ...next, times: stampSteps(next) }) ?? store.add(next);
}
