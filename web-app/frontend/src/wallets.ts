// The two wallets: the Nimiq Hub in a popup, or in place of the page where no popup opens, and an EVM
// wallet in the browser.
//
// No key ever reaches this page. It asks, and the user approves in the wallet itself.

import { addressBytes, burnCall, isMintCall, readBurnRecord } from "./burn.ts";
import { sameAddress } from "./store.ts";
import type {
  EvmCall,
  EvmChain,
  PreparedBurn,
  PreparedLock,
  PreparedMint,
  PreparedRelease,
  Session,
  TransferRecord,
} from "./types.ts";
import HubApi from "./vendor/hub-api.js";
import type {
  ChooseAddressRequest,
  ChooseAddressResult,
  RequestBehavior,
  SignBridgeLockRequest,
  SignBridgeReleaseRequest,
  SignedTransaction,
} from "./vendor/hub-api.js";

const APP_NAME = "Nimiq Bridge";

/** An EIP-1193 provider, as far as it is used. What it answers is for the caller to say. */
export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: never[]) => void): void;
  removeListener?(event: string, listener: (...args: never[]) => void): void;
}

/** What of the EVM chain a wallet uses. */
export type WalletChain = Pick<
  EvmChain,
  "chain_id" | "label" | "native_symbol" | "explorer_url" | "wallet_rpc_url"
>;

/** A wallet the user can pick. */
export interface WalletChoice {
  id: string;
  name: string;
  provider: Eip1193Provider;
}

/** What a wallet announces (EIP-6963). Whatever it sends is checked before it is kept. */
interface Announcement {
  info: { rdns: string; name: string };
  provider: Eip1193Provider;
}

declare global {
  interface WindowEventMap {
    "eip6963:announceProvider": CustomEvent<Announcement | undefined>;
  }
  interface Window {
    ethereum?: Eip1193Provider & { isMetaMask?: unknown };
  }
}

/** What the wallets and the Hub throw: only `message`, and perhaps a `code`, can be counted on. */
interface Failure {
  message?: string;
  code?: unknown;
  data?: { originalError?: { code?: unknown } };
}

/** An error of `send`: `maybeSent` says whether the transaction may have gone out. */
export type SendError = Error & { maybeSent?: boolean };

/**
 * Why a wallet failed, for what the user is shown. Never for deciding whether something was sent:
 * that is `maybeSent`, and only that.
 */
export type WalletCode =
  | "hub-closed"
  | "hub-blocked"
  /** Not of the Hub, but of actions.ts: it was to open in place of the page, which is still here. */
  | "hub-unopened"
  | "evm-declined"
  | "evm-network"
  | "evm-account"
  | "evm-busy"
  /** Refused, as the site's access to the account is void. Nothing was sent. */
  | "evm-unauthorized"
  /** Not of a wallet, but of actions.ts: it was sent, and the browser could not store that. */
  | "unkept";

/** An error of a wallet, with the reason why. */
export class WalletError extends Error {
  name = "WalletError";
  code: WalletCode;

  constructor(message: string, code: WalletCode) {
    super(message);
    this.code = code;
  }
}

/** The user closed the wallet or declined. Nothing happened, so it is no error to shout about. */
export class DeclinedError extends WalletError {
  name = "DeclinedError";
}

/**
 * The page is on its way to the Hub, which opens in place of it. Nothing has failed: the answer
 * comes to `Hub.returned`, once the page has loaded anew.
 */
export class LeavingError extends Error {
  name = "LeavingError";
}

/**
 * The server prepared the release of another burn than the record is about, or of another amount.
 * Either may be wrong: what the chain says of the burn tells.
 */
export class OtherBurnError extends Error {
  name = "OtherBurnError";
}

// ── The Nimiq Hub ────────────────────────────────────────────────────

const hexToBytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));

/** What each request of the Hub takes and gives. */
interface Requests {
  chooseAddress: ChooseAddressRequest;
  signBridgeLock: SignBridgeLockRequest;
  signBridgeRelease: SignBridgeReleaseRequest;
}
interface Answers {
  chooseAddress: ChooseAddressResult;
  signBridgeLock: SignedTransaction;
  signBridgeRelease: SignedTransaction;
}

/** What the Hub gives for each request: the transactions with their hashes as the page writes them. */
interface Given {
  chooseAddress: NonNullable<Session["nimiq"]>;
  signBridgeLock: Signed;
  signBridgeRelease: Signed;
}

