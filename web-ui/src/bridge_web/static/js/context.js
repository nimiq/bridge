// What every view needs to know about the configuration: which EVM chain the
// bridge is on, and which addresses this server holds the keys of.

let snapshot = null;
const listeners = new Set();

export const evm = () => snapshot?.evm ?? null;
export const accounts = () => snapshot?.accounts ?? null;

/** The EVM chain's name, for labels. */
export const evmLabel = () => evm()?.label ?? "EVM";

/** Take over a new config snapshot, rename the chain on the page, tell the views. */
export function setConfig(next) {
  snapshot = next;
  for (const node of document.querySelectorAll("[data-evm-name]")) {
    node.textContent = evmLabel();
  }
  for (const listener of listeners) listener();
}

export function onConfig(listener) {
  listeners.add(listener);
}
