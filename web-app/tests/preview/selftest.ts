// Proves each rule of the check on a small page of its own: one fault for each, and the same
// page without it. A rule that does not find its fault, or finds something else on the page
// without it, fails here.
//
//   node tests/preview/check.ts --self-test

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Browser, cleanUp } from "./driver.ts";
import { inspect } from "./check.ts";

/** What differs between pages: each part has a clean form, which a fault replaces. */
interface Parts {
  /** Inside the left side, which is Nimiq's. */
  left: string;
  /** Inside the right side. */
  right: string;
  /** After both sides, in the page. */
  after: string;
  css: string;
  /** Inside the head. */
  head: string;
  headers: Record<string, string>;
  /** The sides and the sign, as a page without them has none. */
  marked: boolean;
  sign: boolean;
}

const BASE_CSS = `
body { margin: 0; font: 16px/1.4 sans-serif; }
.page { position: relative; display: grid; grid-template-columns: 400px 600px; width: 1000px; }
.shore { position: relative; box-sizing: border-box; padding: 24px 40px; min-height: 360px; }
.shore:first-child { background: #f5b82e; }
.sign { position: absolute; left: 370px; top: 20px; width: 60px; height: 60px; background: #fff; }
button { min-height: 44px; min-width: 44px; padding: 0 16px; font: inherit; }
.field { width: 200px; height: 44px; box-sizing: border-box; font: inherit; }
.tick { display: flex; align-items: center; gap: 8px; min-height: 44px; }
.lonely { display: inline-block; line-height: 44px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.near { position: absolute; left: 0; top: 30px; width: 400px; box-sizing: border-box; text-align: right; padding-right: 50px; }
.out { position: relative; left: 0; white-space: nowrap; }
.wide { width: 300px; height: 10px; background: #ccc; }
.cut { width: 80px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.number { width: 300px; }
.tall { overflow: hidden; }
.small { min-height: 44px; }
.tick2 { display: flex; align-items: center; gap: 8px; min-height: 44px; }
.cl { width: 100px; overflow: hidden; display: flex; justify-content: flex-end; white-space: nowrap; }
.ct { height: 50px; overflow: hidden; display: flex; flex-direction: column; justify-content: flex-end; }
.dots { width: 200px; overflow: hidden; display: flex; text-overflow: ellipsis; white-space: nowrap; }
.dots2 { width: 200px; overflow: hidden; text-overflow: ellipsis; }
.dots2 p { margin: 0; white-space: nowrap; }
.dots3 { width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lowfield { width: 100px; height: 44px; font-size: 20px; box-sizing: border-box; font-weight: 800; font-stretch: 125%; font-variation-settings: "wdth" 125; letter-spacing: -0.02em; }
.dots4 { width: 90px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dots4 small { font-size: 10px; }
.narrow { width: 160px; }
.narrow a { display: inline-block; width: 150px; }
.off3 { position: fixed; left: 700px; top: 600px; line-height: 44px; }
.off4 { position: absolute; left: 300px; top: 330px; line-height: 44px; }
.tight { height: 26px; overflow: hidden; font-size: 32px; line-height: 0.8; white-space: nowrap; }
.off { position: fixed; left: 900px; top: 300px; width: 90px; line-height: 44px; }
.off2 { position: absolute; left: 20px; top: 330px; line-height: 44px; }
.scroller { width: 100px; overflow: auto; white-space: nowrap; }
`;