/** A transaction that the Hub signed, in hex. */
export interface Signed {
  hex: string;
  hash: string;
}

/**
 * What the page keeps of a request while the Hub is open in its place, to go on with once it is
 * back: what the server prepared, and the accounts of the lock or the record of the burn. With a
 * burn that somebody else made, also the user's own accounts when they asked for it, or null.
 */
export interface Kept {
  chooseAddress: null;
  signBridgeLock: { prepared: PreparedLock; nimiq: string; evm: string };
  signBridgeRelease: {
    prepared: PreparedRelease;
    record: TransferRecord;
    own: { nimiq: string; evm: string } | null;
  };
}

/**
 * What the Hub was asked when it opened in place of the page, and what it answered: or `error`.
 * `memory` is what the page had said with `Hub.takeAlong` when it left, as JSON gives it back.
 */
export type Returned = {
  [M in keyof Kept]: { method: M; kept: Kept[M]; memory: unknown } & (
    | { given: Given[M]; error?: undefined }
    | { given?: undefined; error: Error }
  );
}[keyof Kept];

/** What the Hub's client calls each request when it sends it away with the user. */
const COMMANDS = {
  chooseAddress: "choose-address",
  signBridgeLock: "sign-bridge-lock",
  signBridgeRelease: "sign-bridge-release",
} as const;

/** Where the Hub's client keeps its requests, and the id of the answer in the page's address. */
const REQUESTS_KEY = "rpcRequests";
const ANSWER_PARAM = "rpcId";

/**
 * Where the page was when it loaded, before anything is drawn: the Hub's answer is in that address,
 * or in the state of that entry of the history if the user went back from the Hub. By the time the
 * Hub's client is asked for it, the user may have followed a link of the header, and be elsewhere.
 */
const arrival = {
  href: globalThis.window?.location?.href,
  state: globalThis.window?.history?.state as unknown,
};

/** A place in the tab's history: its address, and the state that the page keeps with it. */
interface Place {
  href: string;
  state: unknown;
}

/** What the Hub puts in the page's address as it sends the user back: `id`, `status`, `result`. */
const ANSWER_KEYS = ["id", "status", "result"];
const fragmentOf = (href: string) => new URLSearchParams(new URL(href).hash.slice(1));

const UNREADABLE = "The answer of the Nimiq Hub cannot be read.";

const isPhone = (agent: string) => /Android|iPhone|iPad|iPod|Mobile/i.test(agent);

/**
 * Whether the Hub has to open in place of the page, as no popup can: in the browser of MetaMask's
 * app. That names itself in its user agent; on a phone, a wallet that says it is MetaMask is that
 * app, as the browsers of phones have no extensions.
 */
export function hubOpensInPlace(): boolean {
  const agent = globalThis.navigator?.userAgent ?? "";
  if (/MetaMaskMobile/i.test(agent)) return true;
  return isPhone(agent) && globalThis.window?.ethereum?.isMetaMask === true;
}

/** The bridge, as the page knows it from its configuration: what a signature may be for. */
export interface HubBridge {
  nimiq_bridge: string;
  evm_bridge: string;
  evm_chain_id: number;
}

/** What the user asked for, to lock or to burn. The addresses are those that the page shows. */
export interface Asked {
  nimiq: string;
  evm: string;
  luna: bigint | null;
}

/** The burn to be released, as the page shows it. What is null is not known, nor compared. */
export interface AskedRelease {
  nimiq: string;
  nonce: number | null;
  luna: number | null;
}

/** Whether the server named this address. One that is missing is none, also if both are. */
const isThat = (given: unknown, known: string) =>
  typeof given === "string" && known.trim() !== "" && sameAddress(given, known);

/**
 * Throw unless this call is the burn that was asked for. Its data is what counts, and says the same
 * as the rest: so the number that the page keeps is the one that is burned with, too.
 */
export function requireBurn(call: PreparedBurn, asked: Asked, bridge: HubBridge) {
  const refuse = (what: string): never => {
    throw new Error(`The server prepared a burn ${what}. Nothing was burned.`);
  };
  if (!isThat(call.to, bridge.evm_bridge) || call.chain_id !== bridge.evm_chain_id) {
    refuse("on something else than the bridge");
  }
  if (!isThat(call.from, asked.evm) || !isThat(call.target, asked.nimiq)) {
    refuse("between other accounts than yours");
  }
  if (asked.luna === null || !isLuna(call.amount_luna, asked.luna)) {
    refuse("of another amount than yours");
  } else if (call.data !== burnCall(asked.nimiq, call.nonce, asked.luna)) {
    refuse("whose call says something else");
  }
}

