import assert from "node:assert/strict";
import { beforeEach, test } from "vite-plus/test";

import {
  DeclinedError,
  EvmWallet,
  WalletError,
  hubError,
  type Eip1193Provider,
  type SendError,
  type WalletChain,
} from "../../frontend/src/wallets.ts";

const ACCOUNT = "0x1563915e194D8CfBA1943570603F7606A3115508";
const BRIDGE = "0x9414F31e8c9fc7BA4b24851451CE31a28919ce19";
const CHAIN: WalletChain = {
  chain_id: 80002,
  label: "Polygon Amoy",
  native_symbol: "POL",
  explorer_url: "https://amoy.polygonscan.com",
  wallet_rpc_url: "https://rpc.example",
};
const CALL = { chain_id: 80002, from: ACCOUNT, to: BRIDGE, data: "0x01" };

/** A wallet that knows some chains, and the code at the bridge's address on each. */
class FakeProvider implements Eip1193Provider {
  chain = 1;
  known = [1, 80002];
  code = "0x60";
  asked: string[] = [];
  fail: Record<string, Record<string, unknown>> = {};
  stuck = false;
  added?: { chainId: string; rpcUrls: string[] };
  sent?: unknown;
  /** 26 gwei: the base fee, and a tip of 25 gwei, as Polygon asks at least. */
  gasPrice: string | null = "0x60db88400";
  /** 1 gwei. Null on a chain without EIP-1559. */
  baseFee: string | null = "0x3b9aca00";

  async request({
    method,
    params,
  }: {
    method: string;
    params: [{ chainId: string; rpcUrls: string[] }];
  }) {
    this.asked.push(method);
    if (this.fail[method]) throw Object.assign(new Error("no"), this.fail[method]);
    switch (method) {
      case "eth_accounts":
      case "eth_requestAccounts":
        return [ACCOUNT.toLowerCase()];
      case "eth_chainId":
        return `0x${this.chain.toString(16)}`;
      case "wallet_switchEthereumChain":
        if (!this.known.includes(Number(params[0].chainId))) {
          throw Object.assign(new Error("Unrecognized chain ID"), { code: 4902 });
        }
        if (!this.stuck) this.chain = Number(params[0].chainId);
        return null;
      case "wallet_addEthereumChain":
        this.added = params[0];
        this.chain = Number(params[0].chainId);
        return null;
      case "eth_getCode":
        return this.code;
      case "eth_gasPrice":
        return this.gasPrice;
      case "eth_getBlockByNumber":
        return { number: "0x10", ...(this.baseFee && { baseFeePerGas: this.baseFee }) };
      case "eth_sendTransaction":
        this.sent = params[0];
        return `0x${"AB".repeat(32)}`;
    }
    throw new Error(`unexpected ${method}`);
  }
}

let provider: FakeProvider;
const wallet = (chain = CHAIN) => new EvmWallet(provider, chain, BRIDGE);
beforeEach(() => {
  provider = new FakeProvider();
});

test("switches to the bridge's chain and sends the call without any value", async () => {
  assert.equal(await wallet().send(CALL), "ab".repeat(32));
  assert.equal(provider.chain, 80002);
  assert.deepEqual(provider.sent, {
    from: ACCOUNT,
    to: BRIDGE,
    data: "0x01",
    value: "0x0",
    maxPriorityFeePerGas: "0x5d21dba00",
    // Twice the base fee, as it may rise until the transaction is in, and the tip.
    maxFeePerGas: "0x649534e00",
  });
});

test("the fees are the network's, and the wallet's own where it cannot tell", async () => {
  // Some wallets' estimates are below the least tip that Polygon takes.
  const fees = (sent: unknown) => {
    const { maxFeePerGas, maxPriorityFeePerGas } = sent as Record<string, unknown>;
    return [maxFeePerGas, maxPriorityFeePerGas];
  };
  provider.baseFee = null;
  await wallet().send(CALL);
  assert.deepEqual(fees(provider.sent), [undefined, undefined]);

  for (const method of ["eth_gasPrice", "eth_getBlockByNumber"]) {
    provider = new FakeProvider();
    provider.fail[method] = { code: -32601 };
    await wallet().send(CALL);
    assert.deepEqual(fees(provider.sent), [undefined, undefined], method);
  }

  // Nothing left for a tip, or no number.
  for (const gasPrice of ["0x3b9aca00", "a lot", null]) {
    provider = new FakeProvider();
    provider.gasPrice = gasPrice;
    await wallet().send(CALL);
    assert.deepEqual(fees(provider.sent), [undefined, undefined], String(gasPrice));
  }
});

