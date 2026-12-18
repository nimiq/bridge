import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "vite-plus/test";

import {
  clockTime,
  comeBack,
  evmBalance,
  explorerLink,
  groupAmount,
  parseNim,
  plainAmount,
  nimiqGroups,
  shortAddress,
  shortHash,
} from "../../frontend/src/format.ts";

const NBSP = "\u00a0";

test("commas group thousands, and nothing else", () => {
  for (const [text, luna] of [
    ["12,500", 1250000000n],
    ["12500", 1250000000n],
    ["1,234,567.5", 123456750000n],
    ["0.00001", 1n],
    [" 7 ", 700000n],
    ["12.500", 1250000n],
  ] as const) {
    assert.equal(parseNim(text), luna, text);
  }
  for (const text of [
    "1,5",
    "12,50",
    "1,2345",
    ",500",
    "1,,000",
    "1 000",
    "0,001",
    "1.234,5",
    "1.000001",
    "-1",
    "1e3",
    "",
  ]) {
    assert.equal(parseNim(text), null, text);
  }
});

test("what is sent is what is shown", () => {
  for (const text of ["12,500", "12.500", "1,234.5", "90,071,992,547.40991"]) {
    assert.equal(parseNim(plainAmount(text)), parseNim(text));
    assert.equal(parseNim(groupAmount(text)), parseNim(text));
  }
  assert.equal(groupAmount("12500.5"), "12,500.5");
  assert.equal(groupAmount("1,5"), "1,5");
});

test("plainAmount drops the commas of a valid amount and the blanks around it, and no more", () => {
  assert.equal(plainAmount(" 1,234,567.5 "), "1234567.5");
  assert.equal(plainAmount(`${NBSP}12,500${NBSP}`), "12500");
  // "1,5" is no amount; if the comma went, it would read as fifteen.
  assert.equal(plainAmount("1,5"), "1,5");
  assert.equal(plainAmount(" 1,5 "), "1,5");
});

test("groupAmount keeps the fraction as typed, and gives text that reads the same", () => {
  assert.equal(groupAmount("1234.50"), "1,234.50");
  assert.equal(groupAmount("  1234  "), "1,234");
  assert.equal(groupAmount("1234567"), "1,234,567");
  assert.equal(groupAmount("12,500"), "12,500");
});

test("leading zeros stay accepted, and never end up inside a group", () => {
  assert.equal(parseNim("007"), 700000n);
  assert.equal(plainAmount("007"), "007");
  assert.equal(groupAmount("007"), "7");
  assert.equal(groupAmount("0001234.50"), "1,234.50");
  assert.equal(parseNim(groupAmount("0001234.50")), parseNim("0001234.50"));
  assert.equal(groupAmount("0"), "0");
  assert.equal(groupAmount("000.5"), "0.5");
  assert.equal(parseNim("0,001"), null);
  assert.equal(parseNim("007,000"), null);
});

test("what is not plain is either null or exact", () => {
  // Full-width digits, which some servers would read as digits.
  for (const text of ["\uff11\uff12", "1\uff12"]) {
    assert.equal(parseNim(text), null, text);
    assert.equal(groupAmount(text), text);
  }
  // A trailing dot, a leading one, a plus sign.
  for (const text of ["5.", ".5", "+5"]) {
    assert.equal(parseNim(text), null, text);
    assert.equal(groupAmount(text), text);
  }
  // Blanks inside, of any kind.
  for (const text of [`1${NBSP}000`, `1,000${NBSP}5`, "1 000"]) {
    assert.equal(parseNim(text), null, text);
    assert.equal(groupAmount(text), text);
  }
  // At the ends they are only trimmed.
  assert.equal(parseNim(`${NBSP}1,000${NBSP}`), 100000000n);
  assert.equal(groupAmount(`${NBSP}1000${NBSP}`), "1,000");
});

