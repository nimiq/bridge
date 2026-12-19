import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { effect, isProxy, isReactive, reactive, ref } from "vue";

import { historyView } from "../../frontend/src/history-view.ts";
import { createState, type Parts, type State } from "../../frontend/src/state.ts";
import { Store } from "../../frontend/src/store.ts";
import type { TrackerEvent } from "../../frontend/src/tracker.ts";
import type {
  Balances,
  Chain,
  Session,
  Status,
  Transfer,
  TransferRecord,
} from "../../frontend/src/types.ts";
import {
  transferView,
  type Button,
  type Input,
  type Problem,
  type View,
} from "../../frontend/src/view.ts";
import type { WalletChoice } from "../../frontend/src/wallets.ts";
import {
  closePage,
  EVM_HASH,
  FakeLocks,
  fakeStorage,
  FakeTab,
  openPage,
  SESSION_KEY,
  settle,
  SIGNED,
  walletError,
} from "./fakes.ts";
import {
  burn,
  CONFIG,
  crossingBurn,
  crossingLock,
  doneLock,
  input,
  lock,
  LOCK_HEIGHTS,
  METAMASK,
  NOW,
  readyBurn,
  readyLock,
  SAVINGS,
  STRANGER,
  STRANGER_EVM,
  strangersBurn,
  strangersLock,
} from "./view-fixtures.ts";
import { NO_EVM, NO_NIMIQ, NOBODY, WRONG_NETWORK } from "./view-helpers.ts";

// They do what they always do, and are watched.
vi.mock("../../frontend/src/history-view.ts", { spy: true });
vi.mock("../../frontend/src/view.ts", { spy: true });

beforeEach(() => {
  vi.mocked(historyView).mockClear();
  vi.mocked(transferView).mockClear();
});
afterEach(closePage);

// ── A stage ────────────────────────────────────────────────────────────

/** What a server says of a bridge where everything works. */
const WORKS: Status = {
  connections: { nimiq: true, evm: true, relay: true },
  nimiq: { block_height: 41_208_605 },
  evm: {
    ...CONFIG.evm,
    served_chain_id: 137,
    block_height: 80_115_000,
    oracle_latest_height: 41_208_600,
    oracle_header_interval: 60,
  },
  relayer: {
    mismatches: [],
    refuses: false,
    submitted_height: 41_208_600,
    backlog: 0,
    record_count: 12,
    evm_scanned_block: 80_114_990,
    evm_final_block: 80_114_990,
    evm_finality_age: 4,
    evm_finality_lag: 10,
    evm_finality_stalled: false,
    deep_reorg_alarms: [],
  },
  index: { complete: true, percent: 100 },
  errors: {},
};

const provider = { request: () => Promise.reject(new Error("Nobody asks in here.")) };
const wallet = (id: string, name: string): WalletChoice => ({ id, name, provider });

/**
 * The state between stand-ins for the modules. What they know is in `world`, and `tell` has each of
 * them say that it changed. `calls` is what the state asked of them.
 */
function stage({
  records = [],
  session = input().session,
  ...more
}: {
  records?: TransferRecord[];
  session?: Session;
  foreign?: Transfer[];
  status?: Status | null;
  welcomed?: boolean;
  wallets?: WalletChoice[];
  phone?: boolean;
} = {}) {
  const world = {
    session: { ...session },
    balances: { ...input().balances } as Balances | null,
    welcomed: more.welcomed ?? true,
    foreign: more.foreign ?? [],
    status: more.status === undefined ? WORKS : more.status,
    busy: null as Input["busy"],
    problem: null as Problem | null,
    /** Whether the problem is of what the Hub sent the user back with. */
    fromHub: false,
    unkept: null as Problem | null,
    wallets: more.wallets ?? [wallet("io.metamask", "MetaMask")],
    remembered: null as string | null,
    now: NOW,
  };
  const calls: unknown[][] = [];
  const note =
    <T>(name: string, answer?: T) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
      return answer as T;
    };
  const asks =
    (during: NonNullable<Input["busy"]>["during"]) =>
    (...args: unknown[]) => {
      calls.push([during, ...args]);
      world.busy = { during };
      tell.actions();
      return Promise.resolve(true);
    };

  // Each is set when the state adds itself as a listener.
  const on = {} as {
    session: (session: Session) => void;
    tracker: (event: TrackerEvent) => void;
    health: () => void;
    wallets: () => void;
    page: Parameters<Parts["actions"]["init"]>[1];
  };
  const tell = {
    session: () => on.session(world.session),
    tracker: (event: TrackerEvent = {}) => on.tracker(event),
    health: () => on.health(),
    wallets: () => on.wallets(),
    actions: () => on.page.changed(),
    show: (id: string) => on.page.show(id),
  };

  const phone = ref(more.phone ?? false);
  const storage = fakeStorage();
  const store = new Store(storage, "test");
  for (const record of [...records].reverse()) store.add(record);

  const parts: Parts = {
    config: CONFIG,
    store,
    session: {
      getSession: () => world.session,
      getBalances: () => world.balances,
      isWelcomed: () => world.welcomed,
      onSession: (listener) => void (on.session = listener),
      refreshBalances: note("balances", Promise.resolve()),
      disconnectNimiq: note("disconnect nimiq"),
      disconnectEvm: note("disconnect evm"),
      reconnect: note("reconnect", Promise.resolve(true)),
      rememberedWallet: () => world.remembered,
    },
    tracker: {
      foreignTransfers: () => world.foreign,
      onTracked: (listener) => void (on.tracker = listener),
      select: note("select"),
      lookUp: note("look up", Promise.resolve()),
    },
    actions: {
      init: (_, page) => void (on.page = page),
      getBusy: () => world.busy,
      getProblem: () => world.problem ?? world.unkept,
      getUnkept: () => world.unkept,
      isFromHub: () => world.problem !== null && world.fromHub,
      clearProblem: () => void (world.problem = null),
      lock: asks("lock"),
      burn: asks("burn"),
      redeem: asks("mint"),
      resend: asks("resend"),
      dismiss: note("dismiss", Promise.resolve()),
      take: asks("find"),
      find: note("find by hash", Promise.resolve("the-id")),
      connectNimiq: asks("connect-nimiq"),
      connectEvm: asks("connect-evm"),
      switchEvm: asks("switch-evm"),
    },
    health: {
      getStatus: () => world.status,
      onStatus: (listener) => void (on.health = listener),
    },
    wallets: {
      evmWallets: () => world.wallets,
      onWalletsFound: (listener) => void (on.wallets = listener),
    },
    mobile: more.phone ?? false,
    phone,
    page: "https://bridge.example/",
    now: () => world.now,
    reload: note("reload"),
  };
  const state = createState(parts);
  /** Whatever was asked for is over, and perhaps failed. */
  const answer = (problem: Partial<Problem> | null = null) => {
    world.busy = null;
    world.problem = problem && { ...FAILED, ...problem };
    tell.actions();
  };
  return { state, world, calls, tell, store, storage, answer, parts, phone, on };
}

const FAILED: Problem = { during: "lock", code: null, message: "Odd.", maybeSent: false };
const UNKEPT: Problem = { during: "burn", code: "unkept", message: "Its hash: x", maybeSent: true };

const view = (state: State) => state.transfer.value;
const numbers = (state: State) => [view(state).nimiq.number.text, view(state).evm.number.text];
const buttons = (state: State) => [...view(state).nimiq.buttons, ...view(state).evm.buttons];

function find(state: State, label: string): Button {
  const found = buttons(state).find((button) => button.label === label);
  assert.ok(found, `no "${label}" in ${said(state)}`);
  return found;
}

const pressOn = (state: State, label: string) => state.press(find(state, label));

/** The button that starts a new transfer, pressed with an amount. */
function start(state: State, amount: string) {
  state.setAmount(amount);
  const kind = view(state).lean === "nimiq" ? "Lock NIM" : "Burn wNIM";
  pressOn(state, kind);
}

/** What was asked of the modules, but for following and looking up. */
const asked = (calls: unknown[][]) =>
  calls.filter(([name]) => !["select", "look up", "balances"].includes(name as string));

const selected = (calls: unknown[][]) =>
  calls.filter(([name]) => name === "select").map(([, id]) => id);

/** Every text of the view, to look for a message. */
const said = (state: State) => JSON.stringify(view(state));

// ── The amount ─────────────────────────────────────────────────────────

test("the amount stays when the direction is switched", () => {
  const { state } = stage();
  state.setAmount("12500");
  state.leaveAmount();
  assert.deepEqual(numbers(state), ["12,500", "12,500"]);
  assert.equal(view(state).lean, "nimiq");
  state.switchDirection();
  assert.deepEqual(numbers(state), ["12,500", "12,500"]);
  assert.equal(view(state).lean, "evm");
  assert.equal(view(state).evm.number.look, "edit");
  state.switchDirection();
  assert.equal(view(state).lean, "nimiq");
});

test("the amount gets its commas when the field is left, and not before", () => {
  const { state } = stage();
  state.setAmount("12500.5");
  assert.equal(view(state).nimiq.number.text, "12500.5");
  state.leaveAmount();
  assert.equal(view(state).nimiq.number.text, "12,500.5");
  state.setAmount("1,5");
  state.leaveAmount();
  assert.equal(view(state).nimiq.number.text, "1,5");
});

