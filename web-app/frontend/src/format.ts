// Display helpers: units, identifiers, durations, explorer links.

import type { Balances, Chain, Config, EvmChain } from "./types.ts";

const NIM_DECIMALS = 5;

/** A number of luna, or of anything else that is counted, as the server and the records have it. */
type Amount = number | bigint | string | null | undefined;

export const NBSP = "\u00a0";

/** A Nimiq address, with or without spaces, or an EVM address, with its ends only. */
export function shortAddress(address: string): string {
  const compact = address.replace(/\s+/g, "");
  if (/^NQ/i.test(compact)) {
    if (compact.length < 13) return address;
    const head = compact.slice(0, 8).replace(/(.{4})(?=.)/g, `$1${NBSP}`);
    return `${head}${NBSP}…${NBSP}${compact.slice(-4)}`;
  }
  if (/^0x/i.test(compact)) {
    if (compact.length < 13) return address;
    return `${compact.slice(0, 6)}${NBSP}…${NBSP}${compact.slice(-4)}`;
  }
  return address;
}

/** A whole Nimiq address, with or without spaces, in groups of four, as the wallets show it. */
export const nimiqGroups = (address: string): string[] =>
  address.replace(/\s+/g, "").match(/.{1,4}/g) ?? [];

/** A transaction hash, with its ends only. An EVM one gets its 0x if it has none. */
export function shortHash(chain: Chain, hash: string): string {
  if (chain === "nimiq") {
    return hash.length < 18 ? hash : `${hash.slice(0, 8)}${NBSP}…${NBSP}${hash.slice(-8)}`;
  }
  const body = hash.replace(/^0x/i, "");
  return body.length < 10 ? hash : `0x${body.slice(0, 4)}${NBSP}…${NBSP}${body.slice(-4)}`;
}

/** The explorers of both chains, as `Config` has them. */
export interface ExplorerConfig {
  nimiq: Pick<Config["nimiq"], "explorer_url" | "explorer_name">;
  evm: Pick<EvmChain, "explorer_url" | "explorer_name">;
}

/** A transaction in its chain's explorer, or null where the chain has none. */
export function explorerLink(
  chain: Chain,
  hash: string,
  config: ExplorerConfig,
): { name: string; url: string } | null {
  const { explorer_url: base, explorer_name: name } = config[chain];
  if (!base || !name || !hash) return null;
  const id = chain === "evm" ? `0x${hash.replace(/^0x/i, "")}` : hash;
  return { name, url: `${base.replace(/\/+$/, "")}/tx/${id}` };
}

/** Luna, which wNIM counts in too, as an exact decimal in NIM. */
export function lunaToNim(luna: Amount, unit = "NIM") {
  if (luna == null) return "—";
  const digits = String(luna).padStart(NIM_DECIMALS + 1, "0");
  const whole = Number(digits.slice(0, -NIM_DECIMALS)).toLocaleString("en-US");
  const fraction = digits.slice(-NIM_DECIMALS).replace(/0+$/, "");
  return `${whole}${fraction && `.${fraction}`} ${unit}`;
}

/**
 * Thousands, as commas, and only that: the first group has one to three digits and no leading
 * zero, every other has three. "1,5" and "0,001" are not amounts; reading them as ones with a
 * comma lost would move a thousand times too much or too little.
 */
const GROUPED = /^[1-9]\d{0,2}(?:,\d{3})+$/;

/** The parts of an amount in NIM: whole digits, perhaps grouped, and up to five decimals. */
function splitAmount(text: string): { whole: string; fraction: string | undefined } | null {
  const match = /^([\d,]+)(?:\.(\d{1,5}))?$/.exec(text.trim());
  const whole = match?.[1];
  if (!whole || !(/^\d+$/.test(whole) || GROUPED.test(whole))) return null;
  return { whole: whole.replaceAll(",", ""), fraction: match[2] };
}

/** An amount in NIM as luna, or null if it is not one. Exact, as the server reads it. */
export function parseNim(text: string): bigint | null {
  const parts = splitAmount(text);
  if (!parts) return null;
  return BigInt(parts.whole + (parts.fraction ?? "").padEnd(NIM_DECIMALS, "0"));
}

