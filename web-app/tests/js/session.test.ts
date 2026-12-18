import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";

import type { Balances } from "../../frontend/src/types.ts";
import {
  closePage,
  FakeProvider,
  openPage,
  SESSION_KEY,
  settle,
  type Answer,
  type Asked,
  walletError,
} from "./fakes.ts";
import { CONFIG, METAMASK, SAVINGS, STRANGER_EVM } from "./view-fixtures.ts";

afterEach(closePage);

type Page = Awaited<ReturnType<typeof openPage>>;

const NIMIQ = { address: SAVINGS, label: "Savings" };

/** What is kept of the session once the page is closed. */
function close(page: Page) {
  closePage();
  return page.storage.getItem(SESSION_KEY)!;
}

const reopen = (stored: string) => openPage({ connect: [], stored });

// ── Whether both sides were connected here once ────────────────────────

test("a session of the current page is welcomed", async () => {
  // It did not keep whether both were connected, but whoever has one of them knows the page.
  for (const kept of [
    { nimiq: NIMIQ, walletId: "injected" },
    { nimiq: NIMIQ, walletId: null },
    { nimiq: null, walletId: "injected" },
    { nimiq: null, walletId: "gone" },
  ]) {
    const page = await reopen(JSON.stringify(kept));
    assert.equal(page.session.isWelcomed(), true, JSON.stringify(kept));
    page.session.disconnectNimiq();
    page.session.disconnectEvm();
    const again = await reopen(close(page));
    assert.equal(again.session.isWelcomed(), true, JSON.stringify(kept));
    closePage();
  }
});

test("a new browser is not", async () => {
  for (const kept of [undefined, "{}", "null", "5", "no JSON", '{"nimiq":null,"walletId":null}']) {
    const page = await openPage({ connect: [], stored: kept });
    assert.equal(page.session.isWelcomed(), false, kept);
    closePage();
  }
});

test("one side is not enough to be welcomed, and both are for good", async () => {
  for (const side of ["nimiq", "evm"] as const) {
    let page = await openPage({ connect: [side] });
    assert.equal(page.session.isWelcomed(), false, side);
    // Neither on the next visit, where that side is connected still.
    page = await reopen(close(page));
    assert.equal(page.session.isWelcomed(), false, side);

    await page.session.connectNimiq();
    await page.session.connectEvm(page.choice);
    assert.equal(page.session.isWelcomed(), true, side);
    page.session.disconnectNimiq();
    page.session.disconnectEvm();
    assert.equal(page.session.isWelcomed(), true, side);
    page = await reopen(close(page));
    assert.equal(page.session.isWelcomed(), true, side);
    closePage();
  }
});

// ── Balances ───────────────────────────────────────────────────────────

const ON_EVM = { evm: METAMASK, wnim_luna: 2_000_000_000, native_wei: "3" };

test("one connected side gets its balance", async () => {
  const rows: ["nimiq" | "evm", Record<string, string>, Balances][] = [
    ["nimiq", { nimiq: SAVINGS }, { nim_luna: 1_000_000_000 }],
    ["evm", { evm: METAMASK }, ON_EVM],
  ];
  for (const [side, query, balances] of rows) {
    const page = await openPage({ connect: [side] });
    await page.session.refreshBalances();
    assert.deepEqual(
      page.server.asked.map(({ what, query: asked }) => [what, asked]),
      [["GET /api/polygon/accounts", query]],
    );
    assert.deepEqual(page.session.getBalances(), balances, side);
    closePage();
  }

  const nobody = await openPage({ connect: [] });
  await nobody.session.refreshBalances();
  assert.deepEqual(nobody.server.asked, []);
  closePage();

  const both = await openPage();
  assert.deepEqual(both.session.getBalances(), { nim_luna: 1_000_000_000, ...ON_EVM });
});

