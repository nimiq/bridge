// What the server, the wallets and localStorage hand the page, as far as the page relies on it.
//
// The server's answers are typed here once; api.ts is the one place that takes them from the `any` of `response.json()`.

export type Kind = "lock" | "burn";
export type Chain = "nimiq" | "evm";

/** The EVM chain, as `chains.py` describes it. */
export interface EvmChain {
  name: string;
  chain_id: number;
  label: string;
  /** The chain's own name, "Polygon", and the network it runs on, "Amoy" (empty on mainnet). */
  short_label: string;
  suffix: string;
  native_symbol: string;
  explorer_url: string | null;
  explorer_name: string | null;
  wallet_rpc_url: string | null;
  /** How long each step on this chain's side usually takes. */
  step_seconds: Record<"burn_include" | "burn_final" | "burn_relay" | "lock_relay", number>;
}

/** One of the bridges of the server, as the others see it. */
export interface BridgeEntry {
  /** What its addresses carry, the name of its EVM chain: "polygon-amoy". */
  name: string;
  short_label: string;
  suffix: string;
  /** Under which the browser keeps its transfers. */
  scope: string;
}

/** `GET /api/{bridge}/config` */
export interface Config {
  network_id: "mainnet" | "testnet" | "bridge-devnet" | "devnet";
  hub_url: string;
  scope: string;
  /** Every bridge of the server, this one among them, the first one first. */
  bridges: BridgeEntry[];
  evm: EvmChain;
  nimiq: {
    /** "", "Testnet" or "Devnet" */
    suffix: string;
    /** Only on mainnet. */
    explorer_url: string | null;
    explorer_name: string | null;
    /** The Nimiq Wallet of the network, if it has one. */
    wallet_url: string | null;
    /** The faucet of a test network, which gives an empty account NIM. */
    faucet_url: string | null;
  };
  contracts: {
    nimiq_bridge: string;
    nimiq_oracle: string;
    evm_bridge: string;
    evm_oracle: string;
  };
  min_amount_luna: number;
  max_amount_luna: number;
}

/** What the relayer says of itself, as far as the page shows it. Each part may be missing. */
export interface RelayerStatus {
  mismatches: string[];
  /** Whether it turned its bridge down: the contracts were rewired under it. */
  refuses: boolean;
  submitted_height?: number | null;
  backlog?: number | null;
  record_count?: number | null;
  /** The last EVM block that was scanned for burns, and the newest that its chain made final. */
  evm_scanned_block?: number | null;
  evm_final_block?: number | null;
  /** How many seconds ago the relayer last read the EVM node, by the server's clock. */
  evm_finality_age?: number | null;
  evm_finality_lag?: number | null;
  /** Null until the relayer has made its first check. */
  evm_finality_stalled?: boolean | null;
  deep_reorg_alarms?: { block: number }[];
}

/** `GET /api/status`. A probe that failed leaves its numbers null and names itself in `errors`. */
export interface Status {
  connections: { nimiq: boolean; evm: boolean; relay: boolean };
  nimiq: { block_height: number | null };
  evm: EvmChain & {
    served_chain_id: number | null;
    block_height: number | null;
    oracle_latest_height: number | null;
    oracle_header_interval: number | null;
  };
  relayer: RelayerStatus;
  /** How much of the EVM chain the server has read. */
  index: { complete: boolean; percent: number };
  errors: Record<string, string>;
}

/** `GET /api/accounts`: only the fields of the sides that were asked for are there. */
export interface Balances {
  // Of the Nimiq address.
  nim_luna?: number;
  // Of the EVM account.
  /** The address with its checksum. */
  evm?: string;
  wnim_luna?: number;
  /** A string: past what JavaScript's numbers hold exactly. */
  native_wei?: string;
}

/** One of `GET /api/transfers`: a lock or burn that is not redeemed yet. */
export interface Transfer {
  kind: Kind;
  tx_hash: string;
  nonce: number;
  amount_luna: number;
  from: string;
  to: string;
  /** Whether the user's own address made it. */
  own: boolean;
  /** Whether it carries the number the user's next transfer would take. */
  next: boolean;
}

export type LockPhase = "unknown" | "failed" | "included" | "final" | "mintable" | "redeemed";
export type BurnPhase =
  | "unknown"
  | "pending"
  | "failed"
  | "confirmed"
  | "final"
  | "proven"
  | "releasable"
  | "redeemed";

