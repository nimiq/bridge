// Every state of the page, by the name of the canvas screen it is drawn on.
//
// A state is what the page's surroundings say: what the browser has stored, what the server
// answers, which wallets there are and what they do. The page's own code runs on top of it.
//
// Times in `records` are seconds from the moment the page loads, so that "Open for 7:18" is right
// whenever it is opened: -438 is 7:18 ago. `seed.js` makes them real times.
//
// `node tests/preview/states.ts` prints all of them as JSON, which is how serve.py reads them.

import type {
  Balances,
  BridgeEntry,
  BurnState,
  Config,
  LockState,
  Status,
  Transfer,
  TransferRecord,
} from "../../frontend/src/types.ts";

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

/** A stand-in for an EVM wallet that announces itself (EIP-6963). */
export interface WalletStub {
  /** Its reverse domain name, which is also what the page remembers it by. */
  id: string;
  name: string;
  /** The account it has connected; the user's own if left out. */
  account?: string;
  /** The chain it is on, if not the bridge's. It does not switch. */
  chain?: number;
  /**
   * What it answers when asked to send: the user declines, or it is already asking. Or nothing, as
   * long as its window is open and the user has not answered ("waits").
   */
  fails?: "declined" | "busy" | "waits";
}

export interface State {
  /** What the browser stored of the last visit; the Hub account and the wallet to take up again. */
  session?: {
    nimiq: { address: string; label: string } | null;
    wallet: string | null;
    welcomed?: boolean;
  };
  /** The wallets the browser has. None at all leaves `window.ethereum` out, too. */
  wallets?: WalletStub[];
  /** What `/api/accounts` says of the connected accounts. */
  balances?: Balances;
  /** This browser's transfers, as it stored them. */
  records?: Rec[];
  /** What this browser stored of the server's other bridge, `OTHER_SCOPE`. */
  elsewhere?: Rec[];
  /** Open transfers to the user's accounts that somebody else made. */
  foreign?: Transfer[];
  /** What `/api/status` says; null if the server does not answer, "waits" if it takes its time. */
  status?: DeepPartial<Status> | null | "waits";
  /** Over the defaults, which are the bridge to Polygon on mainnet. */
  config?: DeepPartial<Config>;
  /** What the Nimiq Hub's window does when it is asked something. It answers if left out. */
  hub?: "waits" | "closes" | "blocked";
  view?: "transfer" | "history" | "status" | "config";
  /**
   * What a user does after the page has settled. `["click", "Lock NIM"]` clicks what shows or is
   * labelled that way (the whole text, else its beginning). `["type", "12,500 into Lock NIM"]`
   * types into the field of the form of that button, or into the first field if there is no
   * "into". After "into" comes the button, else the side (`nimiq` or `evm`, by `data-shore`), else
   * the label of the field. A step that finds nothing, or a disabled target, is a fault.
   */
  do?: Step[];
  /** Done before `do` below 740 px, where some things are behind a button. */
  narrow?: Step[];
  /** The widths, in px, from and to which the state is run; the others are not. */
  from?: number;
  to?: number;
}

export type Step = ["type" | "click", string];

/**
 * A record as stored. `answer` is what the server says of it the first time it is asked, if that
 * differs from what the record last knew: a transfer that ended while the page was closed is
 * stored open, and the page ends it, as it does in real life.
 */
export type Rec = TransferRecord & { answer?: LockState | BurnState };

// ── What the canvas shows ────────────────────────────────────────────────────────────────────

const NIMIQ = "NQ07 K3TB 5C2X 9QLR 0M8D V4HE 7YPA S6JN T2GY";
const NIMIQ_OTHER = "NQ31 8V2C 4RTE 0XKM 7L9P A3DN H5GY Q1BS 8HKE";
const EVM = "0x7c4E2b90D15fA3886C0e47B1d92F6a35E8c091aB";
const EVM_OTHER = "0x51D2c7A90b3E4f8861aD05C2e97B3f64A81d07Fe";
const EVM_SECOND = "0xA41d5c6B90e3F7a2D81c40B9e5f36A7d2c3B7E02";
const HEAD = 41_208_812;
/** The moment of the canvas, 16 December 2026, 12:11:18 UTC, which the page's clock stands at. */
export const CLOCK = Date.UTC(2026, 11, 16, 12, 11, 18) / 1000;
/** Seconds from the clock to a day and time of the canvas, UTC. */
const when = (month: number, day: number, hour: number, minute: number) =>
  Date.UTC(2026, month - 1, day, hour, minute) / 1000 - CLOCK;

