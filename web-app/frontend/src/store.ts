// This browser's transfers, in localStorage.
//
// For a lock that was signed but may not have been sent, the record holds the only copy of the
// signed transaction. Sending those same bytes again is safe; signing a second lock is not.

import type { Kind, Transfer, TransferRecord, TransferStatus } from "./types.ts";

/** What of `Storage` is used here. */
export type KeyValueStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** A record to add: the rest is filled in. */
export type NewRecord = Pick<TransferRecord, "id" | "kind"> & Partial<TransferRecord>;

/** Records of one bridge must not be mixed with another's, whose nonces count on their own. */
const keyOf = (scope: string) => `nimiq-bridge:${scope}`;

const REFUSED =
  "This browser does not let the page store data, so a transfer could be lost half way. " +
  "Allow storage for this site, or leave private browsing.";

/** The browser does not let the page keep anything. */
export class StorageError extends Error {
  name = "StorageError";

  constructor() {
    super(REFUSED);
  }
}

/** What `get` gives, which is `window.localStorage`: only to look at it may be forbidden. */
export function browserStorage(get: () => KeyValueStorage): KeyValueStorage {
  try {
    return get();
  } catch {
    throw new StorageError();
  }
}

/**
 * How many transfers this browser has open on the bridge that `scope` names: for a page on
 * another bridge, which shows none of them. Zero if nobody can tell.
 */
export function openCount(storage: KeyValueStorage, scope: string): number {
  try {
    const records: unknown = JSON.parse(storage.getItem(keyOf(scope)) ?? "[]");
    if (!Array.isArray(records)) return 0;
    return records.filter((one: { status?: unknown } | null) => one?.status === "open").length;
  } catch {
    return 0;
  }
}

export class Store {
  #storage: KeyValueStorage;
  #key: string;
  #listeners = new Set<() => void>();

  /**
   * @param scope  names the bridge
   */
  constructor(storage: KeyValueStorage, scope: string) {
    this.#storage = storage;
    this.#key = keyOf(scope);
  }

  /** Every record, newest first. Read anew each time: another tab may have written. */
  all(): TransferRecord[] {
    let records: unknown;
    try {
      records = JSON.parse(this.#storage.getItem(this.#key) ?? "[]");
    } catch {
      records = [];
    }
    // What this page wrote, unless somebody else wrote there: then the records are not records.
    return Array.isArray(records)
      ? (records as TransferRecord[]).sort((a, b) => b.created_at - a.created_at)
      : [];
  }

  get(id: string) {
    return this.all().find((record) => record.id === id) ?? null;
  }

  /** Add a record. */
  add(record: NewRecord): TransferRecord {
    const complete: TransferRecord = {
      status: "open",
      created_at: Date.now() / 1000,
      times: {},
      ...record,
    };
    this.#write([complete, ...this.all().filter((known) => known.id !== record.id)]);
    return complete;
  }

  /** Change some fields of a record; null if it is gone. */
  patch(id: string, changes: Partial<TransferRecord>): TransferRecord | null {
    const records = this.all();
    const index = records.findIndex((record) => record.id === id);
    if (index < 0) return null;
    // `index` was found just above.
    const next = { ...records[index]!, ...changes };
    if (JSON.stringify(next) === JSON.stringify(records[index])) return next;
    records[index] = next;
    this.#write(records);
    return next;
  }

  remove(id: string) {
    this.#write(this.all().filter((record) => record.id !== id));
  }

  /** Forget those of `ids` that are finished. */
  clearFinished(ids: string[]) {
    this.#write(this.all().filter(({ id, status }) => !(isFinished(status) && ids.includes(id))));
  }

  /** Throw if nothing can be kept, before anything is signed that has to be. */
  probe() {
    const key = `${this.#key}:probe`;
    this.#set(key, "1");
    this.#storage.removeItem(key);
  }

  onChange(listener: () => void) {
    this.#listeners.add(listener);
  }

  /** Tell the listeners, as after a change in another tab. */
  changed() {
    for (const listener of this.#listeners) listener();
  }

  /** Whether a `storage` event is about these records. */
  isKey(key: string | null) {
    return key === this.#key || key === null;
  }

  #write(records: TransferRecord[]) {
    this.#set(this.#key, JSON.stringify(records));
    this.changed();
  }

  /** The browser may refuse, also if it did not a moment ago: then what was there stays. */
  #set(key: string, value: string) {
    try {
      this.#storage.setItem(key, value);
    } catch {
      throw new StorageError();
    }
  }
}

