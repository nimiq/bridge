// Past transfers, from the server's record.

import * as api from "./api.js";
import { dateTime, duration, hashNodes, lunaToNim, routeLabel, shorten } from "./format.js";

const STATUS_WORDS = {
  succeeded: "Completed",
  waiting: "Waiting",
  failed: "Failed",
  cancelled: "Cancelled",
  running: "Running",
};

/** The route, and as much of amount and destination as the record knows. */
function describe(op) {
  const { params, result } = op;
  const amount = params.amount_luna ?? result?.amount_luna ?? result?.value_luna;
  const target =
    params.evm_address ?? params.nimiq_address ?? result?.destination ?? result?.target_address;
  const moved = [amount != null && lunaToNim(amount), target && shorten(target, 12, 8)];
  return [routeLabel(op.kind, op.evm.label), moved.filter(Boolean).join(" → ")]
    .filter(Boolean)
    .join(" · ");
}

/** The transactions on either chain. A job that failed after sending knows only the one it sent. */
function hashes(op) {
  const sentOn = { lock: "nimiq", burn: "evm", mint: "nimiq", release: "evm" }[op.kind];
  const sent = op.sent_hash ?? op.params.tx_hash;
  const known = {
    nimiq: op.result?.nimiq_tx_hash ?? (sentOn === "nimiq" ? sent : null),
    evm: op.result?.evm_tx_hash ?? (sentOn === "evm" ? sent : null),
  };
  const line = document.createElement("span");
  line.className = "op__hashes";
  for (const [chain, hash] of Object.entries(known)) {
    if (!hash) continue;
    const item = document.createElement("span");
    item.append(`${chain === "nimiq" ? "Nimiq" : "EVM"} `, ...hashNodes(chain, hash, op.evm));
    line.append(item);
  }
  return line;
}

function build(op) {
  const row = document.createElement("article");
  row.className = "op";
  row.dataset.status = op.status;

  const kind = document.createElement("span");
  kind.className = "op__kind";
  kind.textContent = STATUS_WORDS[op.status] ?? op.status;

  const took = document.createElement("span");
  took.className = "op__when";
  took.textContent =
    op.finished_at && op.started_at ? duration(op.finished_at - op.started_at) : "—";

  const detail = document.createElement("div");
  detail.className = "op__detail";
  detail.append(describe(op), hashes(op));
  if (op.error) {
    const error = document.createElement("span");
    error.className = "op__error";
    error.textContent = op.error;
    detail.append(error);
  }

  const when = document.createElement("span");
  when.className = "op__when";
  when.textContent = dateTime(op.started_at);

  row.append(kind, took, detail, when);
  return row;
}

export async function refresh() {
  const root = document.getElementById("history");
  try {
    const { operations } = await api.getHistory();
    root.replaceChildren();
    if (!operations.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No transfers yet.";
      root.append(empty);
      return;
    }
    for (const op of operations) root.append(build(op));
  } catch (error) {
    root.replaceChildren();
    const notice = document.createElement("p");
    notice.className = "alert";
    notice.textContent = `Could not read the history: ${error.message}`;
    root.append(notice);
  }
}

export function init() {
  document.getElementById("history-refresh").addEventListener("click", refresh);
}
