// Shows the page in each state of the design, takes pictures, and fails if something is cut off,
// too wide, too small or over the border. See README.md.
//
//   node tests/preview/check.ts [--only B-lock-ready,W5-again] [--sizes 360x740,1280x800]
//                               [--jobs 6] [--no-build]
//   node tests/preview/check.ts --self-test

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Browser, cleanUp, PROJECT, startServer, type Tab } from "./driver.ts";
import { type Found, measure, type Measured, settle } from "./rules.ts";
import { EXPECTED } from "./expected.ts";
import { expectedRecords } from "./model.ts";
import { STATES } from "./states.ts";
import { act, inUse } from "./use.ts";

export const DEFAULT_SIZES = [
  // 390 px, zoomed to 200 %.
  "195x422",
  "360x740",
  "390x844",
  "640x844",
  // The least width with two columns, two tablets, and a phone held sideways.
  "740x1024",
  "768x1024",
  "800x1280",
  "844x390",
  // Where the rows get lower, and the window as a whole.
  "899x499",
  "900x500",
  "1000x1366",
  "1024x768",
  // Where the links get into the header.
  "1119x700",
  "1120x800",
  "1280x800",
  "1440x450",
  "1920x1080",
];

export interface Size {
  width: number;
  height: number;
}

export const parseSize = (text: string): Size => {
  const match = text.match(/^(\d+)x(\d+)$/);
  if (!match) throw new Error(`"${text}" is no size: write 1280x800`);
  return { width: Number(match[1]), height: Number(match[2]) };
};

/** What one page, as it was left, says of itself. */
export interface Report {
  found: Found[];
  skipped: Measured["skipped"];
  /** What did not go as planned, without being a fault of the page. */
  notes: string[];
}

/**
 * Wait for the page to settle, look at it, and gather what the console said. A phone is told by
 * its size, and by its user agent, which `tab` was prepared with.
 */
