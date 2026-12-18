// Chrome through its DevTools protocol, with Node's own WebSocket, and the server that serves the
// page. Only what this started is stopped, also after an error or Ctrl-C.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PROJECT = join(HERE, "..", "..");

const children = new Set<ChildProcess>();
const directories = new Set<string>();

/** Stop what was started. Safe to call twice. */
export function cleanUp() {
  for (const child of children) {
    // Each leads a group of its own, which is Chrome and what it started.
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      // It is gone.
    }
  }
  children.clear();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
}

process.on("exit", cleanUp);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    cleanUp();
    process.exit(130);
  });
}

function start(command: string, args: string[]) {
  const child = spawn(command, args, {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  return child;
}

/** The first match of `pattern` in what `child` writes, or an error when it ends first. */
function firstLine(child: ChildProcess, pattern: RegExp, what: string) {
  return new Promise<RegExpMatchArray>((resolve, reject) => {
    let text = "";
    const read = (chunk: Buffer) => {
      text += chunk;
      const match = text.match(pattern);
      if (match) resolve(match);
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.on("exit", (code) => reject(new Error(`${what} ended with ${code}:\n${text}`)));
    setTimeout(() => reject(new Error(`${what} did not start in 30 s:\n${text}`)), 30_000);
  });
}

/** `serve.py`, on a free port of 127.0.0.1. Returns its address, without a slash at the end. */
export async function startServer(): Promise<string> {
  const venv = join(PROJECT, "..", "venv", "bin", "python");
  const python = process.env.PYTHON ?? (existsSync(venv) ? venv : "python3");
  const child = start(python, [join(HERE, "serve.py"), "--port", "0"]);
  const [, address] = await firstLine(
    child,
    /listening on (http:\/\/127\.0\.0\.1:\d+)\//,
    "serve.py",
  );
  return address!;
}

type Handler = (method: string, params: Record<string, unknown>) => void;

export class Browser {
  #socket: WebSocket;
  #next = 0;
  #waiting = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  #handlers = new Map<string, Handler>();
  agent = "";

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.id) {
        const waiting = this.#waiting.get(message.id);
        this.#waiting.delete(message.id);
        if (message.error) waiting?.reject(new Error(`${message.error.message}`));
        else waiting?.resolve(message.result);
      } else {
        this.#handlers.get(message.sessionId ?? "")?.(message.method, message.params);
      }
    };
  }

  static async launch() {
    const profile = mkdtempSync(join(tmpdir(), "preview-chrome-"));
    directories.add(profile);
    const chrome = start(process.env.CHROME ?? "google-chrome", [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--mute-audio",
      "--disable-gpu",
      "--disable-lcd-text",
      "--disable-partial-raster",
      "--lang=en-US",
      "--force-color-profile=srgb",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "about:blank",
    ]);
    const [url] = await firstLine(
      chrome,
      /ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+/,
      "Chrome",
    );
    const socket = new WebSocket(url!);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error("Chrome's DevTools socket did not open"));
    });
    const browser = new Browser(socket);
    const { userAgent } = (await browser.send("Browser.getVersion")) as { userAgent: string };
    browser.agent = userAgent;
    return browser;
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
    return new Promise<unknown>((resolve, reject) => {
      const id = ++this.#next;
      this.#waiting.set(id, { resolve, reject });
      this.#socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  onSession(sessionId: string, handler: Handler) {
    this.#handlers.set(sessionId, handler);
  }

  /** A page of its own, in a browser context of its own: no storage is shared with another. */
  async open(): Promise<Tab> {
    const { browserContextId } = (await this.send("Target.createBrowserContext")) as {
      browserContextId: string;
    };
    const { targetId } = (await this.send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    })) as { targetId: string };
    const { sessionId } = (await this.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    })) as {
      sessionId: string;
    };
    return new Tab(this, sessionId, browserContextId);
  }

  close() {
    this.#socket.close();
    cleanUp();
  }
}

/** What went wrong in a page, as a user would see it in the console. */
export interface Problem {
  rule: "console-error" | "csp" | "dialog";
  text: string;
}

export class Tab {
  problems: Problem[] = [];
  #browser: Browser;
  #session: string;
  #context: string;
  #loaded: (() => void) | null = null;