test("the amount is gone after a completed transfer, not after a failed one", () => {
  for (const [status, left] of [
    ["done", ""],
    ["failed", "12,500"],
  ] as const) {
    const { state, store, tell, answer } = stage();
    start(state, "12,500");
    store.add(lock());
    tell.show("the-lock");
    answer();
    store.patch("the-lock", { status, finished_at: NOW });
    assert.equal(view(state).state, status);
    pressOn(state, "New transfer");
    assert.equal(view(state).state, "new");
    assert.equal(view(state).nimiq.number.text, left, status);
    assert.equal(view(state).nimiq.number.error, null, status);
  }
});

test("a look at an old transfer leaves the amount that is being typed", () => {
  const { state, store } = stage({ records: [doneLock({ id: "old" })] });
  state.setAmount("1,5");
  state.leaveAmount();
  state.show("old");
  assert.equal(view(state).state, "done");
  // Whatever else is written meanwhile.
  store.patch("old", { late: [] });
  store.add(burn({ id: "failed", status: "failed" }));
  state.startNew("lock");
  assert.equal(view(state).nimiq.number.text, "1,5");
  assert.notEqual(view(state).nimiq.number.error, null);

  // Nor does one that is completed elsewhere, and only then looked at.
  store.add(readyBurn());
  store.patch("the-burn", { status: "done", finished_at: NOW });
  state.show("the-burn");
  state.startNew("lock");
  assert.equal(view(state).nimiq.number.text, "1,5");
});

test("the amount stays if the wallet declined", () => {
  const { state, answer } = stage();
  start(state, "12,500");
  assert.equal(view(state).state, "waiting");
  answer({ code: "hub-closed", message: "Closed." });
  assert.equal(view(state).state, "new");
  assert.equal(view(state).nimiq.number.text, "12,500");
  assert.equal(view(state).nimiq.strong, "Nothing was locked.");
});

test("the amount of a lock is put back once the Hub has been asked in place of the page", () => {
  const { state, world, tell, on } = stage();
  state.switchDirection();
  assert.equal(view(state).lean, "evm");
  // The page has loaded anew, and goes on with what the Hub signed: it is busy with the lock.
  world.busy = { during: "lock" };
  on.page.refill("lock", "12,500.5");
  tell.actions();
  assert.equal(view(state).lean, "nimiq");
  assert.deepEqual(numbers(state), ["12,500.5", "12,500.5"]);
  // The user canceled in the Hub: the amount stays, to lock again.
  world.busy = null;
  tell.actions();
  assert.deepEqual(numbers(state), ["12,500.5", "12,500.5"]);
});

test("a lock that the Hub was asked about in place of the page has the page, whatever else is open", () => {
  // As the page loads anew, it takes up the burn that is still crossing.
  const { state, world, tell, on, store } = stage({ records: [crossingBurn()] });
  assert.equal(view(state).state, "crossing");
  world.busy = { during: "lock" };
  on.page.refill("lock", "1");
  tell.actions();
  assert.equal(view(state).state, "waiting");
  assert.equal(view(state).lean, "nimiq");
  // The user canceled in the Hub: that is told at the form, with the amount to lock again.
  world.busy = null;
  world.problem = { ...FAILED, code: "hub-closed", message: "Closed." };
  tell.actions();
  assert.equal(view(state).state, "new");
  assert.deepEqual(numbers(state), ["1", "1"]);
  assert.equal(view(state).nimiq.strong, "Nothing was locked.");
  // The burn goes on meanwhile, and does not take the page back.
  store.patch("the-burn", { seen: true });
  tell.session();
  assert.equal(view(state).state, "new");
  assert.equal(view(state).nimiq.strong, "Nothing was locked.");
});

test("an invalid amount is not sent, and is then explained", () => {
  const { state, calls } = stage();
  state.setAmount("1,5");
  assert.equal(view(state).nimiq.number.error, null);
  pressOn(state, "Lock NIM");
  assert.deepEqual(asked(calls), []);
  const error = { text: "Enter an amount with up to 5 decimals.", link: null };
  assert.deepEqual(view(state).nimiq.number.error, error);
});

test("an amount beyond the balance cannot be pressed, until the balance is there", () => {
  const { state, calls, world, tell } = stage();
  const holds = (nim_luna: number) => {
    world.balances = { ...input().balances, nim_luna };
    tell.session();
  };
  state.setAmount("10");
  holds(500_000);
  assert.equal(view(state).nimiq.number.error!.text, "You have 5 NIM.");
  const poor = find(state, "Lock NIM");
  assert.equal(poor.look, "later");
  holds(1_000_000);
  state.press(poor);
  assert.deepEqual(asked(calls), []);
  pressOn(state, "Lock NIM");
  assert.deepEqual(asked(calls), [["lock", "10", []]]);
});

test("an amount that the account has no more is not sent, and says so", () => {
  const { state, calls, world, tell } = stage();
  state.setAmount("10");
  const rich = find(state, "Lock NIM");
  world.balances = { ...input().balances, nim_luna: 500_000 };
  tell.session();
  state.press(rich);
  assert.deepEqual(asked(calls), []);
  assert.equal(view(state).nimiq.number.error!.text, "You have 5 NIM.");
});

test("an error in the amount shows on leaving the field, until it or the direction changes", () => {
  const { state } = stage();
  const error = () => view(state)[view(state).lean as Chain].number.error?.text ?? null;
  const invalid = "Enter an amount with up to 5 decimals.";
  state.setAmount("x");
  assert.equal(error(), null);
  state.leaveAmount();
  assert.equal(error(), invalid);
  // The browser may say so without a change.
  state.setAmount("x");
  assert.equal(error(), invalid);
  state.setAmount("xy");
  assert.equal(error(), null);
  state.leaveAmount();
  state.switchDirection();
  assert.equal(error(), null);
});

test("leaving the empty field is no error, until its button is pressed", () => {
  const { state, calls } = stage();
  const error = () => view(state).nimiq.number.error?.text ?? null;
  state.leaveAmount();
  assert.equal(error(), null);
  state.setAmount(" ");
  state.leaveAmount();
  assert.equal(error(), null);
  pressOn(state, "Lock NIM");
  assert.deepEqual(asked(calls), []);
  assert.equal(error(), "Enter an amount with up to 5 decimals.");
  // It stays when the field is left then.
  state.leaveAmount();
  assert.equal(error(), "Enter an amount with up to 5 decimals.");
});

test("a state that cannot be made listens to nothing", () => {
  const { parts } = stage();
  const heard: string[] = [];
  const onChange = (name: string) => () => void heard.push(name);
  const store = new Store(fakeStorage(), "test");
  store.onChange = onChange("store");
  const broken: Parts = {
    ...parts,
    store,
    config: {} as Parts["config"],
    session: { ...parts.session, onSession: onChange("session") },
    tracker: { ...parts.tracker, onTracked: onChange("tracker") },
    health: { ...parts.health, onStatus: onChange("health") },
    wallets: { ...parts.wallets, onWalletsFound: onChange("wallets") },
    actions: { ...parts.actions, init: onChange("actions") },
  };
  assert.throws(() => createState(broken));
  assert.deepEqual(heard, []);
});

test("the amount that a wallet is asked about is shown, whatever is typed meanwhile", () => {
  const { state, answer } = stage();
  start(state, "12500");
  state.startNew("burn");
  assert.equal(view(state).state, "new");
  state.setAmount("7");
  assert.equal(view(state).evm.number.text, "7");
  state.startNew("lock");
  assert.equal(view(state).state, "waiting");
  assert.deepEqual(numbers(state), ["12,500", "12,500"]);
  answer(FAILED);
  assert.equal(view(state).nimiq.number.text, "7");
});

// ── Pressing ───────────────────────────────────────────────────────────

test("a press reaches the action before it returns", () => {
  const { state, calls } = stage();
  state.setAmount("12,500");
  state.press(view(state).nimiq.buttons[0]!);
  assert.deepEqual(asked(calls), [["lock", "12500", []]]);
});

test("nothing is pressed twice while a wallet is asked", () => {
  const { state, calls, answer } = stage();
  state.setAmount("12,500");
  const button = find(state, "Lock NIM");
  state.press(button);
  state.press(button);
  for (const one of buttons(state)) state.press(one);
  assert.deepEqual(asked(calls), [["lock", "12500", []]]);

  // Once it is over it is the button that is shown again.
  answer(FAILED);
  state.press(button);
  assert.equal(asked(calls).length, 2);
});

test("while anything is asked for, no button does anything", () => {
  const records = [readyLock({ foreign: true, nimiq: STRANGER })];
  const { state, calls, world, tell, answer } = stage({ records });
  world.busy = { during: "connect-nimiq" };
  tell.actions();
  assert.equal(view(state).busy, true);
  pressOn(state, "Take it off the list");
  assert.deepEqual(asked(calls), []);
  answer();
  pressOn(state, "Take it off the list");
  assert.deepEqual(
    asked(calls).map(([name]) => name),
    ["dismiss"],
  );
});

