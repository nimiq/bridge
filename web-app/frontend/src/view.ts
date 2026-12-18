// What the Transfer page shows, down to the last word: a pure function of what is known.
//
// No DOM, no storage, no clock. The page draws a `View` and decides nothing itself. Other modules
// import from here: view-new.ts has the page before a transfer, view-record.ts that of one that
// exists, view-shared.ts what both need, and view-words.ts the words.

import type { FaucetState } from "./faucet.ts";
import type { Balances, Chain, Config, Kind, Session, Transfer, TransferRecord } from "./types.ts";
import { hasEnded } from "./store.ts";
import { newView, welcomeView } from "./view-new.ts";
import { readRecord, recordView } from "./view-record.ts";
import { isToldAt, openIn } from "./view-shared.ts";
import type { WalletCode } from "./wallets.ts";

export { stateOf } from "./view-record.ts";
export { amountError, answerTo, inQuestion, isToldAt, openIn } from "./view-shared.ts";

// ── What is known ────────────────────────────────────────────────────

/** What a wallet or the server is being asked for, or was when it failed. */
export type During =
  | "lock"
  | "burn"
  | "mint"
  | "release"
  | "resend"
  | "find"
  /** Taking a transfer off the list: the page is not busy with that, but it can fail. */
  | "dismiss"
  | "connect-nimiq"
  | "connect-evm"
  | "switch-evm";

export type HealthLevel = "ok" | "attention" | "delayed" | "down" | "reading";

/** What went wrong when a wallet or the server was asked. */
export interface Problem {
  during: During;
  code: WalletCode | null;
  message: string;
  /** The wallet failed, and may have sent the transaction all the same: `SendError.maybeSent`. */
  maybeSent: boolean;
  /** The record it is about, if there was one: no other transfer says it. */
  id?: string;
}

export interface Input {
  config: Config;
  session: Session;
  balances: Balances;
  /** Both sides were connected here once. */
  welcomed: boolean;
  /** The EVM wallets this browser offers. */
  wallets: { id: string; name: string }[];
  /** The browser of a phone or tablet, which cannot get an EVM wallet. */
  mobile: boolean;
  /** One that has the page in one column: what it says is shorter. */
  phone: boolean;
  /** Where the page is, without query or hash: "https://bridge.example/". */
  page: string;
  direction: Kind;
  /** As it was typed. */
  amount: string;
  /** Errors in the amount may show. */
  touched: boolean;
  /** The hashes of the strangers' transfers that the user agreed to give up. */
  accepted: string[];
  selected: TransferRecord | null;
  records: TransferRecord[];
  /** Transfers to the user that somebody else made. */
  foreign: Transfer[];
  /**
   * `id` is the record it is about, as soon as there is one. `preparing`: the server is asked for
   * what the wallet is to send, and the wallet is not asked yet.
   */
  busy: { during: During; id?: string; preparing?: true } | null;
  problem: Problem | null;
  /** What the faucet does for the connected Nimiq account, if it was asked for NIM. */
  faucet: FaucetState | null;
  /** `reading`: the server still reads past burns, whatever the level, and refuses new transfers. */
  health: { level: HealthLevel; reading: boolean } | null;
  /** Epoch seconds. */
  now: number;
}

// ── What is shown ────────────────────────────────────────────────────

/** Where the border between the chains stands. */
export type Lean = "nimiq" | "evm" | "even" | "nimiq-done" | "evm-done";

/** The states of a transfer that exists. */
export type RecordState =
  | "again"
  | "unsure"
  | "crossing"
  | "long"
  | "ready"
  | "retry"
  | "redeeming"
  | "done"
  | "unclear"
  | "failed";

export interface View {
  state: "welcome" | "new" | "waiting" | RecordState;
  lean: Lean;
  /** The side with the next step; a phone shows the other one in short. */
  active: Chain | "both";
  border: Border;
  /** The transfer that is shown. Null before there is one. */
  id: string | null;
  /** What a screen reader is told whenever it changes: where the transfer is, or what it needs. */
  announcement: string;
  /**
   * Something is being asked for, of a wallet or of the server. Until it is answered no button may
   * ask a wallet, whatever its look.
   */
  busy: boolean;
  nimiq: Shore;
  evm: Shore;
  /** Transfers besides the one that is shown. */
  strips: Strip[];
}

/** The sign on the border. `label` is its accessible name, `title` what pointing at it tells. */
export interface Border {
  kind: "switch" | "both" | "to-evm" | "to-nimiq" | "done" | "unclear" | "failed";
  label: string;
  title?: string;
}

