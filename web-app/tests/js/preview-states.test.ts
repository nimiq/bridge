// Every state of the preview, through the page's own view functions, against what it is expected
// to say. See tests/preview/expected.ts.

import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { EXPECTED } from "../preview/expected.ts";
import { render } from "../preview/model.ts";
import { STATES } from "../preview/states.ts";

const flat = (text: string) => text.replace(/\s+/g, "");

/** Whether `line` is, in whole or in pieces, what the view says. */
function covered(line: string, texts: string[]) {
  const wanted = flat(line);
  const said = texts.map(flat);
  if (said.some((text) => text.includes(wanted))) return true;
  let rest = wanted;
  for (const text of [...said].sort((a, b) => b.length - a.length)) {
    if (text && rest.includes(text)) rest = rest.replace(text, "");
  }
  return rest === "";
}

type Locale = (this: Date, locales?: unknown, options?: Intl.DateTimeFormatOptions) => string;
const methods = ["toLocaleTimeString", "toLocaleDateString", "toLocaleString"] as const;
const originals = methods.map((method) => Date.prototype[method] as unknown as Locale);

// The check runs in en-US and UTC, whatever this machine has.
beforeAll(() => {
  process.env.TZ = "UTC";
  methods.forEach((method, index) => {
    (Date.prototype as unknown as Record<string, Locale>)[method] = function (_, options) {
      return originals[index]!.call(this, "en-US", { timeZone: "UTC", ...options });
    };
  });
});
afterAll(() => {
  methods.forEach((method, index) => {
    (Date.prototype as unknown as Record<string, Locale>)[method] = originals[index]!;
  });
});

describe("every state says what is expected", () => {
  test("each state has an expectation, and each expectation a state", () => {
    const without = Object.keys(STATES).filter((name) => !(name in EXPECTED));
    expect(without).toEqual([]);
    expect(Object.keys(EXPECTED).filter((name) => !(name in STATES))).toEqual([]);
  });

  for (const [name, expected] of Object.entries(EXPECTED)) {
    test(name, () => {
      const shown = render(name);
      expect(shown.view).toBe(expected.view);
      const missing = expected.texts.filter((line) => !covered(line, shown.texts));
      expect(missing, `the view says: ${shown.texts.join(" | ")}`).toEqual([]);
    });
  }
});
