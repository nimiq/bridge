import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";

import * as api from "../../frontend/src/api.ts";
import { ApiError } from "../../frontend/src/api.ts";
import { setContext } from "../../frontend/src/context.ts";
import { CONFIG, ETHEREUM } from "./view-fixtures.ts";

const realFetch = globalThis.fetch;
beforeEach(() => setContext(CONFIG));
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** The configuration of the bridge that the page's address names. */
const getConfig = () => api.getConfig("polygon");

/** A server that answers every request with `body`. */
function serve(status: number, body: string) {
  globalThis.fetch = async () => new Response(body, { status });
}

async function failure(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    assert.ok(error instanceof ApiError);
    return error;
  }
  assert.fail("The call should have been rejected.");
}

test("an answer that is not JSON, or null, is not an empty answer", async () => {
  for (const body of ["<html>a proxy's page</html>", "", "null"]) {
    serve(200, body);
    const error = await failure(getConfig());
    assert.equal(error.message, "The server's answer could not be read.", body);
    assert.equal(error.status, 200, body);
    assert.equal(error.code, "unreadable", body);
    // A send may have been carried out.
    assert.equal(error.refused, false, body);
  }
});

test("a failure that is not JSON keeps its status as the message", async () => {
  for (const body of ["<html>bad gateway</html>", "null"]) {
    serve(502, body);
    const error = await failure(getConfig());
    assert.equal(error.message, "HTTP 502");
    assert.equal(error.status, 502);
  }
});

test("an answer with JSON passes", async () => {
  serve(200, JSON.stringify({ scope: "x" }));
  assert.deepEqual(await getConfig(), { scope: "x" });
});

test("only questions whose answer somebody waits for, and that change nothing, have a time limit", async () => {
  const limited: string[] = [];
  globalThis.fetch = async (path, options) => {
    if (options?.signal) limited.push(path as string);
    return new Response("{}", { status: 200 });
  };
  await api.getStatus();
  await api.getLock("ab");
  await api.getBurn("cd", "NQ07");
  await api.getTransaction("evm", "ef");
  await getConfig();
  await api.getBridges();
  await api.getAccounts("a");
  await api.getOpenTransfers("a", "b");
  await api.send("lock", "00");
  assert.deepEqual(limited, [
    "/api/polygon/status",
    "/api/polygon/locks/ab",
    "/api/polygon/burns/cd?target=NQ07",
    "/api/polygon/transactions/evm/ef",
    "/api/polygon/config",
    "/api/bridges",
    "/api/polygon/accounts?nimiq=a",
  ]);
});

test("everything is asked of the bridge that the page is on", async () => {
  const asked: string[] = [];
  globalThis.fetch = async (path, options) => {
    asked.push(`${options?.method ?? "GET"} ${path as string}`);
    return new Response("{}", { status: 200 });
  };
  setContext(ETHEREUM);
  await api.getStatus();
  await api.getOpenTransfers("a", "b");
  await api.prepare("mint", { tx_hash: "ab", evm: "0x" });
  await api.send("release", "00");
  assert.deepEqual(asked, [
    "GET /api/ethereum/status",
    "GET /api/ethereum/transfers?nimiq=a&evm=b",
    "POST /api/ethereum/prepare/mint",
    "POST /api/ethereum/send/release",
  ]);
});

test("which bridge it is, and which there are, is asked before the page is on one", async () => {
  const asked: string[] = [];
  globalThis.fetch = async (path) => {
    asked.push(path as string);
    return new Response("{}", { status: 200 });
  };
  await api.getConfig("ethereum-sepolia");
  await api.getBridges();
  assert.deepEqual(asked, ["/api/ethereum-sepolia/config", "/api/bridges"]);
});

test("a server that hangs at the start is one that cannot be reached", async () => {
  const limit = new AbortController();
  const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  globalThis.fetch = (_path, options) =>
    new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("Too late")));
    });
  const asking = failure(getConfig());
  limit.abort();
  const hangs = new Promise<string>((resolve) => setTimeout(() => resolve("hangs"), 200));
  const told = await Promise.race([asking.then(({ code }) => code), hangs]);
  assert.equal(told, "timeout");
  spy.mockRestore();
});

test("no answer in time is told as that, also when it stops half way", async () => {
  const late = new DOMException("Too late", "TimeoutError");
  for (const cut of ["before", "within"]) {
    const limit = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    globalThis.fetch = async () => {
      limit.abort(late);
      if (cut === "before") throw late;
      const body = new ReadableStream({ start: (stream) => stream.error(late) });
      return new Response(body, { status: 200 });
    };
    const error = await failure(api.getLock("ab"));
    assert.equal(error.message, "The server did not answer in time. Try again.", cut);
    assert.deepEqual([error.status, error.code, error.refused], [0, "timeout", false], cut);
    assert.equal(spy.mock.lastCall![0], 20_000);
    spy.mockRestore();
  }
});