test("adds a chain the wallet does not know, if there is a public endpoint for it", async () => {
  provider.known = [1];
  await wallet().send(CALL);
  assert.deepEqual(provider.added!.rpcUrls, ["https://rpc.example"]);

  provider = new FakeProvider();
  provider.known = [1];
  await assert.rejects(wallet({ ...CHAIN, wallet_rpc_url: null }).send(CALL), /Switch your EVM/);
  assert.equal(provider.sent, undefined);
});

test("another network with the same id is not the bridge's", async () => {
  provider.code = "0x";
  await assert.rejects(wallet().send(CALL), /the bridge is not on it/);
  assert.equal(provider.sent, undefined);
});

test("sends from no other account, and to nothing but the bridge", async () => {
  await assert.rejects(wallet().send({ ...CALL, from: BRIDGE }), /another account/);
  await assert.rejects(wallet().send({ ...CALL, to: ACCOUNT }), /something else than the bridge/);
  await assert.rejects(wallet().send({ ...CALL, chain_id: 1 }), /something else than the bridge/);
  assert.equal(provider.sent, undefined);
});

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => assert.fail("it should have been rejected"),
    (error: SendError & { code?: string; providerCode?: number }) => error,
  );

test("declined means not sent, any other failure of the send leaves it open", async () => {
  provider.fail.eth_sendTransaction = { code: 4001 };
  let error = await rejection(wallet().send(CALL));
  assert.equal(error instanceof DeclinedError, true);
  assert.equal(error.code, "evm-declined");
  assert.ok(!error.maybeSent);

  provider.fail.eth_sendTransaction = { code: -32603 };
  error = await rejection(wallet().send(CALL));
  assert.equal(error.maybeSent, true);
  assert.equal(error.providerCode, -32603);
  assert.equal(error.code, undefined);

  // Busy is a reason to show, never a sign that it was not sent.
  provider.fail.eth_sendTransaction = { code: -32002 };
  error = await rejection(wallet().send(CALL));
  assert.equal(error instanceof WalletError, true);
  assert.equal(error.code, "evm-busy");
  assert.equal(error.maybeSent, true);

  // A wallet that holds the site's access to the account for void refuses before it sends.
  provider.fail.eth_sendTransaction = { code: 4100 };
  error = await rejection(wallet().send(CALL));
  assert.equal(error instanceof WalletError, true);
  assert.equal(error.code, "evm-unauthorized");
  assert.ok(!error.maybeSent);
});

test("nothing before the send may have sent it", async () => {
  provider.fail = { wallet_switchEthereumChain: { code: 4001 } };
  provider.chain = 1;
  let error = await rejection(wallet().send(CALL));
  assert.equal(error instanceof DeclinedError, true);
  assert.equal(error.code, "evm-declined");
  assert.ok(!error.maybeSent);

  // Busy before the send is not a send either.
  provider = new FakeProvider();
  provider.fail = { eth_requestAccounts: { code: -32002 } };
  error = await rejection(wallet().send(CALL));
  assert.equal(error.code, "evm-busy");
  assert.ok(!error.maybeSent);

  provider = new FakeProvider();
  provider.fail = { eth_getCode: { code: -32002 } };
  error = await rejection(wallet().send(CALL));
  assert.ok(!error.maybeSent);
  assert.equal(provider.sent, undefined);
});