/** NIM in luna, which has 5 decimals. */
const nim = (amount: number) => Math.round(amount * 1e5);
/** A native token of 18 decimals, in wei, as the server writes it. */
const wei = (amount: number) => (BigInt(Math.round(amount * 1e4)) * 10n ** 14n).toString();
/** A hash of 64 hex digits that starts and ends as shown on the canvas. */
const hash = (head: string, tail: string) =>
  (head + "c3a91f07e5b2d486".repeat(4)).slice(0, 64 - tail.length) + tail;

const LOCK = hash("4f1c8ae2", "9b07d3e5");
const BURN = hash("8be4", "61c0");
const MINT = hash("27fa", "d93e");
const RELEASE = hash("c07e51b9", "2d4480af");

const HUB = { nimiq: { address: NIMIQ, label: "Savings" }, wallet: "io.metamask", welcomed: true };
/** After a lock of 12,500 NIM. */
const LOCKED = { nim_luna: nim(35_750.5), wnim_luna: nim(3_000), native_wei: wei(2.4183) };
const OWN = {
  balances: { nim_luna: nim(48_250.5), wnim_luna: nim(3_000), native_wei: wei(2.4183) },
};

const lockState = (phase: LockState["phase"], more: Partial<LockState> = {}): LockState => ({
  phase,
  head: HEAD,
  sender: NIMIQ,
  destination: EVM,
  nonce: 7,
  value_luna: nim(12_500),
  block_number: 41_208_377,
  final_at: 41_208_420,
  mintable_at: HEAD,
  oracle_height: 41_208_780,
  provable_until: HEAD + 86_400,
  ...more,
});

const burnState = (phase: BurnState["phase"], more: Partial<BurnState> = {}): BurnState => ({
  phase,
  block_number: 80_114_506,
  burner: EVM,
  target: NIMIQ,
  nonce: 4,
  amount_luna: nim(2_500),
  finalized_block: 80_114_506,
  ...more,
});

/** A lock of 12,500 NIM, as the record of this browser. */
const lock = (record: Partial<Rec>): Rec => ({
  id: `lock-${LOCK.slice(0, 8)}`,
  kind: "lock",
  status: "open",
  created_at: -458,
  hash: LOCK,
  nonce: 7,
  amount_luna: nim(12_500),
  nimiq: NIMIQ,
  evm: EVM,
  signed: "00ff",
  sent: true,
  seen: true,
  times: {},
  state_at: -2,
  ...record,
});

/** A burn of 2,500 wNIM. */
const burn = (record: Partial<Rec>): Rec => ({
  id: `burn-${BURN.slice(0, 8)}`,
  kind: "burn",
  status: "open",
  created_at: -719,
  hash: BURN,
  nonce: 4,
  amount_luna: nim(2_500),
  nimiq: NIMIQ,
  evm: EVM,
  wallet: "MetaMask",
  sent: true,
  seen: true,
  times: {},
  state_at: -2,
  ...record,
});

// 0:21 to sign, 0:02 to be included, 0:43 to be final, then the relayer.
const crossing = lock({
  created_at: -251,
  times: { lock_sign: -251, lock_include: -230, lock_final: -228, lock_relay: -185 },
  state: lockState("final", { mintable_at: HEAD + 280 }),
});
const ready = lock({
  times: {
    lock_sign: -458,
    lock_include: -437,
    lock_final: -435,
    lock_relay: -392,
    mint_sign: -20,
  },
  state: lockState("mintable"),
});
// Done: 7:18 to cross, then 0:44 to mint. Stored at its last step; the first answer ends it.
const done = lock({
  created_at: -482,
  times: {
    lock_sign: -482,
    lock_include: -461,
    lock_final: -459,
    lock_relay: -416,
    mint_sign: -44,
    mint_confirm: -26,
  },
  redeem: { hash: MINT, sent_at: -44 },
  state: lockState("mintable"),
  answer: lockState("redeemed", { contested: false }),
});

// 0:18 to sign, 0:06 to be included, 3:30 to be final, then the relayer.
const burnCrossing = burn({
  created_at: -484,
  times: { burn_sign: -484, burn_include: -466, burn_final: -460, burn_relay: -250 },
  state: burnState("final"),
});
const burnReady = burn({
  times: {
    burn_sign: -719,
    burn_include: -701,
    burn_final: -695,
    burn_relay: -485,
    release_sign: -20,
  },
  state: burnState("releasable"),
});
/** A burn that was released: `crossed` seconds to cross, then 0:41. */
const burnDone = (crossed: number, include: number, final: number) =>
  burn({
    created_at: -(crossed + 41),
    times: {
      burn_sign: -(crossed + 41),
      burn_include: -(crossed + 41 - 18),
      burn_final: -(crossed + 41 - 18 - include),
      burn_relay: -(crossed + 41 - 18 - include - final),
      release_sign: -41,
      release_confirm: -26,
    },
    redeem: { hash: RELEASE, sent_at: -41 },
    state: burnState("releasable"),
    answer: burnState("redeemed", { contested: false }),
  });

