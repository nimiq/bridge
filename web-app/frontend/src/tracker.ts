// Follows this browser's open transfers on both chains, and keeps the store up to date.

import * as api from "./api.ts";
import { applyState, endImpossible, REDEEM, stampSteps } from "./progress.ts";
import { accounts, renewBalances } from "./session.ts";
import { reconcile, sameAddress, type Store } from "./store.ts";
import type { Transfer, TransferRecord } from "./types.ts";

/** How often to ask about the transfer on the track, and about the others. */
const SELECTED_MS = 5_000;
const OTHERS_MS = 30_000;

/** What the listeners are told: the transfer that ended, if one did. */
export interface TrackerEvent {
  ended?: TransferRecord;
}

// Set by `init`, before anything is followed.
let store: Store = null!;
let selected: string | null = null;
let foreign: Transfer[] = [];
const running = new Set<string>();
const listeners = new Set<(event: TrackerEvent) => void>();

/** Transfers to the user's addresses that somebody else made. */
export const foreignTransfers = () => foreign;

/** Be told when those change, and when a transfer ends. */
export function onTracked(listener: (event: TrackerEvent) => void) {
  listeners.add(listener);
}

const tell = (event: TrackerEvent) => {
  for (const listener of listeners) listener(event);
};

export function select(id: string | null) {
  selected = id;
  if (id) void follow(id);
}

/** Ask the chains about one transfer. */
export async function follow(id: string) {
  const record = store.get(id);
  if (!record || record.status !== "open" || !record.hash || running.has(id)) return;
  running.add(id);
  try {
    const { chain } = REDEEM[record.kind];
    const [state, redeem] = await Promise.all([
      record.kind === "lock" ? api.getLock(record.hash) : api.getBurn(record.hash, record.nimiq),
      record.redeem ? api.getTransaction(chain, record.redeem.hash) : null,
    ]);
    // It may have changed while the server looked, so apply the news to what it is now.
    const current = store.get(id);
    if (!current || current.status !== "open" || current.hash !== record.hash) return;
    const same = current.redeem?.hash === record.redeem?.hash;
    // One sent meanwhile was not asked about.
    const phase = same ? redeem?.phase : current.redeem ? "unknown" : null;
    const next = { ...current, ...applyState(current, state, phase) };
    const saved = store.patch(id, { ...next, times: stampSteps(next) });
    if (saved && saved.status !== "open") tell({ ended: saved });
  } catch (error) {
    // The chains say it is no such transfer: the hash is wrong, not the connection.
    if ((error as api.ApiError).code === "impossible") {
      const current = store.get(id) ?? record;
      store.patch(id, endImpossible(current, (error as api.ApiError).message));
    }
  } finally {
    running.delete(id);
  }
}

/** Whether these are still the connected accounts. */
function isConnected(who: { nimiq: string; evm: string }) {
  const now = accounts();
  return sameAddress(now?.nimiq, who.nimiq) && sameAddress(now?.evm, who.evm);
}

/** Find transfers of the user that this browser does not know, and somebody else's. */
export async function lookUp() {
  const who = accounts();
  if (!who) {
    foreign = [];
    tell({});
    return;
  }
  let found;
  try {
    found = await api.getOpenTransfers(who.nimiq, who.evm);
  } catch {
    // The server may still be reading the past. It refuses new transfers itself if it has to.
    return;
  }
  if (!isConnected(who)) return;
  adopt(found.transfers, who);
}

/**
 * Take over what the server says is open.
 *
 * @param who  the accounts it was asked about. If others are connected by now, the user's own
 *   transfers are still taken over, but not the strangers', which are for the connected ones only
 * @param partial  it named only some, so the others are still there
 */
export function adopt(transfers: Transfer[], who: { nimiq: string; evm: string }, partial = false) {
  const found = reconcile(store.all(), transfers, who);
  for (const record of found.add) store.add(record);
  for (const [id, changes] of found.patch) store.patch(id, changes);
  if (isConnected(who)) {
    const named = new Set(transfers.map((transfer) => transfer.tx_hash));
    foreign = [
      ...(partial ? foreign.filter((transfer) => !named.has(transfer.tx_hash)) : []),
      ...found.foreign,
    ];
  }
  tell({});
  for (const record of found.add) void follow(record.id);
}

export function init(theStore: Store) {
  store = theStore;
}

/** Keep asking, from now on, whichever of the user's accounts are known yet. */
export function start() {
  const others = () => {
    if (document.hidden) return;
    void lookUp();
    // What arrives from elsewhere, as the gas for a mint, is told by nobody.
    void renewBalances();
    for (const record of store.all()) if (record.id !== selected) void follow(record.id);
  };
  setInterval(() => !document.hidden && selected && follow(selected), SELECTED_MS);
  setInterval(others, OTHERS_MS);
  // Browsers slow timers down in the background, so catch up on return.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (selected) void follow(selected);
    others();
  });
  others();
}
