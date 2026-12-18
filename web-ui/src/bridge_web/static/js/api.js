// Thin wrapper over the local API.
//
// Every mutating request carries the guard header the server requires; a page
// on another origin cannot set it, which is what keeps a random website from
// driving this console.

const GUARD = { "X-Bridge-Tool": "1" };

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function request(path, options = {}) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const detail = (await response.text()).trim();
    throw new ApiError(detail || `HTTP ${response.status}`, response.status);
  }
  return response.status === 204 ? null : response.json();
}

export function get(path) {
  return request(path, { headers: { Accept: "application/json" } });
}

export function post(path, body) {
  return request(path, {
    method: "POST",
    headers: { ...GUARD, "Content-Type": "application/json" },
    body: body === undefined ? "{}" : JSON.stringify(body),
  });
}

export const getStatus = (refresh = false) =>
  get(`/api/status${refresh ? "?refresh=1" : ""}`);
export const getLimits = () => get("/api/limits");
export const getConfig = () => get("/api/config");
export const updateConfig = (values) => post("/api/config", values);
export const resetConfig = () => post("/api/config/reset");
export const getCurrentJob = () => get("/api/jobs/current");
export const getHistory = (limit = 50) => get(`/api/history?limit=${limit}`);
export const cancelJob = (id) => post(`/api/jobs/${id}/cancel`);
/** @param {"lock"|"mint"|"burn"|"release"} kind */
export const startJob = (kind, values) => post(`/api/${kind}`, values);
export const getPending = () => get("/api/pending");
export const dismissPending = (hash) => post(`/api/pending/${hash}/dismiss`);

/**
 * Follow a job's event stream.
 *
 * EventSource reconnects on its own and replays `Last-Event-ID`, which the
 * server honours — so a reload or a dropped connection mid-transfer picks up
 * exactly where it left off rather than losing the history.
 *
 * @returns {() => void} call to stop following.
 */
export function followJob(jobId, handlers) {
  const source = new EventSource(`/api/jobs/${jobId}/events`);

  for (const type of ["step", "log", "sent", "done", "stopped"]) {
    source.addEventListener(type, (event) => {
      // Nothing follows these, and EventSource would reconnect to a closed stream.
      if (type === "done" || type === "stopped") source.close();
      handlers[type]?.(JSON.parse(event.data));
    });
  }

  source.addEventListener("open", () => handlers.connected?.());
  source.addEventListener("error", () => {
    // It retries a dropped connection, but gives up on an error response: the
    // server is back and does not know the job, so it was restarted.
    if (source.readyState === EventSource.CLOSED) handlers.lost?.();
    else handlers.disconnected?.();
  });

  return () => source.close();
}