const stranger = (more: Partial<Transfer> = {}): Transfer => ({
  kind: "lock",
  tx_hash: hash("f1d0", "77aa"),
  nonce: 7,
  amount_luna: nim(25),
  from: NIMIQ_OTHER,
  to: EVM,
  own: false,
  next: true,
  ...more,
});

// ── The bridge to other chains ───────────────────────────────────────────────────────────────

const AMOY: DeepPartial<Config> = {
  network_id: "testnet",
  hub_url: "https://hub.nimiq-testnet.com",
  evm: {
    name: "polygon-amoy",
    chain_id: 80_002,
    label: "Amoy",
    suffix: "Amoy",
    explorer_url: "https://amoy.polygonscan.com",
    wallet_rpc_url: "https://poly-amoy-testnet.api.pocket.network",
    step_seconds: { burn_include: 15, burn_final: 15, burn_relay: 30, lock_relay: 30 },
  },
  nimiq: {
    suffix: "Testnet",
    explorer_url: null,
    explorer_name: null,
    wallet_url: "https://wallet.nimiq-testnet.com",
    faucet_url: null,
  },
};
const SEPOLIA_EVM = {
  name: "ethereum-sepolia",
  chain_id: 11_155_111,
  label: "Ethereum Sepolia",
  short_label: "Ethereum",
  suffix: "Sepolia",
  native_symbol: "ETH",
  explorer_url: "https://sepolia.etherscan.io",
  explorer_name: "Etherscan",
  wallet_rpc_url: null,
  step_seconds: { burn_include: 30, burn_final: 900, burn_relay: 30, lock_relay: 60 },
};
const SEPOLIA: DeepPartial<Config> = { ...AMOY, evm: SEPOLIA_EVM };

/** Under which the browser keeps the transfers of the bridge that the page is not on. */
export const OTHER_SCOPE = "preview-other";
/** A server with both bridges of the testnet, as the page on one of them is told. */
const both = (here: "polygon-amoy" | "ethereum-sepolia"): BridgeEntry[] =>
  [
    { name: "polygon-amoy", short_label: "Polygon", suffix: "Amoy" },
    { name: "ethereum-sepolia", short_label: "Ethereum", suffix: "Sepolia" },
  ].map((entry) => ({ ...entry, scope: entry.name === here ? "preview" : OTHER_SCOPE }));
const TWO_AMOY = { ...AMOY, bridges: both("polygon-amoy") };
const TWO_SEPOLIA = { ...SEPOLIA, bridges: both("ethereum-sepolia") };
const DEVNET: DeepPartial<Config> = {
  network_id: "devnet",
  hub_url: "http://localhost:8080",
  evm: {
    ...SEPOLIA_EVM,
    label: "Ethereum Sepolia (devnet)",
    suffix: "Sepolia Devnet",
    explorer_url: null,
    explorer_name: null,
  },
  nimiq: {
    suffix: "Devnet",
    explorer_url: null,
    explorer_name: null,
    wallet_url: null,
    faucet_url: null,
  },
};
const ETHEREUM: DeepPartial<Config> = {
  evm: {
    name: "ethereum",
    chain_id: 1,
    label: "Ethereum",
    short_label: "Ethereum",
    suffix: "",
    native_symbol: "ETH",
    explorer_url: "https://etherscan.io",
    explorer_name: "Etherscan",
    wallet_rpc_url: null,
    step_seconds: { burn_include: 30, burn_final: 900, burn_relay: 30, lock_relay: 60 },
  },
};
const ETH_BALANCES = (eth: number): Balances => ({
  nim_luna: nim(48_250.5),
  wnim_luna: nim(3_000),
  native_wei: wei(eth),
});

// ── Typing and clicking ──────────────────────────────────────────────────────────────────────

const lockTyped: Step[] = [["type", "12,500 into Lock NIM"]];
/** Burning is the other direction: the border's sign switches, then the amount is typed. */
const SWITCH: Step = ["click", "Switch direction"];
const burnTyped: Step[] = [SWITCH, ["type", "2,500 into Burn wNIM"]];

// ── The status, by what is wrong with it ─────────────────────────────────────────────────────

const behind: DeepPartial<Status> = { evm: { oracle_latest_height: 41_204_460 } };

// ── The states ───────────────────────────────────────────────────────────────────────────────

