// What the page knows, in one place: the modules tell it here, the views are computed from it, and
// what the user does goes from here to the actions.
//
// What goes into Vue's state is plain data, as a fresh copy each time, since the modules change
// some of theirs in place. Wallets, providers and the Hub stay out of it. There is no DOM and no
// clock in here: both come in through `Parts`.

import { computed, ref, shallowRef, toRaw, type ComputedRef, type Ref, type ShallowRef } from "vue";

import type * as Actions from "./actions.ts";
import { createFaucet } from "./faucet.ts";
import { groupAmount, plainAmount } from "./format.ts";
import type * as Health from "./health.ts";
import { historyView, type HistoryView } from "./history-view.ts";
import type * as SessionModule from "./session.ts";
import { ASKING, statusView, type StatusView } from "./status-view.ts";
import { hasEnded, otherWay, sameAddress, type Store } from "./store.ts";
import type * as Tracker from "./tracker.ts";
import type {
  Balances,
  Chain,
  Config,
  Kind,
  Session,
  Status,
  Transfer,
  TransferRecord,
} from "./types.ts";
import { readRecord } from "./view-record.ts";
import { WORDS } from "./view-words.ts";
import {
  amountError,
  inQuestion,
  isToldAt,
  openIn,
  transferView,
  type Button,
  type Input,
  type View,
} from "./view.ts";
import type * as Wallets from "./wallets.ts";

/** How many finished transfers the history lists at first, and how many more each time. */
const HISTORY_PAGE = 10;

/** The modules the page is made of, and what only its window can do. */
export interface Parts {
  config: Config;
  store: Store;
  session: Pick<
    typeof SessionModule,
    | "getSession"
    | "getBalances"
    | "isWelcomed"
    | "onSession"
    | "refreshBalances"
    | "disconnectNimiq"
    | "disconnectEvm"
    | "reconnect"
    | "rememberedWallet"
  >;
  tracker: Pick<typeof Tracker, "foreignTransfers" | "onTracked" | "select" | "lookUp">;
  actions: Pick<
    typeof Actions,
    | "init"
    | "getBusy"
    | "getProblem"
    | "getUnkept"
    | "isFromHub"
    | "clearProblem"
    | "lock"
    | "burn"
    | "redeem"
    | "resend"
    | "dismiss"
    | "take"
    | "find"
    | "connectNimiq"
    | "connectEvm"
    | "switchEvm"
  >;
  health: Pick<typeof Health, "getStatus" | "onStatus">;
  wallets: Pick<typeof Wallets, "evmWallets" | "onWalletsFound">;
  /** The browser of a phone or tablet. */
  mobile: boolean;
  /** One that has the page in one column. It may be turned. */
  phone: Readonly<Ref<boolean>>;
  /** Where the page is, without query or hash: "https://bridge.example/". */
  page: string;
  /** Epoch seconds. */
  now: () => number;
  /** Load the page anew. */
  reload: () => void;
}

export interface State {
  readonly transfer: ComputedRef<View>;
  readonly history: ComputedRef<HistoryView>;
  readonly status: ComputedRef<StatusView>;
  /** Null until the server has answered, or has not, for the first time. */
  readonly health: ComputedRef<Input["health"]>;
  /** The EVM wallets that this browser offers. */
  readonly wallets: Readonly<ShallowRef<Input["wallets"]>>;
  /** Epoch seconds, as of the last tick: for times that are still running. */
  readonly now: Readonly<Ref<number>>;

  setAmount(text: string): void;
  /** Groups the amount, and lets errors show. */
  leaveAmount(): void;
  switchDirection(): void;
  /**
   * Agree to give up strangers' transfers, or take that back. It is about those that the page
   * showed, which their hashes do not say alone.
   *
   * @param hashes  the list of the `check` that was ticked. A copy of it does nothing
   */
  accept(hashes: string[], checked: boolean): void;
  /**
   * Do what a button of `transfer` says. The action is called before this returns, as the Hub's
   * window has to open within the click. Nothing happens if the page does not show that button any
   * more, or is busy.
   */
  press(button: Button): void;

