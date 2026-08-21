// Recent transfers.

import * as api from "./api.js";
import { dateTime, duration, nim, shorten } from "./format.js";

const STATUS_WORDS = {
  succeeded: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  running: "Running",
};

function describe(op) {
  const amount = nim(op.params?.amount);
  const target = op.params?.eth_address ?? op.params?.nimiq_address;
  const route = op.kind === "mint" ? "Nimiq → Polygon" : "Polygon → Nimiq";
  return `${route} · ${amount} → ${shorten(target, 12, 8)}`;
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

  const detail = document.createElement("span");
  detail.className = "op__detail";
  detail.textContent = op.error ? `${describe(op)} — ${op.error}` : describe(op);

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
