import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";

import { setContext } from "../../frontend/src/context.ts";
import { historyView } from "../../frontend/src/history-view.ts";
import { Store } from "../../frontend/src/store.ts";
import { follow, init } from "../../frontend/src/tracker.ts";
import type { TransferRecord } from "../../frontend/src/types.ts";
import { closePage, openPage, settle } from "./fakes.ts";
import { burn, CONFIG, lock, LOCK_HEIGHTS, SAVINGS } from "./view-fixtures.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  closePage();
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

/** A store with one record, which the tracker follows. */
function storeWith(record: TransferRecord) {
  const kept = new Map<string, string>();
  const store = new Store(
    {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    },
    "test",
  );
  store.add(record);
  setContext(CONFIG);
  init(store);
  return store;
}

/** The record after the server has said that there can be no such transfer. */
async function impossible(record: TransferRecord) {
  const store = storeWith(record);
  const body = JSON.stringify({ error: "This is not a burn", code: "impossible" });
  globalThis.fetch = async () => new Response(body, { status: 422 });
  await follow(record.id);
  return store.get(record.id)!;
}

const tookOf = (record: TransferRecord) =>
  historyView([record], CONFIG, 10, Date.now() / 1000).rows[0]!.took;

test("a transfer that cannot be one ends, with a time only if the page was watching", async () => {
  const now = Date.now() / 1000;
  const hoursAgo = now - 5 * 3600;

  // Signed, and the page was closed until now.
  const closed = await impossible(
    burn({ created_at: hoursAgo, times: { burn_sign: hoursAgo, burn_include: hoursAgo + 5 } }),
  );
  assert.equal(closed.status, "failed");
  assert.equal(closed.error, "This is not a burn");
  assert.ok(closed.finished_at! >= now);
  assert.deepEqual(closed.late, ["finished"]);
  assert.equal(tookOf(closed), null);

  // Signed just now.
  const watched = await impossible(
    burn({ created_at: now - 8, times: { burn_sign: now - 8, burn_include: now - 3 } }),
  );
  assert.equal(watched.status, "failed");
  assert.equal(watched.late, undefined);
  assert.match(tookOf(watched)!, /^Took 0:0[89]$/);

  // Signed long ago, but the server answered half a minute ago. What was late before stays so.
  const asked = await impossible(
    lock({
      created_at: hoursAgo,
      times: { lock_sign: hoursAgo },
      state_at: now - 30,
      late: ["lock_final"],
    }),
  );
  assert.deepEqual(asked.late, ["lock_final"]);
  assert.match(tookOf(asked)!, /^Took 5:00:0\d$/);
});

test("a server that does not answer in time says nothing about a transfer", async () => {
  // Also of one whose signature has run out, which counts as failed once the chain does not know it.
  const old = { sent: true, seen: false, expires_at_block: 1 };
  for (const record of [lock(old), lock({ ...old, seen: true }), burn()]) {
    const store = storeWith(record);
    const before = store.get(record.id);
    const late = new DOMException("Too late", "TimeoutError");
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(late));
    const asked: string[] = [];
    globalThis.fetch = async (path) => {
      asked.push(path as string);
      throw late;
    };
    await follow(record.id);
    assert.equal(asked.length, 1);
    assert.deepEqual(store.get(record.id), before);
    // It is asked about again: the one that was given up does not stand in the way.
    await follow(record.id);
    assert.equal(asked.length, 2);
    spy.mockRestore();
  }
});