const clean = (): Parts => ({
  left: `
    <h2>Nimiq</h2>
    <p class="near">Ends before the sign</p>
    <p class="out">Stays within its side</p>
    <div class="cut">Ends in dots when it does not fit</div>
    <p><button class="small" type="button">Lock NIM</button></p>
    <p>Read <a href="#docs">the docs</a> first, and then <a href="#more">this</a>.</p>
    <label class="tick"><input type="checkbox" /> I understand</label>
    <span class="sr">Said to screen readers only, and long</span>
    <div class="cl"><span>Short</span></div>
    <div class="ct"><span>One</span><span>Two</span></div>
    <div class="dots"><span>Fits in the box</span></div>
    <div class="dots2"><p>Fits in the box</p></div>
    <div class="dots3"><span>Fits in the box</span></div>
    <div class="tight">12,500</div>
    <div class="dots4"><span>Long line</span> <small>of small words that go on and on</small></div>
    <p class="narrow">Wait before you transfer and <a href="#status">see why</a></p>
    <p><b>Wait before you transfer.</b> <a href="#status">See why</a></p>`,
  right: `
    <h2>Polygon</h2>
    <p><input class="field number" aria-label="Amount" value="90,071,992,547.40991" /></p>
    <p><input class="lowfield" aria-label="Small" value="12,500" /></p>
    <p><a class="lonely" href="#history">History</a></p>
    <div class="tall">One<br />Two<br />Three</div>
    <label class="tick2"><input type="checkbox" /> Remember</label>`,
  after: `<div class="wide"></div>
    <a class="off" href="#off">Fixed link</a>
    <a class="off2" href="#off2">Placed link</a>
    <a class="off3" href="#off3">Low link</a>
    <a class="off4" href="#off4">High link</a>
    <div class="scroller">A long line that scrolls inside its own box</div>`,
  css: "",
  head: "",
  headers: {},
  marked: true,
  sign: true,
});

/** A fault, with the rule that has to find it, and the page that has it. */
interface Case {
  name: string;
  /** Null: the page has the thing that a naive rule would call a fault, and is none. */
  rule: string | null;
  fault: (parts: Parts) => void;
  /** What both pages have, as the fault needs it to be seen. */
  both?: (parts: Parts) => void;
}

const CSP = "default-src 'none'; style-src 'self'; script-src 'self' 'unsafe-inline'";