test("each button does what it says, to what it was drawn with", () => {
  const nobody = { session: NOBODY, welcomed: false };
  const unseen = lock({ sent: false, error: null });
  const meta = wallet("io.metamask", "MetaMask");
  const rabby = wallet("io.rabby", "Rabby");
  const unsure = burn({ hash: null });
  const rows: [string, Parameters<typeof stage>[0], string, (string | object)[]][] = [
    ["mint", { records: [readyLock()] }, "Mint wNIM", ["mint", readyLock()]],
    ["release", { records: [readyBurn()] }, "Release NIM", ["mint", readyBurn()]],
    ["resend", { records: [unseen] }, "Send it again", ["resend", unseen]],
    ["dismiss", { records: [unsure] }, "It was not sent", ["dismiss", unsure]],
    [
      "take",
      { foreign: [strangersLock({ tx_hash: "f3".repeat(32), amount_luna: 5 }), strangersLock()] },
      "Mint them first",
      ["find", strangersLock()],
    ],
    ["hub", nobody, "Connect Nimiq Hub", ["connect-nimiq"]],
    ["wallet", { ...nobody, wallets: [meta, rabby] }, "Connect Rabby", ["connect-evm", rabby]],
    ["reload", { ...nobody, wallets: [] }, "Reload", ["reload"]],
    ["switch", { session: WRONG_NETWORK }, "Switch to Polygon", ["switch-evm"]],
  ];
  for (const [name, known, label, [call, ...args]] of rows) {
    const { state, calls } = stage(known);
    pressOn(state, label);
    const [first, ...others] = asked(calls);
    assert.deepEqual(others, [], name);
    assert.equal(first![0], call, name);
    // The store adds what a record lacks.
    const wanted = args.map((one) =>
      "created_at" in Object(one) ? { times: {}, ...Object(one) } : one,
    );
    assert.deepEqual(first!.slice(1), wanted, name);
  }
});

test("a phone that is turned has the words of a wide page, and what was typed", () => {
  const { state, phone } = stage({ phone: true, records: [crossingLock()] });
  const included = () => view(state).nimiq.steps[1]!;
  assert.deepEqual([included().label, included().detail], ["Nimiq included it", null]);
  phone.value = false;
  assert.equal(included().detail, "in block 41,208,377");
  phone.value = true;
  assert.equal(included().detail, null);

  const typing = stage({ phone: true });
  typing.state.setAmount("12,500");
  typing.phone.value = false;
  assert.equal(view(typing.state).nimiq.number.text, "12,500");
});

test("the link into MetaMask's browser leads to this page, and is the browser's to follow", () => {
  const { state, calls } = stage({ session: NOBODY, wallets: [], phone: true });
  const button = find(state, "Open in MetaMask");
  assert.ok("href" in button);
  assert.equal(button.href, "https://metamask.app.link/dapp/bridge.example/");
  state.press(button);
  assert.deepEqual(asked(calls), []);
});

test("a button that the page does not show any more does nothing", () => {
  const second = readyLock({ id: "second", hash: "0c".repeat(32) });
  const stuck = (hash: string) => ({ redeem: { hash, sent_at: NOW - 100 } });
  const other = { ...input().session, evm: STRANGER_EVM };
  type Stage = ReturnType<typeof stage>;
  const rows: [string, Parameters<typeof stage>[0], string, (on: Stage) => void][] = [
    // It looks the same there, but would mint something else.
    [
      "another transfer",
      { records: [readyLock(), second] },
      "Mint wNIM",
      ({ state }) => state.show("second"),
    ],
    ["minted", { records: [readyLock()] }, "Mint wNIM", ({ store }) => store.remove("the-lock")],
    [
      "sent from another tab",
      { records: [readyLock()] },
      "Mint wNIM",
      ({ store }) => store.patch("the-lock", { redeem: { hash: "x", sent_at: NOW } }),
    ],
    [
      "sent again from another tab",
      { records: [readyLock(stuck("x"))] },
      "Mint again",
      ({ store }) => store.patch("the-lock", stuck("y")),
    ],
    [
      "another transaction",
      { records: [readyBurn()] },
      "Release NIM",
      ({ store }) => store.patch("the-burn", { hash: "0c".repeat(32) }),
    ],
    ["another amount", {}, "Lock NIM", ({ state }) => state.setAmount("7")],
    ["another direction", {}, "Lock NIM", ({ state }) => state.switchDirection()],
    [
      "another account",
      {},
      "Lock NIM",
      ({ world, tell }) => {
        Object.assign(world.session, other);
        tell.session();
      },
    ],
    [
      "a stranger's transfer",
      {},
      "Lock NIM",
      ({ world, tell }) => {
        world.foreign = [strangersLock()];
        tell.tracker();
      },
    ],
  ];
  for (const [name, known, label, change] of rows) {
    const on = stage(known);
    on.state.setAmount("12,500");
    const button = find(on.state, label);
    change(on);
    on.state.press(button);
    assert.deepEqual(asked(on.calls), [], name);
  }
  const { state, calls } = stage();
  state.press({ label: "Lock NIM", look: "go", does: "lock" });
  assert.deepEqual(asked(calls), []);
});

test("a button that was drawn again in the meantime still works", () => {
  const { state, calls, world, tell } = stage();
  state.setAmount("12500");
  const button = find(state, "Lock NIM");
  world.now += 1;
  state.tick();
  state.leaveAmount();
  // The server spells the account with its checksum, and its balance is known.
  Object.assign(world.session, { evm: METAMASK.toLowerCase() });
  tell.session();
  assert.notEqual(find(state, "Lock NIM"), button);
  // As a component may hand it over.
  state.press(reactive(button));
  assert.deepEqual(asked(calls), [["lock", "12500", []]]);
});

// ── Strangers' transfers ───────────────────────────────────────────────

test("a tick gives up the transfers that were drawn, and no other", () => {
  const [first, second] = [strangersLock(), strangersLock({ tx_hash: "f3".repeat(32) })];
  const { state, calls, world, tell } = stage({ foreign: [first] });
  const check = () => view(state).nimiq.check;
  state.setAmount("5");
  assert.deepEqual(check()!.hashes, [first.tx_hash]);
  assert.equal(check()!.checked, false);
  pressOn(state, "Lock NIM");
  assert.deepEqual(asked(calls), []);

  const drawn = check()!.hashes;
  state.accept(drawn, true);
  assert.equal(check()!.checked, true);
  // Another one comes in, which nobody agreed to.
  world.foreign = [first, second];
  tell.tracker();
  assert.equal(check()!.checked, false);
  // The user had ticked what was there before.
  state.accept(drawn, true);
  assert.equal(check()!.checked, false);
  pressOn(state, "Lock NIM");
  assert.deepEqual(asked(calls), []);

  state.accept(check()!.hashes, true);
  const button = find(state, "Lock NIM");
  // One of them is minted elsewhere: the button was about both.
  world.foreign = [first];
  tell.tracker();
  state.press(button);
  assert.deepEqual(asked(calls), []);
  world.foreign = [first, second];
  tell.tracker();
  // Nor is one named that is not among them any more.
  const third = strangersLock({ tx_hash: "f9".repeat(32) });
  world.foreign = [first, second, third];
  tell.tracker();
  state.accept(check()!.hashes, true);
  world.foreign = [first, second];
  tell.tracker();
  pressOn(state, "Lock NIM");
  assert.deepEqual(asked(calls), [["lock", "5", [first.tx_hash, second.tx_hash]]]);
});

test("a tick is for the transfers it was drawn with, not for others with the same hash", () => {
  // The wallet of a contract can burn several times in one transaction.
  const hash = strangersBurn().tx_hash;
  const ANOTHER = "NQ55 0000 0000 0000 0000 0000 0000 0000 0000";
  const second = { address: ANOTHER, label: "Second" };
  const rows: [string, Partial<Transfer>, Partial<Session>][] = [
    ["for another address", { to: ANOTHER, nonce: 3 }, { nimiq: second }],
    ["for another address, with the same number", { to: ANOTHER }, { nimiq: second }],
    ["with the next number", { nonce: 8 }, {}],
  ];
  for (const [name, changes, session] of rows) {
    const { state, calls, world, tell } = stage({ foreign: [strangersBurn()] });
    const check = () => view(state).evm.check!;
    state.startNew("burn");
    state.setAmount("5");
    const drawn = check().hashes;
    state.accept(drawn, true);
    assert.equal(check().checked, true, name);

    world.foreign = [strangersBurn(changes)];
    Object.assign(world.session, session);
    tell.session();
    tell.tracker();
    assert.deepEqual(check().hashes, [hash], name);
    assert.equal(check().checked, false, name);
    pressOn(state, "Burn wNIM");
    assert.deepEqual(asked(calls), [], name);
    // Nor does a tick that comes too late speak of it.
    state.accept(drawn, true);
    assert.equal(check().checked, false, name);

    state.accept(check().hashes, true);
    pressOn(state, "Burn wNIM");
    assert.deepEqual(asked(calls), [["burn", "5", [hash]]], name);
  }
});

test("a number that is not the next one yet is not agreed to with the one that is", () => {
  const next = strangersBurn({ nonce: 8, next: false });
  const { state, world, tell } = stage({ foreign: [strangersBurn(), next] });
  state.startNew("burn");
  state.accept(view(state).evm.check!.hashes, true);
  assert.equal(view(state).evm.check!.checked, true);
  world.foreign = [{ ...next, next: true }];
  tell.tracker();
  assert.equal(view(state).evm.check!.checked, false);
});

