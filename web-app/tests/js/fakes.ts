// Stand-ins for what is around the page: its server, the Hub, an EVM wallet, the browser's storage
// and locks. `openPage` starts the page's own modules between them, afresh each time.

import assert from "node:assert/strict";
import { vi } from "vite-plus/test";

import type { Locks } from "../../frontend/src/exclusive.ts";
import type { Config, TransferRecord } from "../../frontend/src/types.ts";
import type { Eip1193Provider, WalletChoice } from "../../frontend/src/wallets.ts";
import { CONFIG, METAMASK, SAVINGS } from "./view-fixtures.ts";

export const BRIDGE = "0x9414F31e8c9fc7BA4b24851451CE31a28919ce19";
export const NIMIQ_BRIDGE = "NQ56 QEK4 75PF DAYC 9G6H RJGQ 4VSQ 6TKF Y69M";
const PAGE_CONFIG: Config = {
  ...CONFIG,
  contracts: { ...CONFIG.contracts, evm_bridge: BRIDGE, nimiq_bridge: NIMIQ_BRIDGE },
};

/** `navigator.locks`, as far as it is used. */
export class FakeLocks implements Locks {
  #names = new Set<string>();

  /** How many are held. */
  get held() {
    return this.#names.size;
  }

  async request(
    name: string,
    { ifAvailable }: { ifAvailable: boolean },
    callback: (lock: { name: string } | null) => unknown,
  ) {
    assert.ok(ifAvailable);
    await Promise.resolve();
    if (this.#names.has(name)) return callback(null);
    this.#names.add(name);
    try {
      return await callback({ name });
    } finally {
      this.#names.delete(name);
    }
  }
}

/** `localStorage`. */
export function fakeStorage(kept = new Map<string, string>()) {
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
}

/** All that is waiting for nothing but its turn gets it. */
export async function settle() {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve));
}

// ── The server ─────────────────────────────────────────────────────────

/** A status and a body, a body that is no JSON, or a server that is not reached. */
export type Answer = [status: number, body: unknown] | "unreadable" | "offline";

export interface Asked {
  /** "POST /api/send/lock", without the query. */
  what: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
}

/** `fetch`, answered by `answers`: the longest start of "POST /api/send/lock" counts. */
export class FakeServer {
  asked: Asked[] = [];
  answers: Record<string, Answer | ((asked: Asked) => Answer | Promise<Answer>)> = {};

  fetch = async (path: string, options?: RequestInit): Promise<Response> => {
    const url = new URL(path, "http://page");
    const asked = {
      what: `${options?.method ?? "GET"} ${url.pathname}`,
      query: Object.fromEntries(url.searchParams),
      body: JSON.parse((options?.body as string | undefined) ?? "{}") as Record<string, unknown>,
    };
    this.asked.push(asked);
    const known = Object.keys(this.answers)
      .filter((start) => asked.what.startsWith(start))
      .sort((a, b) => b.length - a.length)[0];
    assert.ok(known !== undefined, `Nobody answers ${asked.what}`);
    const answer = this.answers[known]!;
    const given = typeof answer === "function" ? await answer(asked) : answer;
    if (given === "offline") throw new TypeError("Failed to fetch");
    if (given === "unreadable") return new Response("<html>a proxy</html>", { status: 200 });
    return new Response(JSON.stringify(given[1]), { status: given[0] });
  };

  /** What was asked for that can move money, in its order. */
  get posts() {
    return this.asked.map(({ what }) => what).filter((what) => what.startsWith("POST"));
  }

  sent(what: string) {
    return this.asked.filter((asked) => asked.what === what).map(({ body }) => body);
  }
}

// ── The wallets ────────────────────────────────────────────────────────

export const SIGNED = { hex: "c0ffee", hash: "cc".repeat(32) };
export const EVM_HASH = "ee".repeat(32);

