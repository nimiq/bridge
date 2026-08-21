// The transfer view: start a mint or burn, then follow it step by step.

import * as api from "./api.js";
import { duration, nim } from "./format.js";
import { renderTrack, tickTrack, updateAll, updateStep } from "./track.js";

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

function formsDisabled(disabled) {
  for (const form of [els.mint, els.burn]) {
    form.querySelector("button.go").disabled = disabled;
    form.querySelector("button.go").textContent = disabled ? "Bridge busy" : "Start transfer";
  }
}

// ── Client-side guards ───────────────────────────────────────────────
// The server enforces these too; these exist so a mistake costs a glance
// rather than a round trip.

function validate(form, kind) {
  const note = form.querySelector('[data-role="hint"]');
  const amountInput = form.querySelector('[name="amount"]');
  const addressInput = form.querySelector("input:not([name='amount'])");
  note.textContent = "";
  amountInput.removeAttribute("aria-invalid");
  addressInput.removeAttribute("aria-invalid");

  const address = addressInput.value.trim();
  if (!address) {
    addressInput.setAttribute("aria-invalid", "true");
    note.textContent = "Enter a destination address.";
    return null;
  }

  const amount = Number(amountInput.value);
  if (!amountInput.value.trim() || Number.isNaN(amount) || amount <= 0) {
    amountInput.setAttribute("aria-invalid", "true");
    note.textContent = "Enter an amount greater than zero.";
    return null;
  }
  if (limits && amount < limits.min_amount_nim) {
    amountInput.setAttribute("aria-invalid", "true");
    note.textContent = `The smallest transferable amount is ${nim(limits.min_amount_nim)}.`;
    return null;
  }
  if (kind === "burn" && limits && amount > limits.max_burn_nim) {
    amountInput.setAttribute("aria-invalid", "true");
    note.textContent =
      `One burn can carry at most ${nim(limits.max_burn_nim)} — ` +
      "the Nimiq release step reads the amount as a 64-bit number. Split it up.";
    return null;
  }

  return kind === "mint"
    ? { eth_address: address, amount }
    : { nimiq_address: address, amount };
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

function markUnfinishedAsFailed() {
  for (const entry of states.values()) {
    if (entry.state === "active") {
      entry.state = "failed";
      entry.endedAt = Date.now() / 1000;
    }
  }
}

function finish(status, message) {
  job = { ...job, status };
  if (status !== "succeeded") markUnfinishedAsFailed();
  els.state.textContent = { succeeded: "Completed", failed: "Failed", cancelled: "Cancelled" }[
    status
  ];
  els.state.dataset.state = status;
  els.cancel.hidden = true;
  setAlert(message ?? null, status === "succeeded" ? "ok" : "error");
  formsDisabled(false);
  stopTicker();
  // An outcome can change several steps at once, but still patch rather than
  // rebuild — the user may be reading the log of the step that just failed.
  updateAll(els.track, plan, states);
  tickTrack(els.track, plan, states);
}

function startTicker() {
  stopTicker();
  ticker = setInterval(() => {
    tickTrack(els.track, plan, states);
    if (job?.status === "running") {
      els.elapsed.textContent = duration(Date.now() / 1000 - job.started_at);
    }
  }, 1000);
}

function stopTicker() {
  if (ticker) clearInterval(ticker);
  ticker = null;
}

/** Full rebuild. Only on attach — see renderTrack's note. */
function rebuild() {
  renderTrack(els.track, plan, states);
  tickTrack(els.track, plan, states);
}

function attach(newJob) {
  stopFollowing?.();
  job = newJob;
  plan = newJob.steps;
  states = blankStates(plan);

  els.run.hidden = false;
  els.empty.hidden = true;
  els.kind.textContent =
    newJob.kind === "mint" ? "Nimiq → Polygon" : "Polygon → Nimiq";
  els.state.textContent = "Running";
  els.state.dataset.state = "running";
  els.cancel.hidden = false;
  setAlert(null);
  formsDisabled(true);
  rebuild();
  startTicker();

  stopFollowing = api.followJob(newJob.id, {
    step: applyStep,
    log: applyLog,
    done: () => finish("succeeded", "Transfer complete."),
    error: (event) =>
      finish(event.cancelled ? "cancelled" : "failed", event.message),
    disconnected: () => {
      // EventSource retries on its own and the server replays from
      // Last-Event-ID, so this is informational, not terminal.
      if (job?.status === "running") setAlert("Reconnecting to the event stream…", "ok");
    },
  });
}

async function submit(event, kind) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = validate(form, kind);
  if (!payload) return;

  setAlert(null);
  form.querySelector("button.go").disabled = true;
  try {
    const started = kind === "mint" ? await api.startMint(payload) : await api.startBurn(payload);
    attach(started);
  } catch (error) {
    setAlert(error.message);
    formsDisabled(false);
  }
}

// ── Public ───────────────────────────────────────────────────────────

export async function init() {
  els.mint = document.getElementById("form-mint");
  els.burn = document.getElementById("form-burn");
  els.alert = document.getElementById("transfer-alert");
  els.run = document.getElementById("run");
  els.empty = document.getElementById("run-empty");
  els.track = document.getElementById("track");
  els.kind = els.run.querySelector('[data-role="kind"]');
  els.state = els.run.querySelector('[data-role="state"]');
  els.elapsed = els.run.querySelector('[data-role="elapsed"]');
  els.cancel = els.run.querySelector('[data-role="cancel"]');

  els.mint.addEventListener("submit", (e) => submit(e, "mint"));
  els.burn.addEventListener("submit", (e) => submit(e, "burn"));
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