test("short forms", () => {
  assert.equal(
    shortAddress("NQ07 K3TB 1111 2222 3333 4444 5555 6666 T2GY"),
    `NQ07${NBSP}K3TB${NBSP}…${NBSP}T2GY`,
  );
  assert.equal(
    shortAddress("NQ07K3TB1111222233334444555566" + "66T2GY"),
    `NQ07${NBSP}K3TB${NBSP}…${NBSP}T2GY`,
  );
  assert.equal(
    shortAddress("0x7c4E00000000000000000000000000000000" + "91aB"),
    `0x7c4E${NBSP}…${NBSP}91aB`,
  );
  assert.equal(
    shortHash("nimiq", "4f1c8ae2" + "0".repeat(48) + "9b07d3e5"),
    `4f1c8ae2${NBSP}…${NBSP}9b07d3e5`,
  );
  assert.equal(shortHash("evm", "8be4" + "0".repeat(56) + "61c0"), `0x8be4${NBSP}…${NBSP}61c0`);
  assert.equal(shortHash("evm", "0x8be4" + "0".repeat(56) + "61c0"), `0x8be4${NBSP}…${NBSP}61c0`);
});

test("what is too short to shorten comes back as it is", () => {
  for (const text of ["", "NQ07", "NQ07 K3TB", "0x7c4E", "0x7c4E91aB", "abc"]) {
    assert.equal(shortAddress(text), text);
  }
  assert.equal(shortHash("nimiq", "4f1c8ae2"), "4f1c8ae2");
  assert.equal(shortHash("evm", "0x8be4"), "0x8be4");
  assert.equal(shortHash("evm", "8be4"), "8be4");
});

test("links go only where there is an explorer", () => {
  const config = {
    nimiq: { explorer_url: "https://v2.nimiqwatch.com", explorer_name: "Nimiq Watch" },
    evm: { explorer_url: "https://polygonscan.com", explorer_name: "Polygonscan" },
  };
  assert.equal(explorerLink("nimiq", "ab", config)?.url, "https://v2.nimiqwatch.com/tx/ab");
  assert.equal(explorerLink("nimiq", "ab", config)?.name, "Nimiq Watch");
  assert.equal(explorerLink("evm", "ab", config)?.url, "https://polygonscan.com/tx/0xab");
  assert.equal(explorerLink("evm", "0xab", config)?.url, "https://polygonscan.com/tx/0xab");
  assert.equal(
    explorerLink("nimiq", "ab", { ...config, nimiq: { explorer_url: null, explorer_name: null } }),
    null,
  );
});

// Midnight in the machine's time zone, whatever that is, so that these hold anywhere.
const local = (day: number, hour: number, minute = 0) =>
  new Date(2027, 0, day, hour, minute).getTime() / 1000;
const dateOf = (epoch: number) =>
  new Date(epoch * 1000).toLocaleDateString([], { month: "short", day: "numeric" });

test("coming back says the time, and the day only if it is another one", () => {
  const now = local(10, 9, 0);
  const sameDay = now + 3 * 3600;
  assert.equal(comeBack(3 * 3600, now), clockTime(sameDay));

  const lateNow = local(10, 22, 30);
  const pastMidnight = lateNow + 3 * 3600;
  assert.equal(comeBack(3 * 3600, lateNow), `${clockTime(pastMidnight)} tomorrow`);

  const twoDays = local(10, 9, 0) + 2 * 86400 + 600;
  assert.equal(comeBack(twoDays - now, now), `${clockTime(twoDays)} ${dateOf(twoDays)}`);

  // More than 24 hours, but still tomorrow.
  const early = local(10, 1, 0);
  assert.equal(comeBack(30 * 3600, early), `${clockTime(early + 30 * 3600)} tomorrow`);
  // Less than 24 hours, and the same day.
  assert.equal(comeBack(20 * 3600, early), clockTime(early + 20 * 3600));
});