/**
 * Throw unless this call is a mint on the bridge, from the account that the page shows. The bridge is
 * the contract of the wNIM, too: other calls to it give them away, or let somebody else take them.
 *
 * What the mint is of is not compared. Its arguments are the proof of a lock, in which the
 * destination and the amount have no fixed place: numbers of any length and a field of the sender's
 * own stand before them, and which parser reads it depends on the protocol's version. The contract
 * checks that proof, and mints only to the account that calls it.
 */
export function requireMint(call: PreparedMint, account: string, bridge: HubBridge) {
  const refuse = (what: string): never => {
    throw new Error(`The server prepared a mint ${what}. Nothing was minted.`);
  };
  if (!isThat(call.to, bridge.evm_bridge) || call.chain_id !== bridge.evm_chain_id) {
    refuse("on something else than the bridge");
  }
  if (!isThat(call.from, account)) refuse("for another account than yours");
  if (!isMintCall(call.data)) refuse("whose call says something else");
}

const isLuna = (given: unknown, luna: bigint) =>
  Number.isSafeInteger(given) && BigInt(given as number) === luna;

/**
 * The Nimiq Hub. In a popup, each request resolves to what the Hub answers. In place of the page it
 * rejects with a `LeavingError` once the page is on its way there, so that nothing is held meanwhile:
 * the answer comes to `returned` once the Hub sends the user back.
 */
export class Hub {
  #api: HubApi;
  #bridge: HubBridge;
  #inPlace: () => boolean;
  #left = false;
  #memory: () => unknown = () => null;

  /**
   * @param inPlace  whether to open it in place of the page, which then leaves: see
   *   `hubOpensInPlace`. Asked each time the Hub is, as a wallet may tell later than the page loads
   *   that it is MetaMask's.
   */
  constructor(url: string, bridge: HubBridge, inPlace: () => boolean = () => false) {
    this.#api = new HubApi(url);
    this.#bridge = bridge;
    this.#inPlace = inPlace;
  }

  /**
   * Whether the page has left for the Hub, or was about to. If the browser shows it again as it was,
   * from its cache, nothing will answer it: it has to load anew, to hear from `returned`.
   */
  get left() {
    return this.#left;
  }