/** The Hub's window: it opens at once, and looks at the request when it has loaded. */
export class FakeHub {
  asked: string[] = [];
  requests: unknown[] = [];
  /** While the user looks at the request: wait here, do something else, or throw to fail. */
  user: () => unknown = () => {};

  async #open<T>(method: string, request: unknown, answer: T): Promise<T> {
    this.asked.push(method);
    await Promise.resolve();
    this.requests.push(await request);
    await this.user();
    return answer;
  }

  chooseAddress = (request: unknown) =>
    this.#open("chooseAddress", request, { address: SAVINGS, label: "Savings" });

  sign = (method: string) => (request: unknown) =>
    this.#open(method, request, { serializedTx: SIGNED.hex, hash: SIGNED.hash.toUpperCase() });
}

/** An EVM wallet on the bridge's chain. */
export class FakeProvider implements Eip1193Provider {
  account = METAMASK;
  chain = CONFIG.evm.chain_id;
  asked: string[] = [];
  sent: unknown[] = [];
  /** By method: what happens before it is answered. Throw to fail. */
  user: Record<string, () => unknown> = {};
  #listeners = new Map<string, Set<(...args: never[]) => void>>();

  async request({ method, params }: { method: string; params?: unknown[] }) {
    this.asked.push(method);
    await this.user[method]?.();
    switch (method) {
      case "eth_accounts":
      case "eth_requestAccounts":
        return [this.account];
      case "eth_chainId":
        return `0x${this.chain.toString(16)}`;
      case "wallet_switchEthereumChain":
        this.chain = Number((params as [{ chainId: string }])[0].chainId);
        return null;
      case "eth_getCode":
        return "0x60";
      case "eth_sendTransaction":
        this.sent.push(params?.[0]);
        return `0x${EVM_HASH.toUpperCase()}`;
    }
    throw new Error(`unexpected ${method}`);
  }

  on(event: string, listener: (...args: never[]) => void) {
    const listeners = this.#listeners.get(event) ?? new Set();
    this.#listeners.set(event, listeners.add(listener));
  }

  removeListener(event: string, listener: (...args: never[]) => void) {
    this.#listeners.get(event)?.delete(listener);
  }

  #emit(event: string, value: unknown) {
    for (const listener of this.#listeners.get(event) ?? []) {
      (listener as (value: unknown) => void)(value);
    }
  }

  /** The user picks another account in the wallet, or none. */
  switchTo(account: string | null) {
    this.account = account ?? "";
    this.#emit("accountsChanged", account ? [account] : []);
  }

  /** The user picks another network in the wallet. */
  changeChain(chain: number) {
    this.chain = chain;
    this.#emit("chainChanged", `0x${chain.toString(16)}`);
  }
}

/** What a wallet throws. */
export const walletError = (code: number, message = "no") =>
  Object.assign(new Error(message), { code });

// ── The page ───────────────────────────────────────────────────────────

/** What the server prepares for a lock that was asked for with `body`. */
export const preparedLock = (body: Record<string, unknown>) => ({
  sender: body.nimiq,
  bridge: NIMIQ_BRIDGE,
  evm_chain_id: 137,
  evm_bridge: BRIDGE,
  evm_recipient: body.evm,
  nonce: 8,
  value_luna: Math.round(Number(body.amount) * 1e5),
  validity_start_height: 41_208_000,
  expires_at_block: 41_215_200,
});

/** The 20 bytes of an address of either chain, as hex. */
export function bytesOf(address: string) {
  if (address.startsWith("0x")) return address.slice(2).toLowerCase();
  const digits = address.replaceAll(" ", "").slice(4);
  const bits = digits.split("").map((digit) => "0123456789ABCDEFGHJKLMNPQRSTUVXY".indexOf(digit));
  const all = bits.map((five) => five.toString(2).padStart(5, "0")).join("");
  return all.replace(/.{4}/g, (four) => Number.parseInt(four, 2).toString(16));
}

/** A number as the EVM writes it: 32 bytes, as hex. */
const word = (value: number) => BigInt(value).toString(16).padStart(64, "0");