/** A server whose answers about balances wait until they are let go, in any order. */
function held(page: Page) {
  const asked: { query: Asked["query"]; answer: (answer: Answer) => Promise<void> }[] = [];
  page.server.answers["GET /api/polygon/accounts"] = ({ query }) =>
    new Promise<Answer>((resolve) => {
      const answer = async (given: Answer) => {
        resolve(given);
        await settle();
      };
      asked.push({ query, answer });
    });
  return asked;
}

test("balances of a side that changed meanwhile are dropped", async () => {
  const page = await openPage();
  const asked = held(page);
  const { session } = page;
  const old: Answer = [200, { nimiq: SAVINGS, nim_luna: 1, ...ON_EVM, wnim_luna: 2 }];
  void session.refreshBalances();

  // Another account in the EVM wallet: both sides are asked for anew, and only its own is unknown.
  page.provider.switchTo(STRANGER_EVM);
  assert.deepEqual(session.getBalances(), { nim_luna: 1_000_000_000 });
  assert.deepEqual(
    asked.map(({ query }) => query),
    [
      { nimiq: SAVINGS, evm: METAMASK },
      { nimiq: SAVINGS, evm: STRANGER_EVM },
    ],
  );
  await asked[0]!.answer(old);
  assert.deepEqual(session.getBalances(), { nim_luna: 1_000_000_000 });
  assert.equal(session.getSession().evm, STRANGER_EVM);
  const other = { evm: STRANGER_EVM, wnim_luna: 7, native_wei: "8" };
  await asked[1]!.answer([200, { nimiq: SAVINGS, nim_luna: 6, ...other }]);
  assert.deepEqual(session.getBalances(), { nim_luna: 6, ...other });

  // A side that was disconnected has none.
  void session.refreshBalances();
  session.disconnectNimiq();
  assert.deepEqual(session.getBalances(), other);
  await asked[3]!.answer([200, other]);
  await asked[2]!.answer([200, { nimiq: SAVINGS, nim_luna: 9, ...other }]);
  assert.deepEqual(session.getBalances(), other);

  // Nor has anybody once both are.
  void session.refreshBalances();
  session.disconnectEvm();
  await asked.at(-1)!.answer([200, other]);
  assert.equal(session.getBalances(), null);
  assert.equal(session.getSession().evm, null);
});

test("a late answer does not take the place of a newer one", async () => {
  for (const connect of [["nimiq", "evm"], ["nimiq"], ["evm"]] as ("nimiq" | "evm")[][]) {
    const page = await openPage({ connect });
    const asked = held(page);
    const balances = (luna: number) => ({
      ...(connect.includes("nimiq") && { nim_luna: luna }),
      ...(connect.includes("evm") && { ...ON_EVM, wnim_luna: luna }),
    });
    void page.session.refreshBalances();
    void page.session.refreshBalances();
    await asked[1]!.answer([200, balances(2)]);
    await asked[0]!.answer([200, balances(1)]);
    assert.deepEqual(page.session.getBalances(), balances(2));
    closePage();
  }
});

test("balances are asked for anew only once the last answer is there", async () => {
  const page = await openPage();
  const asked = held(page);
  const { session } = page;
  const ofBoth = (luna: number): Answer => [200, { nim_luna: luna, ...ON_EVM }];
  void session.renewBalances();
  void session.renewBalances();
  assert.equal(asked.length, 1);
  // A transfer has moved funds meanwhile. The answer that is waited for may be from before.
  void session.refreshBalances();
  assert.equal(asked.length, 2);
  await asked[0]!.answer(ofBoth(1));
  void session.renewBalances();
  assert.equal(asked.length, 2);
  await asked[1]!.answer(ofBoth(2));
  assert.deepEqual(session.getBalances(), { nim_luna: 2, ...ON_EVM });

  // One that fails is over, too.
  for (const answer of ["offline", ofBoth(3)] as Answer[]) {
    void session.renewBalances();
    await asked.at(-1)!.answer(answer);
  }
  assert.equal(asked.length, 4);
  assert.deepEqual(session.getBalances(), { nim_luna: 3, ...ON_EVM });
});