const WELCOME: State = { session: { nimiq: null, wallet: null, welcomed: false } };
const MORE_WALLETS: WalletStub[] = [
  { id: "io.metamask", name: "MetaMask" },
  { id: "io.rabby", name: "Rabby" },
  { id: "com.coinbase.wallet", name: "Coinbase Wallet" },
];

/** The list: one open transfer, then the finished ones, newest first, dated as on the canvas. */
const finished = (
  id: string,
  kind: "lock" | "burn",
  [month, day, hour, minute]: [number, number, number, number],
  took: number,
  status: "done" | "failed" | "contested" | "dismissed",
  more: Partial<Rec> = {},
): Rec => {
  const start = when(month, day, hour, minute);
  const record = kind === "lock" ? lock : burn;
  return record({
    id,
    status,
    created_at: start,
    finished_at: start + took,
    times: { [`${kind}_sign`]: start },
    ...more,
  });
};
const history: Rec[] = [
  lock({
    created_at: -438,
    times: {
      lock_sign: -438,
      lock_include: -417,
      lock_final: -415,
      lock_relay: -372,
      mint_sign: -1,
    },
    state: lockState("mintable"),
  }),
  finished("burn-2", "burn", [12, 15, 18, 20], 740, "done", {
    hash: BURN,
    redeem: { hash: RELEASE, sent_at: when(12, 15, 18, 20) + 700 },
    state: burnState("redeemed", { contested: false }),
  }),
  finished("lock-3", "lock", [12, 14, 9, 41], 573, "done", {
    hash: hash("91ba03d6", "7fe2c518"),
    amount_luna: nim(8_000),
    nonce: 6,
    redeem: { hash: MINT, sent_at: when(12, 14, 9, 41) + 530 },
    state: lockState("redeemed", { contested: false, nonce: 6, value_luna: nim(8_000) }),
  }),
  finished("lock-4", "lock", [12, 12, 21, 15], 8, "failed", {
    hash: hash("e3480c7d", "05a9b1f4"),
    amount_luna: nim(1_200),
    nonce: 5,
    error: "The lock failed on Nimiq. No NIM was locked.",
    state: lockState("failed", { nonce: 5, value_luna: nim(1_200) }),
  }),
  finished("lock-5", "lock", [12, 9, 8, 2], 647, "contested", {
    hash: hash("6d25f09a", "b81c3e70"),
    amount_luna: nim(300),
    nonce: 3,
    error:
      "Another transfer to the same address carried the same number, 3, and only one of them was " +
      "redeemed. If your wNIM did not arrive, it was the other one, and this one cannot be " +
      "redeemed any more.",
    state: lockState("redeemed", { contested: true, nonce: 3, value_luna: nim(300) }),
  }),
  // Older ones, so that "Show older" has something to show.
  ...[1, 2, 3, 4, 5, 6, 7].map((n) =>
    finished(`old-${n}`, "lock", [11, 30 - n, 10, 10 + n], 500 + n, "done", {
      hash: hash(`0a${n}c9e1d`, `3b7${n}f2a0`),
      amount_luna: nim(100 * n),
      nonce: 2,
      redeem: { hash: MINT, sent_at: when(11, 30 - n, 10, 10 + n) + 480 },
      state: lockState("redeemed", { contested: false, value_luna: nim(100 * n) }),
    }),
  ),
];

/** What the list has to hold: the largest number, two transactions beside a text, long words. */
const LARGEST = 9_007_199_254_740_991;
const longHistory: Rec[] = [
  burn({
    ...burnReady,
    id: "long-1",
    amount_luna: LARGEST,
    state: burnState("releasable", { amount_luna: LARGEST }),
  }),
  lock({
    id: "long-2",
    created_at: -600,
    sent: false,
    seen: false,
    expires_at_block: HEAD + 7_200,
    amount_luna: LARGEST,
    evm: EVM_OTHER,
    times: { lock_sign: -600 },
  }),
  finished("long-3", "burn", [12, 9, 8, 2], 40_000, "contested", {
    hash: BURN,
    amount_luna: LARGEST,
    redeem: { hash: RELEASE, sent_at: when(12, 9, 8, 2) + 700 },
    state: burnState("redeemed", { contested: true }),
  }),
  finished("long-4", "lock", [12, 8, 8, 2], 8, "dismissed"),
  finished("long-5", "burn", [12, 7, 8, 2], 90_000, "failed", {
    hash: BURN,
    error: "Something that the server said, and that is told on the Transfer page only.",
    state: burnState("failed"),
  }),
];

/** The searches of History, which phones show once they are asked for. */
const FIND: Step[] = [["click", "Find one by its hash"]];

