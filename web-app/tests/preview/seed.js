// @ts-check
// Puts the page into a state of states.ts, before its own code runs: what the browser stored, what
// the server answers, which wallets there are and what the Nimiq Hub's window does.
//
// Only the page's surroundings are stand-ins. The page's own code runs as it is, so what it shows
// is what it shows in real life. It goes into the page as one script tag, by serve.py, and runs
// as it is: no build, no imports.

(() => {
  /** @typedef {Record<string, any>} Json */

  const name = new URLSearchParams(location.search).get("state") ?? "";
  const request = new XMLHttpRequest();
  // Synchronous, so that this is over before the page's own script is read.
  request.open("GET", "/preview/states.json", false);
  request.send();
  const all = JSON.parse(request.responseText);
  /** @type {Json | undefined} */
  const state = all.states[name];
  if (!state) {
    console.error(`preview: there is no state "${name}"`);
    return;
  }
  /** @type {Json} */
  const preview = { state: name, pending: 0 };
  Object.assign(window, { __preview: preview });

  // The clock stands at the moment of the canvas, for `Date`, while timers run: pictures are the
  // same each time. `&clock=run` lets it run on.
  const running = new URLSearchParams(location.search).get("clock") === "run";
  const now = running ? Date.now() / 1000 : all.clock;
  if (!running) {
    const Real = Date;
    const fixed = all.clock * 1000;
    const Frozen = /** @type {Json} */ (
      function (/** @type {unknown[]} */ ...args) {
        if (!new.target) return Real();
        return Reflect.construct(Real, args.length ? args : [fixed], new.target);
      }
    );
    Frozen.prototype = Real.prototype;
    Frozen.now = () => fixed;
    Frozen.parse = Real.parse;
    Frozen.UTC = Real.UTC;
    window.Date = /** @type {DateConstructor} */ (/** @type {unknown} */ (Frozen));
  }
  // Until it is asked again, the server does not say which bridge this is (`&config=late`), or only
  // half of it (`&config=broken`).
  let trouble = new URLSearchParams(location.search).get("config");
  const HEAD = 41_208_812;
  const NIMIQ = "NQ07 K3TB 5C2X 9QLR 0M8D V4HE 7YPA S6JN T2GY";
  const EVM = "0x7c4E2b90D15fA3886C0e47B1d92F6a35E8c091aB";

  const { config, status, session } = state;
  const { searchParams } = new URL(location.href);

  // The page does not hear of another size (`&resize=lost`), as if it was told before the layout.
  if (searchParams.get("resize") === "lost") {
    window.addEventListener("resize", (event) => event.stopImmediatePropagation());
  }

  // What the Content-Security-Policy blocks, kept for check.ts, which reads it besides the console.
  document.addEventListener("securitypolicyviolation", (event) => {
    (preview.csp ??= []).push(`${event.violatedDirective} blocked ${event.blockedURI || "inline"}`);
  });

  /** A record with its times made real. */
  const real = (/** @type {Json} */ record) => {
    const at = (/** @type {number | null | undefined} */ time) =>
      typeof time === "number" ? now + time : time;
    const times = Object.fromEntries(
      Object.entries(record.times ?? {}).map(([step, time]) => [
        step,
        at(/** @type {number} */ (time)),
      ]),
    );
    return {
      ...record,
      created_at: at(record.created_at),
      finished_at: at(record.finished_at),
      state_at: at(record.state_at),
      maybe_redeemed: at(record.maybe_redeemed),
      redeem: record.redeem
        ? { ...record.redeem, sent_at: at(record.redeem.sent_at) }
        : record.redeem,
      times,
    };
  };
  /** @type {Json[]} */
  const records = state.records.map(real);
  /** As the page stores them: without what the server says of them. */
  const stored = (/** @type {Json[]} */ kept) =>
    JSON.stringify(
      kept.map((record) =>
        Object.fromEntries(Object.entries(record).filter(([key]) => key !== "answer")),
      ),
    );

  /** @param {string} amount NIM, as a user typed it, to luna */
  const luna = (amount) => {
    const [whole = "0", decimals = ""] = amount.split(".");
    return Number(whole) * 1e5 + Number(decimals.padEnd(5, "0").slice(0, 5));
  };

  /** The 20 bytes of an address of either chain, as hex. */
  const bytesOf = (/** @type {string} */ address) => {
    if (address.startsWith("0x")) return address.slice(2).toLowerCase();
    let value = 0n;
    for (const digit of address.replaceAll(" ", "").slice(4)) {
      value = value * 32n + BigInt("0123456789ABCDEFGHJKLMNPQRSTUVXY".indexOf(digit));
    }
    return value.toString(16).padStart(40, "0");
  };
  /** A number as the EVM writes it: 32 bytes, as hex. */
  const word = (/** @type {number} */ value) => BigInt(value).toString(16).padStart(64, "0");

  /** What the server says of a lock or burn the first time: `answer` if there is one. */
  const firstAnswer = (/** @type {Json} */ record) => ({ ...record.state, ...record.answer });

  /** The answer for a lock or burn is what the record says of it, or what a stranger's carries. */
  const stateOf = (/** @type {string} */ kind, /** @type {string} */ hash) => {
    const record = records.find((known) => known.kind === kind && known.hash === hash);
    if (record?.state || record?.answer) {
      const said = firstAnswer(record);
      return kind === "lock"
        ? {
            sender: record.nimiq,
            destination: record.evm,
            nonce: record.nonce,
            value_luna: record.amount_luna,
            ...said,
          }
        : {
            burner: record.evm,
            target: record.nimiq,
            nonce: record.nonce,
            amount_luna: record.amount_luna,
            ...said,
          };
    }
    const other = state.foreign.find((/** @type {Json} */ item) => item.tx_hash === hash);
    if (other) {
      return kind === "lock"
        ? {
            phase: "mintable",
            head: HEAD,
            sender: other.from,
            destination: other.to,
            nonce: other.nonce,
            value_luna: other.amount_luna,
            mintable_at: HEAD,
            provable_until: HEAD + 86_400,
          }
        : {
            phase: "releasable",
            burner: other.from,
            target: other.to,
            nonce: other.nonce,
            amount_luna: other.amount_luna,
          };
    }
    // `&finds=ab`: there is one of the user's whose hash begins so, and the page does not know it.
    const finds = searchParams.get("finds");
    if (finds && hash.startsWith(finds)) {
      if (kind === "burn") {
        const its = { burner: EVM, target: session.nimiq.address, nonce: 6 };
        return { phase: "releasable", ...its, amount_luna: 70_000_000 };
      }
      return {
        phase: "mintable",
        head: HEAD,
        sender: session.nimiq.address,
        destination: EVM,
        nonce: 6,
        value_luna: 70_000_000,
        mintable_at: HEAD,
        provable_until: HEAD + 86_400,
      };
    }
    return kind === "lock" ? { phase: "unknown", head: HEAD } : { phase: "unknown" };
  };

  /**
   * @param {string} method
   * @param {URL} url
   * @param {Json} body
   * @returns {[number, unknown] | "offline"}
   */
  const answer = (method, url, body) => {
    if (method === "GET" && url.pathname === "/api/bridges") {
      // The bridge of the state first, as that is where the root has to lead here.
      const own = (/** @type {Json} */ one) => (one.name === config.evm.name ? 0 : 1);
      const bridges = [...config.bridges].sort((a, b) => own(a) - own(b));
      return [200, { bridges }];
    }
    // All else is asked of a bridge, by its name: "/api/polygon/status".
    const [, , asked = "", ...rest] = url.pathname.split("/");
    if (asked !== config.evm.name) {
      console.error(`preview: ${method} ${url.pathname} asks another bridge than the page's`);
      return [404, { error: `This server has no bridge named ${asked}.`, code: "no-bridge" }];
    }
    const path = `/api/${rest.join("/")}`;
    const [group = "", first = "", second = ""] = rest;
    const chain = config.evm.chain_id;
    const bridge = config.contracts.evm_bridge;
    if (method === "GET") {
      if (path === "/api/config") {
        const now = trouble;
        trouble = null;
        if (now === "late") return "offline";
        return [200, now === "broken" ? { ...config, evm: {} } : config];
      }
      if (path === "/api/status") return status ? [200, status] : "offline";
      if (path === "/api/accounts") {
        if (!status) return "offline";
        // What has arrived meanwhile is put into `preview.arrived`, by use.ts.
        const balances = { ...state.balances, ...preview.arrived };
        const nimiq = url.searchParams.get("nimiq");
        const evm = url.searchParams.get("evm");
        return [
          200,
          {
            ...(nimiq && { nimiq, nim_luna: balances.nim_luna }),
            ...(evm && { evm, wnim_luna: balances.wnim_luna, native_wei: balances.native_wei }),
          },
        ];
      }
      if (path === "/api/transfers") return [200, { transfers: state.foreign }];
      if (group === "locks") return [200, stateOf("lock", first)];
      if (group === "burns") return [200, stateOf("burn", first)];
      if (group === "transactions") {
        // A mint that was sent is in no block yet. A release is on Nimiq, which says nothing.
        const sent = records.some((record) => record.redeem?.hash === second);
        return [200, { phase: sent && first === "evm" ? "pending" : "unknown" }];
      }
    }
    if (method === "POST") {
      const hex = "cc".repeat(32);
      if (path === "/api/prepare/lock") {
        return [
          200,
          {
            sender: body.nimiq,
            bridge: config.contracts.nimiq_bridge.replaceAll(" ", ""),
            evm_chain_id: chain,
            evm_bridge: bridge,
            evm_recipient: body.evm,
            nonce: 8,
            // `&prepares=more`: not what was asked for.
            value_luna: luna(body.amount) * (searchParams.get("prepares") === "more" ? 10 : 1),
            validity_start_height: HEAD,
            expires_at_block: HEAD + 7_200,
          },
        ];
      }
      if (path === "/api/prepare/burn") {
        const [nonce, amount_luna] = [5, luna(body.amount)];
        // `&prepares=more`: the call is about more than the server says, and was asked for.
        const burned = amount_luna * (searchParams.get("prepares") === "more" ? 10 : 1);
        const args = [word(96), word(nonce), word(burned), word(20)].join("");
        return [
          200,
          {
            chain_id: chain,
            from: body.evm,
            to: bridge,
            data: `0x8827ff2b${args}${bytesOf(body.nimiq).padEnd(64, "0")}`,
            nonce,
            target: body.nimiq,
            amount_luna,
          },
        ];
      }
      if (path === "/api/prepare/mint") {
        const data = "0xbc84f1f8a1";
        return [200, { chain_id: chain, from: body.evm, to: bridge, data, nonce: 7 }];
      }
      if (path === "/api/prepare/release") {
        const its = stateOf("burn", body.tx_hash);
        const nimiqBridge = config.contracts.nimiq_bridge;
        // `&prepares=more`: the record, which is signed, is about more than the server says.
        const burned = its.amount_luna * (searchParams.get("prepares") === "more" ? 10 : 1);
        const numbers = word(its.nonce) + word(burned) + word(chain);
        return [
          200,
          {
            bridge: config.contracts.nimiq_bridge.replaceAll(" ", ""),
            recipient: body.nimiq,
            burn_record: bytesOf(bridge) + bytesOf(body.nimiq) + numbers + bytesOf(nimiqBridge),
            merkle_proof: "02",
            oracle_state_index: 1,
            validity_start_height: HEAD,
            nonce: its.nonce,
            amount_luna: its.amount_luna,
          },
        ];
      }
      if (path === "/api/send/lock" || path === "/api/send/release") return [200, { tx_hash: hex }];
    }
    console.error(`preview: nothing answers ${method} ${path}`);
    return [404, { error: `preview: nothing answers ${method} ${path}`, code: "http" }];
  };

  // What the page puts there is kept for use.ts. `&clipboard=refused`: the browser does not let it.
  preview.copied = [];
  Object.defineProperty(navigator, "clipboard", {
    value: {
      async writeText(/** @type {string} */ text) {
        if (searchParams.get("clipboard") === "refused") {
          throw new DOMException("Write permission denied.", "NotAllowedError");
        }
        preview.copied.push(text);
      },
    },
  });

  /** What was asked for. @type {string[]} */
  preview.asked = [];
  // `&slow=/api/status`: the answers to that take a second, or as many ms as `&wait=3000` says.
  const slow = searchParams.get("slow");
  const slowness = Number(searchParams.get("wait") ?? 1_000);

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) {
      return realFetch(input, init);
    }
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    // What is asked, without the name of the bridge: "/api/status".
    const what = url.pathname.replace(/^\/api\/[^/]+\//, "/api/");
    preview.asked.push(what);
    if (what === "/api/status" && status === "waits") return new Promise(() => {});
    preview.pending += 1;
    try {
      const wait = slow && what.startsWith(slow) ? slowness : 5;
      await new Promise((resolve) => setTimeout(resolve, wait));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      const result = answer(method, url, body);
      if (result === "offline") throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(result[1]), {
        status: result[0],
        headers: { "content-type": "application/json" },
      });
    } finally {
      preview.pending -= 1;
    }
  };

  // ── What the browser stored ───────────────────────────────────────────────────────────

  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("nimiq-bridge:")) localStorage.removeItem(key);
  }
  localStorage.setItem(
    "nimiq-bridge:session",
    JSON.stringify({ nimiq: session.nimiq, walletId: session.wallet, welcomed: session.welcomed }),
  );
  localStorage.setItem(`nimiq-bridge:${config.scope}`, stored(records));
  for (const { scope } of config.bridges) {
    if (scope !== config.scope && state.elsewhere.length) {
      localStorage.setItem(`nimiq-bridge:${scope}`, stored(state.elsewhere.map(real)));
    }
  }
  if (state.view)
    history.replaceState(null, "", `${location.pathname}${location.search}#${state.view}`);

  // ── The EVM wallets ───────────────────────────────────────────────────────────────────

  // `&accounts=300`: a wallet takes so many ms to say which account is connected. `&accounts=never`:
  // it does not answer, as one that hangs.
  const late = searchParams.get("accounts");
  if (late !== null) {
    // Every button that stood on the page at any time, for use.ts.
    preview.buttons = [];
    new MutationObserver(() => {
      for (const button of document.querySelectorAll("main button")) {
        const says = button.textContent?.trim() ?? "";
        if (!preview.buttons.includes(says)) preview.buttons.push(says);
      }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  }
  const whenSaid = () =>
    new Promise((resolve) => {
      if (late !== "never") setTimeout(resolve, Number(late));
    });

  /** @param {Json} wallet */
  const provider = (wallet) => {
    let connected = wallet.id === session.wallet;
    const account = wallet.account ?? EVM;
    const chain = wallet.chain ?? config.evm.chain_id;
    /** @param {number} code @param {string} message */
    const fail = (code, message) => Object.assign(new Error(message), { code });
    return {
      on() {},
      removeListener() {},
      /** @param {{ method: string }} call */
      async request({ method }) {
        switch (method) {
          case "eth_accounts":
            if (late !== null) await whenSaid();
            return connected ? [account] : [];
          case "eth_requestAccounts":
            if (wallet.fails === "declined") throw fail(4001, "User rejected the request.");
            connected = true;
            return [account];
          case "eth_chainId":
            return `0x${chain.toString(16)}`;
          case "wallet_switchEthereumChain":
            throw fail(-32603, "The wallet cannot switch to it.");
          case "eth_getCode":
            return "0x60";
          case "eth_sendTransaction":
            if (wallet.fails === "declined") throw fail(4001, "User rejected the request.");
            if (wallet.fails === "busy") throw fail(-32002, "Already processing a request.");
            // Its window is open, and the user has not answered.
            if (wallet.fails === "waits") return new Promise(() => {});
            return `0x${"ee".repeat(32)}`;
          default:
            throw fail(-32601, `The wallet does not know ${method}.`);
        }
      },
    };
  };

  const wallets = state.wallets;
  const providers = wallets.map((/** @type {Json} */ wallet) => provider(wallet));
  window.addEventListener("eip6963:requestProvider", () => {
    wallets.forEach((/** @type {Json} */ wallet, /** @type {number} */ index) => {
      window.dispatchEvent(
        new CustomEvent("eip6963:announceProvider", {
          detail: Object.freeze({
            info: { uuid: `preview-${index}`, name: wallet.name, icon: "", rdns: wallet.id },
            provider: providers[index],
          }),
        }),
      );
    });
  });

  // ── The Nimiq Hub ─────────────────────────────────────────────────────────────────────

  const hubOrigin = new URL(config.hub_url).origin;
  const results = {
    "choose-address": () => session.nimiq ?? { address: NIMIQ, label: "Savings" },
    "sign-bridge-lock": () => ({ serializedTx: "c0ffee", hash: "CC".repeat(32) }),
    "sign-bridge-release": () => ({ serializedTx: "c0ffee", hash: "CC".repeat(32) }),
  };
  /** @param {unknown} data the Hub's message, from its window */
  const reply = (/** @type {Json} */ popup, /** @type {unknown} */ data) => {
    const event = new MessageEvent("message", { data, origin: hubOrigin });
    // A real window is what a message comes from; here it is what the page opened.
    Object.defineProperty(event, "source", { value: popup });
    window.dispatchEvent(event);
  };
  // Whether each window was opened by the page's own listener for a click or a key, before that
  // returned: later the browser may block it. Listeners of our own around the page's would not see
  // what comes a microtask later, so each of the page's is counted while it runs.
  let handling = 0;
  preview.windows = [];
  /** What the Hub was asked to do, in any window of it. @type {Json[]} */
  preview.hub = [];
  /** @type {WeakMap<Function, EventListener>} */
  const counted = new WeakMap();
  const { addEventListener, removeEventListener } = /** @type {Json} */ (EventTarget.prototype);
  const countedOf = (/** @type {string} */ type, /** @type {any} */ listener) => {
    if (!["click", "keydown"].includes(type) || typeof listener !== "function") return listener;
    const own =
      counted.get(listener) ??
      /** @this {unknown} @param {Event} event */
      function (event) {
        handling += 1;
        try {
          return listener.call(this, event);
        } finally {
          handling -= 1;
        }
      };
    counted.set(listener, own);
    return own;
  };
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    addEventListener.call(this, type, countedOf(type, listener), options);
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    removeEventListener.call(this, type, countedOf(type, listener), options);
  };
  window.open = (url) => {
    preview.windows.push(handling > 0);
    if (!String(url).startsWith(hubOrigin)) {
      console.error(`preview: the page opened a window to ${url}`);
      return null;
    }
    if (state.hub === "blocked") return null;
    /** @type {Json} */
    const popup = (preview.popup = {
      closed: false,
      close() {
        popup.closed = true;
      },
      focus() {},
      /** @param {Json} message */
      postMessage(message) {
        if (message.command !== "ping") preview.hub.push(message);
        setTimeout(() => {
          if (popup.closed) return;
          if (message.command === "ping") {
            reply(popup, { status: "ok", result: "pong", id: 1 });
          } else if (state.hub === "closes") {
            popup.closed = true;
          } else if (state.hub !== "waits") {
            const result = /** @type {Record<string, () => unknown>} */ (results)[message.command];
            reply(popup, { status: "ok", id: message.id, result: result?.() });
          }
        }, 50);
      },
    });
    return /** @type {Window} */ (/** @type {unknown} */ (popup));
  };

  // `&storage=full`: what is there can be read, but nothing be written any more.
  if (searchParams.get("storage") === "full") {
    Storage.prototype.setItem = () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
  }
  // `&storage=forbidden`: as when the user has blocked the data of all sites.
  if (searchParams.get("storage") === "forbidden") {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Access is denied for this document.", "SecurityError");
      },
    });
  }
})();
