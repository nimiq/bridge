import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { answerTo, transferView, type During, type Input } from "../../frontend/src/view.ts";
import type { WalletCode } from "../../frontend/src/wallets.ts";
import {
  CONFIG,
  ETHEREUM,
  input,
  METAMASK,
  SAVINGS,
  strangersBurn,
  strangersLock,
} from "./view-fixtures.ts";
import {
  alarm,
  ATTENTION,
  BOTH,
  CODES,
  CONNECTED,
  DURING,
  effects,
  ELSE,
  FOREIGN_WORDS,
  isUnkept,
  HUB_BLOCKED,
  labels,
  NO_EVM,
  NO_GAS,
  NO_NIMIQ,
  NOBODY,
  OTHER_NETWORK,
  READING,
  record,
  side,
  UNNAMED,
  WAIT,
  wordsOf,
  WRONG_NETWORK,
} from "./view-helpers.ts";

// ── A new transfer ───────────────────────────────────────────────────

test("a new lock, as B-lock-new", () => {
  const view = transferView(input());
  assert.deepEqual(
    [view.state, view.lean, view.active, view.border.kind],
    ["new", "nimiq", "nimiq", "switch"],
  );
  assert.deepEqual(side(view, "nimiq"), ["You lock, in NIM", "edit", "big"]);
  assert.deepEqual(side(view, "evm"), ["You receive, in wNIM", "plain", "small"]);
  assert.equal(view.evm.number.text, "12,500");
  assert.deepEqual(labels(view, "nimiq"), ["go: Lock NIM"]);
  assert.deepEqual(labels(view, "evm"), ["later: Mint wNIM"]);
  assert.deepEqual(view.nimiq.texts, ["First approval, in the Nimiq Hub."]);
  assert.deepEqual(view.evm.texts, [
    "Second approval, in MetaMask, once the lock has crossed. Minting costs gas.",
  ]);
  assert.equal(view.evm.account!.balance, "3,000 wNIM and 2.4183 POL for gas");
});

test("a new lock, down to the last field", () => {
  assert.deepEqual(transferView(input()), {
    state: "new",
    lean: "nimiq",
    active: "nimiq",
    border: {
      kind: "switch",
      label: "Switch direction",
      title: "Switch direction: burn wNIM to get NIM back",
    },
    id: null,
    announcement: "",
    busy: false,
    nimiq: {
      account: {
        name: "Savings",
        address: "NQ07\u00a0K3TB\u00a0…\u00a0T2GY",
        text: "Savings, NQ07\u00a0K3TB\u00a0…\u00a0T2GY",
        title: `Savings, ${SAVINGS}`,
        balance: "48,250.5 NIM",
        hint: null,
      },
      number: {
        label: "You lock, in NIM",
        text: "12,500",
        look: "edit",
        size: "big",
        alarm: false,
        error: null,
        invalid: false,
        placeholder: null,
      },
      summary: null,
      underway: null,
      heading: null,
      strong: null,
      bold: null,
      texts: ["First approval, in the Nimiq Hub."],
      textsFirst: false,
      connects: false,
      steps: [],
      check: null,
      buttons: [{ label: "Lock NIM", look: "go", does: "lock" }],
    },
    evm: {
      account: {
        name: "MetaMask",
        address: "0x7c4E\u00a0…\u00a091aB",
        text: "MetaMask, 0x7c4E\u00a0…\u00a091aB",
        title: `MetaMask, ${METAMASK}`,
        balance: "3,000 wNIM and 2.4183 POL for gas",
        hint: "Switch accounts in MetaMask. This page follows.",
      },
      number: {
        label: "You receive, in wNIM",
        text: "12,500",
        look: "plain",
        size: "small",
        alarm: false,
        error: null,
        invalid: false,
        placeholder: null,
      },
      summary: {
        title: "You receive 12,500 wNIM",
        account: "MetaMask, 0x7c4E\u00a0…\u00a091aB",
        text: "Second approval: mint them here.",
      },
      underway: null,
      heading: null,
      strong: null,
      bold: null,
      texts: ["Second approval, in MetaMask, once the lock has crossed. Minting costs gas."],
      textsFirst: false,
      connects: false,
      steps: [],
      check: null,
      buttons: [{ label: "Mint wNIM", look: "later", does: null }],
    },
    strips: [],
  });
});

test("switching the direction mirrors it and keeps the amount", () => {
  const view = transferView(input({ direction: "burn", amount: "2,500" }));
  assert.deepEqual([view.state, view.lean, view.active], ["new", "evm", "evm"]);
  assert.deepEqual(view.border, {
    kind: "switch",
    label: "Switch direction",
    title: "Switch direction: lock NIM to get wNIM on Polygon",
  });
  assert.deepEqual(side(view, "evm"), ["You burn, in wNIM", "edit", "big"]);
  assert.deepEqual(side(view, "nimiq"), ["You receive, in NIM", "plain", "small"]);
  assert.deepEqual(labels(view, "evm"), ["go: Burn wNIM"]);
  assert.deepEqual(effects(view, "evm"), ["burn"]);
  assert.deepEqual(labels(view, "nimiq"), ["later: Release NIM"]);
  assert.deepEqual(effects(view, "nimiq"), [null]);
  assert.deepEqual(view.evm.texts, ["First approval, in MetaMask. Burning costs gas."]);
  assert.deepEqual(view.nimiq.texts, [
    "Second approval, in the Nimiq Hub, once the burn has crossed.",
  ]);
  assert.deepEqual(view.nimiq.summary, {
    title: "You receive 2,500 NIM",
    account: "Savings, NQ07\u00a0K3TB\u00a0…\u00a0T2GY",
    text: "Second approval: release them here.",
  });
  assert.equal(view.evm.summary, null);

  for (const amount of ["12,500", "0.5", "", "1,5"]) {
    for (const direction of ["lock", "burn"] as const) {
      const { nimiq, evm } = transferView(input({ direction, amount }));
      assert.deepEqual([nimiq.number.text, evm.number.text], [amount, amount], direction);
    }
  }
});

test("the field keeps what is typed, and the other side groups it", () => {
  const view = transferView(input({ amount: "12500.50" }));
  assert.equal(view.nimiq.number.text, "12500.50");
  assert.equal(view.evm.number.text, "12,500.50");
  assert.equal(view.evm.summary!.title, "You receive 12,500.50 wNIM");
});

test("a burn's text is shorter on a phone", () => {
  const view = transferView(input({ direction: "burn", amount: "2,500", phone: true }));
  assert.deepEqual(view.evm.texts, ["First approval, in MetaMask. Costs gas."]);
});