test("a tick is taken from the page's own list, and no other", () => {
  const { state } = stage({ foreign: [strangersLock()] });
  const check = () => view(state).nimiq.check!;
  state.accept([strangersLock().tx_hash], true);
  assert.equal(check().checked, false);
  // As a component may hand it over.
  state.accept(reactive(check()).hashes, true);
  assert.equal(check().checked, true);
});

test("taking the tick back takes back those that were drawn", () => {
  const { state, calls } = stage({ foreign: [strangersLock()] });
  const hashes = () => view(state).nimiq.check!.hashes;
  state.setAmount("5");
  state.accept(hashes(), true);
  state.accept(hashes(), false);
  assert.equal(view(state).nimiq.check!.checked, false);
  pressOn(state, "Lock NIM");
  assert.deepEqual(asked(calls), []);
});

test("what was agreed to for one direction is not agreed to for the other", () => {
  const { state } = stage({ foreign: [strangersLock(), strangersBurn()] });
  state.accept(view(state).nimiq.check!.hashes, true);
  state.switchDirection();
  assert.equal(view(state).evm.check!.checked, false);
  const { hashes } = view(state).evm.check!;
  assert.deepEqual(hashes, [strangersBurn().tx_hash]);
  // Neither answer changes the other.
  state.accept(hashes, true);
  assert.equal(view(state).evm.check!.checked, true);
  state.switchDirection();
  assert.equal(view(state).nimiq.check!.checked, true);
  state.accept(hashes, false);
  assert.equal(view(state).nimiq.check!.checked, true);
});

test("strangers' transfers to the last account are not those of the next one", () => {
  const { state, world, tell } = stage({ foreign: [strangersLock(), strangersBurn()] });
  assert.ok(view(state).nimiq.check);
  // The server has not been asked about the new one yet, or cannot be.
  Object.assign(world.session, { evm: STRANGER_EVM });
  tell.session();
  assert.equal(view(state).nimiq.check, null);
  assert.equal(view(state).strips.length, 1);
});

// ── Which transfer is shown ────────────────────────────────────────────

test("the newest open transfer is shown at the start", () => {
  const records = [
    lock({ id: "ended", status: "failed", created_at: NOW }),
    readyBurn({ created_at: NOW - 10 }),
    readyLock({ created_at: NOW - 20 }),
  ];
  const { state, calls } = stage({ records });
  assert.equal(view(state).state, "ready");
  assert.equal(view(state).evm.number.label, "Burned, in wNIM");
  assert.deepEqual(selected(calls), ["the-burn"]);

  // There is no other lock while one is open.
  state.startNew("lock");
  assert.equal(view(state).nimiq.number.label, "Locked, in NIM");
  assert.deepEqual(selected(calls), ["the-burn", "the-lock"]);
});

test("without an open transfer a new one is offered", () => {
  const { state, calls } = stage({ records: [doneLock()] });
  assert.equal(view(state).state, "new");
  assert.deepEqual(calls, []);
  assert.equal(stage({ session: NOBODY, welcomed: false }).state.transfer.value.state, "welcome");
});

test("an open transfer that turns up is shown, and stays once it is completed", () => {
  const { state, calls, store, world, tell } = stage();
  store.add(readyLock());
  assert.equal(view(state).state, "ready");
  // The view chose it, and it is followed all the same.
  assert.deepEqual(selected(calls), ["the-lock"]);

  store.patch("the-lock", { status: "done", finished_at: NOW });
  assert.equal(view(state).state, "done");
  world.now += 100;
  state.tick();
  Object.assign(world.session, NOBODY);
  tell.session();
  assert.equal(view(state).state, "done");
  state.startNew();
  assert.notEqual(view(state).state, "done");
  assert.deepEqual(selected(calls), ["the-lock", null]);
});

test("a transfer is shown until the user goes on", () => {
  const records = [crossingLock(), doneLock({ id: "old", created_at: NOW - 900 })];
  const { state, calls } = stage({ records });
  state.show("old");
  assert.equal(view(state).state, "done");
  assert.deepEqual(
    view(state).strips.map(({ id }) => id),
    ["the-lock"],
  );
  state.show("the-lock");
  assert.equal(view(state).state, "crossing");
  pressOn(state, "Burn wNIM meanwhile");
  assert.equal(view(state).state, "new");
  assert.equal(view(state).lean, "evm");
  assert.deepEqual(selected(calls), ["the-lock", "old", "the-lock", null]);

  // After a burn the next one is a burn, unless another is asked for.
  state.startNew("lock");
  assert.equal(view(state).state, "crossing");
});

test("a new transfer goes the way of the last one that was shown", () => {
  const records = [burn({ status: "failed" }), lock({ id: "old", status: "failed" })];
  const { state } = stage({ records });
  for (const [id, lean] of [
    ["the-burn", "evm"],
    ["old", "nimiq"],
  ] as const) {
    state.show(id);
    pressOn(state, "New transfer");
    assert.equal(view(state).state, "new");
    assert.equal(view(state).lean, lean);
  }
});

test("another account leaves the transfer on the page", () => {
  const { state, world, tell, calls } = stage({ records: [readyLock()] });
  for (const evm of [STRANGER_EVM, null]) {
    Object.assign(world.session, { evm });
    tell.session();
    assert.equal(view(state).state, "ready");
    const { error } = view(state).evm.number;
    assert.equal(error?.text ?? null, evm ? "Another account is connected" : null);
  }
  assert.equal(view(state).evm.account, null);
  assert.deepEqual(selected(calls), ["the-lock"]);
});

test("an account with an open transfer has it on the page, and followed", () => {
  const theirs = readyLock({ evm: STRANGER_EVM, status: "open" });
  const { state, world, tell, calls } = stage({ records: [theirs] });
  state.startNew();
  assert.equal(view(state).state, "new");
  Object.assign(world.session, { evm: STRANGER_EVM });
  tell.session();
  assert.equal(view(state).state, "ready");
  assert.deepEqual(selected(calls), ["the-lock", null, "the-lock"]);
});

test("another tab's changes are shown", () => {
  const { state, storage, store, calls } = stage();
  const other = new Store(storage, "test");
  other.add(readyLock());
  assert.equal(view(state).state, "new");
  store.changed();
  assert.equal(view(state).state, "ready");

  // It may also take away what is shown here.
  other.remove("the-lock");
  store.changed();
  assert.equal(view(state).state, "new");
  assert.deepEqual(selected(calls), ["the-lock", null]);
  // Then it is not back on the page by itself if it was finished.
  other.add(doneLock());
  store.changed();
  assert.equal(view(state).state, "new");
});

test("a record that is too damaged to be shown is not", () => {
  const damaged = { id: "bad", kind: "what", status: "open", created_at: NOW } as never;
  const { state } = stage({ records: [damaged, readyLock({ created_at: NOW - 5 })] });
  assert.equal(view(state).state, "ready");
  state.show("bad");
  // As if it were not there.
  assert.equal(view(state).state, "ready");
});

// ── What went wrong ────────────────────────────────────────────────────

test("changing the amount, direction or account drops the last problem", () => {
  type Stage = ReturnType<typeof stage>;
  const account = (changes: Partial<Session>) => (on: Stage) => {
    Object.assign(on.world.session, changes);
    on.tell.session();
  };
  const rows: [string, boolean, (on: Stage) => void][] = [
    ["amount", true, ({ state }) => state.setAmount("7")],
    ["the same amount", false, ({ state }) => state.setAmount("12,500")],
    ["leaving the field", false, ({ state }) => state.leaveAmount()],
    ["direction", true, ({ state }) => state.switchDirection()],
    ["EVM account", true, account({ evm: STRANGER_EVM })],
    ["Nimiq account", true, account({ nimiq: { address: STRANGER, label: "Other" } })],
    ["no EVM account", true, account({ evm: null })],
    ["another spelling", false, account({ evm: METAMASK.toLowerCase() })],
    ["balances", false, ({ tell }) => tell.session()],
    ["another transfer", true, ({ state }) => state.show("old")],
    ["a transfer that turned up", true, ({ store }) => void store.add(readyLock())],
    ["time", false, ({ state }) => state.tick()],
    ["what others sent", false, ({ tell }) => tell.tracker()],
  ];
  for (const [name, dropped, change] of rows) {
    for (const unkept of [null, UNKEPT]) {
      const on = stage({ records: [doneLock({ id: "old" })] });
      on.state.setAmount("12,500");
      on.world.unkept = unkept;
      on.answer({ message: "Odd." });
      assert.match(said(on.state), /Odd\./, name);
      change(on);
      assert.equal(on.world.problem === null, dropped, name);
      assert.equal(said(on.state).includes("Odd."), !dropped, name);
      // What could not be stored stands nowhere else.
      if (unkept && dropped) assert.match(said(on.state), /Its hash: x/, name);
    }
  }
});

