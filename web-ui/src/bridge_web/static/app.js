// Entry point. Views (Status / Mint / Burn / Settings / History) land in step 6;
// for now this just proves the server wiring end to end.

/** Fetch JSON from the local API, throwing on a non-2xx response. */
export async function getJSON(path) {
  const response = await fetch(path, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`${path} → HTTP ${response.status}`);
  }
  return response.json();
}

function renderKeyValues(target, entries) {
  target.replaceChildren();
  for (const [key, value] of entries) {
    const dt = document.createElement("dt");
    dt.textContent = key;
    const dd = document.createElement("dd");
    dd.textContent = value;
    target.append(dt, dd);
  }
}

async function init() {
  const badge = document.getElementById("server-badge");
  const health = document.getElementById("health");

  try {
    const data = await getJSON("/api/health");
    badge.textContent = `v${data.version}`;
    badge.dataset.state = "ok";
    renderKeyValues(health, [
      ["status", data.status],
      ["version", data.version],
      ["config", data.config_loaded ? "loaded" : "not configured"],
    ]);
  } catch (error) {
    badge.textContent = "unreachable";
    badge.dataset.state = "error";
    renderKeyValues(health, [["error", error.message]]);
  }
}

init();
