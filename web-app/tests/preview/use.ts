// The page in use: what a picture does not show. Real keys and clicks, through the DevTools
// protocol, as a script's `click()` skips all that goes wrong between a press and its release.

import type { Result } from "./check.ts";
import type { Browser, Tab } from "./driver.ts";
import { type Found, locate, settle } from "./rules.ts";
import { pathOf, STATES, type Step } from "./states.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** For this long after a button got another meaning, the page takes a click for an old one. */
const AT_REST_MS = 600;

/**
 * What a user does in a state. A step that finds nothing, or only something disabled, is a fault.
 *
 * @param limit  how long to wait for the page to come to rest after each, in ms
 */
export async function act(tab: Tab, steps: Step[], faults: Found[], limit = 3_000) {
  for (const [kind, text] of steps) {
    if (kind === "click") await sleep(AT_REST_MS);
    const at = await find(tab, kind, text, faults);
    if (!at) continue;
    await tab.click(at.x, at.y);
    if (kind === "type") {
      const into = text.lastIndexOf(" into ");
      await tab.type(into < 0 ? text : text.slice(0, into));
    }
    await tab.run(settle, 150, limit);
  }
}

async function find(tab: Tab, kind: Step[0], text: string, faults: Found[]) {
  const at = await tab.run<{ x: number; y: number; disabled: boolean } | null>(locate, kind, text);
  if (at && !at.disabled) return at;
  const why = at ? "is disabled" : "nothing on the page is named that";
  faults.push({ rule: "step", text: `${kind} "${text}": ${why}` });
  return null;
}

/** Put the focus on the button that says `text`, as if by Tab. */
async function focus(tab: Tab, text: string, faults: Found[]) {
  const there = await tab.run<boolean>((label: string) => {
    const button = [...document.querySelectorAll<HTMLElement>("button")].find(
      (one) => one.checkVisibility() && (one.ariaLabel ?? one.innerText).trim().startsWith(label),
    );
    button?.focus();
    return button !== undefined;
  }, text);
  if (!there) faults.push({ rule: "step", text: `focus "${text}": no button says that` });
}

/** Where the focus is, in words. */
const focused = () => {
  const element = document.activeElement as HTMLElement;
  if (element === document.body) return "nothing";
  if (element.id === "amount") return "the field";
  if (element.id) return `#${element.id}`;
  const side = element.getAttribute("data-shore");
  return side ? `the side of ${side}` : (element.ariaLabel ?? element.textContent!.trim());
};
/** Each transfer that the browser keeps, by its status. */
const kept = () =>
  (JSON.parse(localStorage.getItem("nimiq-bridge:preview") ?? "[]") as { status: string }[]).map(
    ({ status }) => status,
  );
/** Each window of the Hub, by whether it was opened within the click. */
const windows = () =>
  (window as unknown as { __preview: { windows: boolean[] } }).__preview.windows;
/** How often the server was asked for something that begins with `path`. */
const timesAsked = (path: string) =>
  (window as unknown as { __preview: { asked: string[] } }).__preview.asked.filter((one) =>
    one.startsWith(path),
  ).length;
const leaning = () => document.querySelector<HTMLElement>(".shores")!.dataset.lean;
const openMenu = () => document.querySelector("[aria-expanded=true]")?.textContent?.trim() ?? null;
const heading = () => document.querySelector("h1")?.innerText.trim() ?? null;

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

