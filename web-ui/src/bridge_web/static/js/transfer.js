// The transfer view: start a transfer or finish an earlier one, then follow it
// step by step.

import * as api from "./api.js";
import { accounts, onConfig } from "./context.js";
import { duration, hashNodes, lunaToNim, parseNim, routeLabel } from "./format.js";
import * as pending from "./pending.js";
import * as status from "./status.js";
import { renderTrack, tickTrack, updateAll, updateStep } from "./track.js";

const STATE_WORDS = {
  running: "Running",
  succeeded: "Completed",
  waiting: "Waiting for the bridge",
  failed: "Failed",
  cancelled: "Cancelled",
};

/** What each direction's form sends, and who can redeem it. */
const DIRECTIONS = {
  lock: { field: "evm_address", account: "evm", redeem: "mint", balance: ["nimiq", "balance_luna"] },
  burn: {
    field: "nimiq_address",
    account: "nimiq",
    redeem: "release",
    balance: ["evm", "wnim_balance_luna"],
  },
};

const els = {};
let limits = null;
let plan = [];
let states = new Map();
let job = null;
let stopFollowing = null;
let ticker = null;

/** Freshly reset step state for a plan. */
function blankStates(specs) {
  return new Map(specs.map((spec) => [spec.key, { state: "pending", data: {}, logs: [] }]));
}

function setAlert(message, tone = "error") {
  els.alert.hidden = !message;
  els.alert.textContent = message ?? "";
  els.alert.dataset.tone = tone;
}

function setBusy(busy) {
  for (const form of [els.lock, els.burn, els.finish]) {
    const button = form.querySelector("button.go");
    button.disabled = busy;
    button.textContent = busy ? "Bridge busy" : button.dataset.label;
  }
  pending.setBusy(busy);
}

// ── The forms ────────────────────────────────────────────────────────
// The server checks all of this too; checking here makes a mistake cost a
// glance rather than a round trip.

const compact = (address) => address.replace(/\s/g, "").toLowerCase();

/**
 * Only the destination's own key can redeem a transfer. To this server's own
 * address it does so by itself; to anyone else's it can only send, which the
 * user has to say they mean.
 */
function syncDestination(kind) {
  const { field, account } = DIRECTIONS[kind];
  const form = els[kind];
  const own = accounts()?.[account];
  const value = form.elements[field].value.trim();
  const foreign = Boolean(value) && (!own || compact(value) !== compact(own));

  form.querySelector('[data-role="foreign"]').hidden = !foreign;
  if (!foreign) form.elements.foreign.checked = false;
  const button = form.querySelector("button.go");
  button.dataset.label = foreign
    ? kind === "lock"
      ? "Lock only"
      : "Burn only"
    : "Start transfer";
  if (!button.disabled) button.textContent = button.dataset.label;
  return foreign;
}

/** Fill in the own address, unless the user has typed another. */
function prefillDestinations() {
  for (const [kind, { field, account }] of Object.entries(DIRECTIONS)) {
    const input = els[kind].elements[field];
    const own = accounts()?.[account] ?? "";
    if (!input.value || input.value === input.dataset.own) input.value = own;
    input.dataset.own = own;
    syncDestination(kind);
  }
}

function showBalances(current) {
  for (const [kind, { balance }] of Object.entries(DIRECTIONS)) {
    const luna = current[balance[0]]?.[balance[1]];
    els[kind].querySelector('[data-role="balance"]').textContent =
      luna == null ? "NIM" : `${lunaToNim(luna)} available`;
  }
}

