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
export const startMint = (values) => post("/api/mint", values);
export const startBurn = (values) => post("/api/burn", values);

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

  for (const type of ["step", "log", "done"]) {
    source.addEventListener(type, (event) => handlers[type]?.(JSON.parse(event.data)));
  }

  // `error` is overloaded: EventSource fires it for transport problems, and the
  // server also sends `event: error` when a job fails. Only the latter carries a
  // payload, so the presence of `data` tells them apart.
  source.addEventListener("error", (event) => {
    if (event.data) {
      handlers.error?.(JSON.parse(event.data));
    } else {
      handlers.disconnected?.();
    }
  });

  return () => source.close();
}