test("a problem of one transfer waits there while the page shows something else", () => {
  type Stage = ReturnType<typeof stage>;
  const records = [readyLock(), readyBurn({ created_at: NOW - 5 })];
  const declined = { during: "mint", code: "evm-declined", id: "the-lock" } as const;
  const rows: [string, boolean, (on: Stage) => void][] = [
    ["another transfer", false, ({ state }) => state.show("the-burn")],
    [
      "a new transfer, its amount and direction",
      false,
      ({ state, store }) => {
        store.remove("the-burn");
        state.startNew("burn");
        assert.equal(view(state).state, "new");
        state.setAmount("7");
      },
    ],
    [
      "another account",
      true,
      ({ world, tell }) => {
        Object.assign(world.session, { evm: STRANGER_EVM });
        tell.session();
        Object.assign(world.session, { evm: METAMASK });
        tell.session();
      },
    ],
  ];
  for (const [name, dropped, change] of rows) {
    const on = stage({ records });
    const { state, world, answer, calls } = on;
    world.unkept = UNKEPT;
    answer(declined);
    assert.equal(view(state).evm.strong, "Nothing was minted.", name);
    change(on);
    if (!dropped) {
      assert.doesNotMatch(said(state), /Nothing was minted/, name);
    }
    state.show("the-burn");
    // What stands nowhere else is told meanwhile.
    assert.match(said(state), /Its hash: x/, name);
    state.show("the-lock");
    assert.equal(view(state).evm.strong, dropped ? null : "Nothing was minted.", name);
    assert.deepEqual(asked(calls), [], name);
  }
});

test("a problem goes when its record is about the next burn", () => {
  const records = [readyBurn({ nonce: 4, seen: true }), readyLock()];
  const changes: [string, string, Partial<TransferRecord>, boolean][] = [
    ["the next burn", "the-burn", { nonce: 5, amount_luna: 70_000 }, true],
    ["the same burn", "the-burn", { nonce: 4, sent: true }, false],
    ["another transfer", "the-lock", { nonce: 9 }, false],
  ];
  for (const shown of ["the-burn", "the-lock"]) {
    for (const [name, id, change, dropped] of changes) {
      const { state, world, store, answer } = stage({ records });
      state.show("the-burn");
      world.unkept = UNKEPT;
      answer({ during: "release", message: "The node refused it.", id: "the-burn" });
      assert.match(said(state), /The node refused it\./);
      state.show(shown);
      store.patch(id, change);
      assert.equal(world.problem === null, dropped, name);
      state.show("the-burn");
      assert.equal(said(state).includes("The node refused it."), !dropped, name);
      // What stands nowhere else is told again.
      if (dropped) assert.match(said(state), /Its hash: x/, name);
    }
  }

  // An old record only learns the number that it had.
  const { state, store, answer } = stage({ records: [readyBurn({ nonce: undefined })] });
  answer({ during: "release", message: "The node refused it.", id: "the-burn" });
  store.patch("the-burn", { nonce: 4 });
  assert.match(said(state), /The node refused it\./);
});

test("what a wallet failed with goes once the burn is on its chain after all", () => {
  for (const shown of ["the-burn", "old"]) {
    const records = [burn({ hash: null, sent: undefined }), doneLock({ id: "old" })];
    const { state, store, answer } = stage({ records });
    state.show("the-burn");
    const message = "Internal JSON-RPC error.";
    answer({ during: "burn", message, maybeSent: true, id: "the-burn" });
    assert.equal(view(state).state, "unsure");
    assert.match(said(state), /Internal JSON-RPC error\./);
    state.show(shown);
    // A node has it, and no block yet.
    store.patch("the-burn", { hash: EVM_HASH, sent: true });
    state.show("the-burn");
    assert.match(said(state), /Internal JSON-RPC error\./, shown);
    state.show(shown);
    store.patch("the-burn", { seen: true });
    state.show("the-burn");
    assert.doesNotMatch(said(state), /Internal JSON-RPC error\./, shown);
  }
});

test("what a wallet fails with is not told of a burn that is on its chain already", () => {
  const message = "Internal JSON-RPC error.";
  const rows: [string, Partial<TransferRecord>, Partial<Problem>, boolean][] = [
    ["found while the wallet was asked", { seen: true }, { maybeSent: true }, false],
    ["a node has it, and no block yet", { sent: true }, { maybeSent: true }, true],
    // It is another one then, with the same number, and this one was not sent.
    ["declined", { seen: true }, { code: "evm-declined" }, true],
  ];
  for (const [name, found, problem, told] of rows) {
    const { state, world, store, tell, answer } = stage({ records: [burn({ hash: null })] });
    world.unkept = UNKEPT;
    world.busy = { during: "burn", id: "the-burn" };
    tell.actions();
    store.patch("the-burn", { hash: EVM_HASH, ...found });
    answer({ during: "burn", message, id: "the-burn", ...problem });
    assert.equal(world.problem !== null, told, name);
    // What stands nowhere else is told again.
    if (!told) assert.match(said(state), /Its hash: x/, name);
  }

  // A mint is another transaction than the lock that is on its chain.
  const { world, answer } = stage({ records: [readyLock({ seen: true })] });
  answer({ during: "mint", message, maybeSent: true, id: "the-lock" });
  assert.notEqual(world.problem, null);
});

test("a problem goes with its record, unless another transfer is shown", () => {
  const records = [readyLock(), doneLock({ id: "old" })];
  for (const [shown, dropped] of [
    ["the-lock", true],
    ["old", false],
  ] as const) {
    const { state, world, store, answer } = stage({ records });
    state.show("the-lock");
    answer({ during: "mint", code: "evm-declined", id: "the-lock" });
    state.show(shown);
    store.remove("the-lock");
    state.startNew("lock");
    assert.equal(world.problem === null, dropped, shown);
  }
});

test("a dismissal that failed is told, also while something else is asked for", () => {
  const records = [readyLock({ foreign: true, nimiq: STRANGER })];
  const { state, world, tell } = stage({ records });
  pressOn(state, "Take it off the list");
  world.busy = { during: "connect-nimiq" };
  tell.actions();
  world.problem = { ...FAILED, during: "dismiss", message: "Still being asked." };
  tell.actions();
  assert.equal(view(state).busy, true);
  assert.ok(view(state).evm.texts.includes("Still being asked."));
});

// ── Accounts and wallets ───────────────────────────────────────────────

test("another account is looked up, and the same one is not", () => {
  const { world, tell, calls } = stage();
  const lookUps = () => calls.filter(([name]) => name === "look up").length;
  tell.session();
  Object.assign(world.session, { evm: METAMASK.toLowerCase() });
  tell.session();
  assert.equal(lookUps(), 0);
  Object.assign(world.session, { evm: STRANGER_EVM });
  tell.session();
  assert.equal(lookUps(), 1);
  Object.assign(world.session, { nimiq: null });
  tell.session();
  assert.equal(lookUps(), 2);
});

test("the account menus change and disconnect, and change within the click", () => {
  const rabby = wallet("io.rabby", "Rabby");
  const { state, calls, answer } = stage({ wallets: [wallet("a", "A"), rabby] });
  state.change("nimiq");
  assert.deepEqual(asked(calls), [["connect-nimiq"]]);
  answer();
  state.change("evm", "io.rabby");
  assert.deepEqual(asked(calls)[1], ["connect-evm", rabby]);
  answer();
  state.change("evm", "gone");
  state.change("evm");
  state.disconnect("nimiq");
  state.disconnect("evm");
  assert.deepEqual(asked(calls).slice(2), [["disconnect nimiq"], ["disconnect evm"]]);
});

test("a wallet that announces itself later is there at once, and taken up if it is known", () => {
  const { state, world, tell, calls } = stage({ session: NO_EVM, wallets: [] });
  assert.deepEqual(state.wallets.value, []);
  find(state, "Get MetaMask");
  world.wallets = [wallet("io.rabby", "Rabby")];
  world.remembered = "io.rabby";
  tell.wallets();
  assert.deepEqual(state.wallets.value, [{ id: "io.rabby", name: "Rabby" }]);
  find(state, "Connect Rabby");
  assert.deepEqual(asked(calls), [["reconnect", "io.rabby"]]);
});

test("the balances are asked for once each time that a transfer ends, whoever saw it", () => {
  const { tell, calls, store, storage } = stage({ records: [doneLock({ id: "old" })] });
  const asks = () => calls.filter(([name]) => name === "balances").length;
  const other = new Store(storage, "test");
  for (const [index, status] of (["done", "failed", "contested"] as const).entries()) {
    store.add(readyLock());
    assert.equal(asks(), 2 * index);
    // The tracker says so in the tab that asked the chains.
    const ended = store.patch("the-lock", { status, finished_at: NOW })!;
    tell.tracker({ ended });
    assert.equal(asks(), 2 * index + 1, status);
    store.patch("the-lock", { late: [status] });
    assert.equal(asks(), 2 * index + 1, status);

    store.add(readyLock());
    other.patch("the-lock", { status, finished_at: NOW });
    store.changed();
    assert.equal(asks(), 2 * index + 2, `${status} in another tab`);
  }
  // Taken off the list is no end.
  store.add(readyLock({ foreign: true }));
  store.patch("the-lock", { status: "dismissed" });
  store.remove("the-lock");
  assert.equal(asks(), 6);
});