const CASES: Case[] = [
  {
    name: "page wider than the window",
    rule: "page-wider",
    fault: (parts) => (parts.css += ".wide { width: 3000px; }"),
  },
  {
    name: "text reaches outside its side",
    rule: "outside-side",
    fault: (parts) => (parts.css += ".out { left: 330px; }"),
  },
  {
    name: "button reaches outside its side",
    rule: "outside-side",
    fault: (parts) => (parts.css += ".small { margin-left: 320px; }"),
  },
  {
    name: "text under the sign",
    rule: "under-sign",
    fault: (parts) => (parts.css += ".near { padding-right: 0; }"),
  },
  {
    name: "text cut without dots",
    rule: "cut",
    fault: (parts) => (parts.css += ".cut { text-overflow: clip; }"),
  },
  {
    name: "number cut in a field",
    rule: "cut",
    fault: (parts) => (parts.css += ".number { width: 60px; }"),
  },
  {
    name: "text cut by the height",
    rule: "cut",
    fault: (parts) => (parts.css += ".tall { height: 20px; }"),
  },
  {
    name: "button under 44 px",
    rule: "small-target",
    fault: (parts) => (parts.css += ".small { min-height: 0; height: 30px; }"),
  },
  {
    name: "link under 44 px",
    rule: "small-target",
    fault: (parts) => (parts.css += ".lonely { line-height: 20px; }"),
  },
  {
    name: "tick box with its label under 44 px",
    rule: "small-target",
    fault: (parts) => (parts.css += ".tick2 { min-height: 0; }"),
  },
  {
    name: "error in the console",
    rule: "console-error",
    fault: (parts) => (parts.head += `<script>console.error("boom");</script>`),
  },
  {
    name: "exception in the page",
    rule: "console-error",
    fault: (parts) =>
      (parts.head += `<script>setTimeout(() => { throw new Error("late"); }, 10);</script>`),
  },
  {
    name: "file that is not there",
    rule: "console-error",
    fault: (parts) => (parts.after += `<img src="/missing.png" alt="" />`),
  },
  {
    name: "something the Content-Security-Policy blocks",
    rule: "csp",
    fault: (parts) => (parts.after += `<p style="color: red">Inline</p>`),
    // The policy is there either way.
    both: (parts) => (parts.headers["Content-Security-Policy"] = CSP),
  },
  {
    name: "content cut at the left",
    rule: "cut",
    fault: (parts) => (parts.css += ".cl { width: 30px; }"),
  },
  {
    name: "content cut at the top",
    rule: "cut",
    fault: (parts) => (parts.css += ".ct { height: 30px; }"),
  },
  {
    name: "ellipsis in a flex box, where no dots are drawn",
    rule: "cut",
    fault: (parts) => (parts.css += ".dots { width: 60px; }"),
  },
  {
    name: "ellipsis over a block child that does not wrap",
    rule: "cut",
    fault: (parts) => (parts.css += ".dots2 { width: 60px; }"),
  },
  {
    name: "ellipsis over text in an inline child, where dots are drawn",
    rule: null,
    fault: (parts) => (parts.css += ".dots3 { width: 60px; }"),
  },
  {
    name: "field lower than its line",
    rule: "cut",
    fault: (parts) => (parts.css += ".lowfield { font-size: 40px; width: 300px; }"),
  },
  {
    name: "tight line height is no fault",
    rule: null,
    fault: (parts) => (parts.css += ".tight { line-height: 0.7; }"),
  },
  {
    name: "link outside the window, right, without a scroll",
    rule: "outside-window",
    fault: (parts) => (parts.css += ".off { left: 950px; }"),
  },
  {
    name: "link outside the window, left",
    rule: "outside-window",
    fault: (parts) => (parts.css += ".off2 { left: -60px; }"),
  },
  {
    name: "link above the top of the page",
    rule: "outside-window",
    fault: (parts) => (parts.css += ".off4 { top: -80px; }"),
  },
  {
    name: "fixed link below the window",
    rule: "outside-window",
    fault: (parts) => (parts.css += ".off3 { top: 690px; }"),
  },
  {
    name: "fixed box below the window that scrolls by itself",
    rule: null,
    fault: (parts) => {
      parts.after += `<div class="sheet"><p>Top</p><a href="#sheet">Further below</a></div>`;
      parts.css +=
        ".sheet { position: fixed; left: 700px; top: 450px; height: 100px; overflow-y: auto; }";
      parts.css += ".sheet a { display: block; margin-top: 400px; line-height: 44px; }";
    },
  },
  {
    name: "fixed box below the window that does not scroll",
    rule: "outside-window",
    fault: (parts) => {
      parts.after += `<div class="sheet"><p>Top</p><a href="#sheet">Further below</a></div>`;
      parts.css += ".sheet { position: fixed; left: 700px; top: 450px; height: 100px; }";
      parts.css += ".sheet a { display: block; margin-top: 400px; line-height: 44px; }";
    },
  },
  {
    name: "fixed box that scrolls, itself below the window",
    rule: "outside-window",
    fault: (parts) => {
      parts.after += `<div class="sheet"><p>Top</p><a href="#sheet">Further below</a></div>`;
      parts.css +=
        ".sheet { position: fixed; left: 700px; top: 650px; height: 200px; overflow-y: auto; }";
      parts.css += ".sheet a { display: block; margin-top: 60px; line-height: 44px; }";
    },
  },
  {
    name: "dialog that scrolls sideways",
    rule: "page-wider",
    fault: (parts) => {
      parts.after += `<dialog open class="menu"><p>Configuration</p></dialog>`;
      parts.css += ".menu { position: fixed; left: 700px; top: 450px; width: 60px; }";
      parts.css += ".menu { margin: 0; padding: 0; border: 0; overflow-x: auto; }";
    },
  },
  {
    name: "dialog that has room for its text",
    rule: null,
    fault: (parts) => {
      parts.after += `<dialog open class="menu"><p>Configuration</p></dialog>`;
      parts.css += ".menu { position: fixed; left: 700px; top: 450px; width: 200px; }";
      parts.css += ".menu { margin: 0; padding: 0; border: 0; overflow-x: auto; }";
    },
  },
  {
    name: "text that is too small to be read",
    rule: "tiny",
    fault: (parts) => (parts.left += `<p style="font-size: 9px">12,500 NIM</p>`),
  },
  {
    name: "ellipsis that leaves nothing of its text",
    rule: "tiny",
    fault: (parts) => (parts.left += `<div class="cut" style="width: 0">Savings</div>`),
  },
  {
    name: "ellipsis drawn on a line with a smaller second text",
    rule: null,
    fault: (parts) => (parts.css += ".dots4 { width: 80px; }"),
  },
  {
    name: "two lonely links parted by a dot",
    rule: "small-target",
    fault: (parts) => (parts.right += `<p><a href="#a">View</a> · <a href="#b">New</a></p>`),
  },
  {
    name: "a link beside a label",
    rule: "small-target",
    fault: (parts) =>
      (parts.right += `<div class="row"><span>Label</span><a href="#a">View</a></div>`),
  },
  {
    name: "a link on a line of its own after text",
    rule: "small-target",
    fault: (parts) =>
      (parts.right += `<p>Completed in 8:02.<br /><a href="#a">View on the explorer</a></p>`),
  },
  {
    name: "dialog the page opens",
    rule: "dialog",
    fault: (parts) => (parts.head += `<script>alert(1);</script>`),
  },
];

