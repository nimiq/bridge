// The bridge this server serves: which chains, which contracts, which Hub.

import type { Config } from "./types.ts";

let config: Config | null = null;

export const getContext = () => config;

/** Take over the configuration, before anything asks for it. */
export function setContext(next: Config) {
  config = next;
}

type Check = (value: unknown) => boolean;

const isText: Check = (value) => typeof value === "string";
const isSaid: Check = (value) => typeof value === "string" && value !== "";
const isTextOrNull: Check = (value) => value === null || isText(value);
const isWhole: Check = (value) => Number.isInteger(value);
const isUrl: Check = (value) => {
  try {
    return isText(value) && Boolean(new URL(value as string));
  } catch {
    return false;
  }
};

interface Checks {
  [key: string]: Check | Checks;
}

/** All that the page reads of it, and cannot do without. */
const CHECKS: Checks = {
  hub_url: isUrl,
  scope: isSaid,
  evm: {
    chain_id: isWhole,
    label: isSaid,
    short_label: isSaid,
    suffix: isText,
    native_symbol: isSaid,
    explorer_url: isTextOrNull,
    explorer_name: isTextOrNull,
    wallet_rpc_url: isTextOrNull,
    step_seconds: {
      burn_include: isWhole,
      burn_final: isWhole,
      burn_relay: isWhole,
      lock_relay: isWhole,
    },
  },
  nimiq: {
    suffix: isText,
    explorer_url: isTextOrNull,
    explorer_name: isTextOrNull,
    wallet_url: isTextOrNull,
    faucet_url: isTextOrNull,
  },
  contracts: { nimiq_bridge: isText, nimiq_oracle: isText, evm_bridge: isText, evm_oracle: isText },
  min_amount_luna: isWhole,
  max_amount_luna: isWhole,
};

/** Whether the server has said which bridge this is: something else may answer in its place. */
export function isConfig(value: unknown, checks = CHECKS): value is Config {
  if (typeof value !== "object" || value === null) return false;
  const parts = value as Record<string, unknown>;
  return Object.entries(checks).every(([key, check]) =>
    typeof check === "function" ? check(parts[key]) : isConfig(parts[key], check),
  );
}