  /**
   * The page has not left for the Hub, long after it was sent there, and waits no longer. So it is
   * not sent there any more, when it may be in the middle of something else: the browser stops
   * going, and with that whatever else the page is loading just then, which it asks for again. Nor
   * is it a page that left, to the browser's cache; and loaded anew, it does not hear that the user
   * went back from a Hub that never opened.
   *
   * The request itself stays known. If the browser goes all the same, what the user signs there is
   * gone on with, as nothing else would tell them that it was not.
   */
  stay() {
    if (!this.#left) return;
    this.#left = false;
    window.stop();
    const { history } = window;
    const state = history.state as { rpcBackRejectionId?: unknown } | null;
    if (state?.rpcBackRejectionId == null) return;
    history.replaceState({ ...state, rpcBackRejectionId: null }, "");
  }

  /**
   * Say what the page knows only in memory, and must not lose. In place of the page the Hub takes
   * that page away, whatever it is asked: so this is read as the page leaves and kept with the
   * request, and `returned` hands it over again. It has to be JSON.
   */
  takeAlong(memory: () => unknown) {
    this.#memory = memory;
  }

  /** Let the user pick an address of theirs that can also sign for the bridge. */
  chooseAddress(): Promise<Given["chooseAddress"]> {
    const request = {
      appName: APP_NAME,
      // Neither can sign for the bridge.
      disableContracts: true,
      disableLedgerAccounts: true,
    };
    return this.#ask("chooseAddress", request, () => null);
  }

  /**
   * The Hub gets nothing that differs from what was asked for. Its window is open by then, and is
   * closed again, as when the server refuses.
   *
   * @param prepared  the server's answer. A promise, as browsers open a popup only right after a
   *   click, before that answer can be there.
   */
  signLock(prepared: Promise<PreparedLock>, asked: Asked) {
    const keep = (lock: PreparedLock) => ({ prepared: lock, nimiq: asked.nimiq, evm: asked.evm });
    return this.#sign("signBridgeLock", prepared, keep, (lock) => {
      const refuse = (what: string): never => {
        throw new Error(`The server prepared a lock ${what}. Nothing was locked.`);
      };
      const { nimiq_bridge: bridge, evm_bridge: evmBridge, evm_chain_id: chainId } = this.#bridge;
      if (
        !isThat(lock.bridge, bridge) ||
        !isThat(lock.evm_bridge, evmBridge) ||
        lock.evm_chain_id !== chainId
      ) {
        refuse("to something else than the bridge");
      }
      if (!isThat(lock.sender, asked.nimiq) || !isThat(lock.evm_recipient, asked.evm)) {
        refuse("between other accounts than yours");
      }
      if (asked.luna === null || !isLuna(lock.value_luna, asked.luna)) {
        refuse("of another amount than yours");
      }
      return {
        appName: APP_NAME,
        sender: lock.sender,
        bridge: lock.bridge,
        evmChainId: lock.evm_chain_id,
        evmBridge: lock.evm_bridge,
        evmRecipient: lock.evm_recipient,
        nonce: lock.nonce,
        value: lock.value_luna,
        validityStartHeight: lock.validity_start_height,
      };
    });
  }

  /**
   * As `signLock`. The burn's record is what is signed, so that is compared, and not what else the
   * server says of it. Rejects with `OtherBurnError` if it is about another burn or amount.
   *
   * @param record  the transfer that the burn is of, as the page knew it: kept for `returned`
   * @param own  the user's accounts, if the burn is somebody else's: kept as well
   */
  signRelease(
    prepared: Promise<PreparedRelease>,
    asked: AskedRelease,
    record: TransferRecord,
    own: Kept["signBridgeRelease"]["own"] = null,
  ) {
    const keep = (release: PreparedRelease) => ({ prepared: release, record, own });
    return this.#sign("signBridgeRelease", prepared, keep, (release) => {
      const refusal = (what: string) =>
        `The server prepared a release ${what}. Nothing was released.`;
      const burn = readBurnRecord(release.burn_record);
      if (!burn) throw new Error(refusal("of something that is no burn"));
      const { nimiq_bridge: bridge, evm_bridge: evmBridge, evm_chain_id: chainId } = this.#bridge;
      if (
        !isThat(release.bridge, bridge) ||
        burn.nimiqBridge !== addressBytes(bridge) ||
        burn.source !== addressBytes(evmBridge) ||
        burn.chainId !== BigInt(chainId)
      ) {
        throw new Error(refusal("from something else than the bridge"));
      }
      if (!isThat(release.recipient, asked.nimiq) || burn.target !== addressBytes(asked.nimiq)) {
        throw new Error(refusal("to another account than yours"));
      }
      if (asked.nonce !== null && burn.nonce !== BigInt(asked.nonce)) {
        throw new OtherBurnError(refusal("of another burn than this one"));
      }
      if (asked.luna !== null && burn.luna !== BigInt(asked.luna)) {
        throw new OtherBurnError(refusal("of another amount than yours"));
      }
      return {
        appName: APP_NAME,
        bridge: release.bridge,
        recipient: release.recipient,
        burnRecord: hexToBytes(release.burn_record),
        merkleProof: hexToBytes(release.merkle_proof),
        oracleStateIndex: release.oracle_state_index,
        validityStartHeight: release.validity_start_height,
      };
    });
  }

  #sign<M extends "signBridgeLock" | "signBridgeRelease", P>(
    method: M,
    prepared: Promise<P>,
    keep: (prepared: P) => Kept[M],
    toRequest: (prepared: P) => Requests[M],
  ): Promise<Signed> {
    const request = prepared.then(toRequest);
    // The Hub client looks at it only once its popup has loaded.
    request.catch(() => {});
    return this.#ask(method, request, () => prepared.then(keep));
  }

  /** @param keep  what the page needs once the Hub is back, if it opens in place of the page */
  async #ask<M extends keyof Requests>(
    method: M,
    request: Requests[M] | Promise<Requests[M]>,
    keep: () => Kept[M] | Promise<Kept[M]>,
  ): Promise<Given[M]> {
    // Each method takes the request of its own name, which `Requests` and `Answers` say.
    const ask = this.#api[method] as (
      request: Requests[M] | Promise<Requests[M]>,
      behavior?: RequestBehavior,
    ) => Promise<Answers[M]>;
    try {
      if (!this.#inPlace()) return givenOf(method, await ask.call(this.#api, request));
      // Whatever is refused, is refused here, before the page leaves.
      const ready = await request;
      const state = await keep();
      const local = { kept: state, memory: this.#memory() };
      const behavior = new HubApi.RedirectRequestBehavior(undefined, local);
      // An answer that is still in the address was read as the page started. It is there if the
      // user followed a link before that and came back: the entry that they left was not cleaned.
      dropAnswer();
      this.#left = true;
      await ask.call(this.#api, ready, behavior);
    } catch (error) {
      this.#left = false;
      throw hubError(error);
    }
    throw new LeavingError("The Nimiq Hub opens in place of the page.");
  }

  /**
   * What the Hub answered, if it was open in place of the page and has sent the user back to it, or
   * if the user went back from it. Ask once, as the page starts. The answer is then forgotten: loaded
   * anew, the page does not get it again. Only the request that the user went back from is not: they
   * may go forward to the Hub again and sign there, and that answer comes here like any other.
   *
   * Whether the Hub would open in place of the page by now does not count, as a wallet may say later
   * on this load than on the last that it is MetaMask's: a request that this tab keeps says that it
   * did. Without one, the page's address and history are left as they are, but for an answer that
   * is to nothing.
   *
   * It does not reject. An answer that cannot be read is one that says so, as long as the request
   * that it is to is known: what the page kept with that is not lost for it.
   */
  async returned(): Promise<Returned | null> {
    const { location, history } = window;
    const now: Place = { href: location.href, state: history.state as unknown };
    const there: Place = arrival.href === undefined ? now : { ...arrival, href: arrival.href };
    const asked = askedFor(there);
    // No answer of the Hub is there: whatever is told then is that the user went back from it.
    const answered = answerId(there.href) !== null;
    if (!asked && !answered) return null;
    const back: { returned: Returned | null } = { returned: null };
    // The client looks where the page is, which may be elsewhere than where it loaded. For this
    // moment it is there again: nothing is awaited but the client, and no link is followed meanwhile.
    if (there !== now) history.replaceState(there.state, "", there.href);
    try {
      if (asked) {
        // The Hub sent the user back, and its client may make nothing of that. It passes over an
        // answer that did not come from the Hub, as far as the browser says, or that lacks a part.
        let unread = fragmentOf(there.href).has("id");
        try {
          this.#listen(back);
          await this.#api.checkRedirectResponse();
        } catch (error) {
          // And it throws at one that is no JSON. But it hands an answer over before it keeps it
          // for the next load: if that is what failed, the page has the answer.
          console.error(error);
          unread = true;
        }
        if (unread) back.returned ??= { ...asked, error: new Error(UNREADABLE) } as Returned;
      }
      if (answered) forgetAnswer(asked !== null);
    } finally {
      if (now.href !== there.href) history.replaceState(now.state, "", now.href);
    }
    return back.returned;
  }

  /** Have the Hub's client hand over here what it reads next, for each request of the page. */
  #listen(back: { returned: Returned | null }) {
    for (const method of Object.keys(COMMANDS) as (keyof Kept)[]) {
      const tell = (answer: () => { given: unknown } | { error: Error }, state: unknown) => {
        // Without what it kept, the page cannot go on: as with a request of an older page.
        const { kept, memory = null } = (state ?? {}) as { kept?: unknown; memory?: unknown };
        if (kept === undefined) return;
        let said: { given: unknown } | { error: Error };
        try {
          said = answer();
        } catch (error) {
          said = { error: hubError(error) };
        }
        // It is what `#ask` kept for this method.
        back.returned = { method, kept, memory, ...said } as Returned;
      };
      this.#api.on(
        COMMANDS[method],
        (given, state) =>
          tell(() => ({ given: givenOf(method, given as Answers[typeof method]) }), state),
        (error, state) => tell(() => ({ error: hubError(error) }), state),
      );
    }
  }
}

