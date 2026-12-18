import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";

import { CONFIG } from "./view-fixtures.ts";

/** What the server is asked, each answered by hand. */
let asked: {
  answer: (body: unknown, status?: number) => Promise<void>;
  fail: () => Promise<void>;
}[];
let limits: { ms: number; end: () => void }[];
let page: { hidden: boolean; listeners: (() => void)[] };

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  asked = [];
  page = { hidden: false, listeners: [] };
  const turn = () => vi.advanceTimersByTimeAsync(0);
  // The browser's own clock, which stands still here: `limits` has what it would end, and after
  // how long.
  limits = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const limit = new AbortController();
    limits.push({ ms, end: () => limit.abort(new DOMException("Too late", "TimeoutError")) });
    return limit.signal;
  });
  vi.stubGlobal("fetch", (path: string, options?: RequestInit) => {
    assert.equal(path, "/api/polygon/status");
    return new Promise<Response>((resolve, reject) => {
      const { signal } = options ?? {};
      signal?.addEventListener("abort", () => reject(signal.reason as Error));
      asked.push({
        answer: async (body, status = 200) => {
          resolve(new Response(JSON.stringify(body), { status }));
          await turn();
        },
        fail: async () => {
          reject(new TypeError("Failed to fetch"));
          await turn();
        },
      });
    });
  });
  vi.stubGlobal("document", {
    get hidden() {
      return page.hidden;
    },
    addEventListener: (name: string, listener: () => void) => {
      assert.equal(name, "visibilitychange");
      page.listeners.push(listener);
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The module afresh, with what its listeners read each time that they were told. */
async function open() {
  const { setContext } = await import("../../frontend/src/context.ts");
  setContext(CONFIG);
  const health = await import("../../frontend/src/health.ts");
  const told: unknown[] = [];
  health.onStatus(() => void told.push(health.getStatus()));
  return { ...health, told };
}

test("an answer is told, and so is that there was none", async () => {
  const { getStatus, refresh, told } = await open();
  assert.equal(getStatus(), null);
  const first = refresh();
  assert.deepEqual(told, []);
  await asked[0]!.answer({ index: 1 });
  await first;
  assert.deepEqual(told, [{ index: 1 }]);

  const second = refresh();
  // What is known stays until there is an answer, or none.
  assert.deepEqual(getStatus(), { index: 1 });
  await asked[1]!.fail();
  await second;
  void refresh();
  await asked[2]!.answer({ error: "No." }, 500);
  assert.deepEqual(told, [{ index: 1 }, null, null]);
});

test("a late answer does not take the place of a newer one", async () => {
  const { getStatus, refresh, told } = await open();
  void refresh();
  void refresh();
  await asked[1]!.answer({ index: 2 });
  await asked[0]!.fail();
  assert.deepEqual(getStatus(), { index: 2 });
  assert.equal(told.length, 1);
});

test("a server that is slower than the questions is still heard", async () => {
  for (const works of [true, false]) {
    vi.resetModules();
    asked = [];
    const { getStatus, start, told } = await open();
    start();
    // Each answer comes 40 s after its question, and the next question before it.
    vi.advanceTimersByTime(30_000);
    for (let index = 0; index < 3; index += 1) {
      vi.advanceTimersByTime(10_000);
      if (works) await asked[index]!.answer({ index });
      else await asked[index]!.fail();
      assert.equal(told.length, index + 1);
      assert.deepEqual(getStatus(), works ? { index } : null);
      vi.advanceTimersByTime(20_000);
    }
    vi.clearAllTimers();
  }
});

test("only what is older than the last answer is dropped", async () => {
  const { refresh, told } = await open();
  for (let time = 0; time < 4; time += 1) void refresh();
  await asked[1]!.answer({ index: 1 });
  await asked[0]!.answer({ index: 0 });
  await asked[3]!.fail();
  await asked[2]!.answer({ index: 2 });
  assert.deepEqual(told, [{ index: 1 }, null]);
});

test("a server that does not answer within 20 s gave no answer", async () => {
  const { refresh, told } = await open();
  const waiting = refresh();
  assert.deepEqual(
    limits.map(({ ms }) => ms),
    [20_000],
  );
  assert.deepEqual(told, []);
  limits[0]!.end();
  await waiting;
  assert.deepEqual(told, [null]);
});

test("the server is asked every 30 s, not while the page is hidden, and at once on return", async () => {
  const { start } = await open();
  start();
  assert.equal(asked.length, 1);
  vi.advanceTimersByTime(29_000);
  assert.equal(asked.length, 1);
  vi.advanceTimersByTime(1_000);
  assert.equal(asked.length, 2);

  const turn = (hidden: boolean) => {
    page.hidden = hidden;
    for (const listener of page.listeners) listener();
  };
  turn(true);
  vi.advanceTimersByTime(90_000);
  assert.equal(asked.length, 2);
  turn(false);
  assert.equal(asked.length, 3);
});
