// Display helpers: units, identifiers, durations, explorer links.

export const LUNA_PER_NIM = 100_000;
export const WEI_PER_LUNA = 10n ** 13n;

/**
 * Block explorers, keyed by the config's `network_id`.
 *
 * Nimiq is deliberately null: there is no explorer URL here we can vouch for
 * on the Albatross testnet, and a link that 404s is worse than none. Hashes are
 * always copyable regardless. Fill this in once the right base is known.
 */
export const EXPLORERS = {
  testnet: { polygon: "https://amoy.polygonscan.com/tx/", nimiq: null },
  mainnet: { polygon: "https://polygonscan.com/tx/", nimiq: null },
};

let network = "testnet";

export function setNetwork(id) {
  if (id) network = id;
}

export function explorerUrl(chain, hash) {
  const base = EXPLORERS[network]?.[chain];
  return base && hash ? base + hash : null;
}

/** Shorten a hash or address for display, keeping both ends recognisable. */
export function shorten(value, head = 10, tail = 8) {
  const text = String(value ?? "");
  return text.length <= head + tail + 1 ? text : `${text.slice(0, head)}…${text.slice(-tail)}`;
}

export function nim(amount) {
  if (amount == null) return "—";
  return `${Number(amount).toLocaleString(undefined, { maximumFractionDigits: 5 })} NIM`;
}

export function lunaToNim(luna) {
  if (luna == null) return "—";
  return nim(Number(luna) / LUNA_PER_NIM);
}

/** ERC-20 units (18 decimals) shown as wNIM. */
export function weiToWnim(value) {
  if (value == null) return "—";
  const luna = BigInt(value) / WEI_PER_LUNA;
  return `${(Number(luna) / LUNA_PER_NIM).toLocaleString(undefined, {
    maximumFractionDigits: 5,
  })} wNIM`;
}

/** Native POL/MATIC balance, for the gas warning. */
export function weiToNative(value) {
  if (value == null) return "—";
  return `${(Number(value) / 1e18).toFixed(6)} POL`;
}

export function count(value) {
  return value == null ? "—" : Number(value).toLocaleString();
}

/** mm:ss, or h:mm:ss once a step has been waiting that long. */
export function duration(seconds) {
  if (seconds == null || Number.isNaN(seconds)) return "—";
  const total = Math.max(0, Math.floor(seconds));
  const s = String(total % 60).padStart(2, "0");
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function clockTime(epochSeconds) {
  if (!epochSeconds) return "—";
  return new Date(epochSeconds * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function dateTime(epochSeconds) {
  if (!epochSeconds) return "—";
  return new Date(epochSeconds * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Human labels for the payload keys the flows emit. */
export const FIELD_LABELS = {
  amount_luna: "Amount",
  amount_erc20: "Amount",
  amount_nim: "Amount",
  nonce: "Bridge nonce",
  current_nonce: "Current nonce",
  eth_nonce: "Uniqueness tag",
  nimiq_tx_hash: "Nimiq tx",
  polygon_tx_hash: "Polygon tx",
  polygon_block_number: "Polygon block",
  nimiq_block_number: "Nimiq block",
  macro_block_height: "Macro block",
  oracle_index: "Oracle index",
  merkle_root: "Merkle root",
  proof_size: "Proof siblings",
  block_number: "Block",
  validity_start_height: "Valid from",
  target_address: "Recipient",
  oracle_address: "Oracle",
  sender: "Sender",
  recipient: "Recipient",
};

/** Payload keys that add noise rather than meaning in the step card. */
const HIDDEN_FIELDS = new Set([
  "timeout_seconds",
  "attempts",
  "hashes_len",
  "tx_bytes",
  "content_bytes",
  "precision_loss",
  "bridge_contract_address",
  "oracle_contract_address",
  "eth_destination",
  "amount_nim",
]);

export function fieldLabel(key) {
  return FIELD_LABELS[key] ?? key.replace(/_/g, " ");
}

export function isDisplayable(key, value) {
  return !HIDDEN_FIELDS.has(key) && value !== null && value !== undefined && value !== "";
}

/** Which chain a transaction hash belongs to, for explorer links. */
export function chainOfField(key) {
  if (key.startsWith("polygon_")) return "polygon";
  if (key.startsWith("nimiq_")) return "nimiq";
  return null;
}

export function formatValue(key, value) {
  if (key === "amount_luna") return lunaToNim(value);
  if (key === "amount_erc20") return weiToWnim(value);
  if (key === "amount_nim") return nim(value);
  if (typeof value === "number" && Number.isInteger(value)) return count(value);
  return String(value);
}
