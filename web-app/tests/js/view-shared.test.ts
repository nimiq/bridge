import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  amountError,
  answerTo,
  openIn,
  transferView,
  type During,
} from "../../frontend/src/view.ts";
import type { Input } from "../../frontend/src/view.ts";
import type { WalletCode } from "../../frontend/src/wallets.ts";
import { CONFIG, input, METAMASK, STRANGER } from "./view-fixtures.ts";
import {
  alarm,
  BUSY,
  CONNECTED,
  effects,
  ELSE,
  HUB_BLOCKED,
  NO_EVM,
  NO_NIMIQ,
  OTHER_NETWORK,
  REFUSED,
  record,
} from "./view-helpers.ts";

// ── The amount ───────────────────────────────────────────────────────

test("an amount is judged in the units of the side it leaves", () => {
  const rows = [
    ["burn", "12,500", "You have 3,000 wNIM."],
    ["burn", "3,000", null],
    ["burn", "3,000.00001", "You have 3,000 wNIM."],
    ["burn", "0", "The smallest amount is 0.00001 wNIM."],
    ["burn", "90,071,992,547.40992", "The largest amount is 90,071,992,547.40991 wNIM."],
    ["burn", "1,5", "Enter an amount with up to 5 decimals."],
    ["lock", "12,500", null],
    ["lock", "48,250.5", null],
    ["lock", "48,250.50001", "You have 48,250.5 NIM."],
    ["lock", "0", "The smallest amount is 0.00001 NIM."],
    ["lock", "90,071,992,547.40992", "The largest amount is 90,071,992,547.40991 NIM."],
    ["lock", "1,5", "Enter an amount with up to 5 decimals."],
    ["lock", "", "Enter an amount with up to 5 decimals."],
    ["lock", "0.000001", "Enter an amount with up to 5 decimals."],
  ] as const;
  for (const [direction, amount, error] of rows) {
    const name = `${direction} ${amount}`;
    const sent = direction === "lock" ? "nimiq" : "evm";
    const fresh = input({ direction, amount });
    assert.equal(amountError(fresh), error, name);
    // Too much shows while it is typed. The rest may be an amount half typed: it waits.
    const early = error && /^(You have|The largest)/.test(error) ? alarm(error) : null;
    const typing = transferView(fresh);
    assert.deepEqual(typing[sent].number.error, early, name);
    // Until it shows, it can still be pressed: that is how one finds out, and gets to the field.
    assert.deepEqual(effects(typing, sent), early ? [null] : [direction], name);
    const view = transferView({ ...fresh, touched: true });
    assert.deepEqual(view[sent].number.error, error && alarm(error), name);
    assert.deepEqual(effects(view, sent), error ? [null] : [direction], name);
  }
});

test("amounts are compared exactly, and with the limits of the bridge", () => {
  const all = { ...input().balances, nim_luna: Number.MAX_SAFE_INTEGER };
  const max = "90,071,992,547.40991";
  assert.equal(amountError(input({ amount: max, balances: all })), null);
  const config = { ...CONFIG, min_amount_luna: 150_000, max_amount_luna: 1_000_000_000 };
  assert.equal(
    amountError(input({ config, amount: "1.49999" })),
    "The smallest amount is 1.5 NIM.",
  );
  assert.equal(amountError(input({ config, amount: "1.5" })), null);
  assert.equal(
    amountError(input({ config, amount: "10,000.00001" })),
    "The largest amount is 10,000 NIM.",
  );
});

test("an unknown balance is no error, and no number", () => {
  for (const direction of ["lock", "burn"] as const) {
    const unknown = input({ direction, balances: {}, touched: true });
    assert.equal(amountError(unknown), null);
    const view = transferView(unknown);
    assert.equal(view.nimiq.account!.balance, "");
    assert.equal(view.evm.account!.balance, "");
    assert.equal(view.nimiq.number.error, null);
    assert.equal(view.evm.number.error, null);
  }
  // What is left from an account that is no longer connected does not count either.
  assert.equal(amountError(input({ amount: "50,000", session: NO_NIMIQ })), null);
});

// ── What the wallet answered ─────────────────────────────────────────