test("an answer about an account that was left meanwhile is dropped, whoever asked", async () => {
  const page = await openPage();
  const asked = held(page);
  const { session } = page;
  void session.renewBalances();
  page.provider.switchTo(STRANGER_EVM);
  const other = { evm: STRANGER_EVM, wnim_luna: 7, native_wei: "8" };
  await asked[1]!.answer([200, { nim_luna: 6, ...other }]);
  await asked[0]!.answer([200, { nim_luna: 1, ...ON_EVM }]);
  assert.deepEqual(session.getBalances(), { nim_luna: 6, ...other });
  assert.equal(session.getSession().evm, STRANGER_EVM);

  // Nobody is asked about once nobody is connected.
  session.disconnectNimiq();
  session.disconnectEvm();
  const before = asked.length;
  void session.renewBalances();
  assert.equal(asked.length, before);
  // Nor is that waited for.
  await session.connectNimiq();
  assert.equal(asked.length, before + 1);
});

test("a server that hangs does not keep the balances from being asked for again", async () => {
  const page = await openPage();
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  const { fetch } = globalThis;
  let asked = 0;
  vi.stubGlobal("fetch", (_path: string, options?: RequestInit) => {
    asked += 1;
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("Too late")));
    });
  });
  void page.session.renewBalances();
  limit.abort();
  await settle();
  vi.stubGlobal("fetch", fetch);
  page.server.answers["GET /api/polygon/accounts"] = [200, { nim_luna: 5, ...ON_EVM }];
  await page.session.renewBalances();
  assert.equal(asked, 1);
  assert.deepEqual(page.session.getBalances(), { nim_luna: 5, ...ON_EVM });
});

test("a side that comes back alone gets its balance", async () => {
  const rows: [string, object, Balances][] = [
    ["nimiq", { nimiq: NIMIQ, walletId: null }, { nim_luna: 1_000_000_000 }],
    // Its wallet is not there, or not any more.
    ["no wallet", { nimiq: NIMIQ, walletId: "gone" }, { nim_luna: 1_000_000_000 }],
    ["evm", { nimiq: null, walletId: "injected" }, ON_EVM],
    ["both", { nimiq: NIMIQ, walletId: "injected" }, { nim_luna: 1_000_000_000, ...ON_EVM }],
  ];
  for (const [name, kept, balances] of rows) {
    const page = await reopen(JSON.stringify(kept));
    assert.deepEqual(page.session.getBalances(), balances, name);
    closePage();
  }
  const nobody = await reopen(JSON.stringify({ nimiq: null, walletId: null }));
  assert.equal(nobody.session.getBalances(), null);
});

test("the Nimiq side does not wait for an EVM wallet that does not answer", async () => {
  const stored = JSON.stringify({ nimiq: NIMIQ, walletId: "injected", welcomed: true });
  const page = await openPage({ connect: [], restore: false, stored });
  const { session, provider, choice } = page;
  let answer = () => {};
  provider.user.eth_accounts = () => new Promise<void>((resolve) => (answer = resolve));
  const restoring = session.restore();
  await settle();
  assert.deepEqual(provider.asked, ["eth_accounts"]);
  assert.deepEqual(session.getSession().nimiq, NIMIQ);
  assert.deepEqual(session.getBalances(), { nim_luna: 1_000_000_000 });

  // It answers after all. What is known of the Nimiq side stays meanwhile.
  const asked = held(page);
  answer();
  await restoring;
  assert.equal(session.getSession().evm, METAMASK);
  assert.deepEqual(session.getBalances(), { nim_luna: 1_000_000_000 });
  await asked[0]!.answer([200, { nim_luna: 3, ...ON_EVM }]);
  assert.deepEqual(session.getBalances(), { nim_luna: 3, ...ON_EVM });
  assert.equal(asked.length, 1);

  // Or the user asks the wallet themselves.
  closePage();
  const other = await openPage({ connect: [], restore: false, stored });
  other.provider.user.eth_accounts = () => new Promise(() => {});
  void other.session.restore();
  await settle();
  await other.session.connectEvm(choice);
  await settle();
  assert.deepEqual(other.session.getBalances(), { nim_luna: 1_000_000_000, ...ON_EVM });
});