/** The call that burns, as the server writes it: its data. */
export const burnData = (target: string, nonce: number, luna: number) =>
  `0x8827ff2b${word(0x60)}${word(nonce)}${word(luna)}${word(20)}${bytesOf(target).padEnd(64, "0")}`;

/** What the server prepares for a burn that was asked for with `body`. */
export const preparedBurn = (body: Record<string, unknown>) => {
  const luna = Math.round(Number(body.amount) * 1e5);
  return {
    chain_id: 137,
    from: String(body.evm),
    to: BRIDGE,
    data: burnData(String(body.nimiq), 5, luna),
    nonce: 5,
    target: String(body.nimiq),
    amount_luna: luna,
  };
};

/** The call that mints, as far as anybody looks at it. */
export const MINT_DATA = "0xbc84f1f8a1";

/** What the server prepares to mint `readyLock`. */
export const PREPARED_MINT = {
  chain_id: 137,
  from: METAMASK,
  to: BRIDGE,
  data: MINT_DATA,
  nonce: 7,
};

const ITS_BURN = {
  source: BRIDGE,
  target: SAVINGS,
  nonce: 4,
  amount_luna: 250_000_000,
  chain_id: 137,
  nimiq_bridge: NIMIQ_BRIDGE,
};

/** The record of a burn, which is what the Hub signs: that of `readyBurn`, with changes. */
export function burnRecord(changes: Partial<typeof ITS_BURN> = {}) {
  const its = { ...ITS_BURN, ...changes };
  const numbers = word(its.nonce) + word(its.amount_luna) + word(its.chain_id);
  return bytesOf(its.source) + bytesOf(its.target) + numbers + bytesOf(its.nimiq_bridge);
}

/** What it prepares for the release of `readyBurn`, or of another burn. */
export const preparedRelease = (its: { nonce?: number; amount_luna?: number } = {}) => ({
  bridge: NIMIQ_BRIDGE,
  recipient: SAVINGS,
  burn_record: burnRecord(its),
  merkle_proof: "02",
  oracle_state_index: 3,
  validity_start_height: 41_208_000,
  nonce: its.nonce ?? ITS_BURN.nonce,
  amount_luna: its.amount_luna ?? ITS_BURN.amount_luna,
});
export const PREPARED_RELEASE = preparedRelease();

/** What the server says of a bridge where nothing is going on. */
const QUIET: FakeServer["answers"] = {
  "GET /api/accounts": ({ query }) => [
    200,
    {
      ...(query.nimiq && { nimiq: query.nimiq, nim_luna: 1_000_000_000 }),
      ...(query.evm && { evm: query.evm, wnim_luna: 2_000_000_000, native_wei: "3" }),
    },
  ],
  "GET /api/transfers": [200, { transfers: [] }],
  "GET /api/locks/": [200, { phase: "unknown", head: 41_208_000 }],
  "GET /api/burns/": [200, { phase: "unknown" }],
  "GET /api/transactions/": [200, { phase: "unknown" }],
  "POST /api/prepare/lock": ({ body }) => [200, preparedLock(body)],
  "POST /api/prepare/burn": ({ body }) => [200, preparedBurn(body)],
  "POST /api/prepare/mint": [200, PREPARED_MINT],
  "POST /api/prepare/release": [200, PREPARED_RELEASE],
  "POST /api/send/": [200, { tx_hash: SIGNED.hash }],
};

// ── The browser's tab ──────────────────────────────────────────────────

/** Where the page is, and where the Hub that `PAGE_CONFIG` names. */
export const PAGE_URL = "http://page/";
const HUB_ORIGIN = new URL(CONFIG.hub_url).origin;

/** The user agent of MetaMask's app on a phone, as the Hub opens in place of the page there. */
export const METAMASK_MOBILE =
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 " +
  "Mobile Safari/537.36 MetaMaskMobile";

/** `window.location`, of a tab. Going anywhere adds to its history: the page does not go. */
class FakeLocation {
  #tab: FakeTab;

