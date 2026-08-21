// Status view, and the health strip in the masthead.

import * as api from "./api.js";
import { count, setNetwork, shorten, weiToNative, weiToWnim } from "./format.js";

/** How far the EVM oracle may trail the Nimiq head before a mint is at risk. */
const ORACLE_LAG_WARN = 1000;

let latest = null;

function row(dl, label, value, tone) {
  const dt = document.createElement("dt");
  dt.textContent = label;
  const dd = document.createElement("dd");
  dd.textContent = value;
  if (tone) dd.dataset.tone = tone;
  dl.append(dt, dd);
}

function system(chain, name, up, rows) {
  const card = document.createElement("article");
  card.className = "system";
  card.dataset.chain = chain;
  card.dataset.up = String(up);

  const heading = document.createElement("h3");
  heading.className = "system__name";
  heading.innerHTML = `${name}<span class="system__state">${up ? "reachable" : "unreachable"}</span>`;

  const dl = document.createElement("dl");
  dl.className = "kv";
  for (const [label, value, tone] of rows) row(dl, label, value, tone);

  card.append(heading, dl);
  return card;
}

/** Oracle lag is the number that silently breaks mints, so compute it once. */
function oracleLag(status) {
  const head = status.nimiq?.block_height;
  const ingested = status.polygon?.oracle_latest_height;
  if (head == null || ingested == null) return null;
  return head - ingested;
}

function renderHealth(status) {
  const strip = document.getElementById("health");
  strip.hidden = false;

  const set = (chain, up, value) => {
    const node = strip.querySelector(`.health__node[data-chain="${chain}"]`);
    node.dataset.up = String(up);
    node.querySelector(".health__value").textContent = value;
  };

  const connections = status.connections ?? {};
  set("nimiq", connections.nimiq, count(status.nimiq?.block_height));
  set("relay", connections.monitor, count(status.relayer?.event_count));
  set("polygon", connections.polygon, count(status.polygon?.block_height));

  const lag = oracleLag(status);
  const badge = strip.querySelector('[data-field="oracle-lag"]');
  const behind = lag != null && lag > ORACLE_LAG_WARN;
  badge.hidden = !behind;
  if (behind) badge.textContent = `Oracle ${count(lag)} blocks behind`;
}

export function render(status) {
  latest = status;
  setNetwork(status.network_id);

  const systems = document.getElementById("systems");
  const contracts = document.getElementById("status-contracts");
  systems.replaceChildren();
  contracts.replaceChildren();

  if (!status.configured) {
    const notice = document.createElement("p");
    notice.className = "alert";
    notice.textContent = `Not configured: ${status.error}`;
    systems.append(notice);
    return;
  }

  renderHealth(status);
  const connections = status.connections ?? {};
  const errors = status.errors ?? {};
  const lag = oracleLag(status);

  systems.append(
    system("nimiq", "Nimiq", connections.nimiq, [
      ["Head block", count(status.nimiq?.block_height)],
      ["Endpoint", shorten(status.endpoints?.nimiq_rpc_url, 24, 10)],
      ...(errors.nimiq ? [["Error", errors.nimiq, "alarm"]] : []),
    ]),
  );

  systems.append(
    system("relay", "Relayer", connections.monitor, [
      ["Nimiq head seen", count(status.relayer?.last_seen_nimiq_head_block)],
      ["Burns seen", count(status.relayer?.incoming_events_count)],
      [
        "Burns relayed",
        count(status.relayer?.relayed_events_count),
        status.relayer?.incoming_events_count > 0 && !status.relayer?.relayed_events_count
          ? "alarm"
          : null,
      ],
      ["Tree size", count(status.relayer?.event_count)],
      ...(errors.relayer ? [["Error", errors.relayer, "alarm"]] : []),
    ]),
  );

  systems.append(
    system("polygon", "Polygon", connections.polygon, [
      ["Head block", count(status.polygon?.block_height)],
      ["Oracle at", count(status.polygon?.oracle_latest_height)],
      ...(lag != null ? [["Oracle lag", `${count(lag)} blocks`, lag > ORACLE_LAG_WARN ? "alarm" : null]] : []),
      ["Account", shorten(status.polygon?.account, 10, 8)],
      ["Gas balance", weiToNative(status.polygon?.native_balance_wei)],
      ["wNIM held", weiToWnim(status.polygon?.wnim_balance)],
      ...(errors.polygon ? [["Error", errors.polygon, "alarm"]] : []),
    ]),
  );

  const title = document.createElement("h3");
  title.className = "panel__title";
  title.textContent = "Contracts";
  const dl = document.createElement("dl");
  dl.className = "kv";
  const c = status.contracts ?? {};
  row(dl, "Nimiq oracle", c.nimiq_oracle_address ?? "not set");
  row(dl, "Nimiq bridge", c.nimiq_bridge_address ?? "not set");
  row(dl, "Polygon oracle", c.polygon_oracle_address ?? "not set");
  row(dl, "Polygon bridge", c.polygon_bridge_address ?? "not set");
  row(dl, "Network", status.network_id ?? "—");
  contracts.append(title, dl);
}

export async function refresh(force = false) {
  try {
    render(await api.getStatus(force));
  } catch (error) {
    const systems = document.getElementById("systems");
    systems.replaceChildren();
    const notice = document.createElement("p");
    notice.className = "alert";
    notice.textContent = `Could not read status: ${error.message}`;
    systems.append(notice);
  }
}

export function init() {
  document
    .getElementById("status-refresh")
    .addEventListener("click", () => refresh(true));
  refresh();
  // The masthead strip should stay current without the tab being open.
  setInterval(() => {
    if (latest) refresh();
  }, 30_000);
}