function validate(form, kind) {
  const { field } = DIRECTIONS[kind];
  const note = form.querySelector('[data-role="hint"]');
  const { amount: amountInput, [field]: addressInput, foreign: foreignInput } = form.elements;
  note.textContent = "";
  amountInput.removeAttribute("aria-invalid");
  addressInput.removeAttribute("aria-invalid");

  const reject = (input, message) => {
    input.setAttribute("aria-invalid", "true");
    note.textContent = message;
    return null;
  };

  const address = addressInput.value.trim();
  if (!address) return reject(addressInput, "Enter a destination address.");

  const luna = parseNim(amountInput.value);
  if (luna === null) return reject(amountInput, "Enter an amount in NIM, with up to 5 decimals.");
  if (limits && luna < BigInt(limits.min_amount_luna)) {
    return reject(amountInput, `The smallest amount is ${lunaToNim(limits.min_amount_luna)}.`);
  }
  if (limits && luna > BigInt(limits.max_amount_luna)) {
    return reject(amountInput, `The largest amount is ${lunaToNim(limits.max_amount_luna)}.`);
  }

  const foreign = syncDestination(kind);
  if (foreign && !foreignInput.checked) {
    note.textContent = "Confirm that the address is someone else's, or use your own.";
    return null;
  }
  return { [field]: address, amount: amountInput.value.trim(), redeem: !foreign };
}

// ── Following a job ──────────────────────────────────────────────────

function applyStep(event) {
  const entry = states.get(event.step);
  if (!entry) return;

  if (event.state === "start") {
    entry.state = "active";
    entry.startedAt = event.ts;
  } else if (event.state === "done") {
    entry.state = "done";
    entry.endedAt = event.ts;
    entry.startedAt ??= event.ts;
  }
  entry.data = { ...entry.data, ...(event.data ?? {}) };
  // Patch just this step — a full rebuild would throw away the scroll position
  // and open state of any log panel the user is reading.
  updateStep(els.track, plan, states, event.step);
  tickTrack(els.track, plan, states);
}

function applyLog(event) {
  // Log lines belong to whichever step was open when they were emitted; the
  // server tags them for us.
  const key = states.has(event.step) ? event.step : currentStepKey();
  const entry = states.get(key);
  if (!entry) return;
  entry.logs.push({ level: event.level, message: event.message });
  updateStep(els.track, plan, states, key);
}

function currentStepKey() {
  for (const [key, entry] of states) if (entry.state === "active") return key;
  return null;
}

function showSent(hash) {
  els.sent.hidden = !hash;
  els.sent.replaceChildren();
  if (!hash) return;
  const chain = job.kind === "lock" ? "nimiq" : "evm";
  const label = job.kind === "lock" ? "Locked in" : "Burned in";
  els.sent.append(`${label} `, ...hashNodes(chain, hash, job.evm));
}

function finish(outcome, message) {
  job = { ...job, status: outcome };
  for (const entry of states.values()) {
    if (entry.state === "active") {
      entry.state = outcome === "waiting" ? "waiting" : "failed";
      entry.endedAt = Date.now() / 1000;
    }
  }
  els.state.textContent = STATE_WORDS[outcome];
  els.state.dataset.state = outcome;
  els.cancel.hidden = true;
  setAlert(message, outcome === "succeeded" || outcome === "waiting" ? "ok" : "error");
  setBusy(false);
  stopTicker();
  // An outcome can change several steps at once, but still patch rather than
  // rebuild — the user may be reading the log of the step that just failed.
  updateAll(els.track, plan, states);
  tickTrack(els.track, plan, states);
  pending.refresh();
  status.refresh(true);
}

function doneMessage() {
  const redeemed = job.params.redeem !== false;
  if (redeemed) return "Transfer complete.";
  const verb = DIRECTIONS[job.kind].redeem;
  return `Sent. The destination's owner can now ${verb} it with their own key and the hash above.`;
}

function startTicker() {
  stopTicker();
  ticker = setInterval(() => {
    tickTrack(els.track, plan, states);
    els.elapsed.textContent = duration(Date.now() / 1000 - job.started_at);
  }, 1000);
}

function stopTicker() {
  if (ticker) clearInterval(ticker);
  ticker = null;
}

