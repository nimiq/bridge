// Free NIM for an empty Nimiq account on a test network, from the faucet that its Nimiq Wallet
// taps. Somebody who has just made an account in the Hub has none, and would have to find the
// wallet first. The page asks the faucet itself, as the faucet counts its taps by the user.

/**
 * "asking": the faucet is asked, or has sent the NIM, which are not there yet. "failed": it gave
 * none, or they did not arrive in time; the Nimiq Wallet may help then.
 */
export type FaucetState = "asking" | "failed";

export interface FaucetParts {
  /** The faucet, without a slash at the end. */
  url: string;
  fetch: typeof fetch;
  /** Ask for the balances anew. What comes of it is told to `consider`. */
  refresh: () => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  /** Something that `stateOf` says has changed. */
  changed: () => void;
}

/** What `GET /info` says, as far as the page reads it. */
interface FaucetInfo {
  network?: unknown;
  dispensesRemaining?: unknown;
  availableInRegion?: unknown;
}

/** How long sent NIM may take to show, and how often the balance is asked for meanwhile. */
const ARRIVAL_MS = 30_000;
const CHECK_MS = 3_000;

export function createFaucet({ url, fetch, refresh, sleep, changed }: FaucetParts) {
  const states = new Map<string, FaucetState>();
  /** Each account is given NIM once a visit: the faucet would refuse a second time anyway. */
  const tried = new Set<string>();

  function set(address: string, state: FaucetState | null) {
    if ((states.get(address) ?? null) === state) return;
    if (state) states.set(address, state);
    else states.delete(address);
    changed();
  }

  async function ask(address: string): Promise<boolean> {
    try {
      const info = (await (await fetch(`${url}/info`)).json()) as FaucetInfo | null;
      const gives =
        info?.network !== "main" &&
        typeof info?.dispensesRemaining === "number" &&
        info.dispensesRemaining >= 1 &&
        info.availableInRegion !== false;
      if (!gives) return false;
      const tapped = await fetch(`${url}/tapit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address }),
      });
      return ((await tapped.json()) as { success?: unknown } | null)?.success === true;
    } catch {
      return false;
    }
  }

  async function tap(address: string) {
    set(address, "asking");
    if (!(await ask(address))) {
      set(address, "failed");
      return;
    }
    for (let waited = 0; waited < ARRIVAL_MS; waited += CHECK_MS) {
      await sleep(CHECK_MS);
      // They arrived, as `consider` was told.
      if (states.get(address) !== "asking") return;
      await refresh();
    }
    if (states.get(address) === "asking") set(address, "failed");
  }

  return {
    stateOf: (address: string) => states.get(address) ?? null,

    /** News of the balance of a Nimiq account: `luna` is null or undefined while unknown. */
    consider(address: string | null | undefined, luna: number | null | undefined) {
      if (!address || luna == null) return;
      if (luna > 0) {
        set(address, null);
        return;
      }
      if (tried.has(address)) return;
      tried.add(address);
      void tap(address);
    },
  };
}