// ── The amount ───────────────────────────────────────────────────────

test("a phone names no amount that cannot be sent, as HP-amount", () => {
  const view = transferView(input({ direction: "burn", phone: true, touched: true }));
  assert.deepEqual(view.nimiq.summary, {
    title: "You receive NIM",
    account: "Savings, NQ07\u00a0K3TB\u00a0…\u00a0T2GY",
    text: "",
  });
  // Too much shows at once. Anything else waits until it may show.
  const typing = transferView(input({ direction: "burn", phone: true }));
  assert.equal(typing.nimiq.summary!.text, "");
  const half = transferView(input({ direction: "burn", phone: true, amount: "1," }));
  assert.equal(half.nimiq.summary!.text, "Second approval: release them here.");
});

// ── Connecting ───────────────────────────────────────────────────────

test("nobody is connected: the bridge is explained, once", () => {
  const view = transferView(input({ session: NOBODY, balances: {}, welcomed: false }));
  assert.deepEqual([view.state, view.lean, view.active], ["welcome", "even", "both"]);
  assert.deepEqual(view.border, { kind: "both", label: "Both ways" });
  assert.deepEqual(side(view, "nimiq"), ["You lock NIM on Nimiq", "plain", "mid"]);
  assert.equal(view.nimiq.number.text, "1 NIM");
  assert.deepEqual(side(view, "evm"), [
    "You get the same in wNIM. Burn it to go back.",
    "plain",
    "mid",
  ]);
  assert.equal(view.evm.number.text, "1 wNIM");
  assert.deepEqual([view.nimiq.account, view.evm.account], [null, null]);
  assert.deepEqual(labels(view, "nimiq"), ["go: Connect Nimiq Hub"]);
  assert.deepEqual(effects(view, "nimiq"), ["connect-nimiq"]);
  assert.deepEqual(view.nimiq.texts, ["Choose the account you send from or receive on."]);
  assert.deepEqual(labels(view, "evm"), ["go: Connect MetaMask"]);
  assert.deepEqual(effects(view, "evm"), ["connect-evm"]);
  assert.deepEqual(view.evm.texts, ["It pays the gas on Polygon and holds your wNIM."]);
  assert.deepEqual([view.nimiq.textsFirst, view.evm.textsFirst], [false, false]);

  const again = transferView(input({ session: NOBODY, balances: {} }));
  assert.deepEqual([again.state, again.lean, again.border.kind], ["new", "nimiq", "switch"]);
  assert.deepEqual(labels(again, "nimiq"), ["go: Connect Nimiq Hub"]);
  assert.deepEqual(labels(again, "evm"), ["go: Connect MetaMask"]);
});

test("the first visit on a phone, as FP1-first", () => {
  const view = transferView(input({ session: NOBODY, balances: {}, welcomed: false, phone: true }));
  assert.deepEqual(view.nimiq.summary, {
    title: "1 NIM locked on Nimiq is 1 wNIM on Polygon",
    account: null,
    text: "Burn it to get your NIM back.",
  });
  assert.equal(view.evm.summary, null);
  assert.deepEqual(view.nimiq.texts, ["Choose the account you send from or receive on."]);
  assert.deepEqual(view.evm.texts, ["Pays the gas and holds your wNIM."]);
  assert.deepEqual([view.nimiq.textsFirst, view.evm.textsFirst], [true, true]);
});

test("the first visit, with one side connected: that side asks for nothing", () => {
  const view = transferView(input({ session: NO_EVM, welcomed: false }));
  assert.equal(view.state, "welcome");
  assert.equal(view.nimiq.account!.text, "Savings, NQ07\u00a0K3TB\u00a0…\u00a0T2GY");
  assert.deepEqual([view.nimiq.buttons, view.nimiq.texts], [[], []]);
  assert.deepEqual(labels(view, "evm"), ["go: Connect MetaMask"]);
  // Both are, so there is nothing left to explain.
  assert.equal(transferView(input({ welcomed: false })).state, "new");
});

test("several wallets, none, and none on a phone", () => {
  const visit = { session: NOBODY, balances: {}, welcomed: false };
  const several = transferView(
    input({
      ...visit,
      wallets: [
        { id: "io.metamask", name: "MetaMask" },
        { id: "io.rabby", name: "Rabby" },
        { id: "com.coinbase.wallet", name: "Coinbase Wallet" },
      ],
    }),
  );
  assert.deepEqual(several.evm.buttons, [
    { label: "Connect MetaMask", look: "go", does: "connect-evm", id: "io.metamask" },
    { label: "Connect Rabby", look: "go", does: "connect-evm", id: "io.rabby" },
    {
      label: "Connect Coinbase Wallet",
      look: "go",
      does: "connect-evm",
      id: "com.coinbase.wallet",
    },
  ]);
  assert.deepEqual(several.evm.texts, ["It pays the gas on Polygon and holds your wNIM."]);

  const none = transferView(input({ ...visit, wallets: [] }));
  assert.deepEqual(labels(none, "evm"), ["go: Get MetaMask", "plain: Reload"]);
  assert.deepEqual(effects(none, "evm"), ["https://metamask.io/download/", "reload"]);
  assert.deepEqual(none.evm.texts, [
    "This browser has no wallet for Polygon. MetaMask or a similar one works. " +
      "Reload this page once it is installed.",
  ]);

  const phone = transferView(input({ ...visit, wallets: [], phone: true }));
  assert.deepEqual(labels(phone, "evm"), [
    "go: Open in MetaMask",
    "outline: Copy link for another wallet",
  ]);
  assert.deepEqual(effects(phone, "evm"), [
    "https://metamask.app.link/dapp/bridge.example:8090/",
    // As it is: also without TLS, where somebody runs it for themselves.
    "http://bridge.example:8090/",
  ]);
  assert.deepEqual(phone.evm.texts, [
    "This browser has no EVM wallet. Open this page in your wallet’s app to go on.",
  ]);
  assert.equal(phone.evm.textsFirst, true);

  // Held sideways it has the words and the order of a wide page, but still no wallet to install.
  const sideways = transferView(input({ ...visit, wallets: [], mobile: true }));
  assert.deepEqual(
    [labels(sideways, "evm"), effects(sideways, "evm")],
    [labels(phone, "evm"), effects(phone, "evm")],
  );
  assert.deepEqual([sideways.evm.texts, sideways.evm.textsFirst], [phone.evm.texts, false]);
  // The order changes as the phone is turned, so it is left to the styles.
  assert.deepEqual([phone.evm.connects, sideways.evm.connects], [true, true]);
  assert.deepEqual(sideways.nimiq, transferView(input(visit)).nimiq);
});