function attach(newJob) {
  stopFollowing?.();
  job = newJob;
  plan = newJob.steps;
  states = blankStates(plan);

  els.run.hidden = false;
  els.empty.hidden = true;
  els.kind.textContent = routeLabel(job.kind, job.evm.label);
  els.state.textContent = STATE_WORDS.running;
  els.state.dataset.state = "running";
  els.cancel.hidden = false;
  showSent(job.sent_hash);
  setAlert(null);
  setBusy(true);
  // Full rebuild. Only on attach — see renderTrack's note.
  renderTrack(els.track, plan, states, job.evm);
  startTicker();

  stopFollowing = api.followJob(newJob.id, {
    step: applyStep,
    log: applyLog,
    sent: (event) => showSent(event.tx_hash),
    done: () => finish("succeeded", doneMessage()),
    stopped: (event) => finish(event.status, event.message),
    connected: () => setAlert(null),
    // EventSource retries on its own and the server replays from
    // Last-Event-ID, so this is informational, not terminal.
    disconnected: () => setAlert("Reconnecting to the event stream…", "ok"),
    lost: () =>
      finish(
        "failed",
        "The server was restarted while this ran. If it was sent, it is listed as unfinished.",
      ),
  });
}

async function start(kind, values) {
  setAlert(null);
  setBusy(true);
  try {
    attach(await api.startJob(kind, values));
  } catch (error) {
    setAlert(error.message);
    setBusy(false);
  }
}

// ── Public ───────────────────────────────────────────────────────────

export const refresh = () => pending.refresh();

export async function init() {
  els.lock = document.getElementById("form-lock");
  els.burn = document.getElementById("form-burn");
  els.finish = document.getElementById("form-finish");
  els.alert = document.getElementById("transfer-alert");
  els.run = document.getElementById("run");
  els.empty = document.getElementById("run-empty");
  els.track = document.getElementById("track");
  els.sent = document.getElementById("run-sent");
  els.kind = els.run.querySelector('[data-role="kind"]');
  els.state = els.run.querySelector('[data-role="state"]');
  els.elapsed = els.run.querySelector('[data-role="elapsed"]');
  els.cancel = els.run.querySelector('[data-role="cancel"]');

  for (const form of [els.lock, els.burn, els.finish]) {
    const button = form.querySelector("button.go");
    button.dataset.label = button.textContent;
  }

  for (const kind of Object.keys(DIRECTIONS)) {
    const form = els[kind];
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const values = validate(form, kind);
      if (values) start(kind, values);
    });
    form.elements[DIRECTIONS[kind].field].addEventListener("input", () => syncDestination(kind));
  }

  const syncFinish = () => {
    els.finish.querySelector('[data-role="self-relay"]').hidden =
      els.finish.elements.kind.value !== "release";
  };
  els.finish.elements.kind.addEventListener("change", syncFinish);
  syncFinish();
  els.finish.addEventListener("submit", (event) => {
    event.preventDefault();
    const { kind, tx_hash: hash, self_relay: selfRelay } = els.finish.elements;
    const values = { tx_hash: hash.value.trim() };
    if (kind.value === "release") values.self_relay = selfRelay.checked;
    start(kind.value, values);
  });

  els.cancel.addEventListener("click", async () => {
    els.cancel.disabled = true;
    try {
      await api.cancelJob(job.id);
    } catch (error) {
      setAlert(error.message);
    } finally {
      els.cancel.disabled = false;
    }
  });

  pending.init(start);
  onConfig(prefillDestinations);
  onConfig(pending.refresh);
  status.onStatus(showBalances);
  prefillDestinations();

  try {
    limits = await api.getLimits();
  } catch {
    limits = null;
  }

  // Reattach to a transfer already in flight — this is what makes reloading
  // the page mid-burn harmless.
  try {
    const { job: running } = await api.getCurrentJob();
    if (running) attach(running);
  } catch {
    /* nothing running */
  }
}