test("the server's spelling of the EVM account is kept, and the last balances if it fails", async () => {
  const page = await openPage({ connect: ["nimiq"] });
  page.provider.account = METAMASK.toLowerCase();
  page.server.answers["GET /api/polygon/accounts"] = [
    200,
    { nimiq: SAVINGS, nim_luna: 4, ...ON_EVM },
  ];
  await page.session.connectEvm(page.choice);
  await settle();
  assert.equal(page.session.getSession().evm, METAMASK);

  page.server.answers["GET /api/polygon/accounts"] = "offline";
  await page.session.refreshBalances();
  assert.deepEqual(page.session.getBalances(), { nim_luna: 4, ...ON_EVM });
});

// ── The wallet's network ──────────────────────────────────────────────

test("a wallet on another network is switched to the bridge's when it is connected", async () => {
  const page = await openPage({ connect: [] });
  page.provider.chain = 1;
  await page.session.connectEvm(page.choice);
  assert.equal(page.provider.chain, CONFIG.evm.chain_id);
  assert.ok(page.provider.asked.includes("wallet_switchEthereumChain"));
  assert.equal(page.session.getSession().evm, METAMASK);
});

test("a wallet that stays on another network is not connected", async () => {
  const page = await openPage({ connect: [] });
  page.provider.chain = 1;
  page.provider.user.wallet_switchEthereumChain = () => {
    throw walletError(4001);
  };
  await assert.rejects(page.session.connectEvm(page.choice), { code: "evm-declined" });
  assert.equal(page.session.getSession().evm, null);
  assert.equal(page.session.rememberedWallet(), null);
});

test("a remembered wallet is taken up again without being asked to switch", async () => {
  const stored = JSON.stringify({ nimiq: NIMIQ, walletId: "injected", welcomed: true });
  const page = await openPage({ connect: [], restore: false, stored });
  page.provider.chain = 1;
  await page.session.restore();
  const { evm, wrongNetwork } = page.session.getSession();
  assert.deepEqual([evm, wrongNetwork], [METAMASK, true]);
  assert.ok(!page.provider.asked.includes("wallet_switchEthereumChain"));
});

test("the wallet's network is followed while it is connected", async () => {
  const page = await openPage({ connect: ["evm"] });
  const seen: boolean[] = [];
  page.session.onSession(({ wrongNetwork }) => seen.push(wrongNetwork));
  page.provider.changeChain(1);
  assert.equal(page.session.getSession().wrongNetwork, true);
  page.provider.changeChain(CONFIG.evm.chain_id);
  assert.equal(page.session.getSession().wrongNetwork, false);
  assert.deepEqual(seen, [true, false]);
  // Another account says nothing about the network.
  page.provider.switchTo(STRANGER_EVM);
  assert.equal(page.session.getSession().wrongNetwork, false);

  page.session.disconnectEvm();
  page.provider.changeChain(1);
  assert.equal(page.session.getSession().wrongNetwork, false);
});

test("switching asks the wallet, and the page follows", async () => {
  const page = await openPage({ connect: ["evm"] });
  page.provider.changeChain(1);
  await page.session.switchEvm();
  assert.equal(page.provider.chain, CONFIG.evm.chain_id);
  assert.equal(page.session.getSession().wrongNetwork, false);

  // A wallet that stays where it is.
  page.provider.changeChain(1);
  page.provider.user.wallet_switchEthereumChain = () => {
    throw walletError(4001);
  };
  await assert.rejects(page.session.switchEvm(), { code: "evm-declined" });
  assert.equal(page.session.getSession().wrongNetwork, true);
});