test("a disconnected side asks where its button would be", () => {
  const view = transferView(input({ session: NO_NIMIQ }));
  assert.deepEqual([view.state, view.lean], ["new", "nimiq"]);
  assert.equal(view.nimiq.account, null);
  assert.deepEqual(side(view, "nimiq"), ["You lock, in NIM", "edit", "big"]);
  assert.deepEqual(labels(view, "nimiq"), ["go: Connect Nimiq Hub"]);
  assert.deepEqual(view.nimiq.texts, ["Choose the account you send from or receive on."]);
  assert.deepEqual(view.evm, transferView(input()).evm);
});

test("a transfer cannot start before the other side is connected", () => {
  const lock = transferView(input({ session: NO_EVM }));
  assert.deepEqual(labels(lock, "nimiq"), ["later: Lock NIM"]);
  assert.deepEqual(effects(lock, "nimiq"), [null]);
  assert.deepEqual(lock.nimiq.texts, ["Connect your EVM wallet first."]);
  assert.equal(lock.evm.account, null);
  assert.deepEqual(labels(lock, "evm"), ["go: Connect MetaMask"]);
  // A phone has the words of the Connect button there instead.
  assert.deepEqual(lock.evm.summary, {
    title: "You receive 12,500 wNIM",
    account: null,
    text: null,
  });

  const burn = transferView(input({ direction: "burn", amount: "2,500", session: NO_NIMIQ }));
  assert.deepEqual(labels(burn, "evm"), ["later: Burn wNIM"]);
  assert.deepEqual(burn.evm.texts, ["Connect the Nimiq Hub first."]);
  assert.deepEqual(labels(burn, "nimiq"), ["go: Connect Nimiq Hub"]);
});

test("while a side is being connected, its wallet is waited for", () => {
  const nimiq = transferView(input({ session: NOBODY, busy: { during: "connect-nimiq" } }));
  assert.deepEqual(nimiq.nimiq.buttons, [
    { label: "Waiting for the Nimiq Hub…", look: "waiting", does: null },
  ]);
  assert.deepEqual(labels(nimiq, "evm"), ["go: Connect MetaMask"]);
  const evm = transferView(input({ session: NOBODY, busy: { during: "connect-evm" } }));
  assert.deepEqual(labels(evm, "evm"), ["waiting: Waiting for your EVM wallet…"]);
});

test("a wallet that took its account away leaves nothing behind", () => {
  // The wallet's name stays in the session then, and its last balances may.
  const session = { ...CONNECTED, evm: null };
  const problem = {
    during: "connect-evm",
    code: "evm-declined",
    message: "",
    maybeSent: false,
  } as const;
  const view = transferView(input({ session, balances: NO_GAS, problem }));
  assert.equal(view.evm.account, null);
  assert.equal(view.evm.number.error, null);
  assert.deepEqual(view.evm.texts, ["You declined it in your EVM wallet."]);
  assert.deepEqual(labels(view, "evm"), ["go: Connect MetaMask"]);
});

test("an account without a name is its address", () => {
  const nimiq = { address: SAVINGS, label: "" };
  const view = transferView(input({ session: { ...UNNAMED, nimiq } }));
  assert.equal(view.nimiq.account!.text, "NQ07\u00a0K3TB\u00a0…\u00a0T2GY");
  assert.equal(view.evm.account!.text, "0x7c4E\u00a0…\u00a091aB");
  assert.deepEqual([view.nimiq.account!.name, view.evm.account!.name], [null, null]);
  assert.equal(view.nimiq.account!.address, view.nimiq.account!.text);
  assert.equal(view.nimiq.account!.title, SAVINGS);
  assert.equal(view.evm.account!.title, METAMASK);
  assert.equal(view.evm.account!.hint, "Switch accounts in your EVM wallet. This page follows.");
});

test("the field is wrong only if the amount is, whatever else the red line says", () => {
  const rows: [Partial<Input>, boolean][] = [
    [{ amount: "x" }, false],
    [{ amount: "x", touched: true }, true],
    [{ amount: "x", touched: true, health: ATTENTION }, true],
    [{ touched: true }, false],
    [{ touched: true, health: ATTENTION }, false],
    [{ direction: "burn", amount: "1", touched: true, balances: NO_GAS }, false],
  ];
  for (const [known, invalid] of rows) {
    const view = transferView(input(known));
    const { sent, received } =
      known.direction === "burn"
        ? { sent: view.evm, received: view.nimiq }
        : { sent: view.nimiq, received: view.evm };
    assert.equal(sent.number.invalid, invalid, JSON.stringify(known));
    assert.equal(received.number.invalid, false);
  }
});

test("without an amount both sides show a zero that is none", () => {
  const zeros = (known: Partial<Input>) => {
    const { nimiq, evm } = transferView(input(known));
    return [nimiq, evm].map(({ number }) => [number.text, number.placeholder]);
  };
  for (const direction of ["lock", "burn"] as const) {
    assert.deepEqual(zeros({ direction, amount: "" }), [
      ["", "0"],
      ["", "0"],
    ]);
    assert.deepEqual(zeros({ direction, amount: "5" }), [
      ["5", null],
      ["5", null],
    ]);
  }
});

test("a screen reader hears that a wallet is asked, and that nothing came of it", () => {
  const heard = (known: Partial<Input>) => transferView(input(known)).announcement;
  assert.equal(heard({}), "");
  assert.equal(heard({ session: NOBODY, welcomed: false }), "");
  assert.equal(heard({ busy: { during: "lock" } }), "Waiting for the Nimiq Hub…");
  const closed = { during: "lock", code: "hub-closed", message: "", maybeSent: false } as const;
  assert.equal(
    heard({ problem: closed }),
    "Nothing was locked. You closed the Nimiq Hub before signing.",
  );
  // A heading is not an answer.
  assert.equal(heard({ foreign: [strangersLock()] }), "");
});

// ── Asking a wallet ──────────────────────────────────────────────────