const page = (parts: Parts, id: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width" />
<title>self-test</title><link rel="stylesheet" href="/${id}.css" />${parts.head}</head>
<body><main class="page">
<section class="shore" ${parts.marked ? 'data-shore="nimiq"' : ""}>${parts.left}</section>
<section class="shore" ${parts.marked ? 'data-shore="evm"' : ""}>${parts.right}</section>
${parts.sign ? '<div class="sign" ' + (parts.marked ? "data-sign" : "") + ">?</div>" : ""}
</main>${parts.after}</body></html>`;

interface Expectation {
  label: string;
  parts: Parts;
  /** The rules that have to be found, and no others. */
  rules: string[];
  /** The rules that have to be said to have been skipped. */
  skipped: string[];
}

function expectations(): Expectation[] {
  const list: Expectation[] = [];
  for (const item of CASES) {
    const faulty = clean();
    const twin = clean();
    item.both?.(faulty);
    item.both?.(twin);
    item.fault(faulty);
    if (item.rule === null) {
      list.push({ label: `no fault: ${item.name}`, parts: faulty, rules: [], skipped: [] });
      continue;
    }
    list.push({ label: `fault: ${item.name}`, parts: faulty, rules: [item.rule], skipped: [] });
    list.push({ label: `same without it: ${item.name}`, parts: twin, rules: [], skipped: [] });
  }
  const unmarked = clean();
  unmarked.marked = false;
  list.push({
    label: "page without data-shore and data-sign: those rules are said to be skipped",
    parts: unmarked,
    rules: [],
    skipped: ["outside-side", "under-sign"],
  });
  const unsigned = clean();
  unsigned.sign = false;
  list.push({
    label: "page without data-sign: only that rule is said to be skipped",
    parts: unsigned,
    rules: [],
    skipped: ["under-sign"],
  });
  return list;
}

export async function selfTest(): Promise<boolean> {
  const checks = expectations();
  const pages = new Map<string, Parts>();
  checks.forEach((check, index) => pages.set(`p${index}`, check.parts));
  const server = createServer((request, response) => {
    const id = request.url?.match(/^\/(p\d+)(\.css)?$/);
    const parts = id ? pages.get(id[1]!) : undefined;
    if (!parts) {
      response.writeHead(request.url === "/favicon.ico" ? 204 : 404).end();
      return;
    }
    const css = Boolean(id![2]);
    response
      .writeHead(200, { "content-type": css ? "text/css" : "text/html", ...parts.headers })
      .end(css ? BASE_CSS + parts.css : page(parts, id![1]!));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await Browser.launch();
  let wrong = 0;
  try {
    for (const [index, check] of checks.entries()) {
      const tab = await browser.open();
      try {
        await tab.prepare({ width: 1000, height: 700 }, false);
        await tab.goto(`${base}/p${index}`);
        const report = await inspect(tab);
        const rules = [...new Set(report.found.map((found) => found.rule))].sort();
        const skipped = report.skipped.map((entry) => entry.rule).sort();
        const good =
          JSON.stringify(rules) === JSON.stringify([...check.rules].sort()) &&
          JSON.stringify(skipped) === JSON.stringify([...check.skipped].sort());
        if (!good) wrong += 1;
        const said = report.found.map((found) => `${found.rule}: ${found.text}`).join(" | ");
        console.log(
          `${good ? "ok  " : "WRONG"} ${check.label}\n       found: ${said || "nothing"}` +
            `${skipped.length ? `\n       skipped: ${skipped.join(", ")}` : ""}`,
        );
      } finally {
        await tab.close();
      }
    }
  } finally {
    browser.close();
    server.close();
    cleanUp();
  }
  console.log(
    wrong ? `${wrong} of ${checks.length} are wrong` : `all ${checks.length} are as they should be`,
  );
  return wrong === 0;
}