test("what others sent is looked up once a transfer has ended, as it may have used their number up", () => {
  for (const [status, again] of [
    ["done", 1],
    ["failed", 1],
    ["contested", 1],
    ["dismissed", 0],
  ] as const) {
    const { calls, store } = stage({ records: [readyLock({ seen: true })] });
    const looks = () => calls.filter(([name]) => name === "look up").length;
    const before = looks();
    store.patch("the-lock", { error: null });
    assert.equal(looks(), before, status);
    store.patch("the-lock", { status, finished_at: NOW });
    assert.equal(looks(), before + again, status);
  }
});

test("the balances are asked for once the first half is on its chain", () => {
  for (const record of [lock(), burn()]) {
    const { calls, store } = stage({ records: [record] });
    const asks = () => calls.filter(([name]) => name === "balances").length;
    // Signed and sent: nothing has left the account yet.
    store.patch(record.id, { error: null });
    assert.equal(asks(), 0, record.kind);
    store.patch(record.id, { seen: true });
    assert.equal(asks(), 1, record.kind);
    store.patch(record.id, { seen: true, sent: true });
    assert.equal(asks(), 1, record.kind);
  }
  // One that was found on chain is not news of the balances: they were read after it.
  const { calls, store } = stage();
  store.add(lock({ seen: true }));
  assert.equal(calls.filter(([name]) => name === "balances").length, 0);
});

test("the balances are shown as they are told", () => {
  const { tell, world, state } = stage();
  world.balances = { nim_luna: 5 };
  tell.session();
  assert.equal(view(state).nimiq.account!.balance, "0.00005 NIM");
  world.balances = null;
  tell.session();
  assert.equal(view(state).nimiq.account!.balance, "");
});

test("funds that arrive take away what their lack was told with, and nothing else", () => {
  const { state, world, tell } = stage();
  world.balances = { ...world.balances, nim_luna: 1_500_000_000 };
  tell.session();
  state.setAmount("20000");
  state.leaveAmount();
  assert.equal(view(state).nimiq.number.error?.text, "You have 15,000 NIM.");
  world.balances = { ...world.balances, nim_luna: 2_000_000_000 };
  tell.session();
  assert.equal(view(state).nimiq.number.error, null);
  assert.deepEqual(numbers(state), ["20,000", "20,000"]);

  const ready = stage({ records: [readyLock()] });
  ready.world.balances = { ...world.balances, native_wei: "0" };
  ready.tell.session();
  assert.equal(find(ready.state, "Mint wNIM").look, "later");
  ready.world.balances = { ...world.balances, native_wei: "1" };
  ready.tell.session();
  assert.equal(find(ready.state, "Mint wNIM").look, "go");
});

test("the first visit ends when both sides are connected", () => {
  const { state, world, tell } = stage({ session: NO_NIMIQ, welcomed: false });
  assert.equal(view(state).state, "welcome");
  // The border does not switch anything there.
  state.switchDirection();
  assert.equal(view(state).state, "welcome");
  Object.assign(world.session, input().session);
  world.welcomed = true;
  tell.session();
  assert.equal(view(state).lean, "nimiq");
  Object.assign(world.session, { nimiq: null });
  tell.session();
  assert.equal(view(state).state, "new");
});

// ── Time and the server ────────────────────────────────────────────────

test("time goes on without new data", () => {
  const redeem = { hash: "x", sent_at: NOW };
  const { state, world } = stage({ records: [readyLock({ redeem })] });
  assert.equal(view(state).state, "redeeming");
  assert.ok(!said(state).includes("Mint again"));
  world.now = NOW + 91;
  assert.ok(!said(state).includes("Mint again"));
  state.tick();
  find(state, "Mint again");
  assert.equal(state.now.value, NOW + 91);
});

test("what was just written is not from the future", () => {
  const { state, world, store } = stage();
  world.now = NOW + 40;
  store.add(burn({ created_at: NOW + 40, times: { burn_sign: NOW + 40 } }));
  assert.equal(state.history.value.rows[0]!.took, "Open for 0:00");
});

test("the server goes away and comes back", () => {
  const { state, world, tell } = stage({ records: [readyLock()], status: null });
  // Nobody has asked yet, which is no bad sign.
  assert.equal(state.health.value, null);
  assert.equal(state.status.value.heading, "Asking the bridge…");

  tell.health();
  assert.deepEqual(state.health.value, { level: "down", reading: false });
  assert.equal(state.status.value.heading, "The bridge cannot be reached");
  const before = view(state);
  world.status = WORKS;
  tell.health();
  assert.deepEqual(state.health.value, { level: "ok", reading: false });
  assert.equal(state.status.value.heading, "Everything works");
  world.status = null;
  tell.health();
  assert.deepEqual(state.health.value, { level: "down", reading: false });
  assert.deepEqual(view(state), before);
  assert.equal(view(state).state, "ready");
});

test("the Transfer page gets the bridge's level, and whether past burns are still read", () => {
  const alarm = { ...WORKS.relayer, deep_reorg_alarms: [{ block: 5 }] };
  const index = { complete: false, percent: 40 };
  const { state, world, tell } = stage();
  assert.deepEqual(state.health.value, { level: "ok", reading: false });
  world.status = { ...WORKS, relayer: alarm, index };
  tell.health();
  assert.deepEqual(state.health.value, { level: "attention", reading: true });
  assert.equal(view(state).nimiq.number.error!.link, "status");
  assert.equal(find(state, "Lock NIM").look, "later");
});

// ── The history ────────────────────────────────────────────────────────

test("the history shows ten more each time, and forgets the finished ones", () => {
  const old = Array.from({ length: 25 }, (_, index) =>
    doneLock({ id: `old-${index}`, created_at: NOW - 100 - index }),
  );
  const { state, store } = stage({ records: [readyLock(), ...old] });
  assert.equal(state.history.value.rows.length, 11);
  assert.equal(state.history.value.more, true);
  state.showOlder();
  assert.equal(state.history.value.rows.length, 21);
  state.showOlder();
  assert.equal(state.history.value.rows.length, 26);
  assert.equal(state.history.value.more, false);

  state.show("old-3");
  state.clearFinished(state.history.value.clearable);
  assert.deepEqual(
    store.all().map(({ id }) => id),
    ["the-lock"],
  );
  assert.equal(view(state).state, "ready");
});

test("a hash is looked up through the state, which hands on what comes of it", async () => {
  const { state, calls, parts } = stage();
  assert.equal(await state.find("burn", "ab"), "the-id");
  assert.deepEqual(calls, [["find by hash", "burn", "ab"]]);
  parts.actions.find = () => Promise.reject(new Error("No such transfer."));
  await assert.rejects(state.find("lock", "ab"), /No such transfer\./);
});

test("the history is only made while somebody looks at it", () => {
  const { state, store, world } = stage({ records: [doneLock(), readyLock()] });
  const made = () => vi.mocked(historyView).mock.calls.length;
  // As a page does that is open.
  const drawing = effect(() => view(state));
  world.now += 1;
  state.tick();
  store.patch("the-lock", { error: "x" });
  assert.ok(vi.mocked(transferView).mock.calls.length >= 3);
  assert.equal(made(), 0);

  const history = effect(() => state.history.value);
  assert.equal(made(), 1);
  world.now += 1;
  state.tick();
  assert.equal(made(), 2);
  // The page was left.
  history.effect.stop();
  world.now += 1;
  state.tick();
  assert.equal(made(), 2);
  drawing.effect.stop();
});

// ── What Vue gets ──────────────────────────────────────────────────────

/** Everything that can be reached from a value. */
function* reach(value: unknown, seen = new Set<unknown>()): Generator<object> {
  if (typeof value === "function") yield value;
  if (typeof value !== "object" || value === null || seen.has(value)) return;
  seen.add(value);
  yield value;
  for (const part of Object.values(value)) yield* reach(part, seen);
}

test("wallets do not end up in reactive state", () => {
  const { state, world, tell } = stage({
    records: [readyLock(), doneLock({ id: "old" })],
    foreign: [strangersLock()],
  });
  for (const of of [state.transfer, state.history, state.status, state.wallets]) {
    for (const part of reach(of.value)) assert.ok(!isReactive(part) && !isProxy(part));
  }
  const known = vi.mocked(transferView).mock.lastCall![0];
  for (const part of reach(known)) {
    assert.ok(!isReactive(part) && !isProxy(part));
    assert.notEqual(part, provider);
    assert.notEqual(typeof part, "function");
  }

  // A module may change its own data in place, as session.ts does.
  assert.notEqual(known.session, world.session);
  assert.notEqual(known.balances, world.balances);
  assert.notEqual(known.foreign, world.foreign);
  let drawn: View["nimiq"]["account"] = null;
  const drawing = effect(() => {
    drawn = view(state).nimiq.account;
  });
  world.session.nimiq = { address: STRANGER, label: "Other" };
  assert.match(drawn!.text, /^Savings/);
  tell.session();
  assert.match(drawn!.text, /^Other/);
  drawing.effect.stop();
});

