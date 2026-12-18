// The bridges of this server: which one the address names, and where a visit starts.
//
// A page is on one bridge for as long as it lives: its wallets are made for that bridge's contracts.
// So another bridge is another address, and going there loads the page anew.

import type { KeyValueStorage } from "./store.ts";
import type { BridgeEntry } from "./types.ts";

const LAST = "nimiq-bridge:last";

/** The bridge that a path names, "/polygon-amoy/": null at the root, where the page has to choose. */
export function bridgeIn(pathname: string): string | null {
  const named = pathname.split("/").find(Boolean) ?? null;
  try {
    // As the server reads it, which takes "%2D" for "-".
    return named && decodeURIComponent(named);
  } catch {
    return named;
  }
}

/** Where a visit without a bridge in its address goes: to that of the last visit, else the first. */
export function startingBridge(bridges: BridgeEntry[], last: string | null): string | null {
  const known = bridges.find(({ name }) => name === last) ?? bridges[0];
  return known?.name ?? null;
}

/** Where the page of a bridge is, for whoever is at `from`, the root: with its query and "#". */
export const bridgeAddress = (name: string, from: Pick<Location, "search" | "hash">) =>
  `/${encodeURIComponent(name)}/${from.search}${from.hash}`;

/** The bridge of the last visit, if the browser kept it. */
export function lastBridge(storage: KeyValueStorage): string | null {
  try {
    return storage.getItem(LAST);
  } catch {
    return null;
  }
}

export function rememberBridge(storage: KeyValueStorage, name: string) {
  try {
    storage.setItem(LAST, name);
  } catch {
    // Then the next visit starts at the first bridge.
  }
}

// ── The switcher ───────────────────────────────────────────────────────

/** One bridge among those to choose from. */
export interface BridgeChoice {
  name: string;
  /** "Polygon Amoy" */
  label: string;
  /** Where its page is, without the part after the "#": "/polygon-amoy/". */
  path: string;
  /** The bridge that the page is on. */
  current: boolean;
  /** Not to be chosen now. */
  off: boolean;
  /** What this browser has open there, if it is another bridge: "1 open transfer". */
  note: string | null;
}

/** What offers the other bridges of the server. */
export interface SwitcherView {
  /** The bridge that the page is on. */
  label: string;
  choices: BridgeChoice[];
  /** Why to look at another bridge, if there is a reason: it is read after the label. */
  sign: string | null;
}

const labelOf = ({ short_label, suffix }: BridgeEntry) => `${short_label} ${suffix}`.trim();

const openWords = (count: number) => (count === 1 ? "1 open transfer" : `${count} open transfers`);

/**
 * The bridges to choose from, or null if the server has only this one.
 *
 * @param here  the name of the bridge that the page is on
 * @param busy  whether a wallet is asking the user about something: leaving now could lose it
 * @param open  how many transfers this browser has open on the bridge with that scope
 */
export function switcherView(
  bridges: BridgeEntry[],
  here: string,
  busy: boolean,
  open: (scope: string) => number,
): SwitcherView | null {
  if (bridges.length < 2) return null;
  const choices = bridges.map((bridge): BridgeChoice => {
    const current = bridge.name === here;
    const count = current ? 0 : open(bridge.scope);
    return {
      name: bridge.name,
      label: labelOf(bridge),
      path: `/${encodeURIComponent(bridge.name)}/`,
      current,
      off: busy && !current,
      note: count > 0 ? openWords(count) : null,
    };
  });
  const waiting = choices.filter(({ note }) => note !== null);
  const [only] = waiting;
  return {
    label: choices.find(({ current }) => current)?.label ?? "",
    choices,
    sign:
      waiting.length > 1
        ? "Open transfers on other bridges"
        : only
          ? `${only.note} on ${only.label}`
          : null,
  };
}

/** What a button with the switcher's sign is called: the sign is a dot, which says nothing. */
export const withSign = (name: string, sign: string | null) =>
  sign === null ? name : `${name}: ${sign.charAt(0).toLowerCase()}${sign.slice(1)}`;