/**
 * The request that the Hub's answer in the page's address is to, or that the user went back from,
 * with what the page kept for it, as the Hub's client keeps both. Null if there is neither, or none
 * to a request that this page knows.
 */
function askedFor({ href, state }: Place): Pick<Returned, "method" | "kept" | "memory"> | null {
  try {
    const gone = (state as { rpcBackRejectionId?: unknown } | null)?.rpcBackRejectionId;
    const id = answerId(href) ?? gone;
    const requests: unknown = JSON.parse(window.sessionStorage.getItem(REQUESTS_KEY) ?? "{}");
    const [command, local] = (requests as Record<string, [string, unknown]>)[String(id)] ?? [];
    const method = (Object.keys(COMMANDS) as (keyof Kept)[]).find(
      (one) => COMMANDS[one] === command,
    );
    const { kept, memory = null } = (local ?? {}) as { kept?: unknown; memory?: unknown };
    if (!method || kept === undefined) return null;
    return { method, kept, memory } as Pick<Returned, "method" | "kept" | "memory">;
  } catch {
    return null;
  }
}

/** The id of the Hub's answer in an address of the page: as the Hub sent it, or as its client keeps it. */
function answerId(href: string): string | null {
  return fragmentOf(href).get("id") ?? new URL(href).searchParams.get(ANSWER_PARAM);
}