test("a wallet is being asked", () => {
  const lock = transferView(input({ busy: { during: "lock" } }));
  assert.deepEqual([lock.state, lock.lean, lock.active], ["waiting", "nimiq", "nimiq"]);
  assert.deepEqual(lock.border, { kind: "to-evm", label: "To Polygon" });
  assert.deepEqual(side(lock, "nimiq"), ["You lock, in NIM", "plain", "big"]);
  assert.deepEqual(side(lock, "evm"), ["You receive, in wNIM", "plain", "small"]);
  assert.deepEqual(labels(lock, "nimiq"), ["waiting: Waiting for the Nimiq Hub…"]);
  assert.deepEqual(effects(lock, "nimiq"), [null]);
  assert.deepEqual(lock.nimiq.texts, [
    "Approve the lock in the Hub’s window. Close that window to cancel.",
  ]);
  assert.deepEqual(lock.evm, transferView(input()).evm);

  const burn = transferView(input({ direction: "burn", amount: "2500", busy: { during: "burn" } }));
  assert.deepEqual([burn.state, burn.lean, burn.active], ["waiting", "evm", "evm"]);
  assert.deepEqual(burn.border, { kind: "to-nimiq", label: "To Nimiq" });
  assert.deepEqual(side(burn, "evm"), ["You burn, in wNIM", "plain", "big"]);
  assert.equal(burn.evm.number.text, "2,500");
  assert.deepEqual(labels(burn, "evm"), ["waiting: Waiting for MetaMask…"]);
  assert.deepEqual(burn.evm.texts, ["Approve the burn in MetaMask. Decline it there to cancel."]);
  assert.deepEqual(labels(burn, "nimiq"), ["later: Release NIM"]);

  // Until the server has prepared it, the wallet is not asked yet.
  const preparing = transferView(
    input({ direction: "burn", amount: "2500", busy: { during: "burn", preparing: true } }),
  );
  assert.equal(preparing.state, "waiting");
  assert.deepEqual(labels(preparing, "evm"), ["loading: Preparing…"]);
  assert.deepEqual(preparing.evm.texts, []);
  assert.match(preparing.announcement, /^Preparing…/);
});

test("the page knows that a wallet is asked, whatever for", () => {
  assert.equal(transferView(input()).busy, false);
  const during = Object.keys(DURING) as During[];
  for (const one of during) {
    for (const direction of ["lock", "burn"] as const) {
      assert.equal(transferView(input({ direction, busy: { during: one } })).busy, true, one);
    }
  }
  const visit = { session: NOBODY, balances: {}, welcomed: false };
  assert.equal(transferView(input(visit)).busy, false);
  assert.equal(transferView(input({ ...visit, busy: { during: "connect-evm" } })).busy, true);
});

test("nothing else can be started while a wallet is asked", () => {
  for (const during of ["burn", "find", "connect-evm", "mint"] as const) {
    const view = transferView(input({ busy: { during } }));
    assert.equal(view.state, "new", during);
    assert.deepEqual(view.nimiq.buttons, [{ label: "Lock NIM", look: "later", does: null }]);
  }
});

// ── What the wallet answered ─────────────────────────────────────────

test("a blocked window, in the words for a phone", () => {
  const problem = { during: "lock", code: "hub-blocked", message: "", maybeSent: false } as const;
  assert.deepEqual(transferView(input({ phone: true, problem })).nimiq.texts, [
    "Allow pop-ups for this page, then lock again. Nothing was locked.",
  ]);
});

test("connecting did not work", () => {
  const rows: [WalletCode | null, During, string | null, string][] = [
    ["hub-closed", "connect-nimiq", null, "You closed the Nimiq Hub before choosing an account."],
    [
      "hub-blocked",
      "connect-nimiq",
      HUB_BLOCKED,
      "Allow pop-ups for this page, then click\u00a0again.",
    ],
    ["evm-declined", "connect-evm", null, "You declined it in your EVM wallet."],
    [
      "evm-busy",
      "connect-evm",
      "Your EVM wallet is already asking you something",
      "Open it to answer.",
    ],
    [
      "evm-unauthorized",
      "connect-evm",
      "Your EVM wallet refused it",
      "Try disconnecting and reconnecting your EVM wallet.",
    ],
    [null, "connect-evm", ELSE, "It broke."],
  ];
  for (const [code, during, error, text] of rows) {
    const at = during === "connect-nimiq" ? "nimiq" : "evm";
    for (const welcomed of [true, false]) {
      const problem = { during, code, message: "It broke.", maybeSent: false };
      const view = transferView(input({ session: NOBODY, balances: {}, welcomed, problem }));
      const name = `${code} in ${view.state}`;
      assert.deepEqual(view[at].number.error, error && alarm(error), name);
      assert.deepEqual(view[at].texts, [text], name);
      assert.equal(view[at].buttons.length, 1, name);
    }
  }
});

test("a problem is not shown where it does not belong", () => {
  const elsewhere = [
    ["burn", "lock"],
    ["lock", "burn"],
    ["mint", "lock"],
    ["release", "burn"],
    ["resend", "lock"],
  ] as const;
  for (const [during, direction] of elsewhere) {
    const problem = { during, code: null, message: "The server said no.", maybeSent: false };
    assert.deepEqual(
      transferView(input({ direction, problem })),
      transferView(input({ direction })),
      `${during} at a new ${direction}`,
    );
  }
});

// ── The wallet's network ─────────────────────────────────────────────

test("a wallet on another network is switched before it burns or mints", () => {
  const session = WRONG_NETWORK;
  const burning = input({ direction: "burn", amount: "2,500", session });
  const burn = transferView(burning);
  assert.deepEqual(burn.evm.number.error, alarm(OTHER_NETWORK));
  assert.deepEqual(burn.evm.texts, ["The bridge is on Polygon."]);
  assert.deepEqual(labels(burn, "evm"), ["go: Switch to Polygon", "later: Burn wNIM"]);
  assert.deepEqual(effects(burn, "evm"), ["switch-evm", null]);
  assert.equal(burn.nimiq.number.error, null);

  // Locking asks no EVM wallet. Minting will, so a phone shows why where the account would be.
  const lock = transferView(input({ session }));
  assert.deepEqual(labels(lock, "nimiq"), ["go: Lock NIM"]);
  assert.deepEqual(lock.evm.number.error, alarm(OTHER_NETWORK));
  assert.deepEqual(labels(lock, "evm"), ["go: Switch to Polygon", "later: Mint wNIM"]);
  assert.equal(lock.evm.summary!.text, null);

  const switching = transferView({ ...burning, busy: { during: "switch-evm" } });
  assert.deepEqual(labels(switching, "evm"), [
    "waiting: Waiting for MetaMask…",
    "later: Burn wNIM",
  ]);
  const problem = { during: "switch-evm", message: "", maybeSent: false } as const;
  const declined = transferView({ ...burning, problem: { ...problem, code: "evm-declined" } });
  assert.deepEqual(declined.evm.texts, [
    "The bridge is on Polygon.",
    "You declined it in MetaMask.",
  ]);

  // Once it is back, nothing of that is left.
  const back = transferView({ ...burning, session: CONNECTED });
  assert.deepEqual(labels(back, "evm"), ["go: Burn wNIM"]);
  assert.equal(back.evm.number.error, null);
});

