// How the bridge is doing, as the server says it: asked for again and again, also while the Status
// page is not open, as the other pages warn of what is wrong.

import * as api from "./api.ts";
import type { Status } from "./types.ts";

const EVERY_MS = 30_000;

let status: Status | null = null;
/** How many requests there were, and the number of the latest that was answered, or failed. */
let asked = 0;
let answered = 0;
const listeners = new Set<() => void>();

/** The server's last answer. Null if it did not give one, or has not been asked yet. */
export const getStatus = () => status;

/** Be told of every answer, and each time that there was none. */
export function onStatus(listener: () => void) {
  listeners.add(listener);
}

/**
 * Ask now. Never rejects: that there was no answer is told like one.
 *
 * What comes after the answer to a later request is old, and dropped. A slow answer is not, even if
 * the next request is under way: a server that is slower than the questions would never be heard.
 */
export async function refresh() {
  asked += 1;
  const request = asked;
  const next = await api.getStatus().catch(() => null);
  if (request < answered) return;
  answered = request;
  status = next;
  for (const listener of listeners) listener();
}

/** Keep asking, from now on. */
export function start() {
  const look = () => {
    if (!document.hidden) void refresh();
  };
  void refresh();
  setInterval(look, EVERY_MS);
  // Nobody asked while the page was hidden, so what it shows may be old.
  document.addEventListener("visibilitychange", look);
}