test("what the Hub sent the user back with stays when a side gets its first account", () => {
  // The Hub has sent the user back, and the EVM wallet of the last visit has not answered yet.
  const { state, world, tell, answer } = stage({ session: NO_EVM });
  world.fromHub = true;
  answer({ code: "hub-closed", message: "Closed." });
  world.session = { ...input().session };
  tell.session();
  assert.equal(world.problem?.code, "hub-closed");
  assert.equal(view(state).nimiq.strong, "Nothing was locked.");

  // It is about another account once that one is replaced, is gone, or comes back.
  const changes: Partial<Session>[] = [
    { evm: STRANGER_EVM },
    { evm: null },
    { evm: METAMASK },
    { nimiq: { address: STRANGER, label: "Other" } },
  ];
  for (const change of changes) {
    answer({ code: "hub-closed", message: "Closed." });
    world.session = { ...world.session, ...change };
    tell.session();
    assert.equal(world.problem, null, JSON.stringify(change));
  }

  // What the user asked for meanwhile went wrong for want of that account, or is over with it.
  const late = stage({ session: NO_EVM });
  late.answer({ during: "connect-evm", code: "evm-declined", message: "No." });
  late.world.session = { ...input().session };
  late.tell.session();
  assert.equal(late.world.problem, null);
});

test("what went wrong stays if a side's first account brings its open transfer to the page", () => {
  // A lock was signed in the Hub in place of the page, and another one was found meanwhile. Back
  // from it, the EVM wallet of the last visit has not answered yet: nothing is open for nobody.
  for (const open of [lock(), burn()]) {
    const { state, world, tell, on, calls } = stage({ session: NOBODY, records: [open] });
    world.fromHub = true;
    on.page.refill(open.kind, "1");
    assert.equal(view(state).state, "new");
    world.problem = { ...FAILED, during: open.kind, message: "Another one is open." };
    tell.actions();
    world.session = { ...input().session };
    tell.session();
    // It is told at that transfer, as if the wallet had been there in time.
    assert.notEqual(view(state).state, "new", open.kind);
    assert.deepEqual(selected(calls), [open.id, null, open.id]);
    assert.equal(world.problem?.message, "Another one is open.", open.kind);
    assert.match(said(state), /Another one is open\./, open.kind);

    // Whoever goes on to something else leaves it behind, as ever.
    state.startNew(open.kind === "lock" ? "burn" : "lock");
    assert.equal(world.problem, null, open.kind);
  }
});

// ── With the page's own modules ────────────────────────────────────────

type Page = Awaited<ReturnType<typeof openPage>>;

/** The state over the real modules, with the clock of this machine. */
function stateOn(page: Page) {
  let status: Status | null = WORKS;
  const state = createState({
    config: CONFIG,
    store: page.store,
    session: page.session,
    tracker: page.tracker,
    actions: page.actions,
    health: { getStatus: () => status, onStatus: () => {} },
    wallets: { evmWallets: () => [page.choice], onWalletsFound: () => {} },
    mobile: false,
    phone: ref(false),
    page: "https://bridge.example/",
    now: () => Date.now() / 1000,
    reload: () => {},
  });
  return state;
}

const CHAIN_LOCK = { ...LOCK_HEIGHTS, sender: SAVINGS, destination: METAMASK, nonce: 8 };

test("a lock, from the press until its wNIM are there", async () => {
  const page = await openPage({ locks: new FakeLocks() });
  const state = stateOn(page);
  const states: string[] = [];
  const drawing = effect(() => {
    const { state: name } = state.transfer.value;
    if (states.at(-1) !== name) states.push(name);
  });
  state.setAmount("12.5");
  pressOn(state, "Lock NIM");
  assert.deepEqual(page.hub.asked, ["signBridgeLock"]);
  assert.equal(view(state).state, "waiting");
  await settle();
  const [record] = page.store.all();
  assert.equal(record!.hash, SIGNED.hash);
  assert.equal(page.server.sent("POST /api/prepare/lock")[0]!.amount, "12.5");
  assert.equal(view(state).state, "crossing");

  page.server.answers["GET /api/locks/"] = [200, { phase: "mintable", ...CHAIN_LOCK }];
  await page.tracker.follow(record!.id);
  pressOn(state, "Mint wNIM");
  await settle();
  assert.equal(page.store.get(record!.id)!.redeem!.hash, EVM_HASH);
  assert.equal(view(state).state, "redeeming");

  page.server.asked = [];
  page.server.answers["GET /api/locks/"] = [200, { phase: "redeemed", ...CHAIN_LOCK }];
  await page.tracker.follow(record!.id);
  assert.equal(view(state).state, "done");
  assert.ok(page.server.asked.some(({ what }) => what === "GET /api/accounts"));
  assert.deepEqual(states, ["new", "waiting", "crossing", "ready", "redeeming", "done"]);
  pressOn(state, "New transfer");
  assert.deepEqual(numbers(state), ["", ""]);
  drawing.effect.stop();
});

test("a release opens the Hub within the press", async () => {
  // A stranger's has more to look at before, which must not come first.
  for (const foreign of [false, true]) {
    const record = readyBurn({ foreign, evm: foreign ? STRANGER_EVM : METAMASK });
    const page = await openPage({ records: [record], locks: new FakeLocks() });
    const state = stateOn(page);
    pressOn(state, "Release NIM");
    // Nothing was awaited in between.
    assert.deepEqual(page.hub.asked, ["signBridgeRelease"]);
    assert.equal(view(state).busy, true);
    await settle();
    assert.equal(page.store.get("the-burn")!.redeem!.hash, SIGNED.hash);
    closePage();
  }
});

test("a lock that was canceled in the Hub is told at its form, also to a wallet that comes back late", async () => {
  // In MetaMask's app, where the Hub opens in place of the page. A burn is still crossing.
  const page = await openPage({ tab: new FakeTab(), records: [crossingBurn()] });
  void page.actions.lock("1", []);
  await settle();
  page.tab.answer({ error: "CANCELED" });

  // The page loads anew, and its EVM wallet takes longer than the first drawing waits.
  const back = await openPage({ tab: page.tab, beside: page, restore: false, connect: [] });
  const kept = { nimiq: { address: SAVINGS, label: "Savings" }, walletId: "injected" };
  back.storage.setItem(SESSION_KEY, JSON.stringify(kept));
  const state = stateOn(back);
  assert.equal(view(state).state, "crossing");
  let answer = () => {};
  back.provider.user.eth_accounts = () => new Promise<void>((resolve) => void (answer = resolve));
  const restored = back.session.restore();
  await back.actions.resume();
  assert.equal(back.session.getSession().evm, null);
  assert.equal(view(state).state, "new");
  assert.equal(view(state).nimiq.number.text, "1");
  assert.equal(back.actions.getProblem()?.code, "hub-closed");

  answer();
  await restored;
  await settle();
  assert.equal(back.session.getSession().evm, METAMASK);
  assert.equal(view(state).state, "new");
  assert.deepEqual(numbers(state), ["1", "1"]);
  assert.equal(view(state).nimiq.strong, "Nothing was locked.");
  assert.equal(back.actions.getProblem()?.code, "hub-closed");
});

test("a release that was canceled in the Hub is told at its burn, whatever the page took up", async () => {
  // In MetaMask's app. The page takes up the newest open transfer as it loads, which is the lock.
  const newer = crossingLock({ id: "newer", created_at: NOW + 60 });
  const page = await openPage({ tab: new FakeTab(), records: [readyBurn(), newer] });
  void page.actions.redeem(page.store.get("the-burn")!);
  await settle();
  page.tab.answer({ error: "CANCELED" });

  const back = await openPage({ tab: page.tab, beside: page });
  const state = stateOn(back);
  assert.equal(view(state).state, "crossing");
  assert.doesNotMatch(said(state), /Nothing was released/);
  await back.actions.resume();
  assert.equal(view(state).state, "ready");
  assert.match(said(state), /Nothing was released/);
  find(state, "Release NIM");
});

test("what went wrong while the wallet of the last visit was awaited goes once it is there", async () => {
  // A stranger's burn can be released with the Nimiq side alone, but not looked at.
  const theirs = readyBurn({ foreign: true, evm: STRANGER_EVM, seen: true });
  const page = await openPage({ connect: ["nimiq"], records: [theirs] });
  page.server.answers["GET /api/burns/"] = [200, page.store.get("the-burn")!.state];
  const state = stateOn(page);
  pressOn(state, "Release NIM");
  await settle();
  assert.match(said(state), /Connect both wallets first/);
  assert.equal(await page.session.reconnect("injected"), true);
  await settle();
  assert.ok(page.session.accounts());
  assert.doesNotMatch(said(state), /Connect both wallets first/);
  closePage();

  // And a wallet that was declined is not said to be, once it is connected.
  const other = await openPage({ connect: ["nimiq"] });
  const next = stateOn(other);
  other.provider.user.eth_requestAccounts = () => {
    throw walletError(4001);
  };
  pressOn(next, "Connect MetaMask");
  await settle();
  assert.match(said(next), /You declined it/);
  assert.equal(await other.session.reconnect("injected"), true);
  await settle();
  assert.ok(other.session.accounts());
  assert.doesNotMatch(said(next), /You declined it/);
});

