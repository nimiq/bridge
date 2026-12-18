// One transfer at a time for each bridge, direction and address, across all tabs of the page.
//
// Between the check that nothing is open and the record of a new transfer, the user approves it in
// a wallet. A second tab would see nothing in that time, and both would take the same number.

/** What of `navigator.locks` is used here. */
export interface Locks {
  request(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: { name: string } | null) => unknown,
  ): Promise<unknown>;
}

const BUSY = "A wallet is still asking you about a transfer like this. Answer it there first.";

/**
 * Hold the right to make transfers of `kind` to `destination` on the bridge that `scope` names.
 * Each bridge counts its transfers itself, so a tab on another bridge is not in the way.
 *
 * Returns at once, as the Hub's popup has to open within the click: wait for `held` before anything
 * is prepared.
 *
 * `held` of the result rejects if another one holds it.
 */
export function exclusive(
  scope: string,
  kind: string,
  destination: string,
  locks: Locks | undefined = globalThis.navigator?.locks,
): { held: Promise<void>; release: () => void } {
  if (!locks) return { held: Promise.resolve(), release() {} };
  const name = `nimiq-bridge:${scope}:${kind}:${destination.replace(/\s/g, "").toLowerCase()}`;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const take = async () => {
    // Not before the caller has opened its popup: Chromium may grant a lock while `window.open`
    // blocks, and then cannot call back.
    await new Promise<void>((resolve) => setTimeout(resolve));
    await new Promise<void>((resolve, reject) => {
      const grant = (lock: { name: string } | null) => {
        if (!lock) throw new Error(BUSY);
        resolve();
        return released;
      };
      locks.request(name, { ifAvailable: true }, grant).catch(reject);
    });
  };
  const held = take();
  held.catch(() => {});
  return { held, release };
}