// ── Gas ──────────────────────────────────────────────────────────────

test("no gas: locking works, burning does not", () => {
  const lock = transferView(input({ balances: NO_GAS }));
  assert.equal(lock.evm.account!.balance, "3,000 wNIM, no POL for gas");
  assert.deepEqual(lock.evm.number.error, alarm("You need POL to mint"));
  assert.deepEqual(lock.evm.texts, [
    "This account has no POL for gas. You can lock now and add POL before you mint.",
  ]);
  assert.deepEqual(lock.evm.summary, {
    title: "You receive 12,500 wNIM",
    account: "MetaMask, 0x7c4E\u00a0…\u00a091aB",
    text: null,
  });
  assert.deepEqual(labels(lock, "evm"), ["later: Mint wNIM"]);
  assert.deepEqual(labels(lock, "nimiq"), ["go: Lock NIM"]);
  assert.deepEqual(lock.nimiq.texts, ["First approval, in the Nimiq Hub."]);

  const burn = transferView(input({ direction: "burn", amount: "2,500", balances: NO_GAS }));
  assert.deepEqual(burn.evm.number.error, alarm("You need POL to burn"));
  assert.deepEqual(burn.evm.texts, ["This account has no POL for gas. Add some before you burn."]);
  assert.deepEqual(burn.evm.buttons, [{ label: "Burn wNIM", look: "later", does: null }]);
  assert.equal(burn.nimiq.number.error, null);

  const ethereum = input({ config: ETHEREUM, balances: NO_GAS });
  assert.deepEqual(transferView(ethereum).evm.number.error, alarm("You need ETH to mint"));
  assert.deepEqual(transferView(ethereum).evm.texts, [
    "This account has no ETH for gas. You can lock now and add ETH before you mint.",
  ]);
  assert.deepEqual(
    transferView({ ...ethereum, direction: "burn", amount: "2,500" }).evm.number.error,
    alarm("You need ETH to burn"),
  );

  // One wei is some gas, and an unknown balance is no reason to warn.
  for (const native_wei of ["1", undefined]) {
    const balances = { ...input().balances, native_wei };
    assert.equal(transferView(input({ balances })).evm.number.error, null);
  }
});

// ── The bridge ───────────────────────────────────────────────────────

const HAVE_TO_WAIT = "New transfers have to wait.";

const FIRST = {
  lock: "First approval, in the Nimiq Hub.",
  burn: "First approval, in MetaMask. Burning costs gas.",
};

test("the bridge needs attention, or is not ready", () => {
  const seeWhy = (text: string) => ({ text: `${text} See why`, link: "status" });
  for (const [direction, at, button] of [
    ["lock", "nimiq", "Lock NIM"],
    ["burn", "evm", "Burn wNIM"],
  ] as const) {
    const fresh = input({ direction, amount: "2,500", touched: true });
    const first = FIRST[direction];
    const go = [{ label: button, look: "go", does: direction }];
    const later = [{ label: button, look: "later", does: null }];
    for (const [health, line, texts, buttons] of [
      [ATTENTION, WAIT, [first], go],
      [READING, HAVE_TO_WAIT, [first], later],
      // Whatever the level, the server refuses while it reads.
      [{ level: "ok", reading: true }, HAVE_TO_WAIT, [first], later],
      [{ level: "down", reading: true }, HAVE_TO_WAIT, [first], later],
      [BOTH, HAVE_TO_WAIT, [WAIT, first], later],
    ] as const) {
      const name = `${direction}, ${JSON.stringify(health)}`;
      const view = transferView({ ...fresh, health });
      assert.deepEqual(view[at].number.error, seeWhy(line), name);
      assert.deepEqual(view[at].texts, texts, name);
      assert.deepEqual(view[at].buttons, buttons, name);
    }
    for (const health of [
      null,
      { level: "ok", reading: false },
      { level: "delayed", reading: false },
      { level: "down", reading: false },
    ] as const) {
      const view = transferView({ ...fresh, health });
      assert.equal(view[at].number.error, null, health?.level);
      assert.deepEqual(view[at].texts, [first], health?.level);
      assert.deepEqual(view[at].buttons, go, health?.level);
    }
  }
});

test("an amount that is wrong does not swallow what the bridge has to say", () => {
  const wrong = { touched: true, amount: "1,5" } as const;
  const line = alarm("Enter an amount with up to 5 decimals.");
  const choose = "Choose the account you send from or receive on.";
  const pays = "It pays the gas on Polygon and holds your wNIM.";
  for (const [health, warnings] of [
    [ATTENTION, [WAIT]],
    [READING, [HAVE_TO_WAIT]],
    [BOTH, [HAVE_TO_WAIT, WAIT]],
  ] as const) {
    const name = JSON.stringify(health);
    const lock = input({ ...wrong, health });
    const burn = input({ ...wrong, health, direction: "burn" });
    for (const [view, at, texts] of [
      [transferView(lock), "nimiq", [...warnings, FIRST.lock]],
      [transferView(burn), "evm", [...warnings, FIRST.burn]],
      // A side that is not connected, and one that waits for the other.
      [transferView({ ...lock, session: NO_NIMIQ }), "nimiq", [...warnings, choose]],
      [transferView({ ...burn, session: NO_EVM }), "evm", [...warnings, pays]],
      [
        transferView({ ...lock, session: NO_EVM }),
        "nimiq",
        [...warnings, "Connect your EVM wallet first."],
      ],
      [
        transferView({ ...burn, session: NO_EVM, wallets: [], mobile: true, phone: true }),
        "evm",
        [
          ...warnings,
          "This browser has no EVM wallet. Open this page in your wallet’s app to go on.",
        ],
      ],
    ] as const) {
      assert.deepEqual(view[at].number.error, line, name);
      assert.deepEqual(view[at].texts, texts, name);
    }
  }
});

test("the warning of the bridge is never replaced by an answer, and neither is lost", () => {
  const blocked = { during: "lock", code: "hub-blocked", message: "", maybeSent: false } as const;
  const below = [
    "Your browser blocked the Nimiq Hub.",
    "Allow pop-ups for this page, then click\u00a0again. Nothing was locked.",
  ];
  const amount = "Enter an amount with up to 5 decimals.";
  const wrong = { touched: true, amount: "1,5" } as const;
  for (const [changes, line, texts] of [
    [{ health: ATTENTION }, `${WAIT} See why`, below],
    [{ health: READING }, `${HAVE_TO_WAIT} See why`, below],
    [{ health: BOTH }, `${HAVE_TO_WAIT} See why`, [WAIT, ...below]],
    [wrong, amount, below],
    [{ ...wrong, health: ATTENTION }, amount, [WAIT, ...below]],
    [{ ...wrong, health: BOTH }, amount, [HAVE_TO_WAIT, WAIT, ...below]],
  ] as const) {
    const view = transferView(input({ ...changes, problem: blocked }));
    assert.equal(view.nimiq.number.error!.text, line);
    assert.deepEqual(view.nimiq.texts, texts, line);
  }
});