/**
 * What the server gets: the amount without commas, and without blanks around it. Text that is no
 * amount is only trimmed, never repaired: "1,5" must not become 15.
 */
export function plainAmount(text: string): string {
  const parts = splitAmount(text);
  return parts
    ? parts.whole + (parts.fraction === undefined ? "" : `.${parts.fraction}`)
    : text.trim();
}

/**
 * An amount with commas between the thousands, its fraction as it was typed. Text that is no
 * amount comes back unchanged. Leading zeros go, as a group cannot have them: "007" is "7".
 */
export function groupAmount(text: string): string {
  const parts = splitAmount(text);
  if (!parts) return text;
  const whole = parts.whole.replace(/^0+(?=\d)/, "");
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  return grouped + (parts.fraction === undefined ? "" : `.${parts.fraction}`);
}

/** 0.0001 of a native coin, in wei: the last decimal that is shown of it. */
const WEI_SHOWN = 10n ** 14n;

/** A native balance above 0, rounded down, so that nobody sees more gas than they have. */
function gasAmount(wei: bigint, symbol: string): string {
  const shown = wei / WEI_SHOWN;
  if (shown === 0n) return `less than 0.0001 ${symbol}`;
  const fraction = String(shown % 10_000n)
    .padStart(4, "0")
    .replace(/0+$/, "");
  return `${(shown / 10_000n).toLocaleString("en-US")}${fraction && `.${fraction}`} ${symbol}`;
}

/** What an EVM account has, with its gas. What is not known is left out. */
export function evmBalance(
  { wnim_luna: luna, native_wei: wei }: Pick<Balances, "wnim_luna" | "native_wei">,
  symbol: string,
): string {
  const wnim = luna == null ? "" : lunaToNim(luna, "wNIM");
  if (wei == null) return wnim;
  if (BigInt(wei) === 0n) return wnim ? `${wnim}, no ${symbol} for gas` : `No ${symbol} for gas`;
  return `${wnim && `${wnim} and `}${gasAmount(BigInt(wei), symbol)} for gas`;
}

/** mm:ss, or h:mm:ss once a step has been waiting that long. */
export function duration(seconds: number | null | undefined) {
  if (seconds == null || Number.isNaN(seconds)) return "—";
  const total = Math.max(0, Math.floor(seconds));
  const s = String(total % 60).padStart(2, "0");
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function clockTime(epochSeconds: number | null | undefined) {
  if (!epochSeconds) return "—";
  return new Date(epochSeconds * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Whole local calendar days from one moment to the other, whatever a day is in this zone. */
function daysBetween(from: Date, to: Date): number {
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((day(to) - day(from)) / 86_400_000);
}

/**
 * When to be back after a wait of `seconds`: the local time, and "tomorrow" or the date if that
 * is another day than today.
 *
 * @param now  epoch seconds
 */
export function comeBack(seconds: number, now: number): string {
  const time = clockTime(now + seconds);
  const days = daysBetween(new Date(now * 1000), new Date((now + seconds) * 1000));
  if (days <= 0) return time;
  if (days === 1) return `${time} tomorrow`;
  const date = new Date((now + seconds) * 1000).toLocaleDateString([], {
    month: "short",
    day: "numeric",
  });
  return `${time} ${date}`;
}

/** Whether both are on the same local day. */
export const isSameDay = (a: number, b: number) =>
  daysBetween(new Date(a * 1000), new Date(b * 1000)) === 0;

/** Whether both are in the same local year. */
export const isSameYear = (a: number, b: number) =>
  new Date(a * 1000).getFullYear() === new Date(b * 1000).getFullYear();

/** The date with its year, for one that is long ago. */
export const dateWithYear = (epochSeconds: number) =>
  new Date(epochSeconds * 1000).toLocaleDateString([], {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

export function dateTime(epochSeconds: number | null | undefined) {
  if (!epochSeconds) return "—";
  return new Date(epochSeconds * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