// ── Before the last session was read ───────────────────────────────────

test("nothing is stored before the session of the last visit was read", async () => {
  const kept = JSON.stringify({ nimiq: NIMIQ, walletId: "injected", welcomed: true });
  // A wallet announces itself early, and is taken up before `restore` runs, or while it does.
  for (const early of ["before", "meanwhile"]) {
    const page = await openPage({ connect: [], restore: false, stored: kept });
    const { session, storage, server } = page;
    const taken = session.reconnect("injected");
    if (early === "before") {
      await taken;
      assert.equal(session.getSession().evm, METAMASK, early);
      assert.equal(storage.getItem(SESSION_KEY), kept, early);
    }
    await session.restore();
    await taken;
    await settle();
    const { nimiq, evm } = session.getSession();
    assert.deepEqual([nimiq, evm], [NIMIQ, METAMASK], early);
    assert.equal(session.isWelcomed(), true, early);
    assert.deepEqual(JSON.parse(storage.getItem(SESSION_KEY)!), JSON.parse(kept), early);
    assert.deepEqual(server.asked.at(-1)!.query, { nimiq: SAVINGS, evm: METAMASK }, early);
    assert.deepEqual(session.getBalances(), { nim_luna: 1_000_000_000, ...ON_EVM }, early);
    closePage();
  }
});

test("what is connected before that is stored with it", async () => {
  // The wallet is another one than last time, and with it both sides are connected.
  const stored = JSON.stringify({ nimiq: NIMIQ, walletId: null, welcomed: false });
  const page = await openPage({ connect: [], restore: false, stored });
  await page.session.connectEvm(page.choice);
  await page.session.restore();
  assert.equal(page.session.isWelcomed(), true);
  const now = { nimiq: NIMIQ, walletId: page.choice.id, welcomed: true };
  assert.deepEqual(JSON.parse(page.storage.getItem(SESSION_KEY)!), now);
});

// ── A wallet that is remembered, and not there ─────────────────────────

test("a wallet that is locked or late is remembered while the Nimiq side changes", async () => {
  const kept = { nimiq: NIMIQ, walletId: "io.metamask", welcomed: true };
  // Nobody has announced that wallet yet.
  const page = await reopen(JSON.stringify(kept));
  const remembered = () => page.session.rememberedWallet();
  page.session.disconnectNimiq();
  assert.equal(remembered(), "io.metamask");
  await page.session.connectNimiq();
  assert.equal(remembered(), "io.metamask");
  // That is the user's own word.
  page.session.disconnectEvm();
  assert.equal(remembered(), null);
});

test("a wallet that is there before the last session is read stays the one to remember", async () => {
  const stored = JSON.stringify({ nimiq: NIMIQ, walletId: "gone", welcomed: true });
  const page = await openPage({ connect: [], restore: false, stored });
  await page.session.connectEvm(page.choice);
  await page.session.restore();
  assert.equal(page.session.rememberedWallet(), page.choice.id);
});

test("a wallet that was chosen while the last one was slow to answer stays", async () => {
  const page = await openPage({
    connect: [],
    stored: JSON.stringify({ nimiq: NIMIQ, walletId: null, welcomed: true }),
  });
  let answer = () => {};
  page.provider.user.eth_accounts = () => new Promise<void>((resolve) => (answer = resolve));
  const slow = page.session.reconnect("injected");
  await settle();

  const provider = new FakeProvider();
  provider.account = STRANGER_EVM;
  await page.session.connectEvm({ id: "io.rabby", name: "Rabby", provider });
  answer();
  await slow;
  const { evm, walletName } = page.session.getSession();
  assert.deepEqual([evm, walletName], [STRANGER_EVM, "Rabby"]);
  assert.equal(page.session.rememberedWallet(), "io.rabby");
});
