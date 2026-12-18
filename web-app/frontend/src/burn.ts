// The bytes of a burn: the call that makes it, and the record of it that releases it. And how to tell
// the call of a mint from others.
//
// They are what a wallet signs, and no wallet shows them in words. So they are compared with what
// the page shows. The layouts are those of `EvmBridge.burn` and of `Burn.parse` in the bridge tool,
// which writes the vector that the tests of this file read.

const NIMIQ_DIGITS = "0123456789ABCDEFGHJKLMNPQRSTUVXY";

/** The 20 bytes of an address of either chain as hex, or null if it is none. */
export function addressBytes(address: string): string | null {
  const evm = address.match(/^0x([0-9a-f]{40})$/i)?.[1];
  if (evm) return evm.toLowerCase();
  const nimiq = address
    .replace(/\s/g, "")
    .toUpperCase()
    .match(/^NQ\d\d([0-9A-HJ-NP-VXY]{32})$/)?.[1];
  if (!nimiq) return null;
  let value = 0n;
  for (const digit of nimiq) value = value * 32n + BigInt(NIMIQ_DIGITS.indexOf(digit));
  return value.toString(16).padStart(40, "0");
}

/** A burn as its record has it. The addresses are as `addressBytes` gives them. */
export interface BurnRecord {
  /** The EVM bridge. */
  source: string;
  target: string;
  nonce: bigint;
  luna: bigint;
  chainId: bigint;
  nimiqBridge: string;
}

/** Read a record, given as hex, or null if it is none. */
export function readBurnRecord(hex: unknown): BurnRecord | null {
  if (typeof hex !== "string" || hex.length !== 2 * 156 || /[^0-9a-f]/i.test(hex)) return null;
  const bytes = (start: number, end: number) => hex.slice(2 * start, 2 * end).toLowerCase();
  const number = (start: number) => BigInt(`0x${bytes(start, start + 32)}`);
  return {
    source: bytes(0, 20),
    target: bytes(20, 40),
    nonce: number(40),
    luna: number(72),
    chainId: number(104),
    nimiqBridge: bytes(136, 156),
  };
}

/** `burn(bytes,uint256,uint256)` */
const BURN_SELECTOR = "8827ff2b";

const word = (value: number | bigint) => value.toString(16).padStart(64, "0");

/**
 * The data of the call that burns `luna` for the Nimiq address `target`. There is one way to write
 * it, as the target always has 20 bytes: its length stands after the three arguments.
 */
export function burnCall(target: string, nonce: number, luna: bigint): string | null {
  const bytes = addressBytes(target);
  if (!bytes || !Number.isSafeInteger(nonce) || nonce < 0) return null;
  const args = [word(3 * 32), word(nonce), word(luna), word(20), bytes.padEnd(64, "0")];
  return `0x${BURN_SELECTOR}${args.join("")}`;
}

/** `mint(bytes,(uint64,uint64,bytes32[]),bytes,uint256,bytes32[])` */
const MINT_SELECTOR = "bc84f1f8";

/** Whether the data of a call are those of a mint, by the function they name. */
export const isMintCall = (data: unknown) =>
  typeof data === "string" && data.startsWith(`0x${MINT_SELECTOR}`);
