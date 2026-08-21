// The relay track.
//
// Steps sit in the lane of the system they touch — Nimiq left, relayer/local
// centre, Polygon right — so the shape of a transfer is visible before you read
// a word. A mint drifts left to right; a burn zigzags, which is true of a burn.
// The connector between two lanes gradients from one chain's colour to the
// other, making the handoff read as a crossing.

import {
  chainOfField,
  duration,
  explorerUrl,
  fieldLabel,
  formatValue,
  isDisplayable,
  shorten,
} from "./format.js";

const LANES = { nimiq: 1, local: 2, relay: 2, polygon: 3 };
const CHAIN_COLOR = {
  nimiq: "var(--nimiq)",
  local: "var(--relay)",
  relay: "var(--relay)",
  polygon: "var(--polygon)",
};

let gradientSeq = 0;

function laneOf(chain) {
  return LANES[chain] ?? 2;
}

/** Horizontal centre of a lane, in the connector's 0–100 viewBox. */
function laneCenter(lane) {
  return ((lane - 0.5) / 3) * 100;
}

/**
 * A connector between two consecutive steps. Vertical within a lane, a smooth
 * S-curve across lanes, with a gradient stroke when the chains differ.
 */
function buildGap(fromChain, toChain, dim, beforeKey) {
  const li = document.createElement("li");
  li.className = "gap";
  li.dataset.before = beforeKey;

  const x1 = laneCenter(laneOf(fromChain));
  const x2 = laneCenter(laneOf(toChain));
  const id = `x${gradientSeq++}`;

  const stroke = fromChain === toChain ? CHAIN_COLOR[fromChain] : `url(#${id})`;

  li.innerHTML = `
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="${id}" x1="${x1}%" y1="0%" x2="${x2}%" y2="0%">
          <stop offset="0%" stop-color="${CHAIN_COLOR[fromChain]}" />
          <stop offset="100%" stop-color="${CHAIN_COLOR[toChain]}" />
        </linearGradient>
      </defs>
      <path d="M ${x1} 0 C ${x1} 55, ${x2} 45, ${x2} 100"
            fill="none" stroke="${stroke}" stroke-width="1"
            vector-effect="non-scaling-stroke"
            opacity="${dim ? 0.22 : 0.75}" />
    </svg>`;
  return li;
}

function buildDataRow(key, value) {
  const dt = document.createElement("dt");
  dt.textContent = fieldLabel(key);

  const dd = document.createElement("dd");
  const chain = chainOfField(key);
  const isHash = key.endsWith("_tx_hash") || key === "merkle_root";

  if (isHash) {
    const url = chain ? explorerUrl(chain, value) : null;
    if (url) {
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      link.textContent = shorten(value);
      dd.append(link);
    } else {
      dd.append(document.createTextNode(shorten(value)));
    }
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "copy";
    copy.textContent = "copy";
    copy.addEventListener("click", async () => {
      await navigator.clipboard?.writeText(String(value));
      copy.textContent = "copied";
      setTimeout(() => (copy.textContent = "copy"), 1200);
    });
    dd.append(copy);
  } else {
    dd.textContent = formatValue(key, value);
  }
  return [dt, dd];
}

/**
 * Sync the data rows, rebuilding only when the payload actually changed.
 *
 * Rebuilding on every event would drop a text selection mid-copy of a hash.
 */
function syncData(card, state) {
  const entries = Object.entries(state.data ?? {}).filter(([k, v]) => isDisplayable(k, v));
  const existing = card.querySelector(".step__data");

  if (!entries.length) {
    existing?.remove();
    return;
  }

  const fingerprint = JSON.stringify(entries);
  if (existing && existing.dataset.fingerprint === fingerprint) return;

  const dl = document.createElement("dl");
  dl.className = "step__data";
  dl.dataset.fingerprint = fingerprint;
  for (const [key, value] of entries) dl.append(...buildDataRow(key, value));

  if (existing) existing.replaceWith(dl);
  else card.insertBefore(dl, card.querySelector(".step__log, .step__budget"));
}

/**
 * Append only the log lines we have not rendered yet.
 *
 * Two things this must not do: reset the panel's scroll position, and reset
 * whether the user had it open. So the element is never rebuilt — new lines are
 * appended, and the view sticks to the bottom only if it was already there,
 * which is how a log tail should behave while you are reading back through it.
 */