/** Runs comeBack in a process of its own, in a zone that changes its clocks. */
function inZone(zone: string, script: string): Record<string, unknown> {
  const format = new URL("../../frontend/src/format.ts", import.meta.url).href;
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `import * as f from ${JSON.stringify(format)};\n${script}`],
    { env: { ...process.env, TZ: zone }, encoding: "utf8" },
  );
  return JSON.parse(out);
}

test("a change of daylight saving time does not make a day shorter or longer", () => {
  const berlin = inZone(
    "Europe/Berlin",
    `
    const show = (now, wait) => {
      const target = now + wait;
      return {
        result: f.comeBack(wait, now),
        time: f.clockTime(target),
        day: new Date(target * 1000).getDate(),
        date: new Date(target * 1000).toLocaleDateString([], { month: "short", day: "numeric" }),
      };
    };
    // The clocks go forward on 28 March 2027 at 02:00: 23.75 hours later is already the 29th.
    const forward = show(new Date(2027, 2, 27, 23, 30).getTime() / 1000, 23.75 * 3600);
    // They go back on 31 October at 03:00: 24 hours after midnight is still the 31st.
    const back = show(new Date(2027, 9, 31, 0, 0).getTime() / 1000, 24 * 3600);
    console.log(JSON.stringify({ forward, back }));
    `,
  ) as Record<"forward" | "back", { result: string; time: string; day: number; date: string }>;
  assert.equal(berlin.forward.day, 29);
  assert.equal(berlin.forward.result, `${berlin.forward.time} ${berlin.forward.date}`);
  assert.equal(berlin.back.day, 31);
  assert.equal(berlin.back.result, berlin.back.time);
});

test("the gas on an EVM account is rounded down, and never to nothing", () => {
  const wnim_luna = 300_000_000;
  for (const [native_wei, text] of [
    ["2418300000000000000", "3,000 wNIM and 2.4183 POL for gas"],
    ["2418399999999999999", "3,000 wNIM and 2.4183 POL for gas"],
    ["1000000000000000000", "3,000 wNIM and 1 POL for gas"],
    ["1500000000000000000", "3,000 wNIM and 1.5 POL for gas"],
    ["41800000000000000", "3,000 wNIM and 0.0418 POL for gas"],
    ["100000000000000", "3,000 wNIM and 0.0001 POL for gas"],
    ["99999999999999", "3,000 wNIM and less than 0.0001 POL for gas"],
    ["1", "3,000 wNIM and less than 0.0001 POL for gas"],
    ["0", "3,000 wNIM, no POL for gas"],
    // More than JavaScript's numbers hold exactly.
    ["1234567899999999999999999", "3,000 wNIM and 1,234,567.8999 POL for gas"],
  ] as const) {
    assert.equal(evmBalance({ wnim_luna, native_wei }, "POL"), text, native_wei);
  }
  assert.equal(
    evmBalance({ wnim_luna: 0, native_wei: "1007100000000000000" }, "ETH"),
    "0 wNIM and 1.0071 ETH for gas",
  );
});

test("a balance that is not known is left out", () => {
  assert.equal(evmBalance({}, "POL"), "");
  assert.equal(evmBalance({ wnim_luna: 50_000_000 }, "POL"), "500 wNIM");
  assert.equal(evmBalance({ native_wei: "2418300000000000000" }, "POL"), "2.4183 POL for gas");
  assert.equal(evmBalance({ native_wei: "0" }, "POL"), "No POL for gas");
});

test("a Nimiq address in groups of four, however it is written", () => {
  const groups = ["NQ07", "K3TB", "5C2X", "9QLR", "0M8D", "V4HE", "7YPA", "S6JN", "T2GY"];
  for (const address of [groups.join(" "), groups.join(""), ` ${groups.join(NBSP)}\n`]) {
    assert.deepEqual(nimiqGroups(address), groups);
  }
  assert.deepEqual(nimiqGroups(""), []);
});