test("the bold start of an answer stays where it is read", () => {
  const closed = { during: "lock", code: "hub-closed", message: "", maybeSent: false } as const;
  // The answer has no line of its own, so the warning leaves it as it is.
  const warned = transferView(input({ health: ATTENTION, problem: closed }));
  assert.equal(warned.nimiq.number.error!.text, "Wait before you transfer. See why");
  assert.equal(warned.nimiq.strong, "Nothing was locked.");
  assert.deepEqual(warned.nimiq.texts, ["You closed the Nimiq Hub before signing."]);

  // Behind another text it is no start any more, and goes back to its sentence.
  const later = transferView(
    input({ health: ATTENTION, problem: closed, touched: true, amount: "1,5" }),
  );
  assert.equal(later.nimiq.strong, null);
  assert.deepEqual(later.nimiq.texts, [
    "Wait before you transfer.",
    "Nothing was locked. You closed the Nimiq Hub before signing.",
  ]);
  const declined = { during: "burn", code: "evm-declined", message: "", maybeSent: false } as const;
  const burn = transferView(
    input({ direction: "burn", amount: "2,500", balances: NO_GAS, problem: declined }),
  );
  assert.equal(burn.evm.strong, null);
  assert.deepEqual(burn.evm.texts, [
    "This account has no POL for gas. Add some before you burn.",
    "Nothing was burned. You declined it in MetaMask.",
  ]);
});

test("a burn without gas, with more that is wrong", () => {
  const burn = { direction: "burn", amount: "2,500", balances: NO_GAS } as const;
  const noGas = "This account has no POL for gas. Add some before you burn.";
  const problem = { during: "burn", code: null, message: "It broke.", maybeSent: false } as const;
  for (const [health, line, warnings] of [
    [ATTENTION, "Wait before you transfer. See why", []],
    [READING, "New transfers have to wait. See why", []],
    [BOTH, "New transfers have to wait. See why", [WAIT]],
  ] as const) {
    const view = transferView(input({ ...burn, health }));
    assert.equal(view.evm.number.error!.text, line);
    assert.deepEqual(view.evm.texts, [...warnings, "You need POL to burn.", noGas], line);
    assert.deepEqual(labels(view, "evm"), ["later: Burn wNIM"], line);
    assert.deepEqual(transferView(input({ ...burn, health, problem })).evm.texts, [
      ...warnings,
      "You need POL to burn.",
      noGas,
      "That did not work.",
      "It broke.",
    ]);
  }
  const answered = transferView(input({ ...burn, problem }));
  assert.equal(answered.evm.number.error!.text, "You need POL to burn");
  assert.deepEqual(answered.evm.texts, [noGas, "That did not work.", "It broke."]);

  const alone = { ...burn, session: NO_NIMIQ, problem };
  assert.deepEqual(transferView(input(alone)).evm.texts, [
    "Connect the Nimiq Hub first.",
    noGas,
    "That did not work.",
    "It broke.",
  ]);
  assert.deepEqual(transferView(input({ ...alone, health: BOTH })).evm.texts, [
    WAIT,
    "Connect the Nimiq Hub first.",
    "You need POL to burn.",
    noGas,
    "That did not work.",
    "It broke.",
  ]);
});

test("an answer keeps its words on a side that is not connected, or receives", () => {
  const blocked = {
    during: "connect-nimiq",
    code: "hub-blocked",
    message: "",
    maybeSent: false,
  } as const;
  const off = transferView(input({ session: NO_NIMIQ, health: ATTENTION, problem: blocked }));
  assert.equal(off.nimiq.number.error!.text, "Wait before you transfer. See why");
  assert.deepEqual(off.nimiq.texts, [
    "Your browser blocked the Nimiq Hub.",
    "Allow pop-ups for this page, then click\u00a0again.",
  ]);

  // The missing gas has the line on the side that receives, too.
  const problem = {
    during: "find",
    code: null,
    message: "It is redeemed already.",
    maybeSent: false,
  } as const;
  const gone = transferView(input({ balances: NO_GAS, problem }));
  assert.equal(gone.evm.number.error!.text, "You need POL to mint");
  assert.deepEqual(gone.evm.texts, [
    "This account has no POL for gas. You can lock now and add POL before you mint.",
    "That did not work.",
    "It is redeemed already.",
  ]);
  const there = transferView(input({ balances: NO_GAS, problem, foreign: [strangersLock()] }));
  assert.equal(there.evm.number.error!.text, "You need POL to mint");
  assert.deepEqual(there.evm.texts, [
    "To keep them, mint them first. That costs gas. " +
      "If you lock more NIM before that, you give them up for good.",
    "That did not work.",
    "It is redeemed already.",
  ]);

  // On the first visit the connected side has no button, but may be asked for another account.
  const other = {
    during: "connect-nimiq",
    code: "hub-closed",
    message: "",
    maybeSent: false,
  } as const;
  const welcome = transferView(input({ session: NO_EVM, welcomed: false, problem: other }));
  assert.equal(welcome.state, "welcome");
  assert.deepEqual(welcome.nimiq.texts, ["You closed the Nimiq Hub before choosing an account."]);

  // The wallet went away after it was asked.
  const lost = {
    during: "connect-evm",
    code: null,
    message: "It broke.",
    maybeSent: false,
  } as const;
  const none = transferView(input({ session: NO_EVM, wallets: [], problem: lost }));
  assert.equal(none.evm.number.error!.text, "That did not work");
  assert.deepEqual(none.evm.texts, [
    "It broke.",
    "This browser has no wallet for Polygon. MetaMask or a similar one works. " +
      "Reload this page once it is installed.",
  ]);
});

// ── Other people's transfers ─────────────────────────────────────────