test("what the wallet answered", () => {
  const rows: [WalletCode | null, During, string | null, string, string?][] = [
    // The last one is the bold start of the text.
    // Hub closed
    [
      "hub-closed",
      "lock",
      null,
      "You canceled the Nimiq Hub before signing.",
      "Nothing was locked.",
    ],
    [
      "hub-closed",
      "release",
      null,
      "You canceled the Nimiq Hub before signing.",
      "Nothing was released.",
    ],
    // Hub's window blocked
    [
      "hub-blocked",
      "lock",
      HUB_BLOCKED,
      "Allow pop-ups for this page, then click\u00a0again. Nothing was locked.",
    ],
    [
      "hub-blocked",
      "release",
      HUB_BLOCKED,
      "Allow pop-ups for this page, then click\u00a0again. Nothing was released.",
    ],
    // The Hub was to open in place of the page, which is still there
    ["hub-unopened", "lock", "The Nimiq Hub did not open", "Try again. Nothing was locked."],
    ["hub-unopened", "release", "The Nimiq Hub did not open", "Try again. Nothing was released."],
    // Declined in the EVM wallet
    ["evm-declined", "burn", null, "You declined it in MetaMask.", "Nothing was burned."],
    ["evm-declined", "mint", null, "You declined it in MetaMask.", "Nothing was minted."],
    // Other network
    [
      "evm-network",
      "burn",
      OTHER_NETWORK,
      "Switch it to Polygon, then burn again. Nothing was burned.",
    ],
    [
      "evm-network",
      "mint",
      OTHER_NETWORK,
      "Switch it to Polygon, then mint again. Nothing was minted.",
    ],
    // Already asking
    ["evm-busy", "burn", BUSY, "Open it to answer."],
    ["evm-busy", "mint", BUSY, "Open it to answer."],
    // Refused, as its access to the account is void
    [
      "evm-unauthorized",
      "burn",
      REFUSED,
      "Try disconnecting and reconnecting MetaMask. Nothing was burned.",
    ],
    [
      "evm-unauthorized",
      "mint",
      REFUSED,
      "Try disconnecting and reconnecting MetaMask. Nothing was minted.",
    ],
    // Anything else
    [null, "lock", ELSE, "The server said no."],
    [null, "burn", ELSE, "The server said no."],
    [null, "mint", ELSE, "The server said no."],
    [null, "release", ELSE, "The server said no."],
    ["evm-account", "burn", ELSE, "The server said no."],
  ];
  for (const [code, during, error, text, strong = null] of rows) {
    const name = `${code} during ${during}`;
    const problem = { during, code, message: "The server said no.", maybeSent: false };
    const at = during === "lock" || during === "release" ? "nimiq" : "evm";
    assert.deepEqual(answerTo(input({ problem })), { at, error, strong, text }, name);

    if (during !== "lock" && during !== "burn") continue;
    const view = transferView(input({ direction: during, amount: "2,500", problem }));
    assert.equal(view.state, "new", name);
    assert.deepEqual(view[at].number.error, error && alarm(error), name);
    assert.equal(view[at].strong, strong, name);
    assert.deepEqual(view[at].texts, [text], name);
    assert.deepEqual(effects(view, at), [during], name);
  }
  assert.equal(answerTo(input()), null);
});

// ── Open transfers of one's own ──────────────────────────────────────

test("an open transfer stands in the way of a new one in its direction", () => {
  const lock = record();
  const burn = record({ id: "back", kind: "burn" });
  assert.equal(openIn("lock", [burn, lock], CONNECTED), "mine");
  assert.equal(openIn("burn", [burn, lock], CONNECTED), "back");
  assert.equal(openIn("burn", [lock], CONNECTED), null);
  for (const status of ["done", "failed", "dismissed", "contested"] as const) {
    assert.equal(openIn("lock", [record({ status })], CONNECTED), null, status);
  }
  // Its number is counted per address it goes to, however that is written.
  assert.equal(openIn("lock", [record({ evm: "0x00" })], CONNECTED), null);
  assert.equal(openIn("lock", [record({ nimiq: STRANGER })], CONNECTED), "mine");
  assert.equal(openIn("lock", [record({ evm: METAMASK.toLowerCase() })], CONNECTED), "mine");
  // Without an account there is no new one, not even for a record that lacks its address.
  assert.equal(openIn("lock", [record({ evm: undefined })], NO_EVM), null);
  assert.equal(openIn("burn", [{ ...burn, nimiq: undefined }], NO_NIMIQ), null);
});

test("an empty Nimiq account is told of the faucet, and of the wallet if that gives nothing", () => {
  const empty = { ...input().balances, nim_luna: 0 };
  const devnet = {
    ...CONFIG,
    nimiq: { ...CONFIG.nimiq, wallet_url: "https://wallet.example" },
  };
  const account = (faucet: Input["faucet"], changes: Partial<Input> = {}) =>
    transferView(input({ config: devnet, balances: empty, faucet, ...changes })).nimiq.account!;

  assert.equal(account(null).topUp, undefined);
  assert.deepEqual(account("asking").topUp, {
    text: "Getting free NIM from the faucet…",
    href: null,
  });
  assert.deepEqual(account("failed").topUp, {
    text: "Get NIM in the Nimiq Wallet",
    href: "https://wallet.example",
  });
  assert.equal(account("failed").balance, "0 NIM");
  // Without a wallet there is nowhere to send the user; with NIM, nothing to say.
  const walletless = { ...CONFIG, nimiq: { ...CONFIG.nimiq, wallet_url: null } };
  assert.equal(account("failed", { config: walletless }).topUp, undefined);
  const some = { ...empty, nim_luna: 100_000 };
  assert.equal(account("failed", { balances: some }).topUp, undefined);
  // The EVM side has no faucet.
  assert.equal(transferView(input({ faucet: "failed" })).evm.account!.topUp, undefined);
});