  constructor(browser: Browser, session: string, context: string) {
    this.#browser = browser;
    this.#session = session;
    this.#context = context;
    browser.onSession(session, (method, params) => this.#event(method, params));
  }

  async prepare(size: { width: number; height: number }, mobile: boolean) {
    await Promise.all(["Page", "Runtime", "Log"].map((domain) => this.send(`${domain}.enable`)));
    await this.send("Emulation.setDeviceMetricsOverride", {
      ...size,
      deviceScaleFactor: 1,
      mobile,
    });
    // A phone is a phone by its user agent, as the page tells them apart that way.
    const version = this.#browser.agent.match(/Chrome\/\S+/)?.[0] ?? "Chrome/130.0.0.0";
    await this.send("Emulation.setUserAgentOverride", {
      userAgent: mobile
        ? `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) ${version} Mobile Safari/537.36`
        : this.#browser.agent,
      acceptLanguage: "en-US",
    });
    // Texts and dates do not depend on the machine's language or zone.
    await this.send("Emulation.setLocaleOverride", { locale: "en-US" });
    await this.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
    await this.reduceMotion(true);
  }

  /** Whether the user has asked their system for less motion. */
  async reduceMotion(on: boolean) {
    const value = on ? "reduce" : "no-preference";
    await this.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value }],
    });
  }

  send(method: string, params: Record<string, unknown> = {}) {
    return this.#browser.send(method, params, this.#session);
  }

  #event(method: string, params: Record<string, unknown>) {
    const say = (value: unknown) =>
      typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    const text = (value: unknown) => say(value).replace(/\s+/g, " ").slice(0, 300);
    if (method === "Page.loadEventFired") this.#loaded?.();
    if (method === "Page.javascriptDialogOpening") {
      this.problems.push({
        rule: "dialog",
        text: `the page opened a dialog: ${text(params.message)}`,
      });
      void this.send("Page.handleJavaScriptDialog", { accept: true });
    } else if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails as {
        text?: string;
        exception?: { description?: string };
      };
      this.problems.push({
        rule: "console-error",
        text: text(details.exception?.description ?? details.text),
      });
    } else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
      const args = params.args as { value?: unknown; description?: string }[];
      this.problems.push({
        rule: "console-error",
        text: text(args.map((arg) => say(arg.value ?? arg.description)).join(" ")),
      });
    } else if (method === "Log.entryAdded") {
      const entry = params.entry as { level: string; source: string; text: string; url?: string };
      if (entry.level !== "error") return;
      const csp = entry.source === "security" || /content security policy/i.test(entry.text);
      this.problems.push({
        rule: csp ? "csp" : "console-error",
        text: text(entry.url ? `${entry.text} (${entry.url})` : entry.text),
      });
    }
  }

  async goto(url: string) {
    const loaded = new Promise<void>((resolve, reject) => {
      this.#loaded = resolve;
      setTimeout(() => reject(new Error(`${url} did not load in 30 s`)), 30_000);
    });
    await this.send("Page.navigate", { url });
    await loaded;
  }

  /** Run `fn` in the page, with the arguments it takes, which must be JSON. */
  async run<T>(fn: (...args: never[]) => unknown, ...args: unknown[]): Promise<T> {
    const answer = (await this.send("Runtime.evaluate", {
      expression: `(${fn.toString()})(${args.map((arg) => JSON.stringify(arg)).join(",")})`,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result: { value: T };
      exceptionDetails?: { exception?: { description?: string }; text: string };
    };
    if (answer.exceptionDetails) {
      throw new Error(
        answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text,
      );
    }
    return answer.result.value;
  }

  /** `count` is 2 for the second half of a double click. */
  async click(x: number, y: number, count = 1) {
    await this.press(x, y, count);
    await this.release(x, y, count);
  }

  /** The first half of a click. */
  async press(x: number, y: number, count = 1) {
    for (const type of ["mouseMoved", "mousePressed"]) await this.#mouse(type, x, y, count);
  }

  async release(x: number, y: number, count = 1) {
    await this.#mouse("mouseReleased", x, y, count);
  }

  async #mouse(type: string, x: number, y: number, clickCount: number) {
    await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
  }

  /** A finger, for a short moment. */
  async tap(x: number, y: number) {
    await this.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const touch = (type: string, touchPoints: { x: number; y: number }[]) =>
      this.send("Input.dispatchTouchEvent", { type, touchPoints });
    await touch("touchStart", [{ x, y }]);
    await touch("touchEnd", []);
  }

  /** Make the window another size, as the keyboard of a phone does, or who drags its corner. */
  async resize(size: { width: number; height: number }, mobile = true) {
    const how = { ...size, deviceScaleFactor: 1, mobile };
    await this.send("Emulation.setDeviceMetricsOverride", how);
  }

  /** Press a key, hold it for `ms` while the keyboard repeats it, and let it go. */
  async key(key: "Enter" | "Tab" | "Escape", ms = 0) {
    const windowsVirtualKeyCode = { Enter: 13, Tab: 9, Escape: 27 }[key];
    const text = key === "Enter" ? "\r" : undefined;
    const event = { key, code: key, windowsVirtualKeyCode };
    const down = (autoRepeat: boolean) =>
      this.send("Input.dispatchKeyEvent", { type: "keyDown", ...event, text, autoRepeat });
    const started = Date.now();
    await down(false);
    for (let wait = 250; Date.now() - started + wait < ms; wait = 33) {
      await new Promise((resolve) => setTimeout(resolve, wait));
      await down(true);
    }
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  }

  async type(text: string) {
    await this.send("Input.insertText", { text });
  }

  /**
   * The whole page, as a PNG, as tall as it is up to 6,000 px. Without the caret, which blinks, so
   * that two pictures of the same page are equal.
   */
  async picture(width: number): Promise<Buffer> {
    await this.run(() => {
      const { activeElement: focused } = document;
      if (focused instanceof HTMLInputElement) focused.style.caretColor = "transparent";
    });
    // Two frames, so that what was last drawn is what is captured.
    await this.run(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
        ),
    );
    const height = await this.run<number>(() => document.documentElement.scrollHeight);
    const { data } = (await this.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height: Math.min(height, 6_000), scale: 1 },
    })) as { data: string };
    return Buffer.from(data, "base64");
  }

  async close() {
    await this.#browser.send("Target.disposeBrowserContext", { browserContextId: this.#context });
  }
}