/** What the page goes on with of what the Hub answered. Throws if that is something else. */
function givenOf<M extends keyof Requests>(method: M, answer: Answers[M]): Given[M] {
  if (method === "chooseAddress") {
    const { address, label } = (answer ?? {}) as Partial<ChooseAddressResult>;
    if (typeof address !== "string") throw new Error(UNREADABLE);
    return { address, label } as Given[M];
  }
  const { serializedTx: hex, hash } = (answer ?? {}) as Partial<SignedTransaction>;
  if (typeof hex !== "string" || typeof hash !== "string") throw new Error(UNREADABLE);
  return { hex, hash: hash.toLowerCase() } as Given[M];
}

/**
 * Forget the Hub's answer, where the page is. Its client keeps the answer, and the id of it in the
 * page's address, to hand it over again when the page loads anew: but what it was for has happened by
 * then. So has every request that it keeps, once one of them is answered: the page asks for one at a
 * time.
 *
 * Not for a user who only went back from the Hub: the client keeps that request to hear the answer
 * if they go forward again, and tells only once that they went back.
 *
 * @param known  whether the answer is to a request that this tab keeps. One to nothing ends nothing:
 *   the request that the user went back from is still there for its own answer.
 */
function forgetAnswer(known: boolean) {
  const { sessionStorage: storage, location } = window;
  const id = new URL(location.href).searchParams.get(ANSWER_PARAM);
  try {
    if (known) storage.removeItem(REQUESTS_KEY);
    if (id !== null) storage.removeItem(`response-${id}`);
  } catch {
    // What it kept is only used for a new answer, which then comes with its own id.
  }
  dropAnswer();
}

/**
 * Take the Hub's answer out of the address where the page is: as the Hub sent it, which is still
 * there if its client made nothing of it, or as the client keeps it.
 *
 * The client reads the address again before each request that opens the Hub in place of the page.
 * An answer that it fails at would fail them all. One that it reads leaves its id on the entry that
 * the request is made from, and whoever goes back from the Hub to that entry would be taken for
 * somebody with an answer to nothing.
 */
function dropAnswer() {
  const { location, history } = window;
  const url = new URL(location.href);
  url.searchParams.delete(ANSWER_PARAM);
  const fragment = fragmentOf(url.href);
  if (fragment.has("id")) {
    for (const key of ANSWER_KEYS) fragment.delete(key);
    // As the client leaves what else is there: a word alone stays one.
    url.hash = fragment.toString().replace(/=$/, "");
  }
  if (url.href !== location.href) history.replaceState(history.state, "", url.href);
}

/** What the Hub failed with, as an error the page can tell apart. One it does not know stays as it is. */
export function hubError(error: unknown): Error {
  const message = (error as Failure | undefined)?.message ?? String(error);
  // Gone back from it, when it was open in place of the page.
  if (/cancel|connection was closed|popup.*closed|request aborted/i.test(message)) {
    return new DeclinedError("You canceled the Nimiq Hub before signing.", "hub-closed");
  }
  if (/failed to open popup/i.test(message)) {
    return new WalletError(
      "The browser blocked the Nimiq Hub's window. Allow popups for this page.",
      "hub-blocked",
    );
  }
  return error instanceof Error ? error : new Error(message);
}

// ── EVM wallets ──────────────────────────────────────────────────────

/** Wallets that announced themselves (EIP-6963), by their reverse domain name. */
const announced = new Map<string, Announcement>();
const discoveryListeners = new Set<() => void>();