test("the last check runs right before the wallet is asked to send, and can stop that", async () => {
  // After the wallet was unlocked and switched, which can take the user a while.
  provider.known = [1];
  let later = false;
  const asked: string[][] = [];
  const request = provider.request.bind(provider);
  provider.request = async (args) => {
    if (args.method === "eth_sendTransaction") assert.equal(later, false, "something was awaited");
    return request(args);
  };
  await wallet().send(CALL, () => {
    asked.push([...provider.asked]);
    void Promise.resolve().then(() => {
      later = true;
    });
  });
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.slice(-4), [
    "eth_chainId",
    "eth_getCode",
    "eth_gasPrice",
    "eth_getBlockByNumber",
  ]);
  assert.ok(asked[0]!.includes("wallet_addEthereumChain"));
  assert.deepEqual(provider.asked, [...asked[0]!, "eth_sendTransaction"]);

  provider = new FakeProvider();
  const stop = new Error("Not any more.");
  const error = await rejection(
    wallet().send(CALL, () => {
      throw stop;
    }),
  );
  assert.equal(error, stop);
  assert.ok(!error.maybeSent);
  assert.ok(!provider.asked.includes("eth_sendTransaction"));
  assert.equal(provider.sent, undefined);

  // A call that is not for the bridge does not get that far.
  await assert.rejects(
    wallet().send({ ...CALL, to: ACCOUNT }, () => assert.fail("it was checked")),
    /something else than the bridge/,
  );
});

test("what went wrong is told apart by its code", async () => {
  provider.known = [1];
  let error = await rejection(wallet({ ...CHAIN, wallet_rpc_url: null }).send(CALL));
  assert.equal(error.code, "evm-network");
  assert.ok(!error.maybeSent);

  provider = new FakeProvider();
  provider.code = "0x";
  error = await rejection(wallet().send(CALL));
  assert.equal(error.code, "evm-network");

  provider = new FakeProvider();
  error = await rejection(wallet().send({ ...CALL, from: BRIDGE }));
  assert.equal(error.code, "evm-account");
  assert.ok(!error.maybeSent);
});

test("the provider's own code is kept apart from ours", async () => {
  provider.known = [1];
  provider.fail = { wallet_addEthereumChain: { code: -32603 } };
  const error = await rejection(wallet().send(CALL));
  assert.equal(error.providerCode, -32603);
  assert.equal(error.code, undefined);
});

test("the Hub's errors become what the page can tell apart", () => {
  const closed = hubError(new Error("Connection was closed"));
  assert.ok(closed instanceof DeclinedError);
  assert.equal((closed as DeclinedError).code, "hub-closed");

  const blocked = hubError(new Error("Failed to open popup"));
  assert.ok(blocked instanceof WalletError);
  assert.ok(!(blocked instanceof DeclinedError));
  assert.equal((blocked as WalletError).code, "hub-blocked");

  const other = new Error("Something else");
  assert.equal(hubError(other), other);
  const odd = "not even an error";
  assert.ok(hubError(odd) instanceof Error);
});

test("a wallet that says it switched, but did not, is on the wrong network", async () => {
  provider.stuck = true;
  const error = await rejection(wallet().send(CALL));
  assert.equal(error.code, "evm-network");
  assert.match(error.message, /is not on Polygon Amoy/);
  assert.ok(!error.maybeSent);
  assert.equal(provider.sent, undefined);
});

test("the wallet's own code decides, as it did: the first of code and the nested one", async () => {
  // A string code wins over a nested number, and then means nothing here.
  provider.fail.eth_sendTransaction = {
    code: "ACTION_REJECTED",
    message: "rejected",
    data: { originalError: { code: 4001 } },
  };
  let error = await rejection(wallet().send(CALL));
  assert.equal(error instanceof DeclinedError, false);
  assert.equal(error.maybeSent, true);

  // The same for a chain that is unknown: no adding it.
  provider = new FakeProvider();
  provider.known = [1];
  provider.fail.wallet_switchEthereumChain = {
    code: "X",
    data: { originalError: { code: 4902 } },
  };
  error = await rejection(wallet().send(CALL));
  assert.equal(error.code, "evm-network");
  assert.equal(provider.added, undefined);

  // A field named like ours on a raw error is nobody's decision.
  provider = new FakeProvider();
  provider.fail.eth_sendTransaction = { providerCode: 4001 };
  error = await rejection(wallet().send(CALL));
  assert.equal(error instanceof DeclinedError, false);
  assert.equal(error.maybeSent, true);

  // A nested number without a code of its own is read.
  provider = new FakeProvider();
  provider.fail.eth_sendTransaction = { data: { originalError: { code: 4001 } } };
  error = await rejection(wallet().send(CALL));
  assert.equal(error instanceof DeclinedError, true);
  assert.ok(!error.maybeSent);
});
