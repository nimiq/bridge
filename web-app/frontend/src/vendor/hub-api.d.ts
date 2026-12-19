// The part of the Nimiq Hub's client that wallets.ts uses, from `client/PublicRequestTypes.ts` and
// `client/HubApi.ts` at the commit in README.md. The rest of the client is not declared.

export interface ChooseAddressRequest {
  appName: string;
  disableContracts?: boolean;
  disableLedgerAccounts?: boolean;
}

export interface ChooseAddressResult {
  address: string; // Userfriendly address
  label: string;
}

export interface SignBridgeLockRequest {
  appName: string;
  sender: string; // Userfriendly address of the user
  bridge: string; // Userfriendly address of the bridge contract
  evmChainId: number;
  evmBridge: string; // Address of the bridge contract on the EVM chain
  evmRecipient: string; // The address to mint the wrapped NIM for
  nonce: number; // The next mint nonce of the evmRecipient
  value: number; // Luna
  validityStartHeight: number;
}

export interface SignBridgeReleaseRequest {
  appName: string;
  bridge: string; // Userfriendly address of the bridge contract
  recipient: string; // Userfriendly address of the user which the NIM were burned for
  burnRecord: Uint8Array;
  merkleProof: Uint8Array;
  oracleStateIndex: number;
  validityStartHeight: number;
}

export interface SignedTransaction {
  serializedTx: string; // HEX
  hash: string; // HEX
}

/** How a request opens the Hub. The client's own default is a popup. */
export interface RequestBehavior {}

/**
 * The Hub opens in place of the page, and sends the user back to `returnUrl` with its answer. The
 * request's method then resolves to nothing, once the page is leaving. `localState` is kept in
 * `sessionStorage` until then, and comes back with the answer.
 */
interface RedirectRequestBehavior {
  new (returnUrl?: string, localState?: Record<string, unknown>): RequestBehavior;
}

/** Each request resolves to nothing with a `RedirectRequestBehavior`: its answer comes to `on`. */
export default class HubApi {
  static RedirectRequestBehavior: RedirectRequestBehavior;
  constructor(endpoint: string);
  chooseAddress(
    request: Promise<ChooseAddressRequest> | ChooseAddressRequest,
    behavior?: RequestBehavior,
  ): Promise<ChooseAddressResult>;
  signBridgeLock(
    request: Promise<SignBridgeLockRequest> | SignBridgeLockRequest,
    behavior?: RequestBehavior,
  ): Promise<SignedTransaction>;
  signBridgeRelease(
    request: Promise<SignBridgeReleaseRequest> | SignBridgeReleaseRequest,
    behavior?: RequestBehavior,
  ): Promise<SignedTransaction>;
  /**
   * Be told of the answer to a redirect with this command, and of the `localState` that it was
   * made with. An answer comes only from `checkRedirectResponse`.
   */
  on(
    command: "choose-address" | "sign-bridge-lock" | "sign-bridge-release",
    resolve: (result: unknown, state: Record<string, unknown> | null) => void,
    reject?: (error: Error, state: Record<string, unknown> | null) => void,
  ): void;
  /**
   * Hand the answer in the page's address to `on`: also a rejection, if the user went back from the
   * Hub with the browser's button. It saves the answer in `sessionStorage`, and leaves `rpcId` in the
   * query, by which it would hand the same answer over again on reload.
   */
  checkRedirectResponse(): Promise<void>;
}
