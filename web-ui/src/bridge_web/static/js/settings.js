// Settings: endpoints, contract addresses, and keys for this server session.
//
// Secret fields are prefilled with the shortened value the server returned.
// Posting that back is safe by design — the server recognises its own redaction
// and keeps the real key — so the form needs no "leave blank to keep" dance.

import * as api from "./api.js";
import { setConfig } from "./context.js";
import * as status from "./status.js";

const GROUPS = [
  {
    legend: "Endpoints",
    fields: [
      ["nimiq_rpc_url", "Nimiq RPC"],
      ["evm_rpc_url", "EVM RPC"],
      ["bridge_monitor_url", "Relayer API"],
      ["network_id", "Nimiq network", ["devnet", "testnet", "mainnet"]],
      [
        "evm_chain",
        "EVM chain",
        ["", "polygon-amoy", "polygon", "ethereum-sepolia", "ethereum"],
      ],
    ],
  },
  {
    legend: "Signing keys",
    fields: [
      ["nimiq_private_key", "Nimiq private key"],
      ["evm_private_key", "EVM private key"],
    ],
  },
  {
    legend: "Contracts",
    fields: [
      ["nimiq_oracle_address", "Nimiq oracle"],
      ["nimiq_bridge_address", "Nimiq bridge"],
      ["evm_oracle_address", "EVM oracle"],
      ["evm_bridge_address", "EVM bridge"],
      ["evm_oracle_start_block", "EVM oracle deployed in block, needed to mint"],
      ["evm_bridge_start_block", "EVM bridge deployed in block"],
    ],
  },
];

let snapshot = null;

function alertBox(message, tone = "error") {
  const box = document.getElementById("settings-alert");
  box.hidden = !message;
  box.textContent = message ?? "";
  box.dataset.tone = tone;
}

function build() {
  setConfig(snapshot);
  const form = document.getElementById("form-settings");
  form.replaceChildren();

  const overridden = new Set(snapshot.overridden ?? []);

  for (const group of GROUPS) {
    const fieldset = document.createElement("section");
    fieldset.className = "settings__group";

    const legend = document.createElement("h3");
    legend.className = "settings__legend";
    legend.textContent = group.legend;

    const grid = document.createElement("div");
    grid.className = "settings__grid";

    for (const [name, label, choices] of group.fields) {
      const wrapper = document.createElement("label");
      wrapper.className = "field";

      const caption = document.createElement("span");
      caption.className = "field__label";
      caption.textContent = label;
      if (overridden.has(name)) {
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = "overridden";
        caption.append(badge);
      }

      const input = document.createElement(choices ? "select" : "input");
      input.name = name;
      for (const choice of choices ?? []) {
        input.append(new Option(choice || "the network's Polygon chain", choice));
      }
      input.value = snapshot.values?.[name] ?? "";
      input.autocomplete = "off";
      input.spellcheck = false;

      wrapper.append(caption, input);
      grid.append(wrapper);
    }

    fieldset.append(legend, grid);
    form.append(fieldset);
  }

  const save = document.createElement("button");
  save.className = "go";
  save.type = "submit";
  save.textContent = "Apply for this session";
  form.append(save);
}

async function load() {
  try {
    snapshot = await api.getConfig();
    build();
    if (!snapshot.valid) alertBox(snapshot.error);
    else alertBox(null);
  } catch (error) {
    alertBox(`Could not read the configuration: ${error.message}`);
  }
}

async function save(event) {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget).entries());
  try {
    snapshot = await api.updateConfig(values);
    build();
    alertBox("Applied. This lasts until the server restarts.", "ok");
    status.refresh(true);
  } catch (error) {
    alertBox(error.message);
  }
}

export function init() {
  document.getElementById("form-settings").addEventListener("submit", save);
  document.getElementById("settings-reset").addEventListener("click", async () => {
    try {
      snapshot = await api.resetConfig();
      build();
      alertBox("Restored the values from config.toml.", "ok");
      status.refresh(true);
    } catch (error) {
      alertBox(error.message);
    }
  });
  load();
}

export { load as refresh };