  constructor(tab: FakeTab) {
    this.#tab = tab;
  }

  get #url() {
    return new URL(this.href);
  }

  get href() {
    return this.#tab.current.href;
  }

  set href(next: string) {
    this.#tab.referrer = this.origin;
    this.#tab.entries.push({ href: next, state: null });
    this.#tab.ahead = [];
    this.#tab.going = true;
  }

  get origin() {
    return this.#url.origin;
  }

  get pathname() {
    return this.#url.pathname;
  }

  get search() {
    return this.#url.search;
  }

  get hash() {
    return this.#url.hash;
  }
}

/** `window.history`, of a tab. */
class FakeHistory {
  #tab: FakeTab;

  constructor(tab: FakeTab) {
    this.#tab = tab;
  }

  get state() {
    return this.#tab.current.state;
  }

  replaceState(state: unknown, _title: string, href?: string) {
    const current = this.#tab.current;
    current.state = state;
    if (href) current.href = new URL(href, current.href).href;
  }
}

/**
 * A tab of the browser, across loads of the page: where it is, its history and its session storage.
 * The Hub opens in it in place of the page, and answers by sending the user back.
 */
export class FakeTab {
  sessionStorage = fakeStorage();
  /** The page that led here, as `document.referrer` has it. */
  referrer = "";
  /** Its history, the current entry last. */
  entries: { href: string; state: unknown }[] = [{ href: PAGE_URL, state: null }];
  /** What the user went back from, the nearest entry last. */
  ahead: { href: string; state: unknown }[] = [];
  /** Whether the page was sent elsewhere and is still there, as it does not go: until it loads. */
  going = false;
  location = new FakeLocation(this);
  history = new FakeHistory(this);

  get current() {
    return this.entries.at(-1)!;
  }

  /** What the page asked the Hub for, while it is there. */
  get asked(): { command: string; args: unknown[] } | null {
    const url = new URL(this.location.href);
    if (url.origin !== HUB_ORIGIN) return null;
    const hash = new URLSearchParams(url.hash.slice(1));
    return { command: hash.get("command")!, args: JSON.parse(hash.get("args") ?? "[]") };
  }

  /** The Hub sends the user back with its answer, as `ok` or as the message of an error. */
  answer(answer: { ok: unknown } | { error: string }) {
    const hash = new URLSearchParams(new URL(this.location.href).hash.slice(1));
    const back = new URL(hash.get("returnURL")!);
    const reply = new URLSearchParams({
      id: hash.get("id")!,
      ...("ok" in answer
        ? { status: "ok", result: JSON.stringify(answer.ok) }
        : { status: "error", result: JSON.stringify({ message: answer.error }) }),
    });
    back.hash = reply.toString();
    this.location.href = back.href;
  }

  /** The user goes back to the page with the browser's button. */
  goBack() {
    this.ahead.push(this.entries.pop()!);
    this.referrer = "";
  }

  /** And forward again, to where they went back from. */
  goForward() {
    this.entries.push(this.ahead.pop()!);
    this.referrer = "";
  }

  /** `window.stop`: a page that was sent elsewhere and is still there does not go any more. */
  stop() {
    if (this.going) this.entries.pop();
    this.going = false;
  }
}

/** Where the session is kept. The wallet with the id "injected" is `window.ethereum`. */
export const SESSION_KEY = "nimiq-bridge:session";

/** Call after each test, as `openPage` puts its stand-ins where the browser's own would be. */
export function closePage() {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}

/**
 * The page's modules with everything around them, and what the page was told.
 *
 * @param connect  the sides that are connected already
 * @param restore  whether the last session is taken up, without which no Nimiq side can connect
 * @param stored  the session of the last visit, as localStorage has it
 * @param locks  without them it is a browser that has none
 * @param beside  another tab that is open already: the same storage and server, but its own wallets
 * @param tab  the tab of the browser, if the page loads in it once more. One in which the user agent
 *   is that of MetaMask's app: the Hub opens there in place of the page, which leaves for it
 * @param agent  another user agent for that tab. Its Hub is the real client then, too: no popup opens
 */
