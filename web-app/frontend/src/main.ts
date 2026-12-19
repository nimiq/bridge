// Starts the page: which bridge this is, then what knows about it, then what draws that.

import { createVaporApp, ref, shallowReactive } from "vue";

import * as actions from "./actions.ts";
import * as api from "./api.ts";
import { isConfig, setContext } from "./context.ts";
import * as health from "./health.ts";
import * as session from "./session.ts";
import { createState, type State } from "./state.ts";
import { browserStorage, StorageError, Store } from "./store.ts";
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
  const store = new Store(
    browserStorage(() => window.localStorage),
    config.scope,
  );
  const phone = ref(isMobile && isOneColumn());
  setContext(config);
  tracker.init(store);
  const state = createState({
    config,
    store,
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
  });
  // A page that left for the Hub may come back from the browser's cache as it was then, waiting for
  // an answer that never comes. Loaded anew, it hears that the user went back.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && session.getHub()?.left) location.reload();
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
  const begin = () => {
    if (start.bridge) return;
    // The Hub may have sent the user back here, with what they signed in it. That waits as long as
    // the drawing, and no longer: the page goes on for the accounts that it shows, and whatever is
    // told before they are back would be taken for something about others once they are. It has
    // begun before anything is drawn, so nobody can ask for something else first. The answer does
    // not get lost meanwhile: wallets.ts knows where the page was when it loaded.
    void actions.resume();
    start.bridge = { config, state };
  };
  void restored.finally(begin);
  setTimeout(begin, WALLET_MS);
}

let again: ReturnType<typeof setTimeout> | undefined;

/** Ask which bridge this is, until the server says it. */
async function load(): Promise<void> {
  clearTimeout(again);
  const config: unknown = await api.getConfig().catch(() => null);
  if (opened) return;
  try {
    if (isConfig(config)) return open(config);
  } catch (error) {
    if (error instanceof StorageError) {
      // Asking again does not help: the user has to allow it, and the browser then loads anew.
      start.forbidden = error.message;
      return;
    }
    console.error(error);
  }
  start.failed = true;
  clearTimeout(again);
  again = setTimeout(() => void load(), AGAIN_MS);
}

// `load` is within `start`, as a prop of the root that is a function would be taken for a getter.
createVaporApp(App, { start }).mount("#app");
void load();
