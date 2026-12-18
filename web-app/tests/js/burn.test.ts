import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import { addressBytes, burnCall, readBurnRecord } from "../../frontend/src/burn.ts";
import vector from "./burn-vector.json" with { type: "json" };
import { burnData, burnRecord, bytesOf } from "./fakes.ts";
import { SAVINGS } from "./view-fixtures.ts";

// The file is written by the bridge tool: see ../test_burn_vector.py.
const { burn, call, record } = vector;

test("a burn's record is read as the bridge tool reads it", () => {
  assert.deepEqual(readBurnRecord(record), {
    source: addressBytes(burn.evm_bridge),
    target: addressBytes(burn.target),
    nonce: BigInt(burn.nonce),
    luna: BigInt(burn.amount_luna),
    chainId: BigInt(burn.chain_id),
    nimiqBridge: addressBytes(burn.nimiq_bridge),
  });
  // Each byte is told apart here, and large numbers are exact.
  const bytes = Array.from({ length: 156 }, (_, at) => at.toString(16).padStart(2, "0"));
  const from = (start: number, end: number) => bytes.slice(start, end).join("");
  assert.deepEqual(readBurnRecord(bytes.join("").toUpperCase()), {
    source: from(0, 20),
    target: from(20, 40),
    nonce: BigInt(`0x${from(40, 72)}`),
    luna: BigInt(`0x${from(72, 104)}`),
    chainId: BigInt(`0x${from(104, 136)}`),
    nimiqBridge: from(136, 156),
  });
});

test("what is no record of a burn is none", () => {
  const wrong = ["", "01", record.slice(2), `${record}00`, `0x${record}`, `zz${record.slice(2)}`];
  for (const hex of [...wrong, `${record}\n`, undefined, null, 5]) {
    assert.equal(readBurnRecord(hex), null, String(hex));
  }
});

test("the call that burns is written as the bridge tool writes it", () => {
  assert.equal(burnCall(burn.target, burn.nonce, BigInt(burn.amount_luna)), call.data);
});

test("an address is the same bytes however it is written, and what is none has no bytes", () => {
  assert.equal(addressBytes(burn.target), record.slice(40, 80));
  assert.equal(addressBytes(burn.target.replaceAll(" ", "").toLowerCase()), record.slice(40, 80));
  assert.equal(
    addressBytes(burn.evm_bridge.toUpperCase().replace("0X", "0x")),
    record.slice(0, 40),
  );
  for (const none of ["", "NQ56", "0x00", `${burn.target}0`, burn.target.replace("4", "O")]) {
    assert.equal(addressBytes(none), null, none);
  }
});

test("the stand-in for the server writes both as the bridge tool does", () => {
  const { evm_bridge: source, ...rest } = burn;
  assert.equal(burnRecord({ ...rest, source }), record);
  assert.equal(burnData(burn.target, burn.nonce, burn.amount_luna), call.data);
  assert.equal(bytesOf(SAVINGS), addressBytes(SAVINGS));
});