export async function openPage({
  connect = ["nimiq", "evm"],
  restore = true,
  stored,
  records = [],
  locks,
  beside,
  tab,
  agent = METAMASK_MOBILE,
}: {
  connect?: ("nimiq" | "evm")[];
  restore?: boolean;
  stored?: string;
  records?: TransferRecord[];
  locks?: Locks;
  beside?: { storage: ReturnType<typeof fakeStorage>; server: FakeServer };
  tab?: FakeTab;
  agent?: string;
} = {}) {
  vi.resetModules();
  const server = beside?.server ?? new FakeServer();
  if (!beside) server.answers = { ...QUIET };
  const storage = beside?.storage ?? fakeStorage();
  if (stored !== undefined) storage.setItem(SESSION_KEY, stored);
  const hub = new FakeHub();
  const provider = new FakeProvider();
  const choice: WalletChoice = { id: "io.metamask", name: "MetaMask", provider };
  // What the Hub's client looks at when it is made.
  const inTab = tab ?? new FakeTab();
  // Wherever the tab was sent, it is there by now.
  inTab.going = false;
  vi.stubGlobal("window", {
    innerWidth: 1000,
    innerHeight: 800,
    sessionStorage: inTab.sessionStorage,
    location: inTab.location,
    history: inTab.history,
    stop: () => inTab.stop(),
    ethereum: provider,
  });
  vi.stubGlobal("history", inTab.history);
  const referrer = inTab.referrer;
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false, referrer }));
  vi.stubGlobal("navigator", { locks, ...(tab && { userAgent: agent }) });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("fetch", server.fetch);

  const { default: HubApi } = await import("../../frontend/src/vendor/hub-api.js");
  // In place of the page, the Hub's own client sends the user to the Hub: the tab answers then.
  if (tab) {
    for (const method of ["debug", "log", "warn"] as const) {
      vi.spyOn(console, method).mockImplementation(() => {});
    }
  } else {
    vi.spyOn(HubApi.prototype, "chooseAddress").mockImplementation(hub.chooseAddress);
    for (const method of ["signBridgeLock", "signBridgeRelease"] as const) {
      vi.spyOn(HubApi.prototype, method).mockImplementation(hub.sign(method));
    }
  }

  const context = await import("../../frontend/src/context.ts");
  const session = await import("../../frontend/src/session.ts");
  const tracker = await import("../../frontend/src/tracker.ts");
  const actions = await import("../../frontend/src/actions.ts");
  const { Store } = await import("../../frontend/src/store.ts");
  context.setContext(PAGE_CONFIG);
  const store = new Store(storage, "test");
  for (const record of records) store.add(record);
  tracker.init(store);
  const shown: string[] = [];
  /** The amounts that the page put back in their fields. */
  const refilled: [string, string][] = [];
  /** What the page read each time it was told of a change. */
  const told: { busy: string | null; problem: string | null }[] = [];
  actions.init(store, {
    show: (id) => void shown.push(id),
    refill: (kind, amount) => void refilled.push([kind, amount]),
    changed: () =>
      void told.push({
        busy: actions.getBusy()?.during ?? null,
        problem: actions.getProblem()?.message ?? null,
      }),
  });
  if (restore) await session.restore();
  if (connect.includes("nimiq")) {
    // In place of the page, the Hub would take the page away.
    if (tab) session.useNimiq({ address: SAVINGS, label: "Savings" });
    else await session.connectNimiq();
  }
  if (connect.includes("evm")) await session.connectEvm(choice);
  await settle();
  server.asked = [];
  hub.asked = [];
  hub.requests = [];
  provider.asked = [];

  return {
    actions,
    session,
    tracker,
    store,
    storage,
    server,
    hub,
    provider,
    choice,
    shown,
    told,
    refilled,
    tab: inTab,
  };
}