export async function inspect(tab: Tab): Promise<Report> {
  const notes: string[] = [];
  const calm = await tab.run<{ ok: boolean }>(settle, 300, 6_000);
  if (!calm.ok) notes.push("the page did not settle in 6 s");
  const { found, skipped } = await tab.run<Measured>(measure);
  // What the page itself saw, besides the console: a block that the console did not tell.
  const listened = await tab.run<string[]>(
    () => (window as unknown as { __preview?: { csp?: string[] } }).__preview?.csp ?? [],
  );
  if (listened.length && !tab.problems.some((problem) => problem.rule === "csp")) {
    tab.problems.push(...listened.map((text) => ({ rule: "csp" as const, text })));
  }
  const seen = new Set<string>();
  for (const problem of tab.problems) {
    const key = `${problem.rule}|${problem.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(problem);
  }
  return { found, skipped, notes };
}

export interface Result extends Report {
  state: string;
  size: Size;
}

async function visit(
  browser: Browser,
  base: string,
  name: string,
  size: Size,
  out: string,
  byWidth: boolean,
  running: boolean,
): Promise<Result> {
  const tab = await browser.open();
  try {
    const isPhone = Math.min(size.width, size.height) < 500;
    await tab.prepare(size, isPhone);
    await tab.goto(`${base}/?state=${encodeURIComponent(name)}${running ? "&clock=run" : ""}`);
    await tab.run(settle, 300, 6_000);
    const faults: Found[] = [];
    const { narrow = [], do: steps = [] } = STATES[name]!;
    await act(tab, [...(size.width < 740 ? narrow : []), ...steps], faults);
    const report = await inspect(tab);
    report.found.unshift(...faults);
    // What the page keeps must be what the model says: kind, status, hash or none, of each record.
    const kept = await tab.run<string[]>(() =>
      (
        JSON.parse(localStorage.getItem("nimiq-bridge:preview") ?? "[]") as {
          kind: string;
          status: string;
          hash?: string | null;
        }[]
      )
        .map((record) => `${record.kind}:${record.status}:${record.hash ? "hash" : "no hash"}`)
        .sort(),
    );
    const modelled = expectedRecords(name);
    if (JSON.stringify(kept) !== JSON.stringify(modelled)) {
      report.found.push({
        rule: "model",
        text: `the browser keeps [${kept.join(", ")}], the model says [${modelled.join(", ")}]`,
      });
    }
    // A narrow window on a desktop has the layout of a phone, and some words of a desktop.
    const { width } = size;
    const words =
      width >= 1120
        ? (["page", "desktop"] as const)
        : width >= 740
          ? (["page", "tablet"] as const)
          : isPhone
            ? (["phone"] as const)
            : [];
    // While the clock runs, so do times: then it does not matter what they say, but that they are.
    const still = (text: string) => (running ? text.replace(/\d+:\d\d/g, "0:00") : text);
    const flat = (text: string) => still(text.replace(/\s+/g, ""));
    const shown = flat(await tab.run<string>(() => document.body.innerText));
    for (const text of words.flatMap((which) => EXPECTED[name]?.[which] ?? [])) {
      if (!shown.includes(flat(text))) report.found.push({ rule: "said", text: `not "${text}"` });
    }
    const file = byWidth ? `${name}-${size.width}.png` : `${name}-${size.width}x${size.height}.png`;
    writeFileSync(join(out, file), await tab.picture(size.width));
    return { state: name, size, ...report };
  } finally {
    await tab.close();
  }
}

function build() {
  const done = spawnSync("pnpm", ["build"], { cwd: PROJECT, encoding: "utf8" });
  if (done.status !== 0) {
    process.stderr.write(`pnpm build failed:\n${done.stdout}${done.stderr}`);
    process.exit(2);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      only: { type: "string" },
      sizes: { type: "string" },
      jobs: { type: "string", default: "6" },
      "no-build": { type: "boolean", default: false },
      run: { type: "boolean", default: false },
      "self-test": { type: "boolean", default: false },
    },
  });
  if (values["self-test"]) {
    const { selfTest } = await import("./selftest.ts");
    process.exit((await selfTest()) ? 0 : 1);
  }

  const names = values.only ? values.only.split(",") : Object.keys(STATES);
  const unknown = names.filter((name) => !STATES[name]);
  if (unknown.length) {
    console.error(`No such state: ${unknown.join(", ")}. See states.ts.`);
    process.exit(1);
  }
  const sizes = (values.sizes ?? DEFAULT_SIZES.join(",")).split(",").map(parseSize);
  const byWidth = new Set(sizes.map((size) => size.width)).size === sizes.length;
  const out = join(PROJECT, "tests", "preview", "out");
  mkdirSync(out, { recursive: true });

  if (!values["no-build"]) build();
  const started = Date.now();
  const base = await startServer();
  const browser = await Browser.launch();

  const queue = names.flatMap((name) =>
    sizes
      .filter(
        ({ width }) =>
          width >= (STATES[name]!.from ?? 0) && width <= (STATES[name]!.to ?? Infinity),
      )
      .map((size) => ({ name, size })),
  );
  const results: Result[] = [];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        results.push(
          await visit(browser, base, job.name, job.size, out, byWidth, values.run === true),
        );
      } catch (error) {
        results.push({
          state: job.name,
          size: job.size,
          found: [{ rule: "check", text: `could not look at it: ${(error as Error).message}` }],
          skipped: [],
          notes: [],
        });
      }
    }
  };
  const used: Result[] = [];
  try {
    await Promise.all(Array.from({ length: Number(values.jobs) }, worker));
    used.push(...(await inUse(browser, base)));
  } finally {
    browser.close();
    cleanUp();
  }

  // In the order of the states and sizes, not of whoever was done first.
  const order = (result: Result) =>
    names.indexOf(result.state) * 1e5 +
    sizes.findIndex(
      (size) => size.width === result.size.width && size.height === result.size.height,
    );
  results.sort((a, b) => order(a) - order(b));
  results.push(...used);

  let failures = 0;
  const byRule = new Map<string, number>();
  const skipped = new Map<string, string>();
  const missed = new Map<string, Set<string>>();
  for (const result of results) {
    const where = `${result.state} ${result.size.width}x${result.size.height}`;
    for (const { rule, text } of result.found) {
      failures += 1;
      byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
      console.log(`FAIL ${where} ${rule}: ${text}`);
    }
    for (const { rule, because } of result.skipped) skipped.set(rule, because);
    for (const note of result.notes) {
      const key = `${result.state}: ${note}`;
      missed.set(
        key,
        (missed.get(key) ?? new Set()).add(`${result.size.width}x${result.size.height}`),
      );
    }
  }
  for (const [note, where] of missed) console.log(`note ${note} (${[...where].join(", ")})`);
  for (const [rule, because] of skipped) console.log(`skipped ${rule}: ${because}`);

  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  const rules = [...byRule].map(([rule, count]) => `${rule} ${count}`).join(", ");
  console.log(
    `${names.length} states, ${sizes.length} sizes, ${seconds} s: ${failures} faults${rules ? ` (${rules})` : ""}, pictures in ${out}`,
  );
  process.exit(failures ? 1 : 0);
}

// Not when the self-test loads this to use `inspect`.
if (process.argv[1] === import.meta.filename) {
  main().catch((error) => {
    console.error(error);
    cleanUp();
    process.exit(2);
  });
}