export function discoverWallets() {
  window.addEventListener("eip6963:announceProvider", ({ detail }) => {
    if (!detail?.info?.rdns || typeof detail.provider?.request !== "function") return;
    announced.set(detail.info.rdns, detail);
    for (const listener of discoveryListeners) listener();
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

export function onWalletsFound(listener: () => void) {
  discoveryListeners.add(listener);
}

export function evmWallets(): WalletChoice[] {
  const wallets: WalletChoice[] = [...announced].map(([id, { info, provider }]) => ({
    id,
    name: String(info.name),
    provider,
  }));
  // Wallets from before EIP-6963 all share one global.
  if (!wallets.length && typeof window.ethereum?.request === "function") {
    wallets.push({ id: "injected", name: "Browser wallet", provider: window.ethereum });
  }
  return wallets;
}

/** A number as JSON-RPC writes it. */
const isQuantity = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-f]+$/i.test(value);

const toQuantity = (value: bigint) => `0x${value.toString(16)}`;

/**
 * The code a wallet's provider gave: its own `code`, whatever that is, and only if it has none the
 * nested one. A string code therefore means nothing here, as it always did.
 */
const codeOf = (error: unknown): unknown => {
  const failure = error as Failure | undefined;
  return failure?.code ?? failure?.data?.originalError?.code;
};

/** An EVM wallet, used for the one chain of the bridge. */
export class EvmWallet {
  #provider: Eip1193Provider;
  declare chain: WalletChain;
  declare bridge: string;

  /**
   * @param bridge  the address of the bridge's contract on it
   */
  constructor(provider: Eip1193Provider, chain: WalletChain, bridge: string) {
    this.#provider = provider;
    this.chain = chain;
    this.bridge = bridge;
  }

  /** The connected account, or null. With `ask` the wallet lets the user choose one. */
  async account(ask = false): Promise<string | null> {
    const accounts = await this.#request<string[] | null>(
      ask ? "eth_requestAccounts" : "eth_accounts",
    );
    return accounts?.[0] ?? null;
  }

  /** Whether the wallet is on the bridge's chain, by its id. Never asks the user. */
  async isOnChain(): Promise<boolean> {
    return Number(await this.#request<string>("eth_chainId")) === this.chain.chain_id;
  }

  /** Tells whether the wallet is on the bridge's chain whenever it changes to another one. */
  onChain(listener: (on: boolean) => void): () => void {
    const handler = (chainId: unknown) => listener(Number(chainId) === this.chain.chain_id);
    this.#provider.on?.("chainChanged", handler);
    return () => this.#provider.removeListener?.("chainChanged", handler);
  }

  /** Returns a function that stops listening. */
  onAccount(listener: (account: string | null) => void): () => void {
    const handler = (accounts: string[] | null | undefined) => listener(accounts?.[0] ?? null);
    this.#provider.on?.("accountsChanged", handler);
    return () => this.#provider.removeListener?.("accountsChanged", handler);
  }

  /**
   * Send one call to the bridge.
   *
   * Returns its transaction hash. An error with `maybeSent` leaves open whether it went out; after
   * any other it did not.
   *
   * @param check  a last look whether it may still be sent, as unlocking the wallet or switching
   *   its network can take the user a while. It runs right before the wallet is asked to send, with
   *   nothing awaited in between, and throws to stop that
   */
  async send(call: EvmCall, check?: () => void): Promise<string> {
    if (
      call.to.toLowerCase() !== this.bridge.toLowerCase() ||
      call.chain_id !== this.chain.chain_id
    ) {
      throw new Error("The server prepared a call to something else than the bridge.");
    }
    const account = await this.account(true);
    if (account?.toLowerCase() !== call.from.toLowerCase()) {
      throw new WalletError(
        `Your EVM wallet is set to another account. Switch it to ${call.from}.`,
        "evm-account",
      );
    }
    await this.useChain();
    const fees = await this.#fees();
    check?.();
    try {
      const hash = await this.#request<string>("eth_sendTransaction", [
        { from: call.from, to: call.to, data: call.data, value: "0x0", ...fees },
      ]);
      return String(hash).toLowerCase().replace(/^0x/, "");
    } catch (error) {
      // Whatever fails here but a decline or a refusal, even a busy wallet, may have sent it: some
      // wallets fail after they have. Nothing before this call can have.
      (error as SendError).maybeSent = !(
        error instanceof DeclinedError || (error as WalletError).code === "evm-unauthorized"
      );
      throw error;
    }
  }

  /**
   * Make sure the wallet is on the bridge's chain: that one, not another with the same id. If it is
   * not, the wallet is asked to switch, or to add the chain where it does not know it.
   */
  async useChain() {
    const { chain_id: id, label } = this.chain;
    const chainId = toQuantity(BigInt(id));

    if (!(await this.isOnChain())) {
      try {
        await this.#request("wallet_switchEthereumChain", [{ chainId }]);
      } catch (error) {
        if (error instanceof DeclinedError) throw error;
        const unknown =
          (error as { providerCode?: unknown }).providerCode === 4902 ||
          /unrecognized chain|not been added/i.test((error as Error).message);
        if (!unknown || !this.chain.wallet_rpc_url) {
          throw new WalletError(
            `Switch your EVM wallet to ${label} (chain ${id}) and try again.`,
            "evm-network",
          );
        }
        await this.#request("wallet_addEthereumChain", [this.#description(chainId)]);
      }
      if (!(await this.isOnChain())) {
        throw new WalletError(`Your EVM wallet is not on ${label} (chain ${id}).`, "evm-network");
      }
    }

    const code = await this.#request<string | null>("eth_getCode", [this.bridge, "latest"]);
    if (!code || code === "0x") {
      throw new WalletError(
        `Your EVM wallet's network has the id of ${label}, but the bridge is not on it. ` +
          "Check the network's RPC URL in the wallet.",
        "evm-network",
      );
    }
  }

  /**
   * The fees that the network's nodes ask for now: their tip, and twice the base fee on top, as
   * that may rise until the transaction is in. A wallet's own estimate can be below the least tip
   * that the network takes, as MetaMask's on Polygon Amoy. Where the network cannot tell, as one
   * without EIP-1559, the wallet sets them.
   *
   * The tip is what a node's gas price adds to the base fee: MetaMask passes `eth_gasPrice` on to
   * its node, but has no `eth_maxPriorityFeePerGas`.
   */
  async #fees(): Promise<{ maxPriorityFeePerGas?: string; maxFeePerGas?: string }> {
    let price: unknown, block: { baseFeePerGas?: unknown } | null;
    try {
      [price, block] = await Promise.all([
        this.#request("eth_gasPrice"),
        this.#request<{ baseFeePerGas?: unknown } | null>("eth_getBlockByNumber", [
          "latest",
          false,
        ]),
      ]);
    } catch {
      return {};
    }
    const base = block?.baseFeePerGas;
    if (!isQuantity(price) || !isQuantity(base)) return {};
    const tip = BigInt(price) - BigInt(base);
    if (tip <= 0n) return {};
    const maxFee = 2n * BigInt(base) + tip;
    return { maxPriorityFeePerGas: toQuantity(tip), maxFeePerGas: toQuantity(maxFee) };
  }

  #description(chainId: string) {
    const {
      label,
      native_symbol: symbol,
      wallet_rpc_url: rpc,
      explorer_url: explorer,
    } = this.chain;
    return {
      chainId,
      chainName: label,
      nativeCurrency: { name: symbol, symbol, decimals: 18 },
      rpcUrls: [rpc],
      blockExplorerUrls: explorer ? [explorer] : undefined,
    };
  }

  async #request<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    try {
      // What the wallet answers is as the method says; the caller names it.
      return (await this.#provider.request({ method, params })) as T;
    } catch (error) {
      if (codeOf(error) === 4001) {
        throw new DeclinedError("You declined it in your EVM wallet.", "evm-declined");
      }
      if (codeOf(error) === -32002) {
        throw new WalletError(
          "Your EVM wallet is already asking you something. Open it to answer.",
          "evm-busy",
        );
      }
      // The wallet still names the account as connected, but holds the site's access to it for
      // void. Reconnecting renews that.
      if (codeOf(error) === 4100) {
        throw new WalletError(
          "Your EVM wallet refused it. Try disconnecting and reconnecting it.",
          "evm-unauthorized",
        );
      }
      const wrapped: Error & { providerCode?: unknown } = new Error(
        (error as Failure | undefined)?.message ?? `Your EVM wallet failed at ${method}.`,
      );
      wrapped.providerCode = codeOf(error);
      throw wrapped;
    }
  }
}
