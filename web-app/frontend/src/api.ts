// Thin wrapper over the server's API.

import { getContext } from "./context.ts";
import type {
  Balances,
  BridgeEntry,
  BurnState,
  Chain,
  Config,
  LockState,
  PrepareRequests,
  PrepareResults,
  Status,
  Transfer,
  TransactionState,
} from "./types.ts";

export class ApiError extends Error {
  declare status: number;
  declare code?: string;
  declare transfers?: Transfer[];

  /**
   * @param status  0 if the server was not reached
   */
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }

  /** Whether the server turned the request down. If not, it may have been carried out. */
  get refused() {
    return this.status >= 400 && this.status < 500;
  }
}

/** What the server says when it turns a request down. */
interface ErrorBody {
  error?: string;
  code?: string;
  transfers?: Transfer[];
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let response;
  const checkTime = () => {
    if (!options?.signal?.aborted) return;
    throw new ApiError("The server did not answer in time. Try again.", 0, "timeout");
  };
  try {
    response = await fetch(path, options);
  } catch {
    checkTime();
    throw new ApiError("The server cannot be reached.", 0, "offline");
  }
  // The one place where the server's JSON is taken for what the callers say it is.
  // Failed answers need not have a body; a successful one without JSON, or with null, is no answer.
  const body: (ErrorBody & T) | null | undefined = await response.json().catch(() => undefined);
  if (body === undefined) checkTime();
  if (!response.ok) {
    const error = new ApiError(
      body?.error || `HTTP ${response.status}`,
      response.status,
      body?.code,
    );
    // The open transfers that stand in the way of a new one.
    error.transfers = body?.transfers ?? [];
    throw error;
  }
  // A send may have been carried out, so this is not a refusal.
  if (body == null) {
    throw new ApiError("The server's answer could not be read.", response.status, "unreadable");
  }
  return body;
}

/**
 * How long the server may take to say which bridge this is, or how it, an account or a transfer is
 * doing. Nothing follows from it if it takes longer, but that it has to be asked again.
 */
const ANSWER_MS = 20_000;

/** The empty string is what `target && { target }` leaves of a missing target. */
type Query = Record<string, string> | "" | undefined;

const get = <T>(path: string, query?: Query, options?: RequestInit) =>
  request<T>(query ? `${path}?${new URLSearchParams(query)}` : path, options);

const post = <T>(path: string, body: unknown) =>
  request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const inTime = () => ({ signal: AbortSignal.timeout(ANSWER_MS) });

/** Where a bridge of the server answers. */
const of = (bridge: string) => `/api/${encodeURIComponent(bridge)}`;

/** Where the bridge answers that the page is on. Its name is that of its EVM chain. */
const here = () => of(getContext()!.evm.name);

/** The bridges of the server, the first one first: asked where the address names none. */
export const getBridges = () =>
  get<{ bridges: BridgeEntry[] }>("/api/bridges", undefined, inTime());
/** What the bridge called `bridge` is. All else is asked of the bridge that this made the page's. */
export const getConfig = (bridge: string) =>
  get<Config>(`${of(bridge)}/config`, undefined, inTime());
export const getStatus = () => get<Status>(`${here()}/status`, undefined, inTime());
/** The balances of the sides that are given, of which there must be one. */
export const getAccounts = (nimiq?: string, evm?: string) =>
  get<Balances>(`${here()}/accounts`, { ...(nimiq && { nimiq }), ...(evm && { evm }) }, inTime());
export const getOpenTransfers = (nimiq: string, evm: string) =>
  get<{ transfers: Transfer[] }>(`${here()}/transfers`, { nimiq, evm });
export const getLock = (hash: string) =>
  get<LockState>(`${here()}/locks/${hash}`, undefined, inTime());
export const getBurn = (hash: string, target?: string) =>
  get<BurnState>(`${here()}/burns/${hash}`, target && { target }, inTime());
export const getTransaction = (chain: Chain, hash: string) =>
  get<TransactionState>(`${here()}/transactions/${chain}/${hash}`, undefined, inTime());
export const prepare = <K extends keyof PrepareRequests>(kind: K, values: PrepareRequests[K]) =>
  post<PrepareResults[K]>(`${here()}/prepare/${kind}`, values);
export const send = (kind: "lock" | "release", transaction: string) =>
  post<{ tx_hash: string }>(`${here()}/send/${kind}`, { transaction });
