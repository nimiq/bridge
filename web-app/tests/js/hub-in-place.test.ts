// The Hub in place of the page, where no popup opens: in the browser of MetaMask's app. The page
// leaves for it, and goes on where it was once the Hub sends the user back.

import assert from "node:assert/strict";
import { afterEach, test } from "vite-plus/test";

import { hubOpensInPlace } from "../../frontend/src/wallets.ts";
import {
  closePage,
  FakeLocks,
  FakeTab,
  METAMASK_MOBILE,
  openPage,
  PAGE_URL,
  preparedLock,
  settle,
  SIGNED,
} from "./fakes.ts";
import {
  burn,
  lock,
  METAMASK,
  readyBurn,
  SAVINGS,
  STRANGER,
  STRANGER_EVM,
} from "./view-fixtures.ts";

afterEach(closePage);

const SIGNED_BY_HUB = { serializedTx: SIGNED.hex, hash: SIGNED.hash.toUpperCase() };

/** The page as it loads again in the same tab, with the same storage and server. */
const reload = (page: Awaited<ReturnType<typeof openPage>>, connect?: ("nimiq" | "evm")[]) =>
  openPage({ tab: page.tab, beside: page, ...(connect && { connect }) });

/** What the Hub's client keeps in the tab, besides what the page itself does. */
const keptByHub = (tab: FakeTab) => [...tab.sessionStorage.kept.keys()];

test("the Hub opens in place of the page in MetaMask's app, and nowhere else", () => {
  const rows: [string, string, unknown, boolean][] = [
    ["MetaMask's app", METAMASK_MOBILE, undefined, true],
    ["a phone with MetaMask", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile/15E148", true, true],
    ["a phone without it", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile/15E148", false, false],
    ["MetaMask's extension", "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0", true, false],
    ["a desktop browser", "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0", undefined, false],
  ];
  for (const [name, userAgent, isMetaMask, inPlace] of rows) {
    const ethereum = isMetaMask === undefined ? undefined : { isMetaMask, request: () => null };
    const was = { navigator: globalThis.navigator, window: globalThis.window };
    Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true });
    Object.defineProperty(globalThis, "window", { value: { ethereum }, configurable: true });
    try {
      assert.equal(hubOpensInPlace(), inPlace, name);
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: was.navigator, configurable: true });
      Object.defineProperty(globalThis, "window", { value: was.window, configurable: true });
    }
  }
});

test("a lock is signed in the Hub in place of the page, then stored and sent once it is back", async () => {
  const page = await openPage({ tab: new FakeTab() });
  void page.actions.lock("1", []);
  await settle();

  // Prepared and checked here, then signed there. Nothing is stored before.
  const { tab } = page;
  assert.equal(tab.asked?.command, "sign-bridge-lock");
  const [request] = tab.asked!.args as [Record<string, unknown>];
  assert.equal(request.sender, SAVINGS);
  assert.equal(request.evmRecipient, METAMASK);
  assert.equal(request.value, 100_000);
  assert.deepEqual(page.server.posts, ["POST /api/prepare/lock"]);
  assert.deepEqual(page.store.all(), []);
  assert.equal(page.actions.getBusy()?.during, "lock");
  assert.equal(page.session.getHub()!.left, true);

  tab.answer({ ok: SIGNED_BY_HUB });
  const back = await reload(page);
  await back.actions.resume();

  const [record] = back.store.all();
  assert.equal(record?.kind, "lock");
  assert.equal(record.nimiq, SAVINGS);
  assert.equal(record.evm, METAMASK);
  assert.equal(record.hash, SIGNED.hash);
  assert.equal(record.signed, SIGNED.hex);
  assert.equal(record.sent, true);
  const prepared = preparedLock({ nimiq: SAVINGS, evm: METAMASK, amount: "1" });
  assert.equal(record.nonce, prepared.nonce);
  assert.equal(record.expires_at_block, prepared.expires_at_block);
  assert.deepEqual(back.server.sent("POST /api/send/lock"), [{ transaction: SIGNED.hex }]);
  assert.deepEqual(back.shown, [record.id]);
  assert.deepEqual(back.refilled, [["lock", "1"]]);
  assert.equal(back.actions.getProblem(), null);
  assert.equal(back.actions.getBusy(), null);

  // The answer is forgotten: loaded again, the page sends nothing, and stores nothing twice.
  assert.equal(tab.location.href, PAGE_URL);
  assert.deepEqual(keptByHub(tab), []);
  const again = await reload(back);
  await again.actions.resume();
  assert.equal(again.store.all().length, 1);
  assert.deepEqual(again.server.posts, []);
});

test("a lock that the server prepares wrongly never reaches the Hub, and the page stays", async () => {
  const page = await openPage({ tab: new FakeTab() });
  page.server.answers["POST /api/prepare/lock"] = ({ body }) => [
    200,
    { ...preparedLock(body), evm_recipient: STRANGER },
  ];
  assert.equal(await page.actions.lock("1", []), false);
  assert.match(page.actions.getProblem()!.message, /Nothing was locked\.$/);
  assert.equal(page.tab.asked, null);
  assert.equal(page.session.getHub()!.left, false);
});