test("sent by somebody else", () => {
  const foreign = [strangersLock()];
  const view = transferView(input({ foreign }));
  assert.equal(view.state, "new");
  assert.equal(view.evm.heading, "25\u00a0NIM are waiting for you");
  assert.equal(view.evm.strong, "Sent by NQ31\u00a08V2C\u00a0…\u00a08HKE.");
  assert.deepEqual(view.evm.texts, [
    "To keep them, mint them first. That costs gas. " +
      "If you lock more NIM before that, you give them up for good.",
  ]);
  assert.equal(view.evm.textsFirst, true);
  assert.equal(view.evm.summary, null);
  assert.deepEqual(view.evm.buttons, [
    { label: "Mint them first", look: "outline", does: "take", id: "f1".repeat(32) },
  ]);
  assert.deepEqual(view.nimiq.check, {
    label: "Give up the 25\u00a0NIM waiting for me on Polygon",
    checked: false,
    hashes: ["f1".repeat(32)],
  });
  assert.deepEqual(view.nimiq.buttons, [{ label: "Lock NIM", look: "later", does: null }]);
  assert.deepEqual(view.nimiq.texts, ["First approval, in the Nimiq Hub."]);
  // A phone has no room for that, but for all that is wrong.
  const phone = (known: Partial<Input>) => transferView(input({ foreign, phone: true, ...known }));
  assert.deepEqual(phone({}).nimiq.texts, []);
  const warned = phone({ amount: "x", touched: true, health: ATTENTION });
  assert.deepEqual(warned.nimiq.texts, [WAIT]);
  assert.deepEqual(view.strips, []);

  const accepted = transferView(input({ foreign, accepted: ["f1".repeat(32)] }));
  assert.equal(accepted.nimiq.check!.checked, true);
  assert.deepEqual(labels(accepted, "nimiq"), ["go: Lock NIM"]);
  assert.deepEqual(effects(accepted, "nimiq"), ["lock"]);
});

test("giving up a transfer is agreed to for that transfer only", () => {
  const lock = strangersLock({ tx_hash: "a" });
  const burn = strangersBurn({ tx_hash: "b" });
  const look = (changes: Partial<Input>) => {
    const { nimiq, evm } = transferView(input({ amount: "2,500", ...changes }));
    const { check, buttons } = changes.direction === "burn" ? evm : nimiq;
    return [check?.checked, check?.hashes, buttons[0]!.look];
  };
  const foreign = [lock, burn];
  assert.deepEqual(look({ foreign, accepted: ["a"] }), [true, ["a"], "go"]);
  // The other direction is about another one.
  assert.deepEqual(look({ foreign, accepted: ["a"], direction: "burn" }), [false, ["b"], "later"]);
  assert.deepEqual(look({ foreign, accepted: ["a", "b"], direction: "burn" }), [true, ["b"], "go"]);

  // Others arrive, and with them another number on the page or another count.
  const small = strangersLock({ tx_hash: "small", amount_luna: 1 });
  const large = strangersLock({ tx_hash: "large", amount_luna: 900_000_000 });
  assert.deepEqual(look({ foreign: [lock, small], accepted: ["a"] }), [
    false,
    ["a", "small"],
    "later",
  ]);
  assert.deepEqual(look({ foreign: [lock, large], accepted: ["a"] }), [
    false,
    ["large", "a"],
    "later",
  ]);
  assert.deepEqual(look({ foreign: [large], accepted: ["a"] }), [false, ["large"], "later"]);

  // One that went away takes nothing from what was agreed to about the others.
  const accepted = ["large", "a", "small"];
  assert.deepEqual(look({ foreign: [large, lock, small], accepted }), [true, accepted, "go"]);
  assert.deepEqual(look({ foreign: [lock, small], accepted }), [true, ["a", "small"], "go"]);
  assert.deepEqual(look({ accepted }), [undefined, undefined, "go"]);
});

test("burned by somebody else", () => {
  const view = transferView(
    input({ direction: "burn", amount: "2,500", foreign: [strangersBurn()] }),
  );
  assert.equal(view.nimiq.heading, "25\u00a0NIM are waiting for you");
  assert.equal(view.nimiq.strong, "Sent by 0x51D2\u00a0…\u00a007Fe.");
  assert.deepEqual(view.nimiq.texts, [
    "To keep them, release them first. " +
      "If you burn more wNIM before that, you give them up for good.",
  ]);
  assert.deepEqual(view.nimiq.buttons, [
    { label: "Release them first", look: "outline", does: "take", id: "f2".repeat(32) },
  ]);
  assert.deepEqual(view.evm.check, {
    label: "Give up the 25\u00a0NIM waiting for me on Nimiq",
    checked: false,
    hashes: ["f2".repeat(32)],
  });
  assert.deepEqual(labels(view, "evm"), ["later: Burn wNIM"]);
});

test("several strangers have the same number: the largest is shown first", () => {
  const small = strangersLock({ tx_hash: "a", amount_luna: 100_000 });
  const large = strangersLock({ tx_hash: "b", amount_luna: 123_450_000 });
  const keep =
    "To keep them, mint them first. That costs gas. " +
    "If you lock more NIM before that, you give them up for good.";

  const three = transferView(input({ foreign: [small, large, strangersLock()] }));
  assert.equal(three.evm.heading, "1,234.5\u00a0NIM are waiting for you");
  assert.deepEqual(three.evm.texts, [
    keep,
    "2 more have the same number, and only one of them can be kept.",
  ]);
  assert.equal(three.evm.buttons[0]!.id, "b");
  assert.equal(three.nimiq.check!.label, "Give up the 3 transfers waiting for me on Polygon");

  const two = transferView(input({ foreign: [small, large] }));
  assert.deepEqual(two.evm.texts, [
    keep,
    "1 more has the same number, and only one of them can be kept.",
  ]);
  assert.equal(two.nimiq.check!.label, "Give up the 2 transfers waiting for me on Polygon");
});

test("a stranger's transfer that costs the user nothing is not shown", () => {
  const plain = transferView(input());
  const later = strangersLock({ next: false, amount_luna: 900_000_000 });
  assert.deepEqual(transferView(input({ foreign: [later] })), plain);
  assert.deepEqual(transferView(input({ foreign: [strangersBurn({ next: false })] })), plain);
  // It is not counted with the others either.
  const view = transferView(input({ foreign: [later, strangersLock()] }));
  assert.equal(view.nimiq.check!.label, "Give up the 25\u00a0NIM waiting for me on Polygon");
  // While a wallet is asked, the user has decided.
  const busy = { during: "lock" } as const;
  assert.deepEqual(
    transferView(input({ foreign: [strangersLock(), strangersBurn()], busy })),
    transferView(input({ busy })),
  );
  // Nobody can be named as the one they wait for.
  const session = NO_EVM;
  assert.deepEqual(
    transferView(input({ foreign: [strangersLock(), strangersBurn()], session })),
    transferView(input({ session })),
  );
});

