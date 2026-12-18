// What the page knows in the screen `B-lock-new`, for the tests of what it shows.

import { applyState, stampSteps } from "../../frontend/src/progress.ts";
import type {
  BurnState,
  Config,
  Kind,
  LockState,
  Transfer,
  TransferRecord,
} from "../../frontend/src/types.ts";
import type { Input } from "../../frontend/src/view.ts";

export const NOW = 1_797_336_000;

/** The user's own two accounts. */
export const SAVINGS = "NQ07 K3TB 5C2X 9QLR 0M8D V4HE 7YPA S6JN T2GY";
export const METAMASK = "0x7c4E2b90D15fA3886C0e47B1d92F6a35E8c091aB";

/** Somebody else, on either chain. */
export const STRANGER = "NQ31 8V2C 4RTE 0XKM 7L9P A3DN H5GY Q1BS 8HKE";
export const STRANGER_EVM = "0x51D2c7A90b3E4f8861aD05C2e97B3f64A81d07Fe";

export const CONFIG: Config = {
  network_id: "mainnet",
  hub_url: "https://hub.nimiq.com",
  scope: "main-albatross:137:0x00",
  bridges: [
    { name: "polygon", short_label: "Polygon", suffix: "", scope: "main-albatross:137:0x00" },
  ],
  evm: {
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
  },
  nimiq: {
    suffix: "",
    explorer_url: "https://v2.nimiqwatch.com",
    explorer_name: "Nimiq Watch",
    wallet_url: "https://wallet.nimiq.com",
    faucet_url: null,
  },
  contracts: { nimiq_bridge: "", nimiq_oracle: "", evm_bridge: "", evm_oracle: "" },
  min_amount_luna: 1,
  max_amount_luna: Number.MAX_SAFE_INTEGER,
};

export const ETHEREUM: Config = {
  ...CONFIG,
  evm: {
    ...CONFIG.evm,
    name: "ethereum",
    chain_id: 1,
    label: "Ethereum",
    short_label: "Ethereum",
    native_symbol: "ETH",
    explorer_url: "https://etherscan.io",
    explorer_name: "Etherscan",
    step_seconds: { burn_include: 30, burn_final: 900, burn_relay: 30, lock_relay: 60 },
  },
};

/** A new lock of 12,500 NIM, as `B-lock-new` has it, with changes. */
export function input(changes: Partial<Input> = {}): Input {
  return {
    config: CONFIG,
    session: {
      nimiq: { address: SAVINGS, label: "Savings" },
      evm: METAMASK,
      walletName: "MetaMask",
      wrongNetwork: false,
    },
    balances: {
      evm: METAMASK,
      nim_luna: 4_825_050_000,
      wnim_luna: 300_000_000,
      native_wei: "2418370000000000000",
    },
    welcomed: true,
    wallets: [{ id: "io.metamask", name: "MetaMask" }],
    mobile: changes.phone ?? false,
    phone: false,
    page: "http://bridge.example:8090/",
    direction: "lock",
    amount: "12,500",
    touched: false,
    accepted: [],
    selected: null,
    records: [],
    foreign: [],
    busy: null,
    problem: null,
    faucet: null,
    health: { level: "ok", reading: false },
    now: NOW,
    ...changes,
  };
}

/** 25 NIM that somebody else locked for the user, as `H-foreign` has them, with changes. */
export function strangersLock(changes: Partial<Transfer> = {}): Transfer {
  return {
    kind: "lock",
    tx_hash: "f1".repeat(32),
    nonce: 7,
    amount_luna: 2_500_000,
    from: STRANGER,
    to: METAMASK,
    own: false,
    next: true,
    ...changes,
  };
}

/** 25 wNIM that somebody else burned for the user, as `H-foreign-burn` has them, with changes. */
export function strangersBurn(changes: Partial<Transfer> = {}): Transfer {
  return strangersLock({
    kind: "burn",
    tx_hash: "f2".repeat(32),
    from: STRANGER_EVM,
    to: SAVINGS,
    ...changes,
  });
}

// ── Transfers that exist ─────────────────────────────────────────────

const HASHES = {
  lock: "4f1c8ae2".repeat(8),
  burn: "8be461c0".repeat(8),
  mint: "27fad93e".repeat(8),
  release: "91ba03d6".repeat(8),
};
export const MINT_HASH = HASHES.mint;
export const RELEASE_HASH = HASHES.release;

/** A lock of 12,500 NIM that was just sent, with changes. */
export function lock(changes: Partial<TransferRecord> = {}): TransferRecord {
  return {
    id: "the-lock",
    kind: "lock",
    status: "open",
    created_at: NOW,
    hash: HASHES.lock,
    nonce: 7,
    amount_luna: 1_250_000_000,
    nimiq: SAVINGS,
    evm: METAMASK,
    signed: "00",
    sent: true,
    expires_at_block: 41_215_577,
    ...changes,
  };
}