  /** Put a transfer on the Transfer page. */
  show(id: string): void;
  /** Make room for a new transfer. An open one in that direction is shown in its place. */
  startNew(direction?: Kind): void;
  /**
   * Look up a transfer by its hash, and put it on the list. Returns its id, for `show`. Rejects with
   * the reason if there is none.
   */
  find(kind: Kind, hash: string): Promise<string>;
  /** Choose another account, within the click. `wallet` is the id of an EVM wallet. */
  change(chain: Chain, wallet?: string): void;
  disconnect(chain: Chain): void;

  showOlder(): void;
  /** Forget those of `ids` that are finished. Throws if the browser does not let the page store that. */
  clearFinished(ids: string[]): void;
  /** To be called once a second. */
  tick(): void;
}

/** A view, and what it was made from. */
interface Drawn {
  view: View;
  input: Input;
}

/** The connected accounts, to compare: the server may spell one differently than its wallet. */
const accountsOf = ({ nimiq, evm }: Session) => `${nimiq?.address} ${evm}`.toLowerCase();

const SIDES: readonly Chain[] = ["nimiq", "evm"];

/** The same for one side, or null if that is not connected. */
const accountOf = ({ nimiq, evm }: Session, side: Chain) =>
  (side === "nimiq" ? nimiq?.address : evm)?.toLowerCase() ?? null;

/** What strangers sent to these accounts. The list may still be that of the last ones. */
const sentTo = ({ nimiq, evm }: Session, foreign: Transfer[]) =>
  foreign.filter(({ kind, to }) => sameAddress(to, kind === "lock" ? evm : nimiq?.address));

/** Which transfer it is: one transaction can burn for several addresses, and several times. */
const identityOf = ({ kind, tx_hash: hash, to, nonce }: Transfer) =>
  JSON.stringify([kind, hash, to.toLowerCase(), nonce]);

const buttonsOf = ({ nimiq, evm }: View) => [...nimiq.buttons, ...evm.buttons];

/**
 * What pressing a button means, to compare. Two that look the same are not if they are about
 * another transfer, amount or account.
 */
function meaningOf(button: Button, { view, input }: Drawn) {
  const { selected, direction, amount, session } = input;
  return JSON.stringify([
    button,
    [selected?.id, selected?.hash, selected?.redeem?.hash],
    [direction, plainAmount(amount), accountsOf(session)],
    [view.nimiq.check, view.evm.check],
  ]);
}

/**
 * Whether what went wrong with a transfer is over by what has become of its record. Either it is on
 * its chain after all, whatever the wallet or the connection failed with, or the record has gone on
 * to the next burn of its transaction.
 */
function isProblemOver(was: TransferRecord | undefined, is: TransferRecord): boolean {
  if (!was) return false;
  const known = Number.isSafeInteger(was.nonce) && Number.isSafeInteger(is.nonce);
  return Boolean(is.seen && !was.seen) || (known && was.nonce !== is.nonce);
}

/**
 * Create it before the wallets are asked to announce themselves (`discoverWallets`) and before the
 * last session is taken up (`restore`), as it listens to both. It adds itself to `actions`.
 */