test("a lock that the user cancels in the Hub, or goes back from, did not happen", async () => {
  for (const leave of ["cancel", "back"] as const) {
    const page = await openPage({ tab: new FakeTab() });
    void page.actions.lock("1", []);
    await settle();
    if (leave === "cancel") page.tab.answer({ error: "CANCELED" });
    else page.tab.goBack();

    const back = await reload(page);
    await back.actions.resume();
    const problem = back.actions.getProblem();
    assert.equal(problem?.during, "lock", leave);
    assert.equal(problem?.code, "hub-closed", leave);
    // What was typed is back in its field, to lock again.
    assert.deepEqual(back.refilled, [["lock", "1"]], leave);
    assert.deepEqual(back.store.all(), [], leave);
    assert.deepEqual(back.server.posts, [], leave);
    assert.deepEqual(keptByHub(back.tab), [], leave);
    closePage();
  }
});

test("a lock that another one took the place of while the user was in the Hub is not sent", async () => {
  const page = await openPage({ tab: new FakeTab() });
  void page.actions.lock("1", []);
  await settle();
  page.tab.answer({ ok: SIGNED_BY_HUB });
  // Found on chain meanwhile, as one from another device.
  const back = await openPage({ tab: page.tab, beside: page, records: [lock()] });
  await back.actions.resume();
  assert.match(back.actions.getProblem()!.message, /^Another transfer in this direction is open/);
  assert.deepEqual(
    back.store.all().map(({ id }) => id),
    ["the-lock"],
  );
  assert.deepEqual(back.server.posts, []);
});

test("an address is chosen in the Hub in place of the page", async () => {
  const page = await openPage({ tab: new FakeTab(), connect: [] });
  void page.actions.connectNimiq();
  await settle();
  assert.equal(page.tab.asked?.command, "choose-address");

  page.tab.answer({ ok: { address: SAVINGS, label: "Savings", type: 2 } });
  const back = await reload(page, []);
  await back.actions.resume();
  assert.deepEqual(back.session.getSession().nimiq, { address: SAVINGS, label: "Savings" });
  assert.equal(back.actions.getProblem(), null);
});

test("a release is signed in the Hub in place of the page, and sent once it is back", async () => {
  const page = await openPage({ tab: new FakeTab(), records: [readyBurn()] });
  void page.actions.redeem(page.store.get("the-burn")!);
  await settle();
  assert.equal(page.tab.asked?.command, "sign-bridge-release");
  assert.deepEqual(page.server.posts, ["POST /api/prepare/release"]);

  page.tab.answer({ ok: SIGNED_BY_HUB });
  const back = await reload(page);
  await back.actions.resume();
  assert.deepEqual(back.server.sent("POST /api/send/release"), [{ transaction: SIGNED.hex }]);
  assert.equal(back.store.get("the-burn")!.redeem?.hash, SIGNED.hash);
  assert.equal(back.actions.getProblem(), null);
  assert.equal(back.shown[0], "the-burn");
});

test("a stranger's burn is released once the Hub is back, holding its number again meanwhile", async () => {
  const theirs = readyBurn({ foreign: true, evm: STRANGER_EVM });
  const locks = new FakeLocks();
  const page = await openPage({ tab: new FakeTab(), records: [theirs], locks });
  void page.actions.redeem(page.store.get("the-burn")!);
  await settle();
  assert.equal(page.tab.asked?.command, "sign-bridge-release");

  page.tab.answer({ ok: SIGNED_BY_HUB });
  // The tab that left holds nothing any more.
  const back = await openPage({ tab: page.tab, beside: page, locks: new FakeLocks() });
  await back.actions.resume();
  assert.deepEqual(back.server.sent("POST /api/send/release"), [{ transaction: SIGNED.hex }]);
  const released = back.store.get("the-burn")!;
  assert.equal(released.redeem?.hash, SIGNED.hash);
  assert.equal(released.maybe_redeemed, undefined);

  // One of the user's own turned up while they were in the Hub: the stranger's is not released.
  const clash = await openPage({ tab: new FakeTab(), records: [theirs] });
  void clash.actions.redeem(clash.store.get("the-burn")!);
  await settle();
  clash.tab.answer({ ok: SIGNED_BY_HUB });
  const own = burn({ id: "mine", hash: "f2".repeat(32) });
  const after = await openPage({ tab: clash.tab, beside: clash, records: [own] });
  await after.actions.resume();
  assert.match(after.actions.getProblem()!.message, /^This burn was made by somebody else/);
  assert.deepEqual(after.server.posts, []);
});

test("a release that the user cancels in the Hub is told at its transfer", async () => {
  const page = await openPage({ tab: new FakeTab(), records: [readyBurn()] });
  void page.actions.redeem(page.store.get("the-burn")!);
  await settle();
  page.tab.answer({ error: "CANCELED" });
  const back = await reload(page);
  await back.actions.resume();
  const problem = back.actions.getProblem();
  assert.deepEqual(
    [problem?.during, problem?.code, problem?.id],
    ["release", "hub-closed", "the-burn"],
  );
  assert.equal(back.store.get("the-burn")!.redeem, undefined);
  assert.deepEqual(back.server.posts, []);
});

test("without an answer in its address, the page does nothing as it starts", async () => {
  const page = await openPage({ tab: new FakeTab() });
  await page.actions.resume();
  assert.deepEqual(page.server.posts, []);
  assert.equal(page.actions.getProblem(), null);
  assert.equal(page.tab.location.href, PAGE_URL);
});
