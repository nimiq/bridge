// The Hub in place of the page, where no popup opens: in the browser of MetaMask's app. The page
// leaves for it, and goes on where it was once the Hub sends the user back.

import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";

import { hubOpensInPlace } from "../../frontend/src/wallets.ts";
import {
  closePage,
  EVM_HASH,
  FakeLocks,
  FakeTab,
  METAMASK_MOBILE,
  openPage,
  PAGE_URL,
  PREPARED_RELEASE,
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

const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile/15E148";
const DESKTOP = "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0";

const SIGNED_BY_HUB = { serializedTx: SIGNED.hex, hash: SIGNED.hash.toUpperCase() };

/** The page as it loads again in the same tab, with the same storage and server. */
const reload = (page: Awaited<ReturnType<typeof openPage>>, connect?: ("nimiq" | "evm")[]) =>
  openPage({ tab: page.tab, beside: page, ...(connect && { connect }) });

/** What the Hub's client keeps in the tab, besides what the page itself does. */
const keptByHub = (tab: FakeTab) => [...tab.sessionStorage.kept.keys()];

test("the Hub opens in place of the page in MetaMask's app, and nowhere else", () => {
  const rows: [string, string, unknown, boolean][] = [
    ["MetaMask's app", METAMASK_MOBILE, undefined, true],
    ["a phone with MetaMask", PHONE, true, true],
    ["a phone without it", PHONE, false, false],
    ["MetaMask's extension", DESKTOP, true, false],
    ["a desktop browser", DESKTOP, undefined, false],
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
  const locks = new FakeLocks();
  const page = await openPage({ tab: new FakeTab(), locks });
  const locking = page.actions.lock("1", []);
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
  // The page is on its way, and holds no right to lock meanwhile: also if the browser keeps it.
  assert.equal(await locking, false);
  assert.equal(locks.held, 0);
  assert.equal(page.actions.getProblem(), null);

  tab.answer({ ok: SIGNED_BY_HUB });
  const back = await openPage({ tab, beside: page, locks });
  await back.actions.resume();
  assert.equal(locks.held, 0);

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
    // What they went back from can still be gone forward to: its answer would be to that request.
    assert.deepEqual(keptByHub(back.tab), leave === "back" ? ["rpcRequests"] : [], leave);
    closePage();
  }
});

test("a lock that the user went back from, then forward to and signed after all, is sent", async () => {
  const page = await openPage({ tab: new FakeTab() });
  void page.actions.lock("1", []);
  await settle();
  const { tab } = page;
  tab.goBack();
  const back = await reload(page);
  await back.actions.resume();
  assert.equal(back.actions.getProblem()?.code, "hub-closed");

  // That they went back is told once, also if the page loads again before they go forward.
  const again = await reload(back);
  await again.actions.resume();
  assert.equal(again.actions.getProblem(), null);
  assert.deepEqual(again.refilled, []);

  tab.goForward();
  assert.equal(tab.asked?.command, "sign-bridge-lock");
  tab.answer({ ok: SIGNED_BY_HUB });
  const signed = await reload(again);
  await signed.actions.resume();
  const [record] = signed.store.all();
  assert.equal(record?.hash, SIGNED.hash);
  assert.equal(record.sent, true);
  assert.deepEqual(signed.server.sent("POST /api/send/lock"), [{ transaction: SIGNED.hex }]);
  assert.deepEqual(signed.refilled, [["lock", "1"]]);
  assert.equal(signed.actions.getProblem(), null);

  // Now it is forgotten, as any answer.
  assert.equal(tab.location.href, PAGE_URL);
  assert.deepEqual(keptByHub(tab), []);
  const after = await reload(signed);
  await after.actions.resume();
  assert.equal(after.store.all().length, 1);
  assert.deepEqual(after.server.posts, []);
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
  // The page that left holds nothing any more.
  assert.equal(locks.held, 0);
  const back = await openPage({ tab: page.tab, beside: page, locks });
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

test("a stranger's burn is not released if the user has one with its number that only the server knows", async () => {
  const theirs = readyBurn({ foreign: true, evm: STRANGER_EVM });
  const its = { kind: "burn", tx_hash: "0b".repeat(32), nonce: theirs.nonce, amount_luna: 777 };
  const own = { ...its, from: METAMASK, to: SAVINGS, own: true, next: true };
  // It is asked about the accounts that asked for the release: the EVM wallet may not be back yet.
  for (const connect of [["nimiq", "evm"], ["nimiq"]] as ("nimiq" | "evm")[][]) {
    const name = connect.join(" and ");
    const page = await openPage({ tab: new FakeTab(), records: [theirs] });
    void page.actions.redeem(page.store.get("the-burn")!);
    await settle();
    page.tab.answer({ ok: SIGNED_BY_HUB });

    // Burned on another device while they were in the Hub: no page was there to find it.
    const back = await reload(page, connect);
    back.server.answers["GET /api/transfers"] = [200, { transfers: [own] }];
    await back.actions.resume();
    assert.match(back.actions.getProblem()!.message, /^This burn was made by somebody else/, name);
    assert.deepEqual(back.server.posts, [], name);
    assert.equal(back.store.get("the-burn")!.redeem, undefined, name);
    assert.equal(back.store.get("the-burn")!.maybe_redeemed, undefined, name);
    // Their own is on the list from now on.
    assert.ok(
      back.store.all().some(({ hash, foreign }) => hash === own.tx_hash && !foreign),
      name,
    );
    closePage();
  }

  // Without one, it is released for those accounts, whoever is connected by then.
  const page = await openPage({ tab: new FakeTab(), records: [theirs] });
  void page.actions.redeem(page.store.get("the-burn")!);
  await settle();
  page.tab.answer({ ok: SIGNED_BY_HUB });
  const back = await reload(page, ["nimiq"]);
  await back.actions.resume();
  assert.deepEqual(back.server.sent("POST /api/send/release"), [{ transaction: SIGNED.hex }]);
  assert.equal(back.actions.getProblem(), null);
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
  // The page may have taken up another transfer as it loaded.
  assert.deepEqual(back.shown, ["the-burn"]);
  assert.equal(back.store.get("the-burn")!.redeem, undefined);
  assert.deepEqual(back.server.posts, []);
});

test("a page that leaves for the Hub stays busy, also if its burn is another one by then", async () => {
  const page = await openPage({ tab: new FakeTab(), records: [readyBurn()] });
  // While the release is prepared, the record goes on to the next burn of its transaction.
  page.server.answers["POST /api/prepare/release"] = () => {
    page.store.patch("the-burn", { nonce: 5 });
    return [200, PREPARED_RELEASE];
  };
  const releasing = page.actions.redeem(page.store.get("the-burn")!);
  await settle();
  assert.equal(page.tab.asked?.command, "sign-bridge-release");
  assert.equal(await releasing, false);
  assert.deepEqual(page.actions.getBusy(), { during: "release", id: "the-burn" });
  assert.equal(page.actions.getProblem(), null);
});

test("a page that does not leave for the Hub says so, and can be used again", async () => {
  const locks = new FakeLocks();
  const page = await openPage({ tab: new FakeTab(), records: [readyBurn()], locks });
  const timers = vi.spyOn(globalThis, "setTimeout");
  const stillHere = () => {
    const waits = timers.mock.calls.filter(([, ms]) => ms === 20_000);
    assert.equal(waits.length, 1);
    timers.mockClear();
    (waits[0]![0] as () => void)();
  };
  const told = () => {
    const { during, code, id } = page.actions.getProblem() ?? {};
    return [during, code, id];
  };

  void page.actions.redeem(page.store.get("the-burn")!);
  await settle();
  assert.equal(page.tab.asked?.command, "sign-bridge-release");
  assert.deepEqual(page.actions.getBusy(), { during: "release", id: "the-burn" });
  // The user stops the browser, or it never goes.
  stillHere();
  assert.equal(page.actions.getBusy(), null);
  assert.deepEqual(told(), ["release", "hub-unopened", "the-burn"]);
  assert.equal(page.told.at(-1)!.busy, null);
  // Nor does it go later, when something else may be asked: and it is no page that left.
  assert.equal(page.tab.location.href, PAGE_URL);
  assert.equal(page.session.getHub()!.left, false);

  // Whatever is asked next is asked, and one that is over leaves the next alone.
  void page.actions.lock("1", []);
  await settle();
  assert.equal(page.tab.asked?.command, "sign-bridge-lock");
  assert.equal(page.actions.getBusy()?.during, "lock");
  assert.equal(page.actions.getProblem(), null);
  assert.equal(locks.held, 0);
  stillHere();
  assert.deepEqual(told(), ["lock", "hub-unopened", undefined]);
  assert.equal(await page.actions.connectEvm(page.choice), true);
  assert.equal(page.actions.getBusy(), null);

  // Loaded anew, the page does not take a Hub that never opened for one that the user went back from.
  timers.mockRestore();
  const again = await reload(page);
  await again.actions.resume();
  assert.equal(again.actions.getProblem(), null);
  assert.deepEqual(again.refilled, []);
  assert.deepEqual(again.shown, []);
  assert.deepEqual(again.server.posts, []);
});

test("a Hub that opens after the page stopped waiting for it is still answered to", async () => {
  const page = await openPage({ tab: new FakeTab() });
  const timers = vi.spyOn(globalThis, "setTimeout");
  void page.actions.lock("1", []);
  await settle();
  const { tab } = page;
  const hub = tab.current;
  const [wait] = timers.mock.calls.filter(([, ms]) => ms === 20_000);
  timers.mockRestore();
  (wait![0] as () => void)();
  assert.equal(page.actions.getProblem()?.code, "hub-unopened");

  // A browser that goes all the same: what is signed there is not lost.
  tab.entries.push(hub);
  tab.answer({ ok: SIGNED_BY_HUB });
  const back = await reload(page);
  await back.actions.resume();
  assert.equal(back.store.all()[0]?.hash, SIGNED.hash);
  assert.deepEqual(back.server.sent("POST /api/send/lock"), [{ transaction: SIGNED.hex }]);
  assert.equal(back.actions.getProblem(), null);
});

test("the Hub's answer is not lost if the user follows a link before the page goes on", async () => {
  for (const leave of ["answer", "back"] as const) {
    const page = await openPage({ tab: new FakeTab() });
    void page.actions.lock("1", []);
    await settle();
    if (leave === "answer") page.tab.answer({ ok: SIGNED_BY_HUB });
    else page.tab.goBack();

    // The page loads anew. While it still asks which bridge this is, the user goes to the History.
    const back = await reload(page);
    const { tab } = back;
    tab.location.href = `${PAGE_URL}#history`;
    await back.actions.resume();
    if (leave === "answer") {
      assert.equal(back.store.all()[0]?.hash, SIGNED.hash, leave);
      assert.deepEqual(back.server.sent("POST /api/send/lock"), [{ transaction: SIGNED.hex }]);
    } else {
      assert.equal(back.actions.getProblem()?.code, "hub-closed", leave);
      assert.deepEqual(back.server.posts, [], leave);
    }
    assert.deepEqual(back.refilled, [["lock", "1"]], leave);
    // They are where they went, and the answer is forgotten.
    assert.equal(tab.location.href, `${PAGE_URL}#history`, leave);
    assert.deepEqual(keptByHub(tab), leave === "back" ? ["rpcRequests"] : [], leave);
    const again = await reload(back);
    await again.actions.resume();
    assert.deepEqual(again.server.posts, [], leave);
    assert.deepEqual(again.refilled, [], leave);
    closePage();
  }
});

test("an answer of the Hub that cannot be read is told, with what the page kept", async () => {
  const cases = {
    // No signed transaction.
    "another answer": (tab: FakeTab) => tab.answer({ ok: { serializedTx: SIGNED.hex } }),
    // Not even JSON, which the Hub's client fails with.
    "no answer": (tab: FakeTab) => {
      tab.answer({ ok: SIGNED_BY_HUB });
      tab.current.href = tab.current.href.replace(/result=[^&]*/, "result=%7Bhalf");
    },
  };
  for (const [name, answer] of Object.entries(cases)) {
    const page = await openPage({ tab: new FakeTab(), locks: new FakeLocks() });
    await page.actions.resume();
    // Something was sent that the browser did not store: the page takes its hash along.
    const write = page.storage.setItem;
    page.provider.user.eth_sendTransaction = () => {
      page.storage.setItem = () => {
        throw new Error("QuotaExceededError");
      };
    };
    await page.actions.burn("1", []);
    page.storage.setItem = write;
    const unkept = page.actions.getUnkept()!;
    void page.actions.lock("1", []);
    await settle();
    assert.equal(page.tab.asked?.command, "sign-bridge-lock", name);
    answer(page.tab);

    const back = await openPage({ tab: page.tab, beside: page, locks: new FakeLocks() });
    await back.actions.resume();
    const { during, message } = back.actions.getProblem()!;
    assert.deepEqual(
      [during, message],
      ["lock", "The answer of the Nimiq Hub cannot be read."],
      name,
    );
    assert.deepEqual(back.refilled, [["lock", "1"]], name);
    assert.deepEqual(back.actions.getUnkept(), unkept, name);
    assert.deepEqual(back.server.posts, [], name);
    assert.equal(back.actions.getBusy(), null, name);
    // Loaded again, the page says nothing more of it.
    assert.equal(back.tab.location.href, PAGE_URL, name);
    assert.deepEqual(keptByHub(back.tab), [], name);
    const again = await openPage({ tab: back.tab, beside: back, locks: new FakeLocks() });
    await again.actions.resume();
    assert.deepEqual(again.refilled, [], name);
    // Nor does the Hub's client read it again: the next request opens the Hub.
    void again.actions.lock("1", []);
    await settle();
    assert.equal(again.tab.asked?.command, "sign-bridge-lock", name);
    assert.equal(again.actions.getProblem(), null, name);
    closePage();
  }
});

test("an answer that the Hub's client passes over is told as one that cannot be read", async () => {
  const cases = {
    // A browser that does not say where the user came from.
    "no referrer": (tab: FakeTab) => void (tab.referrer = ""),
    "from elsewhere": (tab: FakeTab) => void (tab.referrer = "http://elsewhere/"),
    "half an answer": (tab: FakeTab) =>
      void (tab.current.href = tab.current.href.replace(/&result=[^&]*/, "")),
  };
  for (const [name, change] of Object.entries(cases)) {
    const page = await openPage({ tab: new FakeTab() });
    void page.actions.lock("1", []);
    await settle();
    page.tab.answer({ ok: SIGNED_BY_HUB });
    change(page.tab);

    const back = await reload(page);
    await back.actions.resume();
    const { during, message } = back.actions.getProblem() ?? {};
    assert.deepEqual(
      [during, message],
      ["lock", "The answer of the Nimiq Hub cannot be read."],
      name,
    );
    assert.deepEqual(back.refilled, [["lock", "1"]], name);
    assert.deepEqual(back.store.all(), [], name);
    assert.deepEqual(back.server.posts, [], name);
    // It is told once, and is gone from the address.
    assert.equal(back.tab.location.href, PAGE_URL, name);
    assert.deepEqual(keptByHub(back.tab), [], name);
    const again = await reload(back);
    await again.actions.resume();
    assert.equal(again.actions.getProblem(), null, name);
    assert.deepEqual(again.refilled, [], name);
    void again.actions.lock("1", []);
    await settle();
    assert.equal(again.tab.asked?.command, "sign-bridge-lock", name);
    closePage();
  }
});

test("an answer to nothing that this tab asked is dropped, wherever the Hub opens", async () => {
  for (const agent of [METAMASK_MOBILE, DESKTOP]) {
    // As a link that somebody made, or the address of another tab: and no JSON at that.
    const tab = new FakeTab();
    tab.referrer = "http://elsewhere/";
    tab.current.href = `${PAGE_URL}#id=7&status=ok&result=%7Bhalf`;
    const page = await openPage({ tab, agent });
    await page.actions.resume();
    assert.equal(page.actions.getProblem(), null, agent);
    assert.deepEqual(page.refilled, [], agent);
    assert.deepEqual(page.server.posts, [], agent);
    assert.equal(tab.location.href, PAGE_URL, agent);
    if (agent === DESKTOP) continue;
    // The Hub's client does not find it before the next request, to fail at it.
    void page.actions.lock("1", []);
    await settle();
    assert.equal(tab.asked?.command, "sign-bridge-lock");
    assert.equal(page.actions.getProblem(), null);
    closePage();
  }
});

test("a request from where the Hub's answer is still in the address is one of its own", async () => {
  for (const answer of ["signed", "no JSON"] as const) {
    const page = await openPage({ tab: new FakeTab() });
    void page.actions.lock("1", []);
    await settle();
    page.tab.answer({ ok: SIGNED_BY_HUB });
    const { tab } = page;
    if (answer === "no JSON") {
      tab.current.href = tab.current.href.replace(/result=[^&]*/, "result=%7Bhalf");
    }

    // The user goes to the History before the page goes on, and then back: to an entry of the
    // browser's history that the page could not clean, as it was not there.
    const back = await reload(page);
    tab.location.href = `${PAGE_URL}#history`;
    await back.actions.resume();
    assert.equal(back.store.all().length, answer === "signed" ? 1 : 0, answer);
    tab.goBack();
    assert.match(tab.location.href, /#id=\d+&status=ok&result=/, answer);

    // What they ask for there leaves for the Hub, whatever that answer was.
    void back.actions.connectNimiq();
    await settle();
    assert.equal(tab.asked?.command, "choose-address", answer);
    assert.equal(back.actions.getProblem(), null, answer);

    // Going back from it is told, and the request is kept for whoever goes forward again.
    tab.goBack();
    assert.equal(tab.location.href, PAGE_URL, answer);
    const gone = await reload(back);
    await gone.actions.resume();
    assert.equal(gone.actions.getProblem()?.code, "hub-closed", answer);
    assert.deepEqual(keptByHub(tab), ["rpcRequests"], answer);
    assert.deepEqual(gone.server.posts, [], answer);

    tab.goForward();
    tab.answer({ ok: { address: SAVINGS, label: "Other", type: 2 } });
    const chosen = await reload(gone);
    await chosen.actions.resume();
    assert.deepEqual(chosen.session.getSession().nimiq, { address: SAVINGS, label: "Other" });
    assert.equal(chosen.actions.getProblem(), null, answer);
    assert.equal(tab.location.href, PAGE_URL, answer);
    assert.deepEqual(keptByHub(tab), [], answer);
    // The lock is neither stored nor sent again.
    assert.equal(chosen.store.all().length, answer === "signed" ? 1 : 0, answer);
    assert.deepEqual(chosen.server.posts, [], answer);
    closePage();
  }
});

test("a page that loads again where the Hub's answer is still in the address does nothing twice", async () => {
  const page = await openPage({ tab: new FakeTab() });
  void page.actions.lock("1", []);
  await settle();
  page.tab.answer({ ok: SIGNED_BY_HUB });
  const back = await reload(page);
  const { tab } = back;
  tab.location.href = `${PAGE_URL}#history`;
  await back.actions.resume();
  tab.goBack();

  const again = await reload(back);
  await again.actions.resume();
  assert.equal(again.store.all().length, 1);
  assert.deepEqual(again.server.posts, []);
  assert.deepEqual(again.refilled, []);
  assert.equal(again.actions.getProblem(), null);
  assert.equal(tab.location.href, PAGE_URL);
});

test("an answer to nothing leaves the request that the user went back from", async () => {
  const page = await openPage({ tab: new FakeTab() });
  void page.actions.lock("1", []);
  await settle();
  const { tab } = page;
  const hub = tab.current;
  tab.goBack();
  const back = await reload(page);
  await back.actions.resume();
  assert.equal(back.actions.getProblem()?.code, "hub-closed");

  // The tab comes to an address with an answer that is to none of its requests.
  tab.location.href = `${PAGE_URL}#id=7&status=ok&result=%7Bhalf`;
  tab.referrer = "http://elsewhere/";
  const other = await reload(back);
  await other.actions.resume();
  assert.equal(other.actions.getProblem(), null);
  assert.deepEqual(other.refilled, []);
  assert.equal(tab.location.href, PAGE_URL);
  assert.deepEqual(keptByHub(tab), ["rpcRequests"]);

  // The Hub that they went back from can still be signed in.
  tab.entries.push(hub);
  tab.answer({ ok: SIGNED_BY_HUB });
  const signed = await reload(other);
  await signed.actions.resume();
  assert.equal(signed.store.all()[0]?.hash, SIGNED.hash);
  assert.deepEqual(signed.server.sent("POST /api/send/lock"), [{ transaction: SIGNED.hex }]);
  assert.equal(signed.actions.getProblem(), null);
  assert.deepEqual(keptByHub(tab), []);
});

test("the Hub's answer is read also where the wallet says only later that it is MetaMask's", async () => {
  for (const leave of ["answer", "back"] as const) {
    const page = await openPage({ tab: new FakeTab() });
    void page.actions.lock("1", []);
    await settle();
    if (leave === "answer") page.tab.answer({ ok: SIGNED_BY_HUB });
    else page.tab.goBack();

    // A phone whose wallet has not said yet what it is, as the page starts on this load.
    const back = await openPage({ tab: page.tab, beside: page, agent: PHONE });
    assert.equal(hubOpensInPlace(), false, leave);
    await back.actions.resume();
    if (leave === "answer") {
      assert.equal(back.store.all()[0]?.hash, SIGNED.hash, leave);
      assert.deepEqual(back.server.sent("POST /api/send/lock"), [{ transaction: SIGNED.hex }]);
      assert.equal(back.actions.getProblem(), null, leave);
    } else {
      assert.equal(back.actions.getProblem()?.code, "hub-closed", leave);
      assert.deepEqual(back.server.posts, [], leave);
    }
    assert.deepEqual(back.refilled, [["lock", "1"]], leave);
    assert.equal(back.tab.location.href, PAGE_URL, leave);

    // By the time the user asks for something, it has: the Hub opens in place of the page again.
    Object.assign(back.provider, { isMetaMask: true });
    void back.actions.connectNimiq();
    await settle();
    assert.equal(back.tab.asked?.command, "choose-address", leave);
    assert.equal(back.session.getHub()!.left, true, leave);
    closePage();
  }
});

test("an answer that the browser does not keep for the next load is gone on with all the same", async () => {
  const page = await openPage({ tab: new FakeTab() });
  void page.actions.lock("1", []);
  await settle();
  page.tab.answer({ ok: SIGNED_BY_HUB });
  const back = await reload(page);
  const { sessionStorage } = back.tab;
  const write = sessionStorage.setItem;
  sessionStorage.setItem = (key, value) => {
    if (key.startsWith("response-")) throw new Error("QuotaExceededError");
    write(key, value);
  };
  await back.actions.resume();
  assert.equal(back.store.all()[0]?.hash, SIGNED.hash);
  assert.deepEqual(back.server.sent("POST /api/send/lock"), [{ transaction: SIGNED.hex }]);
  assert.equal(back.actions.getProblem(), null);
});

test("what was sent and could not be stored is still known once the Hub is back", async () => {
  for (const leave of ["answer", "cancel", "back", "ended"] as const) {
    const page = await openPage({ tab: new FakeTab(), locks: new FakeLocks() });
    // As the page starts.
    await page.actions.resume();
    // A burn goes out while the browser stores nothing: only the page has its hash.
    const write = page.storage.setItem;
    page.provider.user.eth_sendTransaction = () => {
      page.storage.setItem = () => {
        throw new Error("QuotaExceededError");
      };
    };
    assert.equal(await page.actions.burn("1", []), false);
    page.storage.setItem = write;
    const told = page.actions.getUnkept()!;
    assert.equal(told.message.endsWith(`Note its transaction hash: ${EVM_HASH}`), true, leave);
    const [theBurn] = page.store.all();
    assert.equal(theBurn!.hash, null, leave);

    // Whatever the Hub is asked takes the page away: here, for another address.
    void page.actions.connectNimiq();
    await settle();
    assert.equal(page.tab.asked?.command, "choose-address", leave);
    if (leave === "back") page.tab.goBack();
    else if (leave === "cancel") page.tab.answer({ error: "CANCELED" });
    else page.tab.answer({ ok: { address: SAVINGS, label: "Savings", type: 2 } });
    // Another tab has found the burn on its chain, and seen it through.
    const done = { hash: EVM_HASH, status: "done", finished_at: theBurn!.created_at } as const;
    if (leave === "ended") page.store.patch(theBurn!.id, done);

    const back = await openPage({ tab: page.tab, beside: page, locks: new FakeLocks() });
    assert.equal(back.actions.getUnkept(), null, leave);
    await back.actions.resume();
    if (leave === "ended") {
      assert.equal(back.actions.getUnkept(), null, leave);
      closePage();
      continue;
    }
    assert.deepEqual(back.actions.getUnkept(), told, leave);
    // The page was told, with whatever else came of the Hub.
    assert.notEqual(back.told.at(-1)!.problem, null, leave);
    if (leave === "answer") assert.deepEqual(back.actions.getProblem(), told, leave);
    else assert.equal(back.actions.getProblem()?.code, "hub-closed", leave);

    // And the burn is still not taken off the list as one that was not sent.
    await back.actions.dismiss(theBurn!);
    assert.equal(back.store.get(theBurn!.id)?.status, "open", leave);
    const { during, message } = back.actions.getProblem()!;
    assert.deepEqual([during, message], ["dismiss", told.message], leave);
    closePage();
  }
});

test("without an answer in its address, the page does nothing as it starts", async () => {
  const page = await openPage({ tab: new FakeTab() });
  await page.actions.resume();
  assert.deepEqual(page.server.posts, []);
  assert.equal(page.actions.getProblem(), null);
  assert.equal(page.tab.location.href, PAGE_URL);
});