export const STATES: Record<string, State> = {
  // A new transfer, on its way, ready, done
  "B-lock-new": { ...OWN, do: lockTyped },
  "B-lock-crossing": { balances: LOCKED, records: [crossing] },
  "B-lock-ready": { balances: LOCKED, records: [ready] },
  "B-lock-done": { balances: { ...LOCKED, wnim_luna: nim(15_500) }, records: [done] },
  "B-burn-new": { ...OWN, do: burnTyped },
  "B-burn-crossing": {
    ...OWN,
    balances: { ...OWN.balances, wnim_luna: nim(500) },
    records: [burnCrossing],
  },
  "B-burn-ready": {
    ...OWN,
    balances: { ...OWN.balances, wnim_luna: nim(500) },
    records: [burnReady],
  },
  "B-burn-done": {
    balances: { nim_luna: nim(50_750.5), wnim_luna: nim(500), native_wei: wei(2.4183) },
    records: [burnDone(699, 6, 210)],
  },

  // The first visit
  "F1-first": { ...WELCOME, wallets: [{ id: "io.metamask", name: "MetaMask" }] },
  "F2-several": { ...WELCOME, wallets: MORE_WALLETS },
  "F3-none": { ...WELCOME, wallets: [] },

  // The account menus, and a side that is not connected
  // Below 740 px both are behind "Menu".
  "A1-nimiq": { ...OWN, do: [...lockTyped, ["click", "Savings"]], from: 740 },
  "A2-polygon": { ...OWN, do: [...lockTyped, ["click", "MetaMask"]], from: 740 },
  "TP-menu": { ...OWN, do: [["click", "Menu"]], to: 739 },
  "M2-menu": { ...OWN, do: [...lockTyped, ["click", "Menu"]], from: 740, to: 1119 },
  "menu-trouble": {
    ...OWN,
    status: behind,
    records: history,
    view: "history",
    do: [["click", "Menu"]],
    from: 740,
    to: 1119,
  },
  "menu-off": {
    session: { ...HUB, nimiq: null },
    ...OWN,
    status: behind,
    do: [["click", "Menu"]],
    to: 739,
  },
  "A3-off": { session: { ...HUB, nimiq: null }, ...OWN, do: [["type", "12,500 into nimiq"]] },
  "off-evm": { session: { ...HUB, wallet: null }, ...OWN, do: [["type", "12,500 into nimiq"]] },

  // What a wallet answers, and what is missing
  "W1-waiting": { ...OWN, hub: "waits", do: [...lockTyped, ["click", "Lock NIM"]] },
  "W2-declined": { ...OWN, hub: "closes", do: [...lockTyped, ["click", "Lock NIM"]] },
  "W3-popup": { ...OWN, hub: "blocked", do: [...lockTyped, ["click", "Lock NIM"]] },
  "W4-gas": { balances: { ...OWN.balances, native_wei: "0" }, do: lockTyped },
  "W5-again": {
    ...OWN,
    records: [
      lock({
        created_at: -30,
        sent: false,
        seen: false,
        expires_at_block: HEAD + 7_200,
        times: { lock_sign: -30 },
      }),
    ],
  },
  "W6-network": {
    ...OWN,
    wallets: [{ id: "io.metamask", name: "MetaMask", chain: 1 }],
    do: burnTyped,
  },
  // The stand-in wallet does not switch.
  "W6-switch": {
    ...OWN,
    wallets: [{ id: "io.metamask", name: "MetaMask", chain: 1 }],
    do: [...burnTyped, ["click", "Switch to Polygon"]],
  },
  "W6-mint": {
    wallets: [{ id: "io.metamask", name: "MetaMask", chain: 1 }],
    balances: LOCKED,
    records: [ready],
  },
  "W7-account": {
    wallets: [{ id: "io.metamask", name: "MetaMask", account: EVM_SECOND }],
    balances: { nim_luna: nim(35_750.5), wnim_luna: 0, native_wei: wei(1.0071) },
    records: [ready],
  },
  "declined-evm": {
    ...OWN,
    wallets: [{ id: "io.metamask", name: "MetaMask", fails: "declined" }],
    do: [...burnTyped, ["click", "Burn wNIM"]],
  },
  "busy-evm": {
    ...OWN,
    wallets: [{ id: "io.metamask", name: "MetaMask", fails: "busy" }],
    do: [...burnTyped, ["click", "Burn wNIM"]],
  },
  "gas-burn": { balances: { ...OWN.balances, native_wei: "0" }, do: burnTyped },
  "gas-ready": { balances: { ...LOCKED, native_wei: "0" }, records: [ready] },

  // Hard states
  // Too much shows while it is typed, and the button cannot be pressed.
  "H-amount": { ...OWN, do: [SWITCH, ["type", "12,500 into Burn wNIM"]] },
  "H-failed": {
    balances: LOCKED,
    records: [{ ...ready, error: "The mint failed. Your funds are safe: try again." }],
  },
  "H-foreign": { ...OWN, foreign: [stranger()], do: lockTyped },
  "H-foreign-burn": {
    ...OWN,
    foreign: [
      stranger({ kind: "burn", from: EVM_OTHER, to: NIMIQ, tx_hash: hash("b2c4", "90e1") }),
    ],
    do: burnTyped,
  },
  "foreign-several": {
    ...OWN,
    foreign: [
      stranger(),
      stranger({ tx_hash: hash("e7a1", "3c58"), amount_luna: nim(40), from: NIMIQ_OTHER }),
    ],
    do: lockTyped,
  },
  "H-long": {
    config: ETHEREUM,
    balances: { ...LOCKED, native_wei: wei(0.0412) },
    records: [
      lock({
        ...crossing,
        state: lockState("final", {
          mintable_at: HEAD + 34_800,
          provable_until: HEAD + 34_800 + 86_400,
        }),
      }),
    ],
  },
  // Another one while the direction can still be switched, a side that is not connected while a
  // transfer crosses to it, and a first visit with one side connected.
  "strip-new": {
    ...OWN,
    foreign: [
      stranger({ kind: "burn", from: EVM_OTHER, to: NIMIQ, tx_hash: hash("b2c4", "90e1") }),
    ],
    do: lockTyped,
  },
  "crossing-off": {
    ...OWN,
    session: { ...HUB, nimiq: null },
    records: [burnCrossing],
  },
  "crossing-off-evm": {
    ...OWN,
    session: { ...HUB, wallet: null },
    records: [crossing],
  },
  // The red line of a side that has nothing in short to say.
  "welcome-popup": {
    ...WELCOME,
    hub: "blocked",
    do: [["click", "Connect Nimiq Hub"]],
    to: 739,
  },
  // Somebody else's, taken on.
  "foreign-ready": { balances: LOCKED, records: [{ ...ready, foreign: true, nimiq: NIMIQ_OTHER }] },
  "foreign-crossing": {
    balances: LOCKED,
    records: [{ ...crossing, foreign: true, nimiq: NIMIQ_OTHER }],
  },
  "welcome-half": { ...WELCOME, session: { ...HUB, wallet: null, welcomed: false } },
  "H-two": {
    balances: { ...LOCKED, wnim_luna: nim(500) },
    records: [
      ready,
      burn({
        created_at: -480,
        times: { burn_sign: -240, burn_include: -222, burn_final: -216, burn_relay: -6 },
        state: burnState("final"),
      }),
    ],
  },
  "H-unclear": {
    balances: LOCKED,
    records: [
      lock({
        created_at: -578,
        times: {
          lock_sign: -578,
          lock_include: -557,
          lock_final: -555,
          lock_relay: -512,
          mint_sign: -140,
          mint_confirm: -120,
        },
        redeem: { hash: MINT, sent_at: -140 },
        state: lockState("mintable"),
        answer: lockState("redeemed", { contested: true }),
      }),
    ],
  },
  "H-warning": {
    ...OWN,
    status: { relayer: { deep_reorg_alarms: [{ block: 80_114_300 }] } },
    do: burnTyped,
  },

  // The other networks
  "N1-amoy": { ...OWN, config: AMOY, do: lockTyped },
  "N2-sepolia": { balances: ETH_BALANCES(0.0418), config: SEPOLIA, do: burnTyped },
  "N3-devnet": { balances: ETH_BALANCES(0.0418), config: DEVNET, do: lockTyped },

  // A server with two bridges: the other one is in the header, or in the menu that the links are in
  "S1-bridges": {
    ...OWN,
    config: TWO_AMOY,
    do: [["click", "Bridge: Polygon Amoy"]],
    from: 1120,
  },
  "S2-bridges-menu": { ...OWN, config: TWO_AMOY, do: [["click", "Menu"]], from: 740, to: 1119 },
  "S3-bridges-phone": { ...OWN, config: TWO_AMOY, do: [["click", "Menu"]], to: 739 },
  // A lock that waits for its mint on the bridge that the page is not on
  "S4-elsewhere": { balances: ETH_BALANCES(0.0418), config: TWO_SEPOLIA, elsewhere: [ready] },
  "S5-elsewhere-open": {
    balances: ETH_BALANCES(0.0418),
    config: TWO_SEPOLIA,
    elsewhere: [ready],
    do: [["click", "Bridge: Ethereum Sepolia"]],
    from: 1120,
  },
  "S6-elsewhere-menu": {
    balances: ETH_BALANCES(0.0418),
    config: TWO_SEPOLIA,
    elsewhere: [ready],
    do: [["click", "Menu"]],
    to: 1119,
  },
  // The wallet asks about a mint. Nobody leaves for another bridge meanwhile: the hash of what it
  // sends would be lost. (While the Hub asks, its client covers the page.)
  "S8-bridges-asking": {
    config: TWO_AMOY,
    wallets: [{ id: "io.metamask", name: "MetaMask", fails: "waits" }],
    balances: LOCKED,
    records: [ready],
    do: [
      ["click", "Mint wNIM"],
      ["click", "Bridge: Polygon Amoy"],
    ],
    from: 1120,
  },
  // The Nimiq side at its narrowest, below the longest name of a bridge and its sign
  "S7-bridges-narrow": {
    config: TWO_SEPOLIA,
    balances: { ...LOCKED, wnim_luna: nim(15_500) },
    records: [done],
    elsewhere: [ready],
  },
  "N4-ethereum": {
    config: ETHEREUM,
    balances: { nim_luna: nim(50_750.5), wnim_luna: nim(500), native_wei: wei(0.0392) },
    records: [burnDone(1284, 6, 1000)],
  },

  // The other pages
  "T-history": { ...OWN, records: history, view: "history" },
  "no-history": { ...OWN, records: [], view: "history" },
  "TP-find": { ...OWN, records: history, view: "history", do: FIND, to: 739 },
  "history-clear": {
    ...OWN,
    records: history,
    view: "history",
    do: [["click", "Clear finished"]],
  },
  "history-not-found": {
    ...OWN,
    records: history,
    view: "history",
    narrow: FIND,
    do: [
      ["type", "4f1c8ae2 into Its transaction hash on Nimiq"],
      ["click", "Look it up"],
    ],
  },
  "history-no-hash": {
    ...OWN,
    config: SEPOLIA,
    records: history.slice(0, 2),
    view: "history",
    narrow: FIND,
    do: [["click", "Look it up"]],
  },
  "history-long": { ...OWN, config: ETHEREUM, records: longHistory, view: "history" },
  "T-status": { view: "status" },
  "T-trouble": { status: behind, view: "status" },
  "T-attention": {
    status: { relayer: { deep_reorg_alarms: [{ block: 80_114_300 }] } },
    view: "status",
  },
  reading: { status: { index: { complete: false, percent: 63 } }, view: "status" },
  offline: { status: null, view: "status" },
  asking: { status: "waits", view: "status" },
  "status-ethereum": {
    config: ETHEREUM,
    status: {
      evm: { block_height: 9_007_199_254_740_991 },
      relayer: { record_count: 9_007_199_254_740_991 },
    },
    view: "status",
  },
  "status-wrong-bridge": { status: { relayer: { mismatches: ["bridge"] } }, view: "status" },
  "status-node-down": { status: { connections: { evm: false } }, view: "status" },
  "status-relayer-down": { status: { connections: { relay: false } }, view: "status" },
  "status-finality": { status: { relayer: { evm_finality_stalled: true } }, view: "status" },
  "T-config": { view: "config" },
  "config-long": {
    config: {
      ...DEVNET,
      hub_url: `https://${"hub-of-a-test-network.".repeat(9)}example/${"x".repeat(60)}`,
    },
    view: "config",
  },

  // What the brief adds to the canvas
  unsure: {
    ...OWN,
    records: [
      burn({
        created_at: -45,
        hash: null,
        sent: false,
        seen: false,
        times: { burn_sign: -45 },
      }),
    ],
  },
  redeeming: { balances: LOCKED, records: [{ ...ready, redeem: { hash: MINT, sent_at: -30 } }] },
  "redeeming-again": {
    balances: LOCKED,
    records: [{ ...ready, redeem: { hash: MINT, sent_at: -120 } }],
  },
  failed: {
    ...OWN,
    records: [
      lock({
        created_at: -300,
        times: { lock_sign: -300 },
        state: lockState("unknown"),
        seen: false,
        expires_at_block: HEAD + 7_200,
        answer: lockState("failed"),
      }),
    ],
  },
  "long-amount": {
    balances: { ...OWN.balances, nim_luna: 9_007_199_254_740_991 },
    do: [["type", "90,071,992,547.40991 into Lock NIM"]],
  },
  "long-amount-ready": {
    balances: { ...LOCKED, wnim_luna: 9_007_199_254_740_991 },
    records: [
      lock({
        ...ready,
        amount_luna: 9_007_199_254_740_991,
        state: lockState("mintable", { value_luna: 9_007_199_254_740_991 }),
      }),
    ],
  },
  "long-names": {
    ...OWN,
    session: { ...HUB, nimiq: { address: NIMIQ, label: `Account${"m".repeat(53)}` } },
    wallets: [{ id: "io.metamask", name: `<img src=x onerror=alert(1)>${"W".repeat(32)}` }],
    do: lockTyped,
  },
};