export function createState(parts: Parts): State {
  const { config, store, session, tracker, actions, health, wallets, mobile, phone, page } = parts;

  // ── What is known ──────────────────────────────────────────────────

  const currentSession = (): Session => ({ ...session.getSession() });
  const currentBalances = (): Balances => ({ ...session.getBalances() });
  const currentWallets = () => wallets.evmWallets().map(({ id, name }) => ({ id, name }));

  const now = ref(parts.now());
  const who = shallowRef(currentSession());
  const balances = shallowRef(currentBalances());
  const welcomed = ref(session.isWelcomed());
  const offered = shallowRef<Input["wallets"]>(currentWallets());
  const records = shallowRef<TransferRecord[]>(store.all());
  const foreign = shallowRef<Transfer[]>([...tracker.foreignTransfers()]);
  const busy = shallowRef(actions.getBusy());
  const problem = shallowRef(actions.getProblem());
  const unkept = shallowRef(actions.getUnkept());
  /** Undefined until the server was asked for the first time. */
  const answer = shallowRef<Status | null | undefined>(health.getStatus() ?? undefined);
  /** Counts what the faucet did, which it keeps itself. */
  const tapped = ref(0);
  const faucet =
    config.nimiq.faucet_url === null
      ? null
      : createFaucet({
          url: config.nimiq.faucet_url.replace(/\/+$/, ""),
          fetch: (...args) => fetch(...args),
          refresh: () => session.refreshBalances(),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          changed: () => void (tapped.value += 1),
        });

  // ── What the user has chosen ───────────────────────────────────────

  const direction = ref<Kind>("lock");
  const amount = ref("");
  /** The amount that a wallet is asked about, whatever the user types meanwhile. */
  const asked = ref("");
  const touched = ref(false);
  /** The strangers' transfers to give up, as `identityOf` names them. */
  const accepted = shallowRef<string[]>([]);
  const selectedId = ref<string | null>(null);
  const older = ref(HISTORY_PAGE);

  // ── The views ──────────────────────────────────────────────────────

  /** The record with this id, unless it is too damaged for the views. */
  const recordOf = (id: string | null) =>
    records.value.find((one) => id !== null && one.id === id && readRecord(one) !== null) ?? null;

  const statusNow = computed(() =>
    answer.value === undefined ? ASKING : statusView(answer.value, config),
  );

  const healthNow = computed((): Input["health"] => {
    const { level, reading } = statusNow.value;
    return level && { level, reading };
  });

  /** The newest problem, unless it waits at another transfer: then what is told everywhere. */
  const problemHere = computed(() =>
    problem.value && isToldAt(problem.value, selectedId.value, records.value)
      ? problem.value
      : unkept.value,
  );

  const strangers = computed(() => sentTo(who.value, foreign.value));

  /** The hashes that the user agreed to give up, of what is in question now. */
  const agreed = computed(() =>
    inQuestion(direction.value, strangers.value)
      .filter((one) => accepted.value.includes(identityOf(one)))
      .map((one) => one.tx_hash),
  );

  /** What the faucet does for the connected Nimiq account. */
  const faucetNow = computed(() => {
    const address = who.value.nimiq?.address;
    // It reads `tapped`, so that it follows what the faucet does.
    return tapped.value >= 0 && address && faucet ? faucet.stateOf(address) : null;
  });

  const known = computed((): Input => ({
    config,
    session: who.value,
    balances: balances.value,
    welcomed: welcomed.value,
    wallets: offered.value,
    mobile,
    phone: phone.value,
    page,
    direction: direction.value,
    amount: busy.value?.during === direction.value ? asked.value : amount.value,
    touched: touched.value,
    accepted: agreed.value,
    selected: recordOf(selectedId.value),
    records: records.value,
    foreign: strangers.value,
    busy: busy.value,
    problem: problemHere.value,
    faucet: faucetNow.value,
    health: healthNow.value,
    now: now.value,
  }));

  /** For each button that was ever drawn, what it was drawn with. */
  const drawnWith = new WeakMap<Button, Drawn>();

  /** For the hashes of each tick box that was ever drawn, the transfers that it speaks of. */
  const drawnFor = new WeakMap<string[], string[]>();

  const transfer = computed(() => {
    const input = known.value;
    const view = transferView(input);
    for (const { check } of [view.nimiq, view.evm]) {
      if (!check) continue;
      drawnFor.set(check.hashes, inQuestion(input.direction, input.foreign).map(identityOf));
    }
    for (const button of buttonsOf(view)) drawnWith.set(button, { view, input });
    return view;
  });

  // What cannot be drawn throws here, before anything is listened to.
  buttonsOf(transfer.value);

  // ── What follows from a change ─────────────────────────────────────

  function readProblem() {
    problem.value = actions.getProblem();
    unkept.value = actions.getUnkept();
  }

  /** What went wrong was about something else than what the page is about now. */
  function dropProblem() {
    actions.clearProblem();
    readProblem();
  }

  /**
   * The same, but what is told at a transfer that is on the list waits there. If its record is gone,
   * it waits only while another transfer is shown, and is then told before the next one.
   */
  function leaveProblem() {
    const about = problem.value?.id;
    if (about !== undefined && (recordOf(about) || (shown !== null && shown !== about))) return;
    dropProblem();
  }

  function setDirection(next: Kind) {
    if (next === direction.value) return;
    direction.value = next;
    touched.value = false;
    leaveProblem();
  }

  /** The records as the views read them: one without a status counts as open. */
  const readable = () => records.value.map(readRecord).filter((one) => one !== null);

  const openHere = () => openIn(direction.value, readable(), who.value);

  /** The transfer that is on the page, and whether it was completed, as of the last `settle`. */
  let shown: string | null = null;
  let completed = false;

  /**
   * Call after every change of the records, the accounts or what the user has chosen.
   *
   * If nothing is selected, the view shows the open transfer of its direction. That one is selected
   * here, so that it stays once it is completed, or if its account is not connected any more.
   *
   * @param leave  whether what went wrong is left behind if another transfer takes the page. Not if
   *   the user did nothing for that: then it is told there
   */
  function settle(leave = true) {
    const record = recordOf(selectedId.value) ?? recordOf(openHere());
    const id = record?.id ?? null;
    selectedId.value = id;
    const done = record?.status === "done";
    if (done && !completed && id === shown) {
      // The next one starts with an empty field. If the user only looks at an old one, what they
      // have typed is for another.
      amount.value = "";
      touched.value = false;
    }
    completed = done;
    if (id !== shown) {
      if (leave) leaveProblem();
      shown = id;
      tracker.select(id);
    }
    if (record) setDirection(record.kind);
  }

  function show(id: string) {
    selectedId.value = id;
    settle();
  }

  function startNew(next = direction.value) {
    selectedId.value = null;
    setDirection(next);
    settle();
  }

  store.onChange(() => {
    const before = new Map(records.value.map((record) => [record.id, record]));
    records.value = store.all();
    // In this tab or in another one, it has moved funds or given them back: its first half is on its
    // chain, or it has ended. The number it has used up then may be one of somebody else's, too.
    const ended = ({ id, status }: TransferRecord) =>
      hasEnded(status) && !hasEnded(before.get(id)?.status);
    const arrived = ({ id, seen }: TransferRecord) => {
      const was = before.get(id);
      return Boolean(seen && was && !was.seen);
    };
    const hasEndedNow = records.value.some(ended);
    if (hasEndedNow) void tracker.lookUp();
    if (hasEndedNow || records.value.some(arrived)) void session.refreshBalances();
    const about = records.value.find(({ id }) => id === problem.value?.id);
    if (about && isProblemOver(before.get(about.id), about)) dropProblem();
    // What was just written is not from the future.
    now.value = parts.now();
    settle();
  });

  /** The sides that have had an account since the page loaded. */
  const met = new Set(SIDES.filter((side) => accountOf(who.value, side)));

  session.onSession(() => {
    const before = who.value;
    who.value = currentSession();
    balances.value = currentBalances();
    faucet?.consider(who.value.nimiq?.address, balances.value.nim_luna);
    welcomed.value = session.isWelcomed();
    const changed = SIDES.filter((side) => accountOf(before, side) !== accountOf(who.value, side));
    // The first account of a side since the page loaded takes the place of no other one: it is the
    // wallet of the last visit coming back, which may take its time. If the Hub has sent the user
    // back meanwhile with something to tell, that is about those accounts, and stays: also if their
    // open transfer takes the page now, as it had with a wallet that was there in time. Whatever
    // else went wrong was for want of that account, or is over with it.
    const replaced = changed.some((side) => met.has(side));
    for (const side of SIDES) if (accountOf(who.value, side)) met.add(side);
    if (!changed.length) return;
    const stays = !replaced && actions.isFromHub();
    if (!stays) dropProblem();
    settle(!stays);
    void tracker.lookUp();
  });

  tracker.onTracked(() => {
    foreign.value = [...tracker.foreignTransfers()];
  });

  health.onStatus(() => {
    answer.value = health.getStatus();
  });

  wallets.onWalletsFound(() => {
    offered.value = currentWallets();
    // It may be the one of the last visit. The user is not asked.
    void session.reconnect(session.rememberedWallet());
  });

  /**
   * The wallet may fail after the burn was found on its chain: that it may have been sent is told by
   * the transfer itself then. A decline stays, as it is another burn that was found.
   */
  function isAnswered({ during, id, maybeSent }: NonNullable<Input["problem"]>) {
    return during === "burn" && maybeSent && Boolean(recordOf(id ?? null)?.seen);
  }

  actions.init(store, {
    show,
    refill(kind, text) {
      // As the page loaded it took up the newest open transfer, which is not what was asked about.
      startNew(kind);
      amount.value = text;
      asked.value = plainAmount(text);
    },
    changed() {
      busy.value = actions.getBusy();
      readProblem();
      if (problem.value && isAnswered(problem.value)) dropProblem();
    },
  });

  // ── What the user does ─────────────────────────────────────────────

  function connectEvm(id: string | undefined) {
    const choice = wallets.evmWallets().find((wallet) => wallet.id === id);
    if (choice) void actions.connectEvm(choice);
  }

  /** Lock or burn, if the amount is one. */
  function begin(kind: Kind, { view, input }: Drawn) {
    touched.value = true;
    // By what is known now: the balance may be another one than when the button was drawn.
    if (amountError(known.value)) return;
    asked.value = plainAmount(input.amount);
    const { check } = view[WORDS[kind].sent];
    void actions[kind](asked.value, check?.checked ? check.hashes : []);
  }

  function press(given: Button) {
    const button = toRaw(given);
    const drawn = drawnWith.get(button);
    const view = transfer.value;
    if (!drawn || view.busy || !("does" in button)) return;
    const meaning = meaningOf(button, drawn);
    const current = { view, input: known.value };
    if (!buttonsOf(view).some((one) => meaningOf(one, current) === meaning)) return;

    const { selected, foreign: others } = drawn.input;
    switch (button.does) {
      case null:
        return;
      case "lock":
      case "burn":
        return begin(button.does, drawn);
      case "redeem":
      case "resend":
      case "dismiss":
        if (selected) void actions[button.does](selected);
        return;
      case "take": {
        const taken = others.find((one) => one.tx_hash === button.id);
        if (taken) void actions.take(taken);
        return;
      }
      case "new":
        return startNew();
      case "meanwhile":
        return startNew(otherWay(drawn.input.direction));
      case "connect-nimiq":
        void actions.connectNimiq();
        return;
      case "connect-evm":
        return connectEvm(button.id);
      case "switch-evm":
        void actions.switchEvm();
        return;
      case "reload":
        return parts.reload();
    }
  }

  // At the start the page shows the newest open transfer.
  selectedId.value = readable().find(({ status }) => status === "open")?.id ?? null;
  settle();

  return {
    transfer,
    history: computed(() => historyView(records.value, config, older.value, now.value)),
    status: statusNow,
    health: healthNow,
    wallets: offered,
    now,

    setAmount(text) {
      if (text === amount.value) return;
      amount.value = text;
      touched.value = false;
      leaveProblem();
    },
    leaveAmount() {
      amount.value = groupAmount(amount.value);
      // Whoever only passes by has done nothing wrong yet.
      if (amount.value.trim()) touched.value = true;
    },
    switchDirection() {
      // The sign on the border only does that before a transfer.
      if (transfer.value.border.kind === "switch") startNew(otherWay(direction.value));
    },
    accept(hashes, checked) {
      const meant = drawnFor.get(toRaw(hashes)) ?? [];
      const others = accepted.value.filter((one) => !meant.includes(one));
      accepted.value = checked ? [...others, ...meant] : others;
    },
    press,

    show,
    startNew,
    find: (kind, hash) => actions.find(kind, hash),
    change(chain, wallet) {
      if (chain === "nimiq") void actions.connectNimiq();
      else connectEvm(wallet);
    },
    disconnect(chain) {
      if (chain === "nimiq") session.disconnectNimiq();
      else session.disconnectEvm();
    },

    showOlder() {
      older.value += HISTORY_PAGE;
    },
    clearFinished: (ids) => store.clearFinished(ids),
    tick() {
      now.value = parts.now();
    },
  };
}
