// Who is using the page: one address of the Nimiq Hub and one account of an EVM wallet.
//
// Both are public, and remembered in this browser. The Hub has nothing to log in to: what matters
// is that only its owner can sign for the address.

import * as api from "./api.ts";
import { getContext } from "./context.ts";
import type { Balances, Chain, Session } from "./types.ts";
import { EvmWallet, evmWallets, Hub, hubOpensInPlace, type WalletChoice } from "./wallets.ts";

const KEY = "nimiq-bridge:session";

/** What is kept of a session: another page may have left anything else there. */
interface Stored {
  nimiq?: Session["nimiq"];
  walletId?: string | null;
  /** Older pages did not say. */
  welcomed?: boolean;
}

const session: Session = { nimiq: null, evm: null, walletName: null, wrongNetwork: false };
let walletId: string | null = null;
let hub: Hub | null = null;
let wallet: EvmWallet | null = null;
let stopListening: (() => void) | null = null;
/** Only of the accounts that are connected now. */
let balances: Balances | null = null;
/** The number of the last request for them, and whether it still has no answer. */
let newest = 0;
let waiting = false;
let welcomed = false;
/** Whether `restore` has read what the last visit left. Before that nothing may take its place. */
let read = false;
const listeners = new Set<(session: Session) => void>();

export const getSession = () => session;
export const getHub = () => hub;
export const getWallet = () => wallet;
export const getBalances = () => balances;

/** Whether both sides were connected in this browser once. */
export const isWelcomed = () => welcomed;

/** Both addresses, or null unless both wallets are connected. */
export function accounts() {
  return session.nimiq && session.evm ? { nimiq: session.nimiq.address, evm: session.evm } : null;
}

/** Be told of every change of accounts or balances. */
export function onSession(listener: (session: Session) => void) {
  listeners.add(listener);
}

const changed = () => {
  for (const listener of listeners) listener(session);
};

function remember() {
  if (!read) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ nimiq: session.nimiq, walletId, welcomed }));
  } catch {
    // Then the user connects again next time.
  }
}

/** Call once the account of one side is another one, or none. What the other side has stays. */
function accountsChanged(side: Chain) {
  const { nim_luna, ...onEvm } = balances ?? {};
  const left = side === "nimiq" ? onEvm : nim_luna === undefined ? {} : { nim_luna };
  balances = Object.keys(left).length ? left : null;
  if (accounts()) welcomed = true;
  remember();
  changed();
  void refreshBalances();
}

export async function connectNimiq() {
  // Set by `restore`, which runs before the page can be used.
  useNimiq(await hub!.chooseAddress());
}

/** Go on with the address that the user chose in the Hub: also once it is back in place of the page. */
export function useNimiq(chosen: NonNullable<Session["nimiq"]>) {
  session.nimiq = chosen;
  accountsChanged("nimiq");
}

export async function connectEvm(choice: WalletChoice) {
  await use(choice, true);
}

async function use(choice: WalletChoice, ask: boolean) {
  // Set before any wallet is offered.
  const { evm, contracts } = getContext()!;
  const candidate = new EvmWallet(choice.provider, evm, contracts.evm_bridge);
  const account = await candidate.account(ask);
  // Whoever did not ask gives way to a wallet that the user has chosen meanwhile.
  if (!account || (!ask && wallet)) return;
  // Only a click may ask the wallet to switch. One that is taken up again is only looked at: a
  // wallet that does not say is not called wrong.
  const onChain = ask
    ? (await candidate.useChain(), true)
    : await candidate.isOnChain().catch(() => true);
  if (!ask && wallet) return;
  stopListening?.();
  wallet = candidate;
  walletId = choice.id;
  session.evm = account;
  session.walletName = choice.name;
  session.wrongNetwork = !onChain;
  const stopAccount = wallet.onAccount((next) => {
    session.evm = next;
    accountsChanged("evm");
  });
  const stopChain = wallet.onChain((on) => {
    session.wrongNetwork = !on;
    changed();
  });
  stopListening = () => {
    stopAccount();
    stopChain();
  };
  accountsChanged("evm");
}

/** Ask the wallet to go to the bridge's network, or to add it. */
export async function switchEvm() {
  const asked = wallet;
  if (!asked) return;
  await asked.useChain();
  // It may have been disconnected, or replaced, meanwhile.
  if (wallet !== asked) return;
  session.wrongNetwork = false;
  changed();
}

export function disconnectNimiq() {
  session.nimiq = null;
  accountsChanged("nimiq");
}

/** Forget the wallet here. Its own list of connected sites is the user's to change. */
export function disconnectEvm() {
  stopListening?.();
  stopListening = wallet = walletId = session.evm = session.walletName = null;
  session.wrongNetwork = false;
  accountsChanged("evm");
}

/**
 * Ask for the balances of whichever sides are connected.
 *
 * Every change of an account asks anew, for all that are connected then. So the answer to the
 * newest request is the only one that counts: it is about the right accounts, and no older than any
 * other.
 */
export async function refreshBalances() {
  newest += 1;
  const request = newest;
  const nimiq = session.nimiq?.address;
  const evm = session.evm ?? undefined;
  waiting = Boolean(nimiq || evm);
  if (!waiting) return;
  try {
    const next = await api.getAccounts(nimiq, evm);
    if (request !== newest) return;
    const { nim_luna, wnim_luna, native_wei } = next;
    balances = {
      ...(nimiq && { nim_luna }),
      ...(evm && { evm: next.evm, wnim_luna, native_wei }),
    };
    // With its checksum, as the wallets show it.
    if (evm && next.evm) session.evm = next.evm;
    changed();
  } catch {
    // The health strip shows what is down; keep the last balances.
  } finally {
    if (request === newest) waiting = false;
  }
}

/** The same, for who asks again and again: not while the last request has no answer yet. */
export async function renewBalances() {
  if (!waiting) await refreshBalances();
}

/**
 * Go on with the accounts of the last visit, as far as the wallets still agree. All but the EVM side
 * is there once this returns. It ends with the answer of the EVM wallet, if that gives one.
 */
export async function restore() {
  const { hub_url: url, evm, contracts } = getContext()!;
  hub = new Hub(url, { ...contracts, evm_chain_id: evm.chain_id }, hubOpensInPlace());
  let stored: Stored = {};
  try {
    stored = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
  } catch {
    // Start afresh.
  }
  read = true;
  if (stored.nimiq?.address) session.nimiq = stored.nimiq;
  // That one may be locked, or announce itself later: it is not forgotten for that.
  if (!wallet) walletId = stored.walletId ?? null;
  // An older page kept a session only for somebody who had used it.
  const known = session.nimiq !== null || Boolean(stored.walletId);
  welcomed = typeof stored.welcomed === "boolean" ? stored.welcomed : known;
  // A wallet may have been taken up before: that was neither stored nor asked about with this one.
  if (session.evm) {
    accountsChanged("nimiq");
  } else {
    changed();
    // The Nimiq side does not need the EVM wallet, which may take its time, or never answer.
    void refreshBalances();
  }
  await reconnect(stored.walletId);
}

/** Take up the remembered wallet, now or when it announces itself. Never asks the user. */
export async function reconnect(id: string | null | undefined) {
  if (!id || wallet) return false;
  const known = evmWallets().find((candidate) => candidate.id === id);
  if (!known) return false;
  await use(known, false).catch(() => {});
  return true;
}

export function rememberedWallet(): string | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}")?.walletId ?? null;
  } catch {
    return null;
  }
}