/** `GET /api/locks/{hash}`. What is there depends on how far the lock is. */
export interface LockState {
  phase: LockPhase;
  head: number;
  sender?: string;
  destination?: string;
  nonce?: number;
  value_luna?: number;
  block_number?: number;
  last_nonce?: number;
  final_at?: number;
  mintable_at?: number;
  oracle_height?: number;
  provable_until?: number;
  /** Only once redeemed: whether another transfer carries the same number. */
  contested?: boolean;
}

/** `GET /api/burns/{hash}`. What is there depends on how far the burn is. */
export interface BurnState {
  phase: BurnPhase;
  block_number?: number;
  burner?: string;
  target?: string;
  nonce?: number;
  amount_luna?: number;
  last_nonce?: number;
  finalized_block?: number;
  /** Only once redeemed: whether another transfer carries the same number. */
  contested?: boolean;
}

/** `GET /api/transactions/{chain}/{hash}`: `included`, `failed`, `pending` (EVM) or `unknown`. */
export interface TransactionState {
  phase: "unknown" | "pending" | "included" | "failed";
}

/** A call for an EVM wallet to send to the bridge. */
export interface EvmCall {
  chain_id: number;
  from: string;
  to: string;
  data: string;
}

/** `POST /api/prepare/lock`: what the Hub has to sign. */
export interface PreparedLock {
  sender: string;
  bridge: string;
  evm_chain_id: number;
  evm_bridge: string;
  evm_recipient: string;
  nonce: number;
  value_luna: number;
  validity_start_height: number;
  /** From this block on it can no longer be included. */
  expires_at_block: number;
}

/** `POST /api/prepare/mint` */
export interface PreparedMint extends EvmCall {
  nonce: number;
}

/** `POST /api/prepare/burn` */
export interface PreparedBurn extends EvmCall {
  nonce: number;
  target: string;
  amount_luna: number;
}

/** `POST /api/prepare/release`: what the Hub has to sign. The two proofs are hex. */
export interface PreparedRelease {
  bridge: string;
  recipient: string;
  burn_record: string;
  merkle_proof: string;
  oracle_state_index: number;
  validity_start_height: number;
  nonce: number;
  amount_luna: number;
}

/** What `/api/prepare/{kind}` takes and gives. */
export interface PrepareRequests {
  lock: { nimiq: string; evm: string; amount: string; ignore: string[] };
  burn: { nimiq: string; evm: string; amount: string; ignore: string[] };
  mint: { tx_hash: string; evm: string };
  release: { tx_hash: string; nimiq: string };
}
export interface PrepareResults {
  lock: PreparedLock;
  burn: PreparedBurn;
  mint: PreparedMint;
  release: PreparedRelease;
}

export type TransferStatus = "open" | "done" | "failed" | "dismissed" | "contested";

/**
 * A transfer as this browser keeps it. Older records lack some of the fields.
 *
 * `hash` is the transaction of the lock (Nimiq) or the burn (EVM); it is null for a burn whose
 * wallet has not said yet. `redeem` is the transaction that mints or releases.
 */
export interface TransferRecord {
  id: string;
  kind: Kind;
  status: TransferStatus;
  created_at: number;
  finished_at?: number | null;
  hash?: string | null;
  nonce?: number;
  amount_luna?: number;
  nimiq?: string;
  evm?: string;
  /** Of a lock: the signed transaction, hex, while it may have to be sent again. */
  signed?: string | null;
  sent?: boolean;
  /** Whether it was ever found on chain. */
  seen?: boolean;
  /** Somebody else's, taken on by the user. */
  foreign?: boolean;
  expires_at_block?: number;
  redeem?: { hash: string; sent_at: number } | null;
  /** When each step was first reached, by step key. */
  times?: Record<string, number>;
  error?: string | null;
  state?: LockState | BurnState;
  /** When the server last said how far it is, in epoch seconds; of a burn up to 20 s before. */
  state_at?: number;
  /**
   * The steps, and "finished", that had begun before this browser noticed: their time in `times`,
   * or `finished_at`, is when it looked again.
   */
  late?: string[];
  /** Of a burn: the name of the EVM wallet that was asked for it. */
  wallet?: string;
  /**
   * When a wallet was last asked to redeem it and may have sent that without saying so, in epoch
   * seconds.
   */
  maybe_redeemed?: number;
}

/** The Nimiq address the user chose in the Hub, and the EVM account of the wallet. */
export interface Session {
  nimiq: { address: string; label: string } | null;
  evm: string | null;
  walletName: string | null;
  /** The EVM wallet is known to be on another network than the bridge's. */
  wrongNetwork: boolean;
}