test("a server that does not say in time what became of a mint or release ends nothing", async () => {
  // Neither is it taken for "not on chain": a number that was redeemed by one of two transfers
  // would then count as redeemed by the other one.
  const redeem = { hash: "ee".repeat(32), sent_at: 1 };
  const answers = { lock: { phase: "redeemed", contested: true }, burn: { phase: "redeemed" } };
  for (const record of [lock({ redeem }), burn({ redeem })]) {
    const store = storeWith(record);
    const before = store.get(record.id);
    const limit = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const late = new DOMException("Too late", "TimeoutError");
    let hangs = true;
    let asked = 0;
    globalThis.fetch = async (path, options) => {
      if (!(path as string).startsWith("/api/polygon/transactions/")) {
        return new Response(JSON.stringify(answers[record.kind]));
      }
      asked += 1;
      if (!hangs) return new Response(JSON.stringify({ phase: "included" }));
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(late));
      });
    };
    const following = follow(record.id);
    limit.abort(late);
    const over = await Promise.race([
      following.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 200)),
    ]);
    assert.equal(over, true, "it is still waited for");
    assert.deepEqual(store.get(record.id), before);
    // The next time it is asked about again, and then it counts.
    hangs = false;
    await follow(record.id);
    assert.equal(asked, 2);
    assert.equal(store.get(record.id)!.status, "done");
    spy.mockRestore();
  }
});

test("a server that cannot be asked ends nothing", async () => {
  const store = storeWith(burn());
  const before = store.get("the-burn");
  for (const status of [500, 503, 404]) {
    globalThis.fetch = async () => new Response(JSON.stringify({ code: "busy" }), { status });
    await follow("the-burn");
    assert.deepEqual(store.get("the-burn"), before);
  }
});

// ── Again and again ────────────────────────────────────────────────────

/** A page whose rounds go by with `pass`, and which is hidden or shown with `hide`. */
async function started(options: Parameters<typeof openPage>[0] = {}) {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const page = await openPage(options);
  page.tracker.start();
  await settle();
  const timesAsked = (what: string) =>
    page.server.asked.filter((asked) => asked.what.startsWith(what)).length;
  const pass = async (seconds: number) => {
    vi.advanceTimersByTime(seconds * 1000);
    await settle();
  };
  const hide = async (hidden: boolean) => {
    Object.assign(document, { hidden });
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
  };
  return { ...page, timesAsked, pass, hide };
}

test("the balances are asked for each half minute, and when the page is seen again", async () => {
  for (const connect of [["nimiq", "evm"], ["evm"]] as ("nimiq" | "evm")[][]) {
    const { session, server, timesAsked, pass, hide } = await started({ connect });
    const asked = () => timesAsked("GET /api/polygon/accounts");
    const before = asked();
    // Gas arrives in the meantime.
    const gas = { evm: session.getSession().evm, wnim_luna: 0, native_wei: "1000000000000000000" };
    server.answers["GET /api/polygon/accounts"] = [200, gas];
    await pass(29);
    assert.equal(asked(), before);
    await pass(1);
    assert.equal(asked(), before + 1);
    assert.equal(session.getBalances()!.native_wei, gas.native_wei);

    // Nobody looks at it while it is hidden.
    await hide(true);
    await pass(120);
    assert.equal(asked(), before + 1);
    await hide(false);
    assert.equal(asked(), before + 2);
    closePage();
    vi.useRealTimers();
  }
});

test("transfers are followed while an EVM wallet does not say which account it has", async () => {
  const stored = JSON.stringify({
    nimiq: { address: SAVINGS, label: "Savings" },
    walletId: "injected",
    welcomed: true,
  });
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const page = await openPage({ connect: [], restore: false, stored, records: [lock()] });
  page.provider.user.eth_accounts = () => new Promise(() => {});
  page.server.answers["GET /api/polygon/locks/"] = [200, { phase: "included", ...LOCK_HEIGHTS }];
  // As main.ts starts them.
  void page.session.restore();
  page.tracker.start();
  await settle();
  assert.equal(page.store.get("the-lock")!.state!.phase, "included");
  const asked = () => page.server.asked.map(({ what }) => what.replace(/[0-9a-f]{64}/, ""));
  assert.deepEqual(asked().toSorted(), ["GET /api/polygon/accounts", "GET /api/polygon/locks/"]);
  page.server.asked = [];
  vi.advanceTimersByTime(30_000);
  await settle();
  assert.deepEqual(asked().toSorted(), ["GET /api/polygon/accounts", "GET /api/polygon/locks/"]);

  // What others sent is looked up once both accounts are known, without a round in between.
  assert.deepEqual(page.tracker.foreignTransfers(), []);
});
