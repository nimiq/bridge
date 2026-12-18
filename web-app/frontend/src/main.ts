// Starts the page: which bridge this is, then what knows about it, then what draws that.

import { createVaporApp, ref, shallowReactive } from "vue";

import * as actions from "./actions.ts";
import * as api from "./api.ts";
import { bridgeAddress, bridgeIn, lastBridge, rememberBridge, startingBridge } from "./bridges.ts";
import { isBridgeEntry, isConfigOf, setContext } from "./context.ts";
import * as health from "./health.ts";
import * as session from "./session.ts";
import { createState, type State } from "./state.ts";
import { browserStorage, openCount, StorageError, Store, type KeyValueStorage } from "./store.ts";
import * as tracker from "./tracker.ts";
import type { Config } from "./types.ts";
import App from "./ui/App.vue";
import { onLayout } from "./ui/layout.ts";
import * as wallets from "./wallets.ts";

/** How long to wait before the configuration is asked for again. */
const AGAIN_MS = 10_000;

/** How long the first drawing may wait for the EVM wallet of the last visit. */
const WALLET_MS = 500;

const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);

/** Whether the page has one column. Only the styles know the width below which it has. */
const isOneColumn = () =>
  getComputedStyle(document.documentElement).getPropertyValue("--columns").trim() === "1";

/** The bridge that the address names. At the root there is none, and the page goes on to one. */
const named = bridgeIn(location.pathname);

/** What remembers the bridge of the last visit. A browser may forbid even to look at it. */
const remembered: KeyValueStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => window.localStorage.setItem(key, value),
  removeItem: (key) => window.localStorage.removeItem(key),
};

/** What the page is drawn from: nothing until the server has said which bridge this is. */
const start = shallowReactive<{
  bridge: { config: Config; state: State } | null;
  failed: boolean;
  forbidden: string | null;
  load: () => Promise<void>;
}>({ bridge: null, failed: false, forbidden: null, load });

/** Whether the page has begun, also if it is not drawn yet. */
let opened = false;

/** Whatever throws comes first, so that nothing is left behind then. */
function open(config: Config) {
  const storage = browserStorage(() => window.localStorage);
  const store = new Store(storage, config.scope);
  const phone = ref(isMobile && isOneColumn());
  setContext(config);
  rememberBridge(remembered, config.evm.name);
  tracker.init(store);
  const state = createState({
    config,
    store,
    openElsewhere: (scope) => openCount(storage, scope),
    session,
    tracker,
    actions,
    health,
    wallets,
    mobile: isMobile,
    phone,
    page: location.origin + location.pathname,
    now: () => Date.now() / 1000,
    reload: () => location.reload(),
  });

  window.addEventListener("storage", (event) => {
    if (store.isKey(event.key)) store.changed();
    // A tab on another bridge wrote, or everything was cleared, which comes without a key.
    if (event.key === null || !store.isKey(event.key)) state.bridgesChanged();
  });
  onLayout(() => {
    phone.value = isMobile && isOneColumn();
  });
  setInterval(() => state.tick(), 1000);

  health.start();
  wallets.discoverWallets();
  // What the last visit left is there at once. Only its EVM wallet may take its time, or hang: so
  // nothing waits for it but the first drawing, for a moment, as whoever is connected already would
  // see "Connect" flash by.
  const restored = session.restore();
  tracker.start();
  opened = true;
  const draw = () => {
    start.bridge ??= { config, state };
  };
  void restored.finally(draw);
  setTimeout(draw, WALLET_MS);
}

let again: ReturnType<typeof setTimeout> | undefined;

/**
 * Go on from the root to a bridge: that of the last visit, else the server's first one. The address
 * then names it, so that a link to the page, or another tab, is on the same bridge. Whether there
 * was one to go to.
 */
async function goOn(): Promise<boolean> {
  const answer = await api.getBridges().catch(() => null);
  // Something else may have answered in the server's place.
  const listed: unknown[] = Array.isArray(answer?.bridges) ? answer.bridges : [];
  const name = startingBridge(listed.filter(isBridgeEntry), lastBridge(remembered));
  if (name === null) return false;
  location.replace(bridgeAddress(name, location));
  return true;
}

/** Ask which bridge this is, until the server says it. */
async function load(): Promise<void> {
  clearTimeout(again);
  if (named === null) {
    if (await goOn()) return;
  } else {
    const config: unknown = await api.getConfig(named).catch(() => null);
    if (opened) return;
    try {
      if (isConfigOf(config, named)) return open(config);
    } catch (error) {
      if (error instanceof StorageError) {
        // Asking again does not help: the user has to allow it, and the browser then loads anew.
        start.forbidden = error.message;
        return;
      }
      console.error(error);
    }
  }
  start.failed = true;
  clearTimeout(again);
  again = setTimeout(() => void load(), AGAIN_MS);
}

// `load` is within `start`, as a prop of the root that is a function would be taken for a getter.
createVaporApp(App, { start }).mount("#app");
void load();