/** One side of the page. */
export interface Shore {
  /**
   * Null: "Not connected". `text` is the name, if there is one, and the short address, which are
   * also there by themselves. `title` is the whole name and address; `balance` is empty while
   * unknown.
   * `hint` says how to get to another account, if not by asking for one from here.
   * `topUp`, beside an empty balance, says where NIM come from: a link if it has an `href`.
   */
  account: {
    name: string | null;
    address: string;
    text: string;
    title: string;
    balance: string;
    hint: string | null;
    topUp?: { text: string; href: string | null };
  } | null;
  number: ShoreNumber;
  /**
   * What a phone shows of the passive side instead of the number. If its `text` is null, the side's
   * own `texts` and buttons stand there, and the red line of `number` before them, which would
   * be lost otherwise. If it is empty, there is nothing more to say. Null on the active side, and
   * where a heading takes its place.
   */
  summary: { title: string; account: string | null; text: string | null } | null;
  /**
   * The open one of the other side's `steps`, on the side that the transfer is going to: a phone
   * shows it here instead, with those of the first `texts` that are about it. The others belong to
   * the buttons.
   */
  underway: { step: ShoreStep; texts: string[] } | null;
  heading: string | null;
  /**
   * Bold, and read right before `texts`: a line of its own below a heading, and without one the
   * start of the first text.
   */
  strong: string | null;
  texts: string[];
  /** What is bold within the texts: the only account that can go on. */
  bold: string | null;
  /** Above the first button: with a heading, or Connect on phones. */
  textsFirst: boolean;
  /**
   * The buttons to connect, where `textsFirst` changes as a phone is turned. Then only the styles
   * move them, so that none of them loses the focus, or what it has told.
   */
  connects: boolean;
  steps: ShoreStep[];
  /** Giving up strangers' transfers. `hashes` are those it speaks of: what a tick agrees to. */
  check: { label: string; checked: boolean; hashes: string[] } | null;
  buttons: Button[];
}

export interface ShoreNumber {
  label: string;
  text: string;
  look: "edit" | "plain" | "muted" | "outline";
  size: "big" | "mid" | "small";
  /** The label is red. */
  alarm: boolean;
  /** The red line below. With `link`, its end "See why" leads there. */
  error: { text: string; link: "status" | null } | null;
  /** What is in the field is wrong, and the red line says why. */
  invalid: boolean;
  /** A grey number that is none, where nothing has been entered. */
  placeholder: string | null;
}

export interface ShoreStep {
  key: string;
  label: string;
  detail: string | null;
  from: number | null;
  to: number | null;
}

/** What a button does. "take" is for a stranger's transfer, whose hash is the button's id. */
export type Does =
  | "lock"
  | "burn"
  | "redeem"
  | "resend"
  | "dismiss"
  | "new"
  | "meanwhile"
  | "connect-nimiq"
  | "connect-evm"
  | "switch-evm"
  | "take"
  | "reload";

/**
 * A button that does null is disabled. One with `confirm` asks that before it does anything. One
 * that `copies` a text puts it into the clipboard.
 */
export type Button = {
  label: string;
  look: "go" | "later" | "waiting" | "loading" | "outline" | "plain";
  id?: string;
  confirm?: string;
} & ({ does: Does } | { href: string } | { copies: string } | { does: null });

/** Another transfer. Without an id it is a stranger's, and "Show" switches to its direction. */
export interface Strip {
  id: string | null;
  direction: Kind | null;
  nimiq: { title: string; text: string };
  evm: { title: string; text: string };
  towards: Chain;
  label: "Show";
}

// ── Which view ─────────────────────────────────────────────────────────

export function transferView(known: Input): View {
  const { direction, session, busy, problem } = known;
  const selected = readRecord(known.selected);
  const records = known.records.map(readRecord).filter((record) => record !== null);
  const open = openIn(direction, records, session);
  const here = selected?.id ?? open;
  const told = problem !== null && isToldAt(problem, here, records);
  const input: Input = { ...known, selected, records, problem: told ? problem : null };
  // A burn is kept, and selected, before its wallet is asked, and a lock before it is sent. One
  // that has ended meanwhile is not waited for, whatever its wallet still asks.
  const asked = busy?.during === direction && (here === null || here === (busy.id ?? open));
  if (asked && !hasEnded(selected?.status)) return newView(input, true);
  const shown = selected ?? records.find((record) => record.id === open);
  if (shown) return recordView(input, shown);
  const connected = session.nimiq && session.evm;
  return input.welcomed || connected ? newView(input, false) : welcomeView(input);
}
