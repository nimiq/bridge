// Status view, and the health strip in the masthead.

import * as api from "./api.js";
import { count, lunaToNim, shorten, weiToNative } from "./format.js";

/**
 * How far the EVM oracle may trail the Nimiq head beyond the distance between two headers it
 * stores, before the relayer is behind. That distance is a minute or half a day, by chain.
 */
const ORACLE_LAG_SLACK = 1000;

let latest = null;
const listeners = new Set();

/** Be told of every status read while the server is configured. */
export function onStatus(listener) {
  listeners.add(listener);
}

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
  const state = document.createElement("span");
  state.className = "system__state";
  state.textContent = up ? "reachable" : "unreachable";
  heading.append(name, state);

  const dl = document.createElement("dl");
  dl.className = "kv";
  for (const [label, value, tone] of rows) row(dl, label, value, tone);

  card.append(heading, dl);
  return card;
}

/** Oracle lag is the number that silently breaks mints, so compute it once. */
function oracleLag(status) {
  const head = status.nimiq.block_height;
  const { oracle_latest_height: ingested, oracle_header_interval: interval } = status.evm;
  if (head == null || ingested == null) return null;
  const blocks = head - ingested;
  return { blocks, behind: blocks > interval + ORACLE_LAG_SLACK };
}

function renderHealth(status) {
  const strip = document.getElementById("health");
  strip.hidden = false;

  const set = (chain, up, value) => {
    const node = strip.querySelector(`.health__node[data-chain="${chain}"]`);
    node.dataset.up = String(up);
    node.querySelector(".health__value").textContent = value;
  };

  set("nimiq", status.connections.nimiq, count(status.nimiq.block_height));
  set("relay", status.connections.relay, count(status.relayer.submitted_height));
  set("evm", status.connections.evm, count(status.evm.block_height));

  const lag = oracleLag(status);
  const badge = strip.querySelector('[data-field="oracle-lag"]');
  badge.hidden = !lag?.behind;
  if (lag?.behind) badge.textContent = `Oracle ${count(lag.blocks)} blocks behind`;
}

/** One alarm row per failed probe of a system. */
function errorRows(status, ...probes) {
  return probes
    .filter((probe) => status.errors[probe])
    .map((probe) => ["Error", status.errors[probe], "alarm"]);
}

function relayerRows(relayer) {
  const stalled = relayer.evm_finality_stalled;
  const alarms = relayer.deep_reorg_alarms ?? [];
  return [
    ["Headers relayed to", count(relayer.submitted_height)],
    ["Headers to go", count(relayer.backlog)],
    ["Burns relayed", count(relayer.record_count)],
    ["EVM scanned to", count(relayer.evm_scanned_block)],
    [
      "EVM finality lag",
      relayer.evm_finality_lag == null
        ? "—"
        : `${count(relayer.evm_finality_lag)} blocks${stalled ? ", stalled" : ""}`,
      stalled ? "alarm" : null,
    ],
    ...alarms.map((alarm) => ["Reorg", `Final block ${count(alarm.block)} changed`, "alarm"]),
    ...relayer.mismatches.map((mismatch) => ["Wrong bridge", mismatch, "alarm"]),
  ];
}

function evmRows(status, lag) {
  const { evm } = status;
  const wrongChain = evm.served_chain_id != null && evm.served_chain_id !== evm.chain_id;
  return [
    ["Head block", count(evm.block_height)],
    [
      "Chain id",
      wrongChain ? `${evm.served_chain_id}, expected ${evm.chain_id}` : String(evm.chain_id),
      wrongChain ? "alarm" : null,
    ],
    ["Oracle at", count(evm.oracle_latest_height)],
    ...(lag
      ? [["Oracle lag", `${count(lag.blocks)} blocks`, lag.behind ? "alarm" : null]]
      : []),
    ...(evm.oracle_header_interval != null
      ? [["Stores every", `${count(evm.oracle_header_interval)} blocks`]]
      : []),
    ["Account", shorten(evm.account, 10, 8)],
    ["Gas balance", weiToNative(evm.native_balance_wei, evm.native_symbol)],
    ["wNIM held", lunaToNim(evm.wnim_balance_luna, "wNIM")],
  ];
}

export function render(status) {
  const systems = document.getElementById("systems");
  const contracts = document.getElementById("status-contracts");
  systems.replaceChildren();
  contracts.replaceChildren();
  contracts.hidden = !status.configured;

  if (!status.configured) {
    latest = null;
    document.getElementById("health").hidden = true;
    const notice = document.createElement("p");
    notice.className = "alert";
    notice.textContent = `Not configured: ${status.error}`;
    systems.append(notice);
    return;
  }

  latest = status;
  for (const listener of listeners) listener(status);
  renderHealth(status);
  const { connections, nimiq, endpoints } = status;

  systems.append(
    system("nimiq", "Nimiq", connections.nimiq, [
      ["Head block", count(nimiq.block_height)],
      ["Account", shorten(nimiq.account, 9, 9)],
      ["Balance", lunaToNim(nimiq.balance_luna)],
      ["Endpoint", shorten(endpoints.nimiq_rpc_url, 24, 10)],
      ...errorRows(status, "nimiq", "nimiq_balance"),
    ]),
    system("relay", "Relayer", connections.relay, [
      ...relayerRows(status.relayer),
      ...errorRows(status, "relayer"),
    ]),
    system("evm", status.evm.label, connections.evm, [
      ...evmRows(status, oracleLag(status)),
      ...errorRows(status, "evm", "wnim_balance", "evm_oracle"),
    ]),
  );

  const title = document.createElement("h3");
  title.className = "panel__title";
  title.textContent = "Contracts";
  const dl = document.createElement("dl");
  dl.className = "kv";
  const c = status.contracts;
  row(dl, "Nimiq oracle", c.nimiq_oracle_address ?? "not set");
  row(dl, "Nimiq bridge", c.nimiq_bridge_address ?? "not set");
  row(dl, "EVM oracle", c.evm_oracle_address ?? "not set");
  row(dl, "EVM bridge", c.evm_bridge_address ?? "not set");
  row(dl, "Nimiq network", status.network_id);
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