const compact = (address: string | null | undefined) =>
  String(address ?? "")
    .replace(/\s/g, "")
    .toLowerCase();

export const sameAddress = (a: string | null | undefined, b: string | null | undefined) =>
  compact(a) === compact(b);

/**
 * Whether nothing more is to be said of a transfer, so that it may be forgotten. If its outcome is
 * unclear ("contested"), its record is all that explains that.
 */
export const isFinished = (status: TransferStatus | undefined) =>
  status === "done" || status === "failed" || status === "dismissed";

/** Whether the chains have ended a transfer. Taking it off the list is the user's. */
export const hasEnded = (status: TransferStatus | undefined) =>
  status === "done" || status === "failed" || status === "contested";

/** The direction that a transfer of `kind` does not go. */
export const otherWay = (kind: Kind): Kind => (kind === "lock" ? "burn" : "lock");

/** The address a transfer is for. */
export const destinationOf = (record: TransferRecord) =>
  record.kind === "lock" ? record.evm : record.nimiq;

/**
 * The open transfer whose number a new one of `kind` to the same address would take. One that
 * somebody else made counts too, once the user has taken it on: while it can be redeemed here, or
 * is being redeemed, it would cost the new one its number.
 */
export function openTransfer(
  records: TransferRecord[],
  kind: Kind,
  destination: string | null | undefined,
): TransferRecord | null {
  return (
    records.find(
      (record) =>
        record.status === "open" &&
        record.kind === kind &&
        sameAddress(destinationOf(record), destination),
    ) ?? null
  );
}

/**
 * Match what the chains know with what this browser does.
 *
 * @param found  the server's list of transfers that are not redeemed yet
 * @returns records to add, changes to existing ones, and transfers that somebody else made
 */
export function reconcile(
  records: TransferRecord[],
  found: Transfer[],
  { nimiq, evm }: { nimiq: string; evm: string },
): { add: NewRecord[]; patch: Array<[string, Partial<TransferRecord>]>; foreign: Transfer[] } {
  const result: ReturnType<typeof reconcile> = { add: [], patch: [], foreign: [] };
  const known = new Map(
    records.map((record): [string | null | undefined, TransferRecord] => [record.hash, record]),
  );

  // Several burns of one transaction are one record, which is about the one that is released next.
  // Of two with the same number, that is the first.
  const isDone = new Set<TransferRecord>();
  for (const transfer of found) {
    const record = known.get(transfer.tx_hash);
    if (record) {
      const isIt =
        transfer.kind === "burn" &&
        record.nonce === transfer.nonce &&
        sameAddress(record.nimiq, nimiq) &&
        !isDone.has(record);
      if (isIt) isDone.add(record);
      // The chain knows how much: an older page could keep another amount with this hash.
      const { amount_luna } = transfer;
      const right = isIt && record.amount_luna !== amount_luna ? { amount_luna } : {};
      if (record.status === "open") {
        if (right.amount_luna !== undefined) result.patch.push([record.id, right]);
      } else if (record.foreign) {
        // Taken on, then dismissed: somebody else's again.
        result.foreign.push(transfer);
      } else {
        // Given up on here, but it is on chain after all and holds its number.
        const open = { status: "open", error: null, finished_at: null } as const;
        result.patch.push([record.id, { ...open, ...right }]);
      }
      continue;
    }
    if (!transfer.own) {
      result.foreign.push(transfer);
      continue;
    }
    // The page was closed before the wallet named the hash, or the wallet sped the burn up, which
    // replaces it: the same burn under another hash.
    const replaced =
      transfer.kind === "burn" &&
      records.find(
        (record) =>
          record.kind === "burn" &&
          record.status === "open" &&
          !record.seen &&
          record.nonce === transfer.nonce &&
          sameAddress(record.nimiq, nimiq) &&
          sameAddress(record.evm, evm),
      );
    if (replaced) {
      // Or the user made another one elsewhere, with the same number: the chain knows how much.
      const { tx_hash: hash, amount_luna } = transfer;
      result.patch.push([replaced.id, { hash, amount_luna, sent: true, seen: true }]);
      continue;
    }
    const id = `${transfer.kind}-${transfer.tx_hash}`;
    if (result.add.some((one) => one.id === id)) continue;
    result.add.push({
      id,
      kind: transfer.kind,
      hash: transfer.tx_hash,
      nonce: transfer.nonce,
      amount_luna: transfer.amount_luna,
      nimiq,
      evm,
      sent: true,
      seen: true,
    });
  }
  return result;
}