/** Each of these in a page of its own. Every fault is told with the rule and the state. */
export async function inUse(browser: Browser, base: string): Promise<Result[]> {
  const jobs: (() => Promise<Result>)[] = [];

  type Say = (fault: string) => void;
  const look = (
    rule: string,
    state: string,
    {
      steps = STATES[state]!.do ?? [],
      query = "",
      size = DESKTOP,
      mobile = Math.min(size.width, size.height) < 500,
      at = pathOf(state),
    }: {
      steps?: Step[];
      query?: string;
      size?: typeof DESKTOP;
      mobile?: boolean;
      /** Where to open it, if not at the bridge of the state. */
      at?: string;
    },
    what: (tab: Tab, say: Say, found: Found[]) => Promise<void>,
  ) => {
    jobs.push(async () => {
      const tab = await browser.open();
      const found: Found[] = [];
      const say = (text: string) => void found.push({ rule, text });
      try {
        await tab.prepare(size, mobile);
        await tab.goto(`${base}${at}${query}`);
        // The root goes on to a bridge, which is another page.
        if (at !== pathOf(state)) await sleep(1_500);
        await tab.run(settle, 300, 6_000);
        await act(tab, steps, found);
        await sleep(AT_REST_MS);
        await what(tab, say, found);
        found.push(...tab.problems);
      } catch (error) {
        say(`could not look at it: ${(error as Error).message}`);
      } finally {
        await tab.close();
      }
      return { state, size, found, skipped: [], notes: [] };
    });
  };
  const expect = (say: Say, what: string, got: unknown, wanted: unknown) => {
    const [is, should] = [JSON.stringify(got), JSON.stringify(wanted)];
    if (is !== should) say(`${what}: ${is}, not ${should}`);
  };

  // ── While the clock runs ───────────────────────────────────────────
  // The page is drawn anew each second. What somebody is doing meanwhile has to outlast that.

  const running = { query: "&clock=run" };
  const threeTicks = () => sleep(3_300);

  look("clock", "B-lock-new", running, async (tab, say, found) => {
    await tab.run(() =>
      document.querySelector<HTMLInputElement>("#amount")!.setSelectionRange(2, 2),
    );
    await tab.type("9");
    await threeTicks();
    const left = await tab.run(() => {
      const field = document.activeElement as HTMLInputElement;
      const other = document.querySelector("[data-shore=evm]")!.textContent!;
      return [field.value, field.selectionStart, field.selectionEnd, other.includes("129,500")];
    });
    expect(say, "the field, its caret, the other number follows", left, ["129,500", 3, 3, true]);
    await act(tab, [["click", "Savings"]], found);
    await threeTicks();
    if (!(await tab.run(openMenu))) say("the account menu has closed");
  });
  // Here the time of the open step shows that the page was drawn anew.
  look("clock", "B-lock-crossing", running, async (tab, say, found) => {
    const times = () =>
      [...document.querySelectorAll("ol li")].filter((one) => one.checkVisibility()).at(-1)
        ?.textContent ?? "";
    await act(tab, [["click", "Savings"]], found);
    const before = await tab.run<string>(times);
    await threeTicks();
    const after = await tab.run<string>(times);
    if (before === after) say(`still "${after}" after 3 s`);
    if (!(await tab.run(openMenu))) say("the account menu has closed");
  });
  look("clock", "unsure", running, async (tab, say, found) => {
    await act(tab, [["click", "It was not sent"]], found);
    await threeTicks();
    const asks = () => document.body.textContent!.includes("Yes, MetaMask did not");
    if (!(await tab.run(asks))) say("the question to confirm is gone");
  });

  // ── Funds that arrive from elsewhere ───────────────────────────────

  /** They arrive, and the user comes back to the page, from their wallet perhaps. */
  const arrive = async (tab: Tab, balances: Record<string, unknown>) => {
    await tab.run((arrived: Record<string, unknown>) => {
      Object.assign((window as unknown as { __preview: object }).__preview, { arrived });
      document.dispatchEvent(new Event("visibilitychange"));
    }, balances);
    await tab.run(settle, 150, 3_000);
  };
  const redLines = () =>
    [...document.querySelectorAll<HTMLElement>("main .number__error")]
      .filter((one) => one.checkVisibility())
      .map((one) => one.innerText.replace("!", "").trim());

  look("funds", "gas-ready", {}, async (tab, say, found) => {
    expect(say, "without gas", await tab.run(redLines), ["You need POL to mint"]);
    await arrive(tab, { native_wei: "1000000000000000000" });
    expect(say, "once gas has arrived", await tab.run(redLines), []);
    await act(tab, [["click", "Mint wNIM"]], found);
    const sent = () => localStorage.getItem("nimiq-bridge:preview")!.includes("ee".repeat(32));
    expect(say, "a mint was sent then", await tab.run(sent), true);
  });
  look("funds", "H-amount", {}, async (tab, say) => {
    const field = () => {
      const { id, value, selectionStart, selectionEnd } =
        document.activeElement as HTMLInputElement;
      return [id, value, selectionStart, selectionEnd];
    };
    await tab.run(() =>
      document.querySelector<HTMLInputElement>("#amount")!.setSelectionRange(2, 4),
    );
    expect(say, "with too little", await tab.run(redLines), ["You have 3,000 wNIM."]);
    const before = await tab.run<unknown[]>(field);
    expect(say, "the field and what is selected there", before, ["amount", "12,500", 2, 4]);
    await arrive(tab, { wnim_luna: 2_000_000_000 });
    expect(say, "with enough", await tab.run(redLines), []);
    expect(say, "the field and what is selected there then", await tab.run(field), before);
  });

  // ── A click meets what it was aimed at ─────────────────────────────

  // Leaving a wrong amount puts a line below it, which moves all that is under the pointer.
  look("click", "H-foreign", { steps: [] }, async (tab, say) => {
    for (const direction of ["evm", "nimiq"]) {
      await sleep(AT_REST_MS);
      const sign = await tab.run<{ x: number; y: number }>(() => {
        document.querySelector<HTMLInputElement>("#amount")!.select();
        const { x, y, width } = document.querySelector("[data-sign]")!.getBoundingClientRect();
        return { x: x + width / 2, y: y + 3 };
      });
      await tab.type("1,5");
      await tab.press(sign.x, sign.y);
      await sleep(100);
      await tab.release(sign.x, sign.y);
      await tab.run(settle, 150, 3_000);
      expect(say, "the side after a click on the sign's edge", await tab.run(leaning), direction);
      const error = () => document.querySelector("#amount-error")?.textContent?.trim() ?? null;
      expect(say, "the error that the new field begins with", await tab.run(error), null);
    }
  });

  // Whoever knows what they want types it at once: the field has only just appeared.
  look("click", "B-lock-done", {}, async (tab, say, found) => {
    await focus(tab, "New transfer", found);
    await tab.key("Enter");
    await tab.run(() => new Promise((done) => requestAnimationFrame(() => done(true))));
    expect(say, "the focus after New transfer", await tab.run(focused), "the field");
    await tab.type("100");
    await tab.key("Enter");
    await tab.run(settle, 150, 3_000);
    expect(say, "the Hub's windows after a quick Enter", await tab.run(windows), [true]);
  });
  // In the other direction the same Enter starts another transfer.
  look("click", "off-evm", { steps: [["type", "2,500 into nimiq"]] }, async (tab, say, found) => {
    await act(tab, [["click", "Connect MetaMask"]], found);
    await sleep(AT_REST_MS);
    const at = await find(tab, "click", "Switch direction", found);
    if (!at) return;
    await tab.click(at.x, at.y);
    await tab.run(() => {
      document.querySelector<HTMLInputElement>("#amount")!.focus();
    });
    await tab.key("Enter");
    await tab.run(settle, 150, 3_000);
    const what = "kept after Enter right after the direction was switched";
    expect(say, what, await tab.run(kept), []);
    await sleep(AT_REST_MS);
    await tab.key("Enter");
    await tab.run(settle, 150, 3_000);
    expect(say, "kept after Enter later on", await tab.run(kept), ["open"]);
  });

  // ── A key that is held, and a double click ─────────────────────────

  /** "Connect MetaMask" gives way to "Burn wNIM" at once, with an amount that is right. */
  const toBurn: { steps: Step[] } = {
    steps: [
      ["click", "Switch direction"],
      ["type", "2,500 into evm"],
    ],
  };

  look("held", "unsure", {}, async (tab, say, found) => {
    await focus(tab, "It was not sent", found);
    await tab.key("Enter", 1_200);
    expect(say, "kept after Enter was held on what asks again", await tab.run(kept), ["open"]);
    await sleep(AT_REST_MS);
    await tab.key("Enter");
    await tab.run(settle, 150, 3_000);
    expect(say, "kept after Enter was pressed once more", await tab.run(kept), []);
  });
  look("held", "off-evm", toBurn, async (tab, say, found) => {
    await focus(tab, "Connect MetaMask", found);
    await tab.key("Enter", 1_200);
    await tab.run(settle, 150, 3_000);
    expect(say, "kept after Enter was held on Connect", await tab.run(kept), []);
  });
  look("held", "A1-nimiq", {}, async (tab, say, found) => {
    await focus(tab, "Change account", found);
    await tab.key("Enter", 1_200);
    await tab.run(settle, 150, 3_000);
    const after = [await tab.run<boolean[]>(windows), await tab.run(openMenu)];
    expect(say, "the Hub's windows, and the open menu", after, [[true], null]);
  });
  look("held", "W2-declined", { steps: [["type", "12,500 into nimiq"]] }, async (tab, say) => {
    await tab.key("Enter", 1_500);
    await tab.run(settle, 300, 3_000);
    const times = (await tab.run<boolean[]>(windows)).length;
    expect(say, "how often the Hub was asked while Enter was held in the field", times, 1);
  });
  look("held", "B-lock-new", {}, async (tab, say) => {
    // The Enter that ends a word of an input method. Chrome has no real one to give.
    await tab.run(() => {
      const init = { key: "Enter", bubbles: true, isComposing: true };
      document.querySelector("#amount")!.dispatchEvent(new KeyboardEvent("keydown", init));
    });
    expect(say, "the Hub's windows after an input method's Enter", await tab.run(windows), []);
  });

  for (const [count, gap] of [
    [2, 120],
    // As slow as some systems allow.
    [2, 650],
    // Not a double click to the browser, but one to the user.
    [1, 350],
  ] as const) {
    look("double", "off-evm", toBurn, async (tab, say, found) => {
      const at = await find(tab, "click", "Connect MetaMask", found);
      if (!at) return;
      await tab.click(at.x, at.y);
      await sleep(gap);
      await tab.click(at.x, at.y, count);
      await tab.run(settle, 300, 3_000);
      const what = `kept after two clicks on Connect, ${gap} ms apart`;
      expect(say, what, await tab.run(kept), []);
      await act(tab, [["click", "Burn wNIM"]], found);
      expect(say, "kept after a click on Burn", await tab.run(kept), ["open"]);
    });
  }
  // The pointer went down on the one button and comes up on the other.
  look("held", "off-evm", toBurn, async (tab, say, found) => {
    const at = await find(tab, "click", "Connect MetaMask", found);
    if (!at) return;
    await tab.press(at.x, at.y);
    // Something else presses it meanwhile, as a screen reader does.
    await tab.run(
      (x: number, y: number) =>
        document.elementFromPoint(x, y)!.closest<HTMLElement>("button")!.click(),
      at.x,
      at.y,
    );
    await tab.run(settle, 300, 3_000);
    await sleep(AT_REST_MS);
    const says = (x: number, y: number) => document.elementFromPoint(x, y)!.textContent!.trim();
    expect(say, "the button under the pointer", await tab.run(says, at.x, at.y), "Burn wNIM");
    await tab.release(at.x, at.y);
    await tab.run(settle, 150, 3_000);
    const what = "kept after the pointer came up on a button that it did not go down on";
    expect(say, what, await tab.run(kept), []);
    await tab.click(at.x, at.y);
    await tab.run(settle, 150, 3_000);
    expect(say, "kept after a whole click", await tab.run(kept), ["open"]);
  });
  // It comes up elsewhere, so no click ends that press. What presses the new button later on, without
  // a press of its own, is meant for it.
  look("held", "off-evm", toBurn, async (tab, say, found) => {
    const at = await find(tab, "click", "Connect MetaMask", found);
    if (!at) return;
    const clickThere = (x: number, y: number) =>
      document.elementFromPoint(x, y)!.closest<HTMLElement>("button")!.click();
    await tab.press(at.x, at.y);
    await tab.run(clickThere, at.x, at.y);
    await tab.run(settle, 300, 3_000);
    await tab.release(5, 795);
    await sleep(AT_REST_MS);
    await tab.run(clickThere, at.x, at.y);
    await tab.run(settle, 150, 3_000);
    const what = "kept after a click by software, once the pointer had come up elsewhere";
    expect(say, what, await tab.run(kept), ["open"]);
  });
  look("double", "B-lock-new", {}, async (tab, say, found) => {
    const at = await find(tab, "click", "Switch direction", found);
    if (!at) return;
    await tab.click(at.x, at.y);
    await sleep(120);
    await tab.click(at.x, at.y, 2);
    await tab.run(settle, 150, 3_000);
    expect(say, "the side after a double click on the sign", await tab.run(leaning), "evm");
  });
  // Whoever is quick, but not twice at the same place, is not held up.
  look("double", "B-lock-new", {}, async (tab, say, found) => {
    await act(tab, [["click", "Savings"]], found);
    const at = await find(tab, "click", "Disconnect", found);
    if (at) await tab.click(at.x, at.y);
    await tab.run(settle, 150, 3_000);
    const off = () => document.querySelector("[data-shore=nimiq]")!.textContent!;
    if (!(await tab.run<string>(off)).includes("Not connected"))
      say("a quick click in the menu is lost");
  });

  // ── The Hub's window ───────────────────────────────────────────────

  for (const [state, steps, press] of [
    ["B-lock-new", undefined, "Lock NIM"],
    ["B-lock-new", undefined, "Enter"],
    ["F1-first", undefined, "Connect Nimiq Hub"],
    ["B-burn-ready", undefined, "Release NIM"],
    ["A1-nimiq", undefined, "Change account"],
  ] as const) {
    look("popup", state, { steps }, async (tab, say, found) => {
      if (press === "Enter") await tab.key("Enter");
      else await act(tab, [["click", press]], found);
      await tab.run(settle, 150, 3_000);
      expect(say, `"${press}" opens the Hub within the click`, await tab.run(windows), [true]);
    });
  }

  // The window is there before the server has said what to sign. If that is something else than what
  // was asked for, the Hub never hears of it, and its window closes.
  for (const [state, press, told, left] of [
    ["B-lock-new", "Lock NIM", "a lock of another amount than yours. Nothing was locked.", []],
    [
      "B-burn-ready",
      "Release NIM",
      "a release of another amount than yours. Nothing was released.",
      ["open"],
    ],
  ] as const) {
    look("popup", state, { query: "&prepares=more" }, async (tab, say, found) => {
      const looks = async () => [
        await tab.run<number>(timesAsked, "/api/burns"),
        await tab.run<number>(timesAsked, "/api/transfers"),
      ];
      const before = await looks();
      await act(tab, [["click", press]], found);
      await tab.run(settle, 400, 4_000);
      expect(say, "the Hub is opened within the click", await tab.run(windows), [true]);
      const heard = () => {
        const { hub, popup } = (
          window as unknown as { __preview: { hub: unknown[]; popup: { closed: boolean } } }
        ).__preview;
        return [hub.length, popup.closed];
      };
      expect(say, "what the Hub heard, and whether its window is closed", await tab.run(heard), [
        0,
        true,
      ]);
      expect(say, "what is kept", await tab.run(kept), left);
      const text = await tab.run<string>(() => document.body.innerText);
      if (!text.includes(`The server prepared ${told}`)) say("the page does not say why");
      // The record of a burn may be what is wrong, so the chains are asked at once.
      const more = press === "Release NIM" ? 1 : 0;
      const after = before.map((times) => times + more);
      expect(say, "how often the chains were asked", await looks(), after);
    });
  }
  // The EVM wallet opens by itself, so it is not even asked.
  look("popup", "B-burn-new", { query: "&prepares=more" }, async (tab, say, found) => {
    await act(tab, [["click", "Burn wNIM"]], found);
    await tab.run(settle, 400, 4_000);
    expect(say, "what is kept", await tab.run(kept), []);
    const text = await tab.run<string>(() => document.body.innerText);
    const told = "The server prepared a burn whose call says something else. Nothing was burned.";
    if (text.split(told).length !== 2 || text.split("Nothing was burned").length !== 2) {
      say("the page does not say why, once");
    }
  });

  // ── Where the keyboard goes on ─────────────────────────────────────

  for (const [state, steps, press, wanted] of [
    ["B-lock-new", undefined, ["Lock NIM"], "the side of nimiq"],
    ["B-burn-new", undefined, ["Burn wNIM"], "the side of evm"],
    ["F1-first", undefined, ["Connect Nimiq Hub"], "the side of nimiq"],
    ["A1-nimiq", undefined, ["Disconnect"], "Connect Nimiq Hub"],
    ["B-lock-done", undefined, ["New transfer"], "the field"],
    ["B-lock-crossing", undefined, ["Burn wNIM meanwhile"], "the field"],
    ["unsure", undefined, ["It was not sent", "Yes, MetaMask did not"], "Burn wNIM"],
    ["H-two", undefined, ["Show"], "the side of nimiq"],
    ["H-foreign", [["click", "Switch direction"]], ["Show"], "the field"],
  ] as [string, Step[] | undefined, string[], string][]) {
    look("focus", state, { steps }, async (tab, say, found) => {
      for (const text of press) {
        await sleep(AT_REST_MS);
        await focus(tab, text, found);
        await tab.key("Enter");
        await tab.run(settle, 400, 4_000);
      }
      expect(say, `the focus after "${press.at(-1)}"`, await tab.run(focused), wanted);
    });
  }
  look("focus", "B-lock-new", {}, async (tab, say, found) => {
    await focus(tab, "Lock NIM", found);
    await tab.key("Enter");
    await tab.key("Tab");
    const own = await tab.run<string>(focused);
    await tab.run(settle, 400, 4_000);
    expect(say, "the focus that the user has moved", await tab.run(focused), own);
  });

  // The ring is for whom the page has put there, not for whoever clicks on the ground.
  const onGround = () => {
    const { left, bottom } = document.querySelector("[data-shore=nimiq]")!.getBoundingClientRect();
    return { x: left + 8, y: Math.min(bottom, window.innerHeight) - 8 };
  };
  for (const steps of [undefined, ["Lock NIM"]]) {
    look("focus", "B-lock-new", {}, async (tab, say, found) => {
      for (const text of steps ?? []) {
        await focus(tab, text, found);
        await tab.key("Enter");
        await tab.run(settle, 400, 4_000);
        expect(say, "the focus before", await tab.run(focused), "the side of nimiq");
      }
      const { x, y } = await tab.run<{ x: number; y: number }>(onGround);
      await tab.click(x, y);
      const what = `the focus after a click on the ground${steps ? ", from the side" : ""}`;
      expect(say, what, await tab.run(focused), "nothing");
      const left = () => document.querySelectorAll("[data-shore][tabindex]").length;
      expect(say, "the sides that can have the focus", await tab.run(left), 0);
    });
  }

  // ── History ────────────────────────────────────────────────────────

  /** What is red below the fields, what the first field has, and whether its button is off. */
  const finding = () => [
    [...document.querySelectorAll(".past [role=alert]")].map((one) => one.textContent!.trim()),
    document.querySelector<HTMLInputElement>("#find-lock")!.value,
    document.querySelector("form button")!.ariaDisabled === "true",
  ];
  const inLock = "into Its transaction hash on Nimiq";

  look("find", "T-history", running, async (tab, say, found) => {
    await act(tab, [["type", `4f1c8ae2 ${inLock}`]], found);
    await tab.key("Enter", 1_200);
    const wrong = "A transaction hash is 64 hex characters.";
    expect(say, "after a hash that is none", await tab.run(finding), [[wrong], "4f1c8ae2", false]);
    expect(say, "the focus after that", await tab.run(focused), "#find-lock");
    const tied = () => {
      const { ariaInvalid, attributes } = document.querySelector("#find-lock")!;
      const id = attributes.getNamedItem("aria-describedby")?.value;
      return [ariaInvalid, document.getElementById(id ?? "")?.textContent?.trim()];
    };
    expect(say, "what the field says of itself", await tab.run(tied), ["true", wrong]);
    await threeTicks();
    expect(say, "3 s later", await tab.run(finding), [[wrong], "4f1c8ae2", false]);
    await tab.type("0");
    expect(say, "after one more letter", await tab.run(finding), [[], "4f1c8ae20", false]);
    expect(say, "the page", await tab.run(heading), "Past transfers");
  });
  look("find", "T-history", {}, async (tab, say, found) => {
    const whole = () =>
      (
        JSON.parse(localStorage.getItem("nimiq-bridge:preview")!) as { id: string; hash: string }[]
      ).find(({ id }) => id === "lock-3")!.hash;
    await act(tab, [["type", `${"ab".repeat(32)} ${inLock}`]], found);
    await tab.key("Enter");
    await tab.run(settle, 150, 3_000);
    const unknown = "That transaction is not on chain, or not yet.";
    expect(say, "after an unknown hash", (await tab.run<unknown[]>(finding))[0], [unknown]);
    await tab.run(() => document.querySelector<HTMLInputElement>("#find-lock")!.select());
    // It is on the list, and the server says that it was redeemed.
    await tab.type(await tab.run<string>(whole));
    await tab.key("Enter");
    await tab.run(settle, 150, 3_000);
    const redeemed = await tab.run<[string[]]>(finding);
    if (!redeemed[0][0]?.includes("redeemed already")) {
      say(`after the hash of one that was redeemed: ${JSON.stringify(redeemed[0])}`);
    }
  });
  look("find", "T-history", {}, async (tab, say, found) => {
    await act(tab, [["click", "History"]], found);
    const open = () =>
      (
        JSON.parse(localStorage.getItem("nimiq-bridge:preview")!) as {
          status: string;
          hash: string;
        }[]
      ).find(({ status }) => status === "open")!.hash;
    await act(tab, [["type", `${await tab.run<string>(open)} ${inLock}`]], found);
    await tab.key("Enter");
    await tab.run(settle, 300, 4_000);
    const there = [await tab.run(heading), await tab.run(() => location.hash)];
    expect(say, "the page after a hash that is there", there, ["Transfer", "#transfer"]);
    expect(say, "the focus", await tab.run(startFocus), "Transfer");
  });

  // Enter in the field presses the button once, however long it is held and fast the answer is.
  look("find", "T-history", {}, async (tab, say, found) => {
    await act(tab, [["type", `${"ab".repeat(32)} ${inLock}`]], found);
    await tab.key("Enter", 1_200);
    await tab.run(settle, 150, 3_000);
    const times = await tab.run(timesAsked, "/api/locks/ab");
    expect(say, "how often a hash is asked for while Enter is held", times, 1);
  });

  /** What the two buttons say and how wide they are, whether the other is off, what is read out. */
  const searching = () => {
    const [lock, burn] = [...document.querySelectorAll<HTMLElement>("form button")];
    return [
      lock!.innerText.trim(),
      lock!.getBoundingClientRect().width,
      burn!.innerText.trim(),
      burn!.ariaDisabled === "true",
      document.querySelector("form [role=status]")?.textContent?.trim(),
    ];
  };

  // While it is asked for.
  for (const then of ["wait", "type"]) {
    const query = "&slow=/api/locks/ab";
    look("find", "T-history", { query }, async (tab, say, found) => {
      const hash = "ab".repeat(32);
      await act(tab, [["type", `${hash} ${inLock}`]], found);
      const at = await find(tab, "click", "Look it up", found);
      if (!at) return;
      const width = (await tab.run<unknown[]>(searching))[1];
      await tab.click(at.x, at.y);
      await sleep(150);
      expect(say, "while it is asked for", await tab.run(finding), [[], hash, true]);
      const busy = ["Looking it up…", width, "Look it up", false, "Looking it up…"];
      expect(say, "the buttons meanwhile", await tab.run(searching), busy);
      await tab.click(at.x, at.y);
      if (then === "type") {
        await tab.run(() => document.querySelector<HTMLInputElement>("#find-lock")!.focus());
        await tab.type("c");
      }
      await sleep(1_300);
      const rest = ["Look it up", width, "Look it up", false, ""];
      expect(say, "the buttons after the answer", await tab.run(searching), rest);
      const unknown = "That transaction is not on chain, or not yet.";
      const wanted = then === "wait" ? [[unknown], hash, false] : [[], `${hash}c`, false];
      expect(say, `after the answer (${then})`, await tab.run(finding), wanted);
      expect(say, "the focus then", await tab.run(focused), "#find-lock");
      const times = await tab.run(timesAsked, "/api/locks/ab");
      expect(say, "how often it was asked for", times, 1);
    });
  }

  const FOUND = "&finds=ab&wait=3000&slow=/api/";
  const inBurn = "into Its transaction hash on Polygon";

  // It is found after all, but whoever asked is on the Transfer page by now, and types there. (It is
  // a burn, as an open lock to the same address takes the place of a new one in any case.)
  look("find", "no-history", { query: `${FOUND}burns/ab` }, async (tab, say, found) => {
    await act(tab, [["type", `${"ab".repeat(32)} ${inBurn}`]], found, 200);
    await tab.key("Enter");
    await act(
      tab,
      [
        ["click", "Transfer"],
        ["type", "1,234 into nimiq"],
      ],
      found,
      200,
    );
    const typing = () => {
      const field = document.activeElement as HTMLInputElement;
      const lock = [...document.querySelectorAll("button")].find((one) =>
        one.textContent!.trim().startsWith("Lock NIM"),
      );
      return [
        document.querySelector("h1")?.textContent?.trim(),
        field.id,
        field.value,
        field.selectionStart,
        lock ? lock.ariaDisabled === "true" : null,
      ];
    };
    await tab.run(() =>
      document.querySelector<HTMLInputElement>("#amount")!.setSelectionRange(2, 2),
    );
    const before = ["Transfer", "amount", "1,234", 2, false];
    expect(say, "the Transfer page while a hash is looked up", await tab.run(typing), before);
    expect(say, "what is kept before the answer", await tab.run(kept), []);
    await sleep(3_200);
    expect(say, "what is kept after it", await tab.run(kept), ["open"]);
    const after = (await tab.run<unknown[]>(typing)).slice(0, 4);
    expect(say, "the Transfer page after the answer", after, before.slice(0, 4));
  });
  // Nor is it shown if something else is asked for by now: with another text, or in the other form.
  for (const then of ["type", "burn"]) {
    look("find", "no-history", { query: `${FOUND}locks/ab` }, async (tab, say, found) => {
      await act(
        tab,
        [
          ["type", `${"ab".repeat(32)} ${inLock}`],
          ["click", "Look it up"],
        ],
        found,
        200,
      );
      if (then === "burn") await act(tab, [["type", `${"cd".repeat(32)} ${inBurn}`]], found, 200);
      else {
        await tab.run(() => document.querySelector<HTMLInputElement>("#find-lock")!.focus());
        await tab.type("c");
      }
      if (then === "burn") await tab.key("Enter");
      await sleep(3_200);
      const what = `(${then === "burn" ? "a second search" : "another text"})`;
      expect(say, `what is kept ${what}`, await tab.run(kept), ["open"]);
      expect(say, `the page then ${what}`, await tab.run(heading), "Past transfers");
      const field = then === "burn" ? "#find-burn" : "#find-lock";
      expect(say, `the focus then ${what}`, await tab.run(focused), field);
    });
  }

  /** The heading that has the focus after another page has led here. */
  const startFocus = () =>
    document.activeElement?.localName === "h1" ? document.activeElement.textContent!.trim() : null;
  look("list", "T-history", {}, async (tab, say) => {
    const at = () => {
      const row = [...document.querySelectorAll("tbody tr")].find((one) =>
        one.textContent!.includes("300 NIM"),
      )!;
      row.querySelector("button")!.focus();
    };
    await tab.run(at);
    await tab.key("Enter");
    await tab.run(settle, 300, 4_000);
    const state = () => document.querySelector<HTMLElement>(".shores")?.dataset.state ?? null;
    expect(say, "what Show leads to", await tab.run(state), "unclear");
    expect(say, "the focus after Show", await tab.run(startFocus), "Transfer");
    const ring = () =>
      getComputedStyle(document.querySelector(".side--nimiq .side__title > span")!).outlineStyle;
    expect(say, "the ring at the start of the page", await tab.run(ring), "solid");
    await tab.key("Tab");
    const inside = () => document.querySelector("main")!.contains(document.activeElement);
    if (!(await tab.run(inside))) say("Tab does not go on from the start of the page");
  });
  look("list", "no-history", {}, async (tab, say, found) => {
    await act(tab, [["click", "New transfer"]], found);
    await tab.run(settle, 300, 4_000);
    expect(say, "the focus after New transfer", await tab.run(focused), "the field");
  });

  const rows = () =>
    [...document.querySelectorAll("tbody tr")].map((row) =>
      row.querySelector("b")!.textContent!.trim(),
    );
  const focusedRow = () => {
    const row = document.activeElement?.closest("tr");
    return row ? [...row.parentElement!.children].indexOf(row) : null;
  };
  look("list", "T-history", {}, async (tab, say, found) => {
    const before = (await tab.run<string[]>(rows)).length;
    await focus(tab, "Show older", found);
    await tab.key("Enter");
    await tab.run(settle, 150, 3_000);
    const after = (await tab.run<string[]>(rows)).length;
    expect(say, "the rows before and after Show older", [before, after], [11, 12]);
    expect(say, "the row with the focus", await tab.run(focusedRow), before);
  });
  look("list", "T-history", running, async (tab, say, found) => {
    await focus(tab, "Clear finished", found);
    await tab.key("Enter", 1_200);
    expect(say, "kept after one press", (await tab.run<string[]>(kept)).length, 12);
    await threeTicks();
    expect(say, "the question", await tab.run(focused), "Remove them from this browser");
    await tab.key("Enter");
    await tab.run(settle, 150, 3_000);
    // What became of the second one is not known, which only its page explains.
    expect(say, "kept after the second press", await tab.run(kept), ["open", "contested"]);
    expect(say, "the list then", await tab.run(rows), ["12,500 NIM", "300 NIM"]);
    expect(say, "the row with the focus", await tab.run(focusedRow), 0);
  });
  look("list", "T-history", { query: "&storage=full" }, async (tab, say, found) => {
    await act(
      tab,
      [
        ["click", "Clear finished"],
        ["click", "Remove them from this browser"],
      ],
      found,
    );
    const told = (await tab.run<[string[]]>(finding))[0].join();
    if (!told.startsWith("This browser does not let the page store data")) {
      say(`it does not say why the list is not cleared: "${told}"`);
    }
    expect(say, "the rows that are left", (await tab.run<string[]>(rows)).length, 11);
  });
  // The question is taken back, and the next press asks again.
  const REMOVE = "Remove them from this browser";
  for (const by of ["Escape", "Tab", "a click elsewhere", "a change"]) {
    look("list", "T-history", {}, async (tab, say, found) => {
      await focus(tab, "Clear finished", found);
      await tab.key("Enter");
      expect(say, "the question", await tab.run(focused), REMOVE);
      await sleep(AT_REST_MS);
      if (by === "Escape" || by === "Tab") await tab.key(by);
      if (by === "a click elsewhere") await tab.click(5, 795);
      if (by === "a change") {
        // Another tab finds that the open one has arrived.
        await tab.run(() => {
          const key = "nimiq-bridge:preview";
          const records = JSON.parse(localStorage.getItem(key)!) as { status: string }[];
          records.find(({ status }) => status === "open")!.status = "done";
          localStorage.setItem(key, JSON.stringify(records));
          dispatchEvent(new StorageEvent("storage", { key }));
        });
      }
      await tab.run(settle, 150, 3_000);
      const word = () =>
        document.querySelector(".past__clear button")?.textContent?.trim() ?? "no button";
      expect(say, `the button after ${by}`, await tab.run(word), "Clear finished");
      const count = (await tab.run<string[]>(kept)).length;
      expect(say, `how many are kept after ${by}`, count, 12);
      if (by === "Escape") expect(say, "the focus", await tab.run(focused), "Clear finished");
    });
  }
  // It takes a press as soon as it is there.
  look("list", "T-history", {}, async (tab, say, found) => {
    await act(tab, [["click", "Configuration"]], found);
    await sleep(AT_REST_MS);
    const at = await find(tab, "click", "History", found);
    if (!at) return;
    await tab.click(at.x, at.y);
    await tab.run(() => new Promise((done) => requestAnimationFrame(() => done(true))));
    const show = await tab.run<{ x: number; y: number }>(() => {
      const { x, y } = document.querySelector(".row__show:not(.narrow)")!.getBoundingClientRect();
      return { x: x + 8, y: y + 8 };
    });
    await tab.click(show.x, show.y);
    await tab.run(settle, 300, 4_000);
    expect(say, "the page after a quick click on Show", await tab.run(heading), "Transfer");
  });

  /** How far what is said of each transfer, or of each failed one, ends before its "Show". */
  const gaps = (isFailed: boolean) =>
    [...document.querySelectorAll(".row__end")].flatMap((end) => {
      if (!end.querySelector("button")) return [];
      if (isFailed && !end.textContent!.includes("Failed")) return [];
      const show = end.querySelector("button")!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(end.querySelector("p")!);
      const rights = [...range.getClientRects()].map(({ right }) => right);
      return show.width ? [Math.round(show.left - Math.max(...rights))] : [];
    });
  for (const width of [740, 768, 780, 1120, 1280]) {
    look("list", "T-history", { size: { width, height: 800 } }, async (tab, say) => {
      // The short status of the others has the row for itself on desktops.
      const isWide = width >= 1120;
      const found = await tab.run<number[]>(gaps, isWide);
      if (found.length !== (isWide ? 1 : 3) || Math.min(...found) < 16)
        say(`at ${width} the rows end ${found.join()} px before "Show"`);
      const lines = () =>
        [...document.querySelectorAll(".row__end b")].map((one) => one.getClientRects().length);
      const most = Math.max(...(await tab.run<number[]>(lines)));
      expect(say, `at ${width} the most lines that a status has`, most, 1);
    });
  }
  // Both begin as far from the border as the names above them, also where that no longer grows.
  for (const width of [1280, 2240, 2560, 3440]) {
    look("list", "T-history", { size: { width, height: 1080 } }, async (tab, say) => {
      const starts = () => {
        const left = (element: Element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return range.getBoundingClientRect().left;
        };
        const cells = document.querySelectorAll("tbody td:nth-child(4) .cell__title");
        const name = document.querySelector("thead th:nth-child(4)")!;
        const line = left(document.querySelector(".past__burn h2")!);
        return [name, ...cells].map((one) => Math.round(left(one) - line));
      };
      const off = (await tab.run<number[]>(starts)).filter((by) => Math.abs(by) > 1);
      if (off.length) say(`at ${width} the right half is ${off.join(", ")} px off the line`);
    });
  }
  // What is read out, whatever the table is laid out as.
  look("list", "T-history", {}, async (tab, say) => {
    const heads = () =>
      [...document.querySelectorAll("[role=table] [role=columnheader]")].map((head) =>
        head.textContent!.trim(),
      );
    const wanted = ["Nimiq", "Started", "Direction", "Polygon", "Status"];
    expect(say, "the columns", await tab.run(heads), wanted);
    const ways = () =>
      [...document.querySelectorAll("[role=cell] [role=img]")]
        .slice(0, 5)
        .map((sign) => sign.ariaLabel);
    const signs = ["", "", "", ", failed", ", unclear"].map(
      (end, index) => `To ${index === 1 ? "Nimiq" : "Polygon"}${end}`,
    );
    expect(say, "the signs in words", await tab.run(ways), signs);
  });

  // ── Copying ────────────────────────────────────────────────────────

  const ADDRESS = "NQ58 2VXL 9G0K R4TD 7HQ1 EM3B 5YAS C8JN U6PF";
  const EVM_ADDRESS = "0x3aF190c27D4eB8561f0C92Ea64d70B3cA815e29D";
  const copyButtons = () =>
    [...document.querySelectorAll("main button")].map((one) => one.textContent!.trim());
  const copied = () => (window as unknown as { __preview: { copied: string[] } }).__preview.copied;
  look("copy", "T-config", {}, async (tab, say, found) => {
    await act(tab, [["click", "Copy"]], found);
    expect(say, "the buttons after a click", await tab.run(copyButtons), ["Copied", "Copy"]);
    const said = () =>
      [...document.querySelectorAll("[role=status]")].map((one) => one.textContent!.trim());
    expect(say, "what is read out", await tab.run(said), ["Copied", ""]);
    // The first one says "Copied" for now, so this is the second.
    await tab.run(() => document.querySelectorAll<HTMLElement>("main button")[1]!.focus());
    await tab.key("Enter");
    await sleep(1_500);
    expect(say, "the buttons 1.5 s later", await tab.run(copyButtons), ["Copy", "Copy"]);
    expect(say, "the clipboard", await tab.run(copied), [ADDRESS, EVM_ADDRESS]);
  });
  look("copy", "T-config", { query: "&clipboard=refused" }, async (tab, say, found) => {
    await act(tab, [["click", "Copy"]], found);
    const told = () => document.querySelector("[role=alert]")?.textContent?.trim() ?? null;
    const wanted =
      "Your browser did not let the page copy it. Select the address and copy it yourself.";
    expect(say, "what it says if it may not", await tab.run(told), wanted);
    expect(say, "the buttons then", await tab.run(copyButtons), ["Copy", "Copy"]);
  });
  look("copy", "T-config", {}, async (tab, say) => {
    for (const [index, address] of [ADDRESS, EVM_ADDRESS].entries()) {
      const at = await tab.run<{ x: number; y: number }>((nth: number) => {
        const { x, y } = document.querySelectorAll(".address")[nth]!.getBoundingClientRect();
        return { x: x + 30, y: y + 12 };
      }, index);
      await tab.click(at.x, at.y);
      const selected = await tab.run<string>(() => getSelection()!.toString());
      expect(say, "what a click on the address selects", selected, address);
    }
  });

  // ── The oracles ────────────────────────────────────────────────────

  // "Oracle on Ethereum" is the longest name there is.
  for (const width of [740, 1120, 1200, 1280, 1440, 1920]) {
    look("facts", "config-long", { size: { width, height: 800 } }, async (tab, say) => {
      const gaps = () => {
        const textIn = (cell: Element) => {
          const range = document.createRange();
          range.selectNodeContents(cell);
          return [...range.getClientRects()].filter((rect) => rect.width);
        };
        return [...document.querySelectorAll(".facts tr")].map((row) => {
          const ends = textIn(row.querySelector("th")!).map(({ right }) => right);
          const starts = textIn(row.querySelector("td")!).map(({ left }) => left);
          return Math.round(Math.min(...starts) - Math.max(...ends));
        });
      };
      const found = await tab.run<number[]>(gaps);
      if (found.length !== 2 || Math.min(...found) < 12)
        say(`at ${width} the addresses begin ${found.join()} px after the names of the oracles`);
    });
  }

  // ── Refreshing ─────────────────────────────────────────────────────

  /** The button's word, and where it and the text above it are. */
  const refreshing = () => {
    const button = document.querySelector("main button")!;
    const box = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    };
    return [
      button.textContent!.trim(),
      [...document.querySelectorAll("main button, main h3, main p")].map(box),
    ];
  };
  for (const query of ["", "&slow=/api/status"]) {
    look("refresh", "T-trouble", { query }, async (tab, say, found) => {
      if (query) await sleep(1_200);
      const [word, boxes] = await tab.run<[string, number[][]]>(refreshing);
      const asked = await tab.run<number>(timesAsked, "/api/status");
      expect(say, "the button before", word, "Refresh");
      const at = await find(tab, "click", "Refresh", found);
      if (!at) return;
      await tab.click(at.x, at.y);
      await sleep(150);
      expect(say, "while it asks", await tab.run(refreshing), ["Refreshing…", boxes]);
      await tab.click(at.x, at.y);
      await sleep(query ? 1_400 : 700);
      expect(say, "once it has asked", await tab.run(refreshing), ["Refresh", boxes]);
      expect(
        say,
        "how often it asked",
        (await tab.run<number>(timesAsked, "/api/status")) - asked,
        1,
      );
      const read = () =>
        [...document.querySelectorAll("[role=status]")]
          .filter((one) => one.checkVisibility())
          .map((one) => one.textContent!.trim());
      expect(say, "what is read out", await tab.run(read), ["Minting is delayed"]);
    });
  }

  // ── The sign beside "Status" ───────────────────────────────────────

  for (const [state, said] of [
    ["T-status", ": working"],
    ["T-trouble", ": delayed"],
    ["T-attention", ": needs attention"],
    ["status-node-down", ": not reachable"],
    // Both chains are reachable.
    ["status-relayer-down", ": not everything could be checked"],
    ["reading", ": almost ready"],
    ["asking", null],
  ] as const) {
    look("said", state, {}, async (tab, say) => {
      const sign = () =>
        document.querySelector('nav [href="#status"] [role=img]')?.ariaLabel ?? null;
      expect(say, "what is read out after Status", await tab.run(sign), said);
    });
  }

  // ── The border slides for a transfer, and not for a window ─────────

  /** Where the border is, and how often anything has begun to slide. */
  const sliding = () => {
    const page = window as unknown as { __slides?: number };
    if (page.__slides === undefined) {
      page.__slides = 0;
      document.addEventListener("transitionrun", () => {
        page.__slides! += 1;
      });
    }
    const { width } = document.querySelector("[data-shore=nimiq]")!.getBoundingClientRect();
    return [width / window.innerWidth, page.__slides] as const;
  };
  for (const isReduced of [false, true]) {
    look("slide", "B-lock-new", {}, async (tab, say, found) => {
      await tab.reduceMotion(isReduced);
      await tab.run(sliding);
      for (const width of [1400, 1250, 1150, 1130, 1110, 1000, 910, 890, 760, 730, 600, 1280]) {
        await tab.resize({ width, height: 800 }, false);
        await sleep(60);
      }
      const [before, slides] = await tab.run<[number, number]>(sliding);
      expect(say, "how often something slides while the window is dragged", slides, 0);
      expect(say, "the border in the end", before, 0.6);
      const at = await find(tab, "click", "Switch direction", found);
      if (!at) return;
      await tab.click(at.x, at.y);
      await sleep(80);
      const [meanwhile, then] = await tab.run<[number, number]>(sliding);
      const what = `whether the border slides ${isReduced ? "with less motion" : "for a transfer"}`;
      const isBetween = meanwhile < 0.59 && meanwhile > 0.41;
      expect(say, what, [then > 0, isBetween], [!isReduced, !isReduced]);
      await sleep(600);
      const [after] = await tab.run<[number, number]>(sliding);
      expect(say, "the border after that", Math.round(after * 1000), 400);
    });
  }

  // ── Between phones and desktops ────────────────────────────────────

  const TABLET = { width: 768, height: 1024 };
  const SIDEWAYS = { width: 844, height: 390 };
  /** Which of the ways to the parts of the page there are for anybody, and which has the focus. */
  const ways = () => {
    const all = Object.entries({ links: ".top__links", drop: ".top__drop", menu: ".top__menu" });
    const there = all.filter(([, name]) => document.querySelector(name)!.checkVisibility());
    const has = all.find(([, name]) =>
      document.querySelector(name)!.contains(document.activeElement),
    );
    return [there.map(([name]) => name).join(), has?.[0] ?? null];
  };
  const account = "Savings, NQ07 K3TB … T2GY".replace(/(?<!,) /g, "\u00a0");
  const dropped = () => [
    document.querySelector(".top__drop .menu__panel") !== null,
    document.querySelector<HTMLElement>(".top__drop button")!.ariaExpanded,
    location.hash,
    document.activeElement!.ariaLabel ?? document.activeElement!.textContent!.trim(),
  ];
  const go = async (tab: Tab, size: typeof DESKTOP, mobile = false) => {
    await tab.resize(size, mobile);
    await tab.run(settle, 200, 3_000);
  };

  for (const [size, way] of [
    [{ width: 739, height: 900 }, "menu"],
    [{ width: 740, height: 900 }, "drop"],
    [SIDEWAYS, "drop"],
    [{ width: 1119, height: 700 }, "drop"],
    [{ width: 1120, height: 700 }, "links"],
    [{ width: 1440, height: 450 }, "links"],
  ] as const) {
    look("drop", "B-lock-new", { size, steps: [] }, async (tab, say) => {
      expect(say, "the ways to the other parts", await tab.run(ways), [way, null]);
    });
  }
  // By keyboard.
  look("drop", "B-lock-new", { size: TABLET }, async (tab, say, found) => {
    await focus(tab, "Menu", found);
    await tab.key("Enter");
    const open = [true, "true", "#transfer", "Close menu"];
    expect(say, "after Enter on Menu", await tab.run(dropped), open);
    const names: string[] = [];
    for (let times = 0; times < 4; times += 1) {
      await tab.key("Tab");
      names.push(await tab.run<string>(focused));
    }
    expect(say, "the order of Tab", names, ["Transfer", "History", "Status", "Configuration"]);
    const shut = [false, "false", "#transfer", "Menu"];
    await tab.key("Escape");
    expect(say, "after Escape", await tab.run(dropped), shut);
    await tab.key("Enter");
    await tab.key("Enter");
    expect(say, "after Enter on both buttons", await tab.run(dropped), shut);
    await tab.key("Enter");
    for (let times = 0; times < 5; times += 1) await tab.key("Tab");
    const [isOpen] = await tab.run<[boolean]>(dropped);
    expect(say, "whether it stays for who moves on", isOpen, false);
    await focus(tab, "Menu", found);
    await tab.key("Enter");
    for (let times = 0; times < 2; times += 1) await tab.key("Tab");
    await tab.key("Enter");
    await tab.run(settle, 200, 3_000);
    const past = [false, "false", "#history", "Menu"];
    expect(say, "after Enter on another part", await tab.run(dropped), past);
    expect(say, "its heading", await tab.run(heading), "Past transfers");
  });
  // By mouse, and by touch.
  for (const size of [{ width: 1024, height: 768 }, SIDEWAYS]) {
    look("drop", "B-lock-new", { size }, async (tab, say, found) => {
      const press = async (text: string) => {
        await sleep(AT_REST_MS);
        const at = await find(tab, "click", text, found);
        if (at) await (size === SIDEWAYS ? tab.tap(at.x, at.y) : tab.click(at.x, at.y));
        await tab.run(settle, 150, 3_000);
      };
      const isOpen = async () => (await tab.run<[boolean]>(dropped))[0];
      await press("Menu");
      expect(say, "after a press on Menu", await isOpen(), true);
      await press("Close menu");
      expect(say, "after a press on the cross", await isOpen(), false);
      await press("Menu");
      await tab.click(size.width / 4, size.height - 20);
      expect(say, "after a click outside", await isOpen(), false);
      await press("Menu");
      await press("Savings");
      expect(say, "once an account's menu is open", await isOpen(), false);
      expect(say, "which menu is open then", await tab.run(openMenu), account);
      await press("Menu");
      expect(say, "whether the other one is open", await tab.run(openMenu), "");
      const shut = (hash: string) => [false, "false", hash, "Menu"];
      await press("Transfer");
      expect(say, "after the part that is shown", await tab.run(dropped), shut("#transfer"));
      await press("Menu");
      await press("History");
      expect(say, "after another part", await tab.run(dropped), shut("#history"));
      await press("Menu");
      await tab.run(() => history.back());
      await tab.run(settle, 200, 3_000);
      expect(say, "after the browser's way back", await isOpen(), false);
      expect(say, "the part then", await tab.run(heading), "Transfer");
    });
  }
  // The window gets another width while a menu is open.
  for (const [width, way, name] of [
    [1120, "links", "Transfer"],
    [739, "menu", "Menu"],
  ] as const) {
    look("drop", "B-lock-new", { size: TABLET }, async (tab, say, found) => {
      await act(tab, [["click", "Menu"]], found);
      await go(tab, { width: 1119, height: 600 });
      const [stays] = await tab.run<[boolean]>(dropped);
      expect(say, "whether it stays where it has room", stays, true);
      await go(tab, { width, height: 900 });
      const [isOpen] = await tab.run<[boolean]>(dropped);
      expect(say, `whether it stays at ${width} px`, isOpen, false);
      expect(say, "the ways there, and what has the focus", await tab.run(ways), [way, way]);
      expect(say, "which one that is", await tab.run(focused), name);
      await go(tab, TABLET);
      const [again] = await tab.run<[boolean]>(dropped);
      expect(say, "whether it is open again later on", again, false);
    });
  }
  // Nobody who is elsewhere is disturbed.
  look("drop", "B-lock-new", {}, async (tab, say, found) => {
    await act(tab, [["click", "Savings"]], found);
    for (const width of [1119, 900, 740]) await go(tab, { width, height: 800 });
    expect(say, "an account's menu in another window", await tab.run(openMenu), account);
  });

  /** What has been typed and ticked, the caret, and what the page leaves to be scrolled sideways. */
  const typed = () => {
    const field = document.querySelector<HTMLInputElement>("input");
    const tick = document.querySelector<HTMLInputElement>("input[type=checkbox]");
    return [
      field?.value,
      field?.selectionStart,
      document.activeElement === field,
      tick?.checked ?? null,
      document.documentElement.scrollWidth > window.innerWidth,
    ];
  };
  /** The tops of what the window shows one below the other. */
  const places = () =>
    [".side__name", ".side__band", ".side__act", ".top__mark", ".row", ".row + .row"].map(
      (name) => {
        const one = document.querySelector(name);
        return one ? Math.round(one.getBoundingClientRect().top + window.scrollY) : 0;
      },
    );
  for (const state of ["B-lock-new", "H-foreign", "T-history"]) {
    look("drag", state, { size: { width: 1400, height: 900 } }, async (tab, say, found) => {
      if (state === "H-foreign") await act(tab, [["click", "Give up the 25 NIM"]], found);
      await tab.run(
        (hash: string) => {
          const field = document.querySelector<HTMLInputElement>("input")!;
          if (hash) field.value = hash;
          field.focus();
          field.setSelectionRange(2, 2);
        },
        state === "T-history" ? "4f1c8ae2" : "",
      );
      const before = await tab.run<unknown[]>(typed);
      expect(say, "the caret at first", before[1], 2);
      let last = await tab.run<number[]>(places);
      for (let width = 1390; width >= 340; width -= 10) {
        await tab.resize({ width, height: 900 }, false);
        await sleep(30);
        expect(say, `what was typed at ${width} px`, await tab.run(typed), before);
        const now = await tab.run<number[]>(places);
        // Where the layout changes. A line that breaks moves what is below it by its height.
        const jumps = [1110, 890, 730].includes(width)
          ? 0
          : Math.max(...now.map((place, at) => Math.abs(place - last[at]!)));
        if (jumps > 60)
          say(`at ${width} px something jumps by ${jumps} px: ${last.join()} to ${now.join()}`);
        last = now;
      }
    });
  }

  // The same with a window that gets lower, and then is as compact as a phone held sideways.
  for (const width of [844, 1280]) {
    look("drag", "H-foreign", { size: { width, height: 900 } }, async (tab, say, found) => {
      await act(tab, [["click", "Give up the 25 NIM"]], found);
      await tab.run(() => {
        const field = document.querySelector<HTMLInputElement>("#amount")!;
        field.focus();
        field.setSelectionRange(2, 2);
      });
      const before = await tab.run<unknown[]>(typed);
      expect(say, "the caret at first", before[1], 2);
      const band = () => document.querySelector(".number__line")!.getBoundingClientRect().height;
      const high = await tab.run<number>(band);
      let last = await tab.run<number[]>(places);
      for (let height = 890; height >= 340; height -= 10) {
        await tab.resize({ width, height }, false);
        await sleep(30);
        expect(say, `what was typed at ${height} px of height`, await tab.run(typed), before);
        const now = await tab.run<number[]>(places);
        const jump = Math.max(...now.map((place, at) => Math.abs(place - last[at]!)));
        if (height !== 490 && jump > 60)
          say(`at ${height} px of height something jumps by ${jump} px`);
        last = now;
        const isLow = (await tab.run<number>(band)) < high;
        expect(say, `whether the rows are low at ${height} px`, isLow, height < 500);
      }
    });
  }

  // A tablet has the words and the order of a wide page, but is sent to the wallet's app.
  for (const size of [TABLET, DESKTOP]) {
    look("tablet", "F3-none", { size, mobile: true }, async (tab, say) => {
      // As they are seen, from the top.
      const lines = () =>
        [...document.querySelectorAll<HTMLElement>("[data-shore=evm] .side__act :is(a, button, p)")]
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
          .map((one) => one.innerText);
      expect(say, "what stands there without a wallet", await tab.run(lines), [
        "Open in MetaMask",
        "This browser has no EVM wallet. Open this page in your wallet’s app to go on.",
        "Copy link for another wallet",
      ]);
    });
    look("tablet", "B-lock-ready", { size, mobile: true }, async (tab, say) => {
      const text = await tab.run<string>(() => document.querySelector("main")!.innerText);
      for (const words of ["in block 41,208,377", "Minting costs gas."])
        if (!text.includes(words)) say(`it does not say "${words}"`);
    });
  }

  // Nobody loses their place, nor what they were told, by turning a phone.
  for (const [state, button, query] of [
    ["F1-first", "Connect Nimiq Hub", ""],
    ["F1-first", "Connect MetaMask", ""],
    ["F2-several", "Connect Rabby", ""],
    ["F3-none", "Copy link", "&clipboard=refused"],
    ["A3-off", "Connect Nimiq Hub", ""],
    ["off-evm", "Connect MetaMask", ""],
    ["crossing-off", "Connect Nimiq Hub", ""],
    ["crossing-off", "Lock NIM meanwhile", ""],
  ] as const) {
    look("turn", state, { size: PHONE, query }, async (tab, say, found) => {
      await focus(tab, button, found);
      if (query) await tab.key("Enter", 300);
      const told = () => document.querySelector<HTMLElement>("main [role=alert]")?.innerText ?? "";
      const before = [await tab.run(focused), await tab.run(told)];
      if (!String(before[0]).startsWith(button)) say(`the focus at first: not on "${button}"`);
      if (query && !before[1]) say("nothing is told of the link");
      for (const size of [SIDEWAYS, PHONE]) {
        await go(tab, size, true);
        const after = [await tab.run(focused), await tab.run(told)];
        expect(say, `the focus, and what is told, at ${size.width} px`, after, before);
      }
    });
  }
  // Some browsers tell of another size before anything is laid out anew. Nothing may rely on that.
  const early = { size: PHONE, query: "&resize=lost" };
  look("turn", "B-lock-new", { ...early, steps: [] }, async (tab, say, found) => {
    for (const [size, way, next] of [
      [PHONE, "menu", SIDEWAYS],
      [SIDEWAYS, "drop", PHONE],
    ] as const) {
      await go(tab, size, true);
      await act(tab, [["click", "Menu"]], found);
      await go(tab, next, true);
      const open = () =>
        document.querySelector("dialog")!.open || !!document.querySelector(".top__drop nav");
      expect(say, `whether the ${way} stays open`, await tab.run(open), false);
    }
  });

  // A phone has fewer words only where it has one column.
  look("turn", "B-lock-ready", early, async (tab, say) => {
    const words = () => document.querySelector<HTMLElement>(".steps li:nth-child(2)")!.innerText;
    const before = await tab.run<string>(words);
    await go(tab, SIDEWAYS, true);
    const wide = await tab.run<string>(words);
    if (!wide.includes("in block 41,208,377")) say(`a step of a phone held sideways: "${wide}"`);
    await go(tab, PHONE, true);
    expect(say, "the same step once it is turned back", await tab.run(words), before);
  });

  // ── Phones ─────────────────────────────────────────────────────────

  const onPhone = { size: PHONE, steps: [] as Step[] };
  const isMenuOpen = () => document.querySelector("dialog")!.matches(":modal");
  const where = () => [
    document.querySelector("dialog")!.open,
    location.hash,
    document.activeElement!.ariaLabel,
  ];
  const tapOn = async (tab: Tab, text: string, found: Found[]) => {
    await sleep(AT_REST_MS);
    const at = await find(tab, "click", text, found);
    if (at) await tab.tap(at.x, at.y);
    await tab.run(settle, 150, 3_000);
  };

  look("menu", "B-lock-new", onPhone, async (tab, say, found) => {
    await focus(tab, "Menu", found);
    await tab.key("Enter");
    expect(say, "after Enter on Menu", await tab.run(where), [true, "#transfer", "Close menu"]);
    const behind = () => {
      const before = document.activeElement;
      for (const one of document.querySelectorAll<HTMLElement>(
        "main button, main input, .top > :not(dialog)",
      ))
        one.focus();
      return document.activeElement === before;
    };
    expect(say, "what is behind it cannot have the focus", await tab.run(behind), true);
    const names: string[] = [];
    for (let times = 0; times < 8; times += 1) {
      names.push(await tab.run<string>(focused));
      await tab.key("Tab");
    }
    expect(say, "the order of Tab", names, [
      "Close menu",
      "Transfer",
      "History",
      "Status",
      "Configuration",
      "Change",
      "Disconnect",
      "Disconnect",
    ]);
    await tab.key("Escape");
    await tab.run(settle, 150, 3_000);
    expect(say, "after Escape", await tab.run(where), [false, "#transfer", "Menu"]);
    await tab.key("Enter");
    await tab.key("Enter");
    expect(say, "after Enter on both buttons", await tab.run(where), [false, "#transfer", "Menu"]);
  });
  look("menu", "B-lock-new", onPhone, async (tab, say, found) => {
    await tapOn(tab, "Menu", found);
    expect(say, "after a touch on Menu", await tab.run(isMenuOpen), true);
    await tapOn(tab, "Close menu", found);
    expect(say, "after a touch on the cross", await tab.run(where), [false, "#transfer", "Menu"]);
    await tapOn(tab, "Menu", found);
    await tapOn(tab, "Transfer", found);
    expect(say, "after the part that is shown", await tab.run(where), [false, "#transfer", "Menu"]);
    await tapOn(tab, "Menu", found);
    await tapOn(tab, "History", found);
    expect(say, "after another part", await tab.run(where), [false, "#history", "Menu"]);
    expect(say, "its heading", await tab.run(heading), "History");
    await tapOn(tab, "Menu", found);
    await tab.run(() => history.back());
    await tab.run(settle, 200, 3_000);
    expect(say, "after the browser's way back", await tab.run(where), [false, "#transfer", "Menu"]);
  });
  look(
    "menu",
    "B-lock-new",
    { ...onPhone, size: { width: 360, height: 500 } },
    async (tab, say, found) => {
      await tapOn(tab, "Menu", found);
      const scroll = (by: number) => {
        const dialog = document.querySelector("dialog")!;
        dialog.scrollBy(0, by);
        const last = [...dialog.querySelectorAll("button")].at(-1)!.getBoundingClientRect();
        return [dialog.scrollTop > 0, last.bottom <= window.innerHeight, window.scrollY];
      };
      expect(
        say,
        "the menu of a low screen before and after it scrolls",
        [await tab.run(scroll, 0), await tab.run(scroll, 2_000)],
        [
          [false, false, 0],
          [true, true, 0],
        ],
      );
    },
  );
  // The page behind the menu does not move, also if the menu itself has nothing to scroll.
  look("menu", "T-history", onPhone, async (tab, say, found) => {
    const wheel = async () => {
      const turn = { type: "mouseWheel", x: 100, y: 400, deltaX: 0, deltaY: 300 };
      await tab.send("Input.dispatchMouseEvent", turn);
      await sleep(400);
      return tab.run<number>(() => window.scrollY);
    };
    await tapOn(tab, "Menu", found);
    expect(say, "how far the page behind it has scrolled", await wheel(), 0);
    await tapOn(tab, "Close menu", found);
    if (!(await wheel())) say("the page does not scroll once the menu is closed");
  });
  // A phone is turned, or a window made wider: the links are there without the menu then.
  look("menu", "B-lock-new", onPhone, async (tab, say, found) => {
    const wide = { width: 844, height: 390 };
    await tab.resize(wide);
    await tab.run(settle, 200, 3_000);
    expect(say, "the focus of a page whose menu was closed", await tab.run(focused), "nothing");
    await tab.resize(PHONE);
    await tab.run(settle, 200, 3_000);
    await tapOn(tab, "Menu", found);
    await tab.resize({ ...PHONE, height: 500 });
    await tab.run(settle, 200, 3_000);
    expect(say, "whether the menu stays in a lower window", await tab.run(isMenuOpen), true);
    await tab.resize(wide);
    await tab.run(settle, 200, 3_000);
    const then = [false, "#transfer", "Menu"];
    expect(say, "the menu once the phone is turned", await tab.run(where), then);
    expect(say, "what has the focus then", await tab.run(ways), ["drop", "drop"]);
    await tab.resize(PHONE);
    await tab.run(settle, 200, 3_000);
    await tapOn(tab, "Menu", found);
    await tab.resize(DESKTOP, false);
    await tab.run(settle, 200, 3_000);
    expect(say, "the menu in a wide window", await tab.run(isMenuOpen), false);
    expect(say, "what has the focus there", await tab.run(ways), ["links", "links"]);
    expect(say, "which link that is", await tab.run(focused), "Transfer");
  });
  look("menu", "T-history", onPhone, async (tab, say, found) => {
    await tapOn(tab, "Menu", found);
    await tapOn(tab, "Change", found);
    await tab.run(settle, 300, 3_000);
    expect(say, "Change opens the Hub within the click", await tab.run(windows), [true]);
    expect(say, "the page then", await tab.run(where), [false, "#transfer", "Menu"]);
  });
  look("menu", "B-lock-new", onPhone, async (tab, say, found) => {
    await tapOn(tab, "Menu", found);
    await tapOn(tab, "Disconnect", found);
    expect(say, "the focus after Disconnect", await tab.run(focused), "Not connected");
    expect(say, "whether the menu stays", await tab.run(isMenuOpen), true);
    await tab.key("Escape");
    await tab.run(settle, 150, 3_000);
    const text = await tab.run<string>(() => document.querySelector("main")!.innerText);
    if (!text.includes("Connect Nimiq Hub")) say("the page still has the account");
  });

  look("find", "T-history", onPhone, async (tab, say, found) => {
    const searches = () => {
      const button = [...document.querySelectorAll<HTMLElement>("button")].find((one) =>
        one.innerText.startsWith("Find one"),
      )!;
      const field = document.querySelector<HTMLElement>("#find-lock")!;
      const { top, bottom } = field.getBoundingClientRect();
      const isSeen = field.checkVisibility() && top >= 0 && bottom <= window.innerHeight;
      return [button.ariaExpanded, isSeen];
    };
    expect(say, "the searches at first", await tab.run(searches), ["false", false]);
    await tapOn(tab, "Find one by its hash", found);
    expect(say, "the searches then", await tab.run(searches), ["true", true]);
    await act(tab, [["type", `4f1c8ae2 ${inLock}`]], found);
    await tab.key("Enter", 1_200);
    const wrong = "A transaction hash is 64 hex characters.";
    expect(say, "after a hash that is none", await tab.run(finding), [[wrong], "4f1c8ae2", false]);
    await tapOn(tab, "Find one by its hash", found);
    expect(say, "the searches at last", await tab.run(searches), ["false", false]);
  });

  // The largest amount takes two lines before it gets too small to read.
  for (const width of [320, 390]) {
    look("list", "history-long", { ...onPhone, size: { width, height: 740 } }, async (tab, say) => {
      const titles = () =>
        [...document.querySelectorAll<HTMLElement>(".row__title b")].map((title) => {
          let lines = "";
          let bottom = Infinity;
          const texts = document.createTreeWalker(title, NodeFilter.SHOW_TEXT);
          while (texts.nextNode()) {
            const text = texts.currentNode as Text;
            for (let at = 0; at < text.length; at += 1) {
              const range = document.createRange();
              range.setStart(text, at);
              range.setEnd(text, at + 1);
              const line = range.getBoundingClientRect();
              if (line.top >= bottom) lines += "\n";
              bottom = line.top + line.height / 2;
              lines += text.data.charAt(at);
            }
          }
          const size = Number.parseFloat(getComputedStyle(title).fontSize);
          return { size, lines: lines.split("\n") };
        });
      for (const { size, lines } of await tab.run<{ size: number; lines: string[] }[]>(titles)) {
        const right = lines.slice(0, -1).every((line) => line.endsWith(","));
        if (size < 12 || !right)
          say(`at ${width} "${lines.join(" / ")}" has ${size.toFixed(1)} px`);
      }
    });
  }

  // The keyboard comes up, and what is wrong with the amount is told: both can be seen above it.
  for (const [direction, size, rest] of [
    [[], PHONE, { width: 390, height: 400 }],
    [[["click", "Switch direction"]], PHONE, { width: 390, height: 400 }],
    [[], SIDEWAYS, { width: 844, height: 190 }],
  ] as [Step[], typeof PHONE, typeof PHONE][]) {
    const steps = [...direction, ["type", "2,500,000"] as Step];
    look("keyboard", "B-lock-new", { size, steps }, async (tab, say) => {
      const isSeen = (what: string) => {
        const { top, bottom } = document.querySelector(what)!.getBoundingClientRect();
        return top >= 0 && bottom <= window.innerHeight;
      };
      await tab.resize(rest);
      await tab.run(settle, 200, 3_000);
      expect(say, "the field above the keyboard", await tab.run(isSeen, "#amount"), true);
      await tab.key("Enter");
      await tab.run(settle, 200, 3_000);
      expect(say, "the focus", await tab.run(focused), "the field");
      expect(say, "the field with an error", await tab.run(isSeen, "#amount"), true);
      expect(say, "its error", await tab.run(isSeen, "#amount-error"), true);
    });
  }

  // The red line is a white strip, and no name reaches into it.
  for (const state of ["welcome-popup", "W4-gas"]) {
    look("red", state, { size: PHONE, steps: undefined }, async (tab, say) => {
      const gap = () => {
        const red = [...document.querySelectorAll<HTMLElement>(".side__red")].find((one) =>
          one.checkVisibility(),
        )!;
        const top = red.getBoundingClientRect().top;
        // Of the text itself, as a paragraph can have room of its own.
        const texts = document.createTreeWalker(red.parentElement!, NodeFilter.SHOW_TEXT);
        const ends: number[] = [];
        while (texts.nextNode()) {
          if (red.contains(texts.currentNode)) break;
          const range = document.createRange();
          range.selectNodeContents(texts.currentNode);
          ends.push(...[...range.getClientRects()].map((line) => line.bottom));
        }
        return top - Math.max(...ends);
      };
      const px = Math.round(await tab.run<number>(gap));
      if (!(px >= 14)) say(`the red line is ${px} px below what stands above it, not 14 or more`);
    });
  }

  for (const [query, told, button, links] of [
    ["", null, "Copied", 1],
    ["&clipboard=refused", "Your browser did not let the page copy it.", "Copy link", 0],
  ] as const) {
    look("copy", "F3-none", { size: PHONE, query }, async (tab, say, found) => {
      await tapOn(tab, "Copy link for another wallet", found);
      const says = () => [
        document.querySelector<HTMLElement>("main [role=alert]")?.innerText ?? "",
        [...document.querySelectorAll<HTMLElement>("main button")].at(-1)!.innerText,
        (window as unknown as { __preview: { copied: string[] } }).__preview.copied,
      ];
      const [alert, label, copied] = await tab.run<[string, string, string[]]>(says);
      const page = await tab.run<string>(() => `${location.origin}${location.pathname}`);
      if (told ? !alert.startsWith(told) : alert) say(`what is told: "${alert}"`);
      if (!label.startsWith(button)) say(`the button then: "${label}"`);
      expect(say, "what was copied", copied, links ? [page] : []);
      if (told && !alert.includes(page)) say(`the address is not told: "${alert}"`);
    });
  }

  // What is read first stands first: no line of the page begins above the end of the one before.
  const outOfOrder = () => {
    const lines = [
      ...document.querySelectorAll<HTMLElement>("main :is(h1, h2, h3, p, li, button, a)"),
    ]
      .filter((one) => one.checkVisibility() && !one.matches(".unseen, .sign"))
      .filter((one) => !one.querySelector("p, button, a"))
      .map((one) => ({ top: one.getBoundingClientRect().top, text: one.innerText.trim() }));
    return lines.flatMap(({ top, text }, at) => {
      const before = lines[at - 1];
      // "Show" stands beside its transfer, in the middle of it.
      return before && text !== "Show" && before.text !== "Show" && top < before.top - 1
        ? [`"${text}" after "${before.text}"`]
        : [];
    });
  };
  for (const state of Object.keys(STATES)) {
    const { from = 0, do: steps = [], narrow = [] } = STATES[state]!;
    if (from > PHONE.width || state === "W1-waiting") continue;
    look("order", state, { size: PHONE, steps: [...narrow, ...steps] }, async (tab, say) => {
      expect(say, "what is read too early", await tab.run(outOfOrder), []);
    });
  }

  // ── The other bridges ──────────────────────────────────────────────

  // The header lies over both sides, and the menu of the bridges is dark: it has to end on the Nimiq
  // side, also where that side is at its narrowest and the menu at its longest.
  const beforeBorder = () => {
    const side = document.querySelector(".side--nimiq")!.getBoundingClientRect();
    const button = document.querySelector(".top__bridge button")!.getBoundingClientRect();
    return Math.round(side.right - button.right);
  };
  for (const width of [1120, 1160, 1199, 1200, 1239, 1240, 1280, 1440]) {
    const size = { width, height: 800 };
    look("bridges", "S7-bridges-narrow", { size }, async (tab, say) => {
      const room = await tab.run<number>(beforeBorder);
      if (room < 12)
        say(`at ${width} px the menu of the bridges ends ${room} px before the border`);
    });
  }
  // Another bridge is another address, with the part of the page that is shown. The page's own
  // bridge leads nowhere.
  const choices = () =>
    [...document.querySelectorAll(".top__bridge .bridges__choice")].map((one) => [
      one.getAttribute("href"),
      one.getAttribute("aria-current"),
      one.getAttribute("aria-disabled"),
    ]);
  look("bridges", "S1-bridges", {}, async (tab, say) => {
    expect(say, "where the bridges lead", await tab.run(choices), [
      [null, "true", null],
      ["/ethereum-sepolia/#transfer", null, null],
    ]);
  });
  const toHistory: Step[] = [
    ["click", "History"],
    ["click", "Bridge: Polygon Amoy"],
  ];
  look("bridges", "S1-bridges", { steps: toHistory }, async (tab, say) => {
    const leads = (await tab.run<(string | null)[][]>(choices)).map(([href]) => href);
    expect(say, "where the bridges lead from History", leads, [null, "/ethereum-sepolia/#history"]);
  });
  // While a wallet asks, nobody leaves for another bridge: the hash of what it sends could be lost.
  look("bridges", "S8-bridges-asking", {}, async (tab, say) => {
    expect(say, "where the bridges lead while the wallet asks", await tab.run(choices), [
      [null, "true", null],
      [null, null, "true"],
    ]);
  });
  // What another tab does to the transfers of the other bridge is seen here: it ends one, or the
  // user clears everything, which a browser tells without a key.
  const signs = () => [
    document.querySelector(".top__bridge button")!.getAttribute("aria-label"),
    document.querySelector(".top__bridge .top__sign") !== null,
  ];
  const cleared = (key: string | null) => {
    if (key === null) localStorage.clear();
    else localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key }));
  };
  for (const key of ["nimiq-bridge:preview-other", null]) {
    look("bridges", "S4-elsewhere", {}, async (tab, say) => {
      const before = await tab.run(signs);
      await tab.run(cleared, key);
      await sleep(AT_REST_MS);
      expect(
        say,
        `the sign before and after another tab cleared ${key}`,
        [before, await tab.run(signs)],
        [
          ["Bridge: Ethereum Sepolia: 1 open transfer on Polygon Amoy", true],
          ["Bridge: Ethereum Sepolia", false],
        ],
      );
    });
  }
  // The root goes on to a bridge, which is in the address from then on, and is the one that the next
  // visit starts at.
  const landed = () => [location.pathname, localStorage.getItem("nimiq-bridge:last")];
  look("bridges", "S4-elsewhere", { at: "/?state=S4-elsewhere" }, async (tab, say) => {
    const there = [await tab.run(heading), ...(await tab.run<(string | null)[]>(landed))];
    expect(say, "where the root leads", there, [
      "Transfer",
      "/ethereum-sepolia/",
      "ethereum-sepolia",
    ]);
  });

  // ── The start ──────────────────────────────────────────────────────

  for (const config of ["late", "broken"]) {
    // It would also ask again by itself, after 10 s.
    look("start", "B-lock-ready", { query: `&config=${config}` }, async (tab, say, found) => {
      const before = await tab.run(heading);
      await act(tab, [["click", "Refresh"]], found);
      const headings = [before, await tab.run(heading)];
      const wanted = ["The bridge cannot be reached", "Transfer"];
      expect(say, `the headings before and after Refresh (${config})`, headings, wanted);
    });
  }
  // The wallet of the last visit hangs. The Nimiq side and the transfers do not wait for it.
  look("start", "B-lock-crossing", { query: "&accounts=never" }, async (tab, say) => {
    const asked = () => tab.run<number>(timesAsked, "/api/locks/");
    const before = await asked();
    await tab.run(() => document.dispatchEvent(new Event("visibilitychange")));
    await tab.run(settle, 150, 3_000);
    if ((await asked()) <= before) say("a transfer is not followed while the EVM wallet hangs");
    const nimiq = () => document.querySelector<HTMLElement>("[data-shore=nimiq]")!.innerText;
    if (!(await tab.run<string>(nimiq)).includes("35,750.5 NIM")) say("no balance of the NIM");
    const buttons = () =>
      [...document.querySelectorAll<HTMLElement>("main [data-shore=evm] button")]
        .filter((one) => one.checkVisibility())
        .map((one) => one.innerText.trim());
    if (!(await tab.run<string[]>(buttons)).includes("Connect MetaMask")) {
      say("the wallet cannot be asked again");
    }
  });
  // One that takes its time, as after the browser was started, is not told to connect meanwhile.
  look("start", "B-lock-ready", { query: "&accounts=250" }, async (tab, say) => {
    const had = () =>
      (window as unknown as { __preview: { buttons: string[] } }).__preview.buttons.filter(
        (one) => one.startsWith("Connect") || one === "Mint wNIM",
      );
    expect(say, "the buttons that stood there", await tab.run(had), ["Mint wNIM"]);
  });
  look("start", "B-lock-ready", { query: "&storage=forbidden" }, async (tab, say) => {
    const wanted = "This browser does not let the page store anything";
    expect(say, "the heading without storage", await tab.run(heading), wanted);
    const text = await tab.run<string>(() => document.body.textContent!);
    if (!text.includes("Allow storage for this site")) say("it does not say what to do");
  });

  const results: Result[] = [];
  const worker = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) results.push(await job());
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return results.sort((a, b) => a.state.localeCompare(b.state));
}
