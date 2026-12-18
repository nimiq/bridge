// The two wallets: the Nimiq Hub in a popup, and an EVM wallet in the browser.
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
} from "./types.ts";
import HubApi from "./vendor/hub-api.js";
import type {
  ChooseAddressRequest,
  ChooseAddressResult,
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
    ethereum?: Eip1193Provider;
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

export class Hub {
  #api: HubApi;
  #bridge: HubBridge;

  constructor(url: string, bridge: HubBridge) {
    this.#api = new HubApi(url);
    this.#bridge = bridge;
  }

  /** Let the user pick an address of theirs that can also sign for the bridge. */
  async chooseAddress() {
    const { address, label } = await this.#ask("chooseAddress", {
      appName: APP_NAME,
      // Neither can sign for the bridge.
      disableContracts: true,
      disableLedgerAccounts: true,
    });
    return { address, label };
  }

  /**
   * The Hub gets nothing that differs from what was asked for. Its window is open by then, and is
   * closed again, as when the server refuses.
   *
   * @param prepared  the server's answer. A promise, as browsers open a popup only right after a
   *   click, before that answer can be there.
   */
  signLock(prepared: Promise<PreparedLock>, asked: Asked) {
    return this.#sign("signBridgeLock", prepared, (lock) => {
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
   */
  signRelease(prepared: Promise<PreparedRelease>, asked: AskedRelease) {
    return this.#sign("signBridgeRelease", prepared, (release) => {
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

  async #sign<M extends "signBridgeLock" | "signBridgeRelease", P>(
    method: M,
    prepared: Promise<P>,
    toRequest: (prepared: P) => Requests[M],
  ): Promise<{ hex: string; hash: string }> {
    const request = prepared.then(toRequest);
    // The Hub client looks at it only once its popup has loaded.
    request.catch(() => {});
    const signed = await this.#ask(method, request);
    return { hex: signed.serializedTx, hash: signed.hash.toLowerCase() };
  }

  async #ask<M extends keyof Requests>(
    method: M,
    request: Requests[M] | Promise<Requests[M]>,
  ): Promise<Answers[M]> {
    try {
      // Each method takes the request of its own name, which `Requests` and `Answers` say.
      return await (
        this.#api[method] as (request: Requests[M] | Promise<Requests[M]>) => Promise<Answers[M]>
      )(request);
    } catch (error) {
      throw hubError(error);
    }
  }
}

/** What the Hub failed with, as an error the page can tell apart. One it does not know stays as it is. */
export function hubError(error: unknown): Error {
  const message = (error as Failure | undefined)?.message ?? String(error);
  if (/cancel|connection was closed|popup.*closed/i.test(message)) {
    return new DeclinedError("You closed the Nimiq Hub before signing.", "hub-closed");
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