// ── With everything filled in, as the browser is given it ────────────────────────────────────

const POLYGON: Config["evm"] = {
  name: "polygon",
  chain_id: 137,
  label: "Polygon",
  short_label: "Polygon",
  suffix: "",
  native_symbol: "POL",
  explorer_url: "https://polygonscan.com",
  explorer_name: "Polygonscan",
  wallet_rpc_url: "https://polygon.drpc.org",
  step_seconds: { burn_include: 15, burn_final: 15, burn_relay: 30, lock_relay: 30 },
};

const DEFAULT_CONFIG: Config = {
  network_id: "mainnet",
  hub_url: "https://hub.nimiq.com",
  scope: "preview",
  // Only this one, as `resolve` names it, unless a state has more.
  bridges: [],
  evm: POLYGON,
  nimiq: {
    suffix: "",
    explorer_url: "https://v2.nimiqwatch.com",
    explorer_name: "Nimiq Watch",
    wallet_url: "https://wallet.nimiq.com",
    faucet_url: null,
  },
  contracts: {
    nimiq_bridge: "NQ58 2VXL 9G0K R4TD 7HQ1 EM3B 5YAS C8JN U6PF",
    nimiq_oracle: "NQ21 8M4P 0QXE H73T VL5C 9D1R GB6U K2YN",
    evm_bridge: "0x3aF190c27D4eB8561f0C92Ea64d70B3cA815e29D",
    evm_oracle: "0x5E20b7c94A1d63F8e07B2c95Da4416f3C8871e0A",
  },
  min_amount_luna: 1,
  max_amount_luna: Number.MAX_SAFE_INTEGER,
};