test("a stranger's transfer could not be taken on", () => {
  const problem = {
    during: "find",
    code: null,
    message: "It is redeemed already.",
    maybeSent: false,
  } as const;
  const there = transferView(input({ foreign: [strangersLock()], problem }));
  assert.deepEqual(there.evm.number.error, alarm("That did not work"));
  assert.deepEqual(there.evm.texts, [
    "To keep them, mint them first. That costs gas. " +
      "If you lock more NIM before that, you give them up for good.",
    "It is redeemed already.",
  ]);
  const gone = transferView(input({ problem }));
  assert.deepEqual(gone.evm.texts, ["It is redeemed already."]);
  assert.equal(gone.evm.summary!.text, null);
  assert.equal(gone.nimiq.number.error, null);
});

test("a stranger's burn is announced while the page is set to lock", () => {
  const large = strangersBurn({ tx_hash: "b", amount_luna: 123_450_000 });
  const view = transferView(input({ foreign: [strangersBurn()] }));
  assert.deepEqual(view.strips, [
    {
      id: null,
      direction: "burn",
      nimiq: { title: "25 NIM", text: "Waiting for you on Nimiq" },
      evm: { title: "25 wNIM", text: "Sent by 0x51D2\u00a0…\u00a007Fe" },
      towards: "nimiq",
      label: "Show",
    },
  ]);
  // It takes nothing from a lock.
  assert.equal(view.nimiq.check, null);
  assert.deepEqual(labels(view, "nimiq"), ["go: Lock NIM"]);

  const two = transferView(input({ foreign: [strangersBurn(), large] }));
  assert.deepEqual(
    two.strips.map((strip) => strip.nimiq.title),
    ["1,234.5 NIM"],
  );

  const lock = transferView(
    input({ direction: "burn", amount: "2,500", foreign: [strangersLock()] }),
  );
  assert.deepEqual(lock.strips, [
    {
      id: null,
      direction: "lock",
      nimiq: { title: "25 NIM", text: "Sent by NQ31\u00a08V2C\u00a0…\u00a08HKE" },
      evm: { title: "25 wNIM", text: "Waiting for you on Polygon" },
      towards: "evm",
      label: "Show",
    },
  ]);

  // With an open burn of one's own, "Show" would lead to that one, so only that one has a strip.
  const records = [record({ kind: "burn" })];
  assert.deepEqual(
    transferView(input({ foreign: [strangersBurn()], records })).strips.map((strip) => strip.id),
    ["mine"],
  );
});

// ── Names ────────────────────────────────────────────────────────────

test("a wallet without a name is called your EVM wallet", () => {
  const view = (changes: Partial<Input> = {}) =>
    transferView(input({ session: UNNAMED, ...changes }));
  const burn = { direction: "burn", amount: "2,500" } as const;
  assert.deepEqual(view().evm.texts, [
    "Second approval, in your EVM wallet, once the lock has crossed. Minting costs gas.",
  ]);
  assert.deepEqual(view(burn).evm.texts, [
    "First approval, in your EVM wallet. Burning costs gas.",
  ]);
  const asked = view({ ...burn, busy: { during: "burn" } });
  assert.deepEqual(labels(asked, "evm"), ["waiting: Waiting for your EVM wallet…"]);
  assert.deepEqual(asked.evm.texts, [
    "Approve the burn in your EVM wallet. Decline it there to cancel.",
  ]);
  const problem = { during: "burn", code: "evm-network", message: "", maybeSent: false } as const;
  assert.deepEqual(
    view({ ...burn, problem }).evm.number.error,
    alarm("Your EVM wallet is on another network"),
  );
  const nameless = view({ session: NO_EVM, wallets: [{ id: "x", name: "" }] });
  assert.deepEqual(labels(nameless, "evm"), ["go: Connect your EVM wallet"]);
});

test("no word of a lock gets into a burn, and none of a burn into a lock", () => {
  // Not the first visit: that one explains both directions at once.
  const during = Object.keys(DURING) as During[];
  const codes = [...(Object.keys(CODES) as WalletCode[]), null];
  const asked: Partial<Input>[] = [
    {},
    ...during.map((one) => ({ busy: { during: one } })),
    ...during.flatMap((one) =>
      codes.flatMap((code) =>
        [false, true].map((maybeSent) => ({
          problem: { during: one, code, message: "It broke.", maybeSent },
        })),
      ),
    ),
  ];
  const several = [strangersLock(), strangersLock({ tx_hash: "a" })];
  const back = [strangersBurn(), strangersBurn({ tx_hash: "b" })];
  let seen = 0;
  for (const direction of ["lock", "burn"] as const) {
    for (const what of asked)
      for (const session of [CONNECTED, UNNAMED, NO_NIMIQ, NO_EVM, NOBODY])
        for (const balances of [input().balances, NO_GAS])
          for (const foreign of [[], [strangersLock()], [strangersBurn()], [...several, ...back]])
            for (const health of [null, ATTENTION, READING, BOTH])
              for (const phone of [false, true])
                for (const config of [CONFIG, ETHEREUM]) {
                  const known = { direction, session, balances, foreign, health, phone, config };
                  const view = transferView(input({ ...what, ...known, touched: true }));
                  for (const text of wordsOf(view)) {
                    if (!FOREIGN_WORDS[direction].test(text) || isUnkept(text)) continue;
                    assert.fail(
                      `"${text}" in a ${direction}: ${JSON.stringify({ ...what, ...known })}`,
                    );
                  }
                  seen += 1;
                }
  }
  assert.ok(seen > 10_000);

  // The answers about a transfer that exists, on their own.
  for (const one of during) {
    const direction = DURING[one];
    if (!direction) continue;
    for (const code of codes) {
      for (const maybeSent of [false, true]) {
        const problem = { during: one, code, message: "It broke.", maybeSent };
        const { error, strong, text } = answerTo(input({ direction, problem }))!;
        for (const words of [error, strong, text]) {
          assert.doesNotMatch(words ?? "", FOREIGN_WORDS[direction], `${code} during ${one}`);
        }
      }
    }
  }
});

test("the chain goes by its own name, without the network", () => {
  const config = {
    ...CONFIG,
    evm: { ...CONFIG.evm, label: "Polygon Amoy", short_label: "Polygon", suffix: "Amoy" },
  };
  const texts = [
    transferView(input({ config, busy: { during: "lock" } })),
    transferView(input({ config, session: NOBODY, welcomed: false, wallets: [] })),
    transferView(input({ config, foreign: [strangersLock()] })),
  ].map((view) => JSON.stringify(view));
  for (const text of texts) {
    assert.match(text, /Polygon/);
    assert.doesNotMatch(text, /Amoy/);
  }
});
