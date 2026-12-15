// Display helpers: units, identifiers, durations, explorer links.

const NIM_DECIMALS = 5;

/**
 * A link to a transaction, or null.
 *
 * Nimiq has none: there is no explorer URL here we can vouch for on the Albatross
 * testnet, and a link that 404s is worse than none. Hashes are always copyable.
 *
 * @param {"nimiq"|"evm"} chain
 * @param {object} evm  the EVM chain's metadata, of the job the hash is from
 */
export function explorerUrl(chain, hash, evm) {
  return chain === "evm" && evm?.explorer_url && hash ? `${evm.explorer_url}/tx/${hash}` : null;
}

/** Shorten a hash or address for display, keeping both ends recognisable. */
export function shorten(value, head = 10, tail = 8) {
  const text = String(value ?? "");
  return text.length <= head + tail + 1 ? text : `${text.slice(0, head)}…${text.slice(-tail)}`;
}

/** Luna, which wNIM counts in too, as an exact decimal in NIM. */
export function lunaToNim(luna, unit = "NIM") {
  if (luna == null) return "—";
  const digits = String(luna).padStart(NIM_DECIMALS + 1, "0");
  const whole = Number(digits.slice(0, -NIM_DECIMALS)).toLocaleString("en-US");
  const fraction = digits.slice(-NIM_DECIMALS).replace(/0+$/, "");
  return `${whole}${fraction && `.${fraction}`} ${unit}`;
}

/** An amount in NIM as luna, or null if it is not one. Exact, as the server reads it. */
export function parseNim(text) {
  const match = /^(\d+)(?:\.(\d{1,5}))?$/.exec(text.trim());
  if (!match) return null;
  return BigInt(match[1] + (match[2] ?? "").padEnd(NIM_DECIMALS, "0"));
}

/** A native balance in wei, for the gas warning. */
export function weiToNative(value, symbol = "") {
  if (value == null) return "—";
  return `${(Number(value) / 1e18).toFixed(6)} ${symbol}`;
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

/** Where a job's funds go, in words. */
export function routeLabel(kind, evmName) {
  return {
    lock: `Nimiq → ${evmName}`,
    mint: `Nimiq → ${evmName}, mint only`,
    burn: `${evmName} → Nimiq`,
    release: `${evmName} → Nimiq, release only`,
  }[kind];
}

/** Human labels for the payload keys the flows emit. */
const FIELD_LABELS = {
  amount_luna: "Amount",
  value_luna: "Amount",
  nonce: "Nonce",
  nimiq_tx_hash: "Nimiq tx",
  evm_tx_hash: "EVM tx",
  evm_block_number: "EVM block",
  nimiq_block_number: "Nimiq block",
  macro_block_number: "Final in block",
  mintable_at_block: "Mints from block",
  oracle_height: "Oracle at",
  oracle_index: "Oracle index",
  proof_source: "Proof from",
  destination: "Destination",
  target_address: "Destination",
};

export function fieldLabel(key) {
  return FIELD_LABELS[key] ?? key.replace(/_/g, " ");
}

/** Which chain a transaction hash belongs to, for explorer links. */
export function chainOfField(key) {
  return key.startsWith("evm_") ? "evm" : "nimiq";
}

export function formatValue(key, value) {
  if (key.endsWith("_luna")) return lunaToNim(value);
  if (typeof value === "number" && Number.isInteger(value)) return count(value);
  return String(value);
}

/** A transaction hash, shortened, linked where there is an explorer, and copyable. */
export function hashNodes(chain, hash, evm) {
  const url = explorerUrl(chain, hash, evm);
  const text = document.createElement(url ? "a" : "span");
  text.textContent = shorten(hash);
  text.title = hash;
  if (url) {
    text.href = url;
    text.target = "_blank";
    text.rel = "noreferrer noopener";
  }

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "copy";
  copy.textContent = "copy";
  copy.addEventListener("click", async () => {
    await navigator.clipboard?.writeText(String(hash));
    copy.textContent = "copied";
    setTimeout(() => (copy.textContent = "copy"), 1200);
  });
  return [text, copy];
}