function syncLogs(card, state, isActive) {
  const logs = state.logs ?? [];
  if (!logs.length) return;

  let details = card.querySelector(".step__log");
  if (!details) {
    details = document.createElement("details");
    details.className = "step__log";
    details.open = isActive;
    details.innerHTML = '<summary></summary><div class="step__lines" data-count="0"></div>';
    card.insertBefore(details, card.querySelector(".step__budget"));
  }

  const lines = details.querySelector(".step__lines");
  const rendered = Number(lines.dataset.count || 0);

  if (logs.length > rendered) {
    // Within a few pixels of the bottom counts as "following the tail".
    const following = lines.scrollHeight - lines.scrollTop - lines.clientHeight < 24;

    const batch = document.createDocumentFragment();
    for (const entry of logs.slice(rendered)) {
      const p = document.createElement("p");
      p.dataset.level = entry.level;
      p.textContent = entry.message;
      batch.append(p);
    }
    lines.append(batch);
    lines.dataset.count = String(logs.length);

    if (following) lines.scrollTop = lines.scrollHeight;
  }

  const summary = details.querySelector("summary");
  const label = `${logs.length} log ${logs.length === 1 ? "line" : "lines"}`;
  if (summary.textContent !== label) summary.textContent = label;
}

function buildStep(spec, index, state) {
  const li = document.createElement("li");
  li.className = "step";
  li.dataset.chain = spec.chain;
  li.dataset.key = spec.key;
  li.style.setProperty("--col", String(laneOf(spec.chain)));

  const card = document.createElement("article");
  card.className = "step__card";
  card.innerHTML = `
    <div class="step__top">
      <span class="step__index">${String(index + 1).padStart(2, "0")}</span>
      <h3 class="step__label"></h3>
      <time class="step__timer" data-role="timer"></time>
    </div>`;
  card.querySelector(".step__label").textContent = spec.label;

  if (spec.budget_seconds) {
    const meter = document.createElement("div");
    meter.className = "step__budget";
    meter.dataset.role = "budget";
    meter.innerHTML = "<i></i>";
    card.append(meter);
  }

  li.append(card);
  syncStep(li, state);
  return li;
}

/** Patch one step's card in place. Never replaces the log panel. */
function syncStep(li, state) {
  li.dataset.state = state.state;
  const card = li.querySelector(".step__card");
  syncData(card, state);
  syncLogs(card, state, state.state === "active");
}

/**
 * Update a single step and the connector leading into it, leaving the rest of
 * the track — and any open, scrolled log panel — untouched.
 */
export function updateStep(root, plan, states, key) {
  const state = states.get(key);
  const li = root.querySelector(`.step[data-key="${key}"]`);
  if (!li || !state) return;

  syncStep(li, state);

  // The incoming connector brightens once the step has been reached.
  const path = root.querySelector(`.gap[data-before="${key}"] path`);
  if (path) path.setAttribute("opacity", state.state === "pending" ? "0.22" : "0.75");
}

/** Patch every step. Used when an outcome changes several at once. */
export function updateAll(root, plan, states) {
  for (const spec of plan) updateStep(root, plan, states, spec.key);
}

/**
 * Build the whole track from scratch.
 *
 * Call this when the job changes, not on every event — it replaces the DOM,
 * which would discard scroll position and open panels. Use {@link updateStep}
 * for incremental changes.
 *
 * @param {HTMLElement} root
 * @param {Array} plan  step specs from /api/limits
 * @param {Map}   states  key -> {state, data, logs, startedAt, endedAt}
 */
export function renderTrack(root, plan, states) {
  root.replaceChildren();
  gradientSeq = 0;

  plan.forEach((spec, index) => {
    const state = states.get(spec.key) ?? { state: "pending", data: {}, logs: [] };
    if (index > 0) {
      const previous = plan[index - 1];
      const reached = state.state !== "pending";
      root.append(buildGap(previous.chain, spec.chain, !reached, spec.key));
    }
    root.append(buildStep(spec, index, state));
  });
}

/**
 * Update the timers and patience meters in place.
 *
 * Kept separate from render so the once-a-second tick does not rebuild the DOM
 * underneath an open log panel or a text selection.
 */
export function tickTrack(root, plan, states, now = Date.now() / 1000) {
  for (const spec of plan) {
    const state = states.get(spec.key);
    const li = root.querySelector(`.step[data-key="${spec.key}"]`);
    if (!li || !state || state.state === "pending") continue;

    const until = state.endedAt ?? now;
    const elapsed = Math.max(0, until - state.startedAt);

    const timer = li.querySelector('[data-role="timer"]');
    if (timer) {
      timer.textContent = duration(elapsed);
      timer.dataset.over = String(Boolean(spec.budget_seconds && elapsed > spec.budget_seconds));
    }

    const meter = li.querySelector('[data-role="budget"]');
    if (meter && spec.budget_seconds) {
      const ratio = Math.min(1, elapsed / spec.budget_seconds);
      meter.querySelector("i").style.width = `${(ratio * 100).toFixed(1)}%`;
      meter.dataset.over = String(elapsed > spec.budget_seconds);
    }
  }
}