/** A burn of 2,500 wNIM that was just sent, with changes. */
export function burn(changes: Partial<TransferRecord> = {}): TransferRecord {
  return {
    id: "the-burn",
    kind: "burn",
    status: "open",
    created_at: NOW,
    hash: HASHES.burn,
    nonce: 4,
    amount_luna: 250_000_000,
    nimiq: SAVINGS,
    evm: METAMASK,
    sent: true,
    ...changes,
  };
}

/** A record after the server's answer, as `tracker.follow` keeps it. */
export function look(
  record: TransferRecord,
  state: { phase: string } & Partial<Omit<LockState, "phase"> & Omit<BurnState, "phase">>,
  now: number,
  redeemPhase: string | null = null,
): TransferRecord {
  const changes = applyState(record, state as LockState | BurnState, redeemPhase, now);
  const next = { ...record, ...changes };
  return { ...next, times: stampSteps(next, now) };
}

/** The heights of the screens' lock, as the server gives them once it is in a block. */
export const LOCK_HEIGHTS = {
  head: 41_208_605,
  block_number: 41_208_377,
  final_at: 41_208_420,
  mintable_at: 41_208_420,
  provable_until: 41_294_820,
};

/** The record once the chains have said that it is in `phase`. */
export function at(
  record: TransferRecord,
  phase: string,
  more: Partial<LockState & BurnState> = {},
): TransferRecord {
  return { ...record, state: { phase, ...more } as LockState | BurnState };
}

const STEP_KEYS: Record<Kind, string[]> = {
  lock: ["lock_sign", "lock_include", "lock_final", "lock_relay", "mint_sign"],
  burn: ["burn_sign", "burn_include", "burn_final", "burn_relay", "release_sign"],
};

/** When each step was reached, if the first ones took `seconds` each and the last came `last` ago. */
export function timesOf(kind: Kind, seconds: number[], last: number): Record<string, number> {
  let time = NOW - last - seconds.reduce((sum, one) => sum + one, 0);
  const times: Record<string, number> = { [STEP_KEYS[kind][0]!]: time };
  seconds.forEach((one, index) => {
    time += one;
    times[STEP_KEYS[kind][index + 1]!] = time;
  });
  return times;
}

/** The lock of `B-lock-crossing`: the relayer has been at it for 3:05. */
export const crossingLock = (changes: Partial<TransferRecord> = {}) =>
  at(lock({ times: timesOf("lock", [21, 2, 43], 185), ...changes }), "final", LOCK_HEIGHTS);

/** The lock of `B-lock-ready`, which crossed in 7:18. */
export const readyLock = (changes: Partial<TransferRecord> = {}) =>
  at(lock({ times: timesOf("lock", [21, 2, 43, 372], 10), ...changes }), "mintable", LOCK_HEIGHTS);

/** The lock of `B-lock-done`: minted 0:44 after it had crossed. */
export const doneLock = (changes: Partial<TransferRecord> = {}) =>
  at(
    lock({
      status: "done",
      times: timesOf("lock", [21, 2, 43, 372], 44),
      finished_at: NOW,
      redeem: { hash: HASHES.mint, sent_at: NOW - 30 },
      ...changes,
    }),
    "redeemed",
    LOCK_HEIGHTS,
  );

const BURN_HEIGHTS = { block_number: 80_114_506, finalized_block: 80_114_700 };

/** The burn of `B-burn-crossing`: the relayer has been at it for 4:10. */
export const crossingBurn = (changes: Partial<TransferRecord> = {}) =>
  at(burn({ times: timesOf("burn", [18, 6, 210], 250), ...changes }), "final", BURN_HEIGHTS);

/** The burn of `B-burn-ready`, which crossed in 11:39. */
export const readyBurn = (changes: Partial<TransferRecord> = {}) =>
  at(
    burn({ times: timesOf("burn", [18, 6, 210, 465], 10), ...changes }),
    "releasable",
    BURN_HEIGHTS,
  );

/** The burn of `B-burn-done`: released 0:41 after it had crossed. */
export const doneBurn = (changes: Partial<TransferRecord> = {}) =>
  at(
    burn({
      status: "done",
      times: timesOf("burn", [18, 6, 210, 465], 41),
      finished_at: NOW,
      redeem: { hash: HASHES.release, sent_at: NOW - 30 },
      ...changes,
    }),
    "redeemed",
    BURN_HEIGHTS,
  );

/** The lock of `H-long`: the proof is 34,800 blocks away, 9 h 40 min. */
export const LONG_HEIGHTS = {
  head: 41_208_421,
  block_number: 41_208_377,
  final_at: 41_208_420,
  mintable_at: 41_243_221,
  provable_until: 41_329_621,
};
export const longLock = (changes: Partial<TransferRecord> = {}) =>
  at(
    lock({ times: timesOf("lock", [21, 2, 43], 1), state_at: NOW, ...changes }),
    "final",
    LONG_HEIGHTS,
  );

/** What another number in the same place may mean, in the words of `applyState`. */
export const unclearError = (kind: Kind, nonce: number) =>
  `Another transfer to the same address carried the same number, ${nonce}, and only one of them ` +
  `was redeemed. If your ${kind === "lock" ? "wNIM" : "NIM"} did not arrive, it was the other ` +
  "one, and this one cannot be redeemed any more.";