test("the session of the last visit is taken up after the state is there", async () => {
  const page = await openPage({ connect: [] });
  const state = stateOn(page);
  assert.equal(view(state).state, "welcome");
  const kept = { nimiq: { address: SAVINGS, label: "Savings" }, walletId: "injected" };
  page.storage.setItem(SESSION_KEY, JSON.stringify(kept));
  page.server.answers["GET /api/transfers"] = [200, { transfers: [strangersLock()] }];
  await page.session.restore();
  await settle();
  // Neither asks the user anything.
  assert.deepEqual(page.provider.asked, ["eth_accounts", "eth_chainId"]);
  assert.equal(view(state).state, "new");
  assert.equal(view(state).nimiq.account!.balance, "10,000 NIM");
  assert.equal(view(state).evm.account!.title, `Browser wallet, ${METAMASK}`);
  assert.deepEqual(view(state).nimiq.check!.hashes, [strangersLock().tx_hash]);

  state.disconnect("evm");
  assert.equal(view(state).evm.account, null);
  assert.equal(view(state).nimiq.check, null);
  state.change("nimiq");
  assert.deepEqual(page.hub.asked, ["chooseAddress"]);
});

test("a burn that the wallet declines leaves the amount and a reason", async () => {
  const page = await openPage({ locks: new FakeLocks() });
  const state = stateOn(page);
  page.provider.user.eth_sendTransaction = () => {
    // It is kept before the wallet is asked, and the page still says what is asked.
    assert.equal(page.store.all().length, 1);
    assert.equal(view(state).state, "waiting");
    assert.equal(view(state).evm.number.text, "12,500");
    throw walletError(4001);
  };
  state.switchDirection();
  state.setAmount("12500");
  pressOn(state, "Burn wNIM");
  await settle();
  assert.deepEqual(page.store.all(), []);
  assert.equal(view(state).state, "new");
  assert.equal(view(state).lean, "evm");
  assert.equal(view(state).evm.number.text, "12500");
  assert.equal(view(state).evm.strong, "Nothing was burned.");
  state.setAmount("12");
  assert.equal(view(state).evm.strong, null);
});

test("a burn that is not sent, as another one was found, says so where that one is shown", async () => {
  const its = { kind: "burn", tx_hash: "0b".repeat(32), nonce: 5, amount_luna: 700_000 } as const;
  const elsewhere = { ...its, from: METAMASK, to: SAVINGS, own: true, next: true };
  const burned = { burner: METAMASK, target: SAVINGS, nonce: 5, amount_luna: 700_000 };
  for (const by of ["itself", "hash"]) {
    const page = await openPage({ locks: new FakeLocks() });
    const state = stateOn(page);
    page.server.answers["GET /api/burns/"] = [200, { phase: "confirmed", ...burned }];
    page.provider.user.eth_getCode = () => {
      page.server.answers["GET /api/transfers"] = [200, { transfers: [elsewhere] }];
      return by === "hash" ? state.find("burn", its.tx_hash) : page.tracker.lookUp();
    };
    state.switchDirection();
    state.setAmount("12500");
    pressOn(state, "Burn wNIM");
    await settle();
    assert.deepEqual(page.provider.sent, [], by);
    const { state: shown, evm } = view(state);
    assert.deepEqual([shown, evm.number.text], ["crossing", "7"], by);
    const told = "Another transfer in this direction is open. Finish it first. Nothing was burned.";
    assert.deepEqual([evm.number.error, evm.texts], [null, [told]], by);
    closePage();
  }
});

test("a mint that is asked for and declined is told at its transfer, and no other", async () => {
  const another = readyLock({ id: "another", created_at: NOW - 5, hash: "0c".repeat(32) });
  const page = await openPage({ records: [another, readyLock()], locks: new FakeLocks() });
  page.server.answers["GET /api/locks/"] = [200, { phase: "mintable", ...CHAIN_LOCK }];
  const state = stateOn(page);
  let decline = () => {};
  page.provider.user.eth_sendTransaction = () =>
    new Promise((_, reject) => (decline = () => reject(walletError(4001))));
  state.show("the-lock");
  pressOn(state, "Mint wNIM");
  await settle();
  const asking = "Approve the mint in MetaMask. Decline it there to cancel.";
  assert.deepEqual(view(state).evm.texts, [asking]);
  state.show("another");
  assert.equal(view(state).busy, true);
  assert.equal(view(state).evm.buttons[0]!.label, "Mint wNIM");
  assert.ok(!view(state).evm.texts.includes(asking));
  state.show("the-lock");
  assert.deepEqual(view(state).evm.texts, [asking]);

  state.show("another");
  decline();
  await settle();
  assert.equal(view(state).busy, false);
  assert.equal(view(state).evm.strong, null);
  state.show("the-lock");
  assert.equal(view(state).evm.strong, "Nothing was minted.");
  // Until something is asked for, wherever.
  state.show("another");
  page.provider.user = {};
  pressOn(state, "Mint wNIM");
  await settle();
  state.show("the-lock");
  assert.equal(view(state).evm.strong, null);
});

test("a burn that is declined while another one is shown is told before the next burn", async () => {
  const old = burn({ id: "old", status: "failed", error: "The burn failed. No wNIM was burned." });
  const page = await openPage({ records: [old], locks: new FakeLocks() });
  const state = stateOn(page);
  let decline = () => {};
  page.provider.user.eth_sendTransaction = () =>
    new Promise((_, reject) => (decline = () => reject(walletError(4001))));
  state.startNew("burn");
  start(state, "12.5");
  await settle();
  state.show("old");
  const before = { ...view(state), busy: false, strips: [] };
  decline();
  await settle();
  assert.deepEqual({ ...view(state), strips: [] }, before);
  pressOn(state, "New transfer");
  assert.equal(view(state).evm.strong, "Nothing was burned.");
  state.setAmount("7");
  assert.equal(view(state).evm.strong, null);
  state.show("old");
  pressOn(state, "New transfer");
  assert.equal(view(state).evm.strong, null);
});

test("two pages on one storage show the same transfer, and only one of them makes it", async () => {
  const locks = new FakeLocks();
  const page = await openPage({ locks });
  const state = stateOn(page);
  const other = await openPage({ locks, beside: page });
  const beside = stateOn(other);
  let sign = () => {};
  page.hub.user = () => new Promise<void>((resolve) => (sign = resolve));
  start(state, "12.5");
  await settle();
  start(beside, "7");
  await settle();
  assert.equal(view(beside).state, "new");
  assert.match(said(beside), /A wallet is still asking you about a transfer like this\./);

  sign();
  await settle();
  assert.equal(view(state).state, "crossing");
  // As the browser's `storage` event does.
  other.store.changed();
  assert.equal(view(beside).state, "crossing");
  assert.doesNotMatch(said(beside), /still asking you/);
  assert.equal(page.server.sent("POST /api/send/lock").length, 1);

  page.store.patch(page.store.all()[0]!.id, { status: "done", finished_at: Date.now() / 1000 });
  other.store.changed();
  for (const one of [state, beside]) assert.equal(view(one).state, "done");
  // Cleared in one, it is gone from both.
  state.clearFinished(state.history.value.clearable);
  other.store.changed();
  for (const one of [state, beside]) assert.equal(view(one).state, "new");
});

test("an account that is switched while its wallet is asked is told, and nothing is sent", async () => {
  const page = await openPage({ locks: new FakeLocks() });
  const state = stateOn(page);
  page.provider.user.eth_requestAccounts = () => page.provider.switchTo(STRANGER_EVM);
  state.switchDirection();
  start(state, "12.5");
  await settle();
  assert.deepEqual(page.provider.sent, []);
  assert.deepEqual(page.store.all(), []);
  assert.equal(view(state).state, "new");
  assert.equal(view(state).evm.account!.title, `MetaMask, ${STRANGER_EVM}`);
  assert.match(said(state), new RegExp(`Switch it to ${METAMASK}`));

  // Back again, that has been dealt with.
  page.provider.user = {};
  page.provider.switchTo(METAMASK);
  await settle();
  assert.doesNotMatch(said(state), /Switch it to/);
  assert.equal(view(state).evm.number.text, "12.5");
});

test("a transfer that is looked up is only listed until somebody shows it", async () => {
  const page = await openPage();
  const state = stateOn(page);
  state.setAmount("12");
  const its = { burner: STRANGER_EVM, target: SAVINGS, nonce: 4, amount_luna: 6 };
  page.server.answers["GET /api/burns/"] = [200, { phase: "releasable", ...its }];
  const id = await state.find("burn", "ab".repeat(32));
  assert.equal(page.store.all()[0]!.id, id);
  // Whoever types here by now goes on.
  assert.equal(view(state).state, "new");
  assert.equal(view(state).nimiq.number.text, "12");
  state.show(id);
  assert.equal(view(state).state, "ready");
});

test("a lock that is looked up is shown where it stops the next one", async () => {
  const page = await openPage();
  const state = stateOn(page);
  await assert.rejects(state.find("lock", "xyz"), /64 hex characters/);
  assert.equal(view(state).state, "new");
  assert.equal(view(state).busy, false);
  const its = { ...CHAIN_LOCK, sender: STRANGER, value_luna: 5 };
  page.server.answers["GET /api/locks/"] = [200, { phase: "mintable", ...its }];
  const id = await state.find("lock", "ab".repeat(32));
  assert.equal(page.store.all()[0]!.id, id);
  assert.equal(view(state).state, "ready");
});