const merge = <T>(base: T, over: unknown): T => {
  const plain = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!plain(base) || !plain(over)) return (over === undefined ? base : over) as T;
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) result[key] = merge(result[key], value);
  return result as T;
};

/** A state with every default filled in: what `seed.js` and the comparison with the canvas use. */
export interface Resolved {
  session: NonNullable<State["session"]>;
  wallets: WalletStub[];
  balances: Balances;
  records: Rec[];
  elsewhere: Rec[];
  foreign: Transfer[];
  status: Status | null | "waits";
  config: Config;
  hub: State["hub"] | null;
  view: NonNullable<State["view"]>;
  do: Step[];
}

export function resolve(state: State): Resolved {
  const merged = merge(DEFAULT_CONFIG, state.config);
  const { name, short_label, suffix } = merged.evm;
  const own: BridgeEntry = { name, short_label, suffix, scope: merged.scope };
  const config = { ...merged, bridges: merged.bridges.length ? merged.bridges : [own] };
  const status: Status = merge(
    {
      connections: { nimiq: true, evm: true, relay: true },
      nimiq: { block_height: HEAD },
      evm: {
        ...config.evm,
        served_chain_id: config.evm.chain_id,
        block_height: 80_114_506,
        oracle_latest_height: 41_208_780,
        oracle_header_interval: 600,
      },
      relayer: {
        mismatches: [],
        refuses: false,
        submitted_height: 41_208_780,
        backlog: 0,
        record_count: 1_204,
        evm_scanned_block: 80_114_480,
        evm_final_block: 80_114_490,
        evm_finality_age: 12,
        evm_finality_lag: 16,
        evm_finality_stalled: false,
        deep_reorg_alarms: [],
      },
      index: { complete: true, percent: 100 },
      errors: {},
    },
    state.status,
  );
  return {
    session: state.session ?? HUB,
    wallets: state.wallets ?? [{ id: "io.metamask", name: "MetaMask" }],
    balances: state.balances ?? OWN.balances,
    records: state.records ?? [],
    elsewhere: state.elsewhere ?? [],
    foreign: state.foreign ?? [],
    status: typeof state.status === "string" || state.status === null ? state.status : status,
    config,
    hub: state.hub ?? null,
    view: state.view ?? "transfer",
    do: state.do ?? [],
  };
}

/** Where the page shows a state: on the bridge of that state, which its address names. */
export const pathOf = (name: string) =>
  `/${resolve(STATES[name]!).config.evm.name}/?state=${encodeURIComponent(name)}`;

// `node states.ts` prints them, resolved, for serve.py.
if (process.argv[1] === import.meta.filename) {
  const all = Object.fromEntries(
    Object.entries(STATES).map(([name, state]) => [name, resolve(state)]),
  );
  process.stdout.write(JSON.stringify({ clock: CLOCK, states: all }));
}
