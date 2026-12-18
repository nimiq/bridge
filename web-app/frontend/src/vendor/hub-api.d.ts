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

/** The popup behaviour only: the redirect behaviour would resolve to nothing. */
export default class HubApi {
  constructor(endpoint: string);
  chooseAddress(request: Promise<ChooseAddressRequest> | ChooseAddressRequest): Promise<ChooseAddressResult>;
  signBridgeLock(request: Promise<SignBridgeLockRequest> | SignBridgeLockRequest): Promise<SignedTransaction>;
  signBridgeRelease(
    request: Promise<SignBridgeReleaseRequest> | SignBridgeReleaseRequest,
  ): Promise<SignedTransaction>;
}
