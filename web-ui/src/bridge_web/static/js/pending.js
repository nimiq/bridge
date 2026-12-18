// Unfinished transfers: locks and burns that were sent and not redeemed yet.
//
// Until one is, another transfer to the same destination would take its nonce,
// so the server refuses that; this list is how to get out of it.

import * as api from "./api.js";
import { dateTime, hashNodes, lunaToNim, routeLabel, shorten } from "./format.js";

/** What redeems each kind. */
const FINISH = {
  lock: { kind: "mint", action: "Mint now", chain: "nimiq" },
  burn: { kind: "release", action: "Release now", chain: "evm" },
};

const els = {};
let finish = null;
let busy = false;

function text(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = content;
  return node;
}

function explain(transfer) {
  if (!transfer.redeemable) {
    const verb = transfer.kind === "lock" ? "mint" : "release";
    return `Only the destination's own key can ${verb} this. Send its owner the hash.`;
  }
  return transfer.error;
}

/** Two clicks: forgetting a transfer lifts the guard that keeps its nonce from being reused. */
function dismissButton(transfer) {
  const button = text("button", "ghost", "Dismiss");
  button.type = "button";
  button.addEventListener("click", async () => {
    if (!button.dataset.armed) {
      button.dataset.armed = "true";
      button.textContent = "Redeemed elsewhere, or never on chain";
      return;
    }
    try {
      render((await api.dismissPending(transfer.sent_hash)).transfers);
    } catch (error) {
      button.textContent = error.message;
    }
  });
  return button;
}

function build(transfer) {
  const { kind, action, chain } = FINISH[transfer.kind];
  const item = document.createElement("article");
  item.className = "pending__item";

  const params = transfer.params;
  const destination = params.evm_address ?? params.nimiq_address;
  const title = text(
    "p",
    "pending__title",
    `${routeLabel(transfer.kind, transfer.evm.label)} · ${lunaToNim(params.amount_luna)} → ` +
      `${shorten(destination, 12, 8)} · ${dateTime(transfer.started_at)}`,
  );

  const hash = document.createElement("p");
  hash.className = "pending__hash";
  hash.append(...hashNodes(chain, transfer.sent_hash, transfer.evm));

  item.append(title, hash);
  const note = explain(transfer);
  if (note) item.append(text("p", "pending__note", note));

  const actions = document.createElement("div");
  actions.className = "pending__actions";
  if (transfer.redeemable) {
    const button = text("button", "go go--inline", action);
    button.type = "button";
    button.disabled = busy;
    button.addEventListener("click", () => finish(kind, { tx_hash: transfer.sent_hash }));
    actions.append(button);
  }
  actions.append(dismissButton(transfer));
  item.append(actions);
  return item;
}

function render(transfers) {
  els.root.hidden = !transfers.length;
  els.list.replaceChildren(...transfers.map(build));
}

export function setBusy(value) {
  busy = value;
  for (const button of els.list.querySelectorAll(".go")) button.disabled = value;
}

export async function refresh() {
  try {
    render((await api.getPending()).transfers);
  } catch {
    // The transfer view reports an unreachable server itself; keep the last list.
  }
}

/** @param {(kind: string, values: object) => void} onFinish starts the job that redeems one */
export function init(onFinish) {
  finish = onFinish;
  els.root = document.getElementById("pending");
  els.list = document.getElementById("pending-list");
}
