// What the page's own view functions make of a state, without a browser: the stored records, with
// what the stand-in server says of them the first time, and what the steps enter, go through
// `transferView`, `historyView` and `statusView`. Used to compare the states with the canvas (see
// `tests/js/preview-states.test.ts`), so that a state or a text that drifts is noticed.

import { historyView } from "../../frontend/src/history-view.ts";
import { applyState, stampSteps } from "../../frontend/src/progress.ts";
import { ASKING, statusView } from "../../frontend/src/status-view.ts";
import type { BurnState, LockState, TransferRecord } from "../../frontend/src/types.ts";
import { type Input, type Problem, type Shore, transferView } from "../../frontend/src/view.ts";
import { timeBetween } from "../../frontend/src/view-record.ts";
import { CLOCK, type Rec, resolve, type Resolved, STATES } from "./states.ts";

const EVM = "0x7c4E2b90D15fA3886C0e47B1d92F6a35E8c091aB";

/** The records as the page has them after its first look at the chains. */
function afterFirstAnswer(records: Rec[]) {
  return records.map(({ answer, ...record }): TransferRecord => {
    const stored: TransferRecord = {
      ...record,
      created_at: CLOCK + record.created_at,
      finished_at: record.finished_at == null ? record.finished_at : CLOCK + record.finished_at,
      state_at: record.state_at == null ? undefined : CLOCK + record.state_at,
      redeem: record.redeem && { ...record.redeem, sent_at: CLOCK + record.redeem.sent_at },
      times: Object.fromEntries(
        Object.entries(record.times ?? {}).map(([step, time]) => [step, CLOCK + time]),
      ),
    };
    if (stored.status !== "open" || !stored.hash) return stored;
    const said: LockState | BurnState = { ...(stored.state ?? { phase: "unknown" }), ...answer } as
      | LockState
      | BurnState;
    // A mint that was sent is not in a block yet; a release is on Nimiq, which says nothing.
    const redeemPhase = stored.redeem ? (stored.kind === "lock" ? "pending" : "unknown") : null;
    const next = { ...stored, ...applyState(stored, said, redeemPhase, CLOCK) };
    return { ...next, times: stampSteps(next, CLOCK) };
  });
}

/**
 * What the steps leave in the store: a burn whose wallet was busy may have been sent, so it stays,
 * without its hash. Nothing else is kept: a lock is stored once it is signed, and a burn is taken
 * out again if its wallet declined or failed before it could have sent it.
 */
function afterSteps(state: Resolved, records: TransferRecord[]): TransferRecord[] {
  const { amount, pressed } = steps(state);
  const wallet = state.wallets.find((item) => item.id === state.session.wallet);
  if (pressed !== "burn" || wallet?.fails !== "busy" || !state.session.nimiq) return records;
  return [
    {
      id: "burn-by-the-steps",
      kind: "burn",
      status: "open",
      created_at: CLOCK,
      times: { burn_sign: CLOCK },
      nimiq: state.session.nimiq.address,
      evm: wallet.account ?? EVM,
      hash: null,
      nonce: 5,
      amount_luna: Math.round(Number(amount.replace(/,/g, "")) * 1e5),
      wallet: wallet.name,
    },
    ...records,
  ];
}

/** What the user did in the steps: which direction, what is typed, whether the button was pressed. */
function steps(state: Resolved) {
  const typed = state.do.filter(([kind]) => kind === "type").at(-1)?.[1];
  const burning = state.do.some(([kind, text]) => kind === "click" && text === "Switch direction");
  const pressed = state.do.find(([kind, text]) => kind === "click" && /^(Lock|Burn) /.test(text));
  const isConnecting = state.do.some(([, text]) => text === "Connect Nimiq Hub");
  const isSwitching = state.do.some(([, text]) => text.startsWith("Switch to "));
  return {
    amount: typed?.split(" into ")[0] ?? "",
    direction: burning ? ("burn" as const) : ("lock" as const),
    pressed: pressed?.[1].startsWith("Burn")
      ? ("burn" as const)
      : pressed
        ? ("lock" as const)
        : isConnecting
          ? ("connect-nimiq" as const)
          : isSwitching
            ? ("switch-evm" as const)
            : null,
  };
}

function problemOf(
  state: Resolved,
  during: "lock" | "burn" | "connect-nimiq" | "switch-evm",
): Problem | null {
  const code = (
    state.hub === "closes"
      ? ["hub-closed", "You canceled the Nimiq Hub before signing."]
      : state.hub === "blocked"
        ? ["hub-blocked", "The browser blocked the Nimiq Hub's window. Allow popups for this page."]
        : state.wallets.some((wallet) => wallet.chain !== undefined)
          ? [
              "evm-network",
              `Switch your EVM wallet to ${state.config.evm.label} (chain ${state.config.evm.chain_id}) and try again.`,
            ]
          : state.wallets.some((wallet) => wallet.fails === "declined")
            ? ["evm-declined", "You declined it in your EVM wallet."]
            : state.wallets.some((wallet) => wallet.fails === "busy")
              ? ["evm-busy", "Your EVM wallet is already asking you something. Open it to answer."]
              : null
  ) as [Problem["code"], string] | null;
  // A wallet that was busy may have sent it all the same.
  return code
    ? { during, code: code[0], message: code[1], maybeSent: code[0] === "evm-busy" }
    : null;
}

const shoreTexts = (shore: Shore, now: number) => [
  shore.account && shore.account.text,
  shore.account && shore.account.balance,
  shore.account && shore.account.hint,
  shore.account === null ? "Not connected" : null,
  shore.number.label,
  shore.number.text,
  shore.number.error?.text,
  shore.summary?.title,
  shore.summary?.account,
  shore.summary?.text,
  shore.heading,
  shore.strong,
  ...shore.texts,
  shore.check?.label,
  ...shore.buttons.map((button) => button.label),
  ...shore.steps.map(
    (step) =>
      `${step.label}${step.detail ? ` ${step.detail}` : ""} ${step.from === null ? "" : (timeBetween(step.from, step.to ?? now) ?? "")}`,
  ),
];

/** What a state shows of itself, as strings, and the name of its view. */
export interface Rendered {
  /** The `state` of the Transfer page's view, or the page: "history", "status", "config". */
  view: string;
  texts: string[];
}

export function render(name: string): Rendered {
  const state = resolve(STATES[name]!);
  if (state.view === "config") return { view: "config", texts: [] };
  const status = state.status === "waits" ? ASKING : statusView(state.status, state.config);
  if (state.view === "status") {
    return {
      view: "status",
      texts: [
        status.heading,
        status.text,
        status.nimiq.word,
        status.nimiq.head,
        status.evm.word,
        status.evm.head,
        status.left.number,
        status.left.word,
        status.right.number,
        status.right.word,
      ],
    };
  }
  const records = afterSteps(state, afterFirstAnswer(state.records));
  if (state.view === "history") {
    const view = historyView(records, state.config, 10, CLOCK);
    return {
      view: "history",
      texts: [
        ...view.rows.flatMap((row) => [
          row.nimiq.title,
          row.nimiq.text,
          row.nimiq.hash?.short,
          row.when,
          row.took,
          row.evm.title,
          row.evm.text,
          row.evm.hash?.short,
          row.way,
          row.status,
          row.note,
          row.show === "always" ? "Show" : null,
        ]),
        view.more ? "Show older" : null,
      ].filter((text): text is string => Boolean(text)),
    };
  }
  const connected = state.wallets.find((wallet) => wallet.id === state.session.wallet);
  const session = {
    nimiq: state.session.nimiq,
    evm: connected ? (connected.account ?? EVM) : null,
    walletName: connected?.name ?? null,
    wrongNetwork: connected
      ? (connected.chain ?? state.config.evm.chain_id) !== state.config.evm.chain_id
      : false,
  };
  const { amount, direction, pressed } = steps(state);
  // As the page starts: the newest transfer that was open is the one on show.
  const newest = state.records
    .filter((record) => record.status === "open")
    .map((record) => ({ ...record, created_at: CLOCK + record.created_at }))
    .sort((a, b) => b.created_at - a.created_at)[0];
  const shown =
    records.find((record) => record.id === "burn-by-the-steps") ??
    (newest && records.find((record) => record.id === newest.id));
  const balances = {
    ...(session.nimiq && { nim_luna: state.balances.nim_luna }),
    ...(session.evm && {
      evm: session.evm,
      wnim_luna: state.balances.wnim_luna,
      native_wei: state.balances.native_wei,
    }),
  };
  const input: Input = {
    config: state.config,
    session,
    balances,
    welcomed: state.session.welcomed ?? false,
    wallets: state.wallets.map(({ id, name }) => ({ id, name })),
    mobile: false,
    phone: false,
    page: "https://bridge.example/",
    direction,
    amount,
    touched: pressed === "lock" || pressed === "burn",
    accepted: [],
    selected: shown ?? null,
    records,
    foreign: state.foreign,
    busy: state.hub === "waits" && pressed ? { during: pressed } : null,
    problem: pressed ? problemOf(state, pressed) : null,
    faucet: null,
    health: status.level && { level: status.level, reading: status.reading },
    now: CLOCK,
  };
  const view = transferView(input);
  const texts = [
    view.border.label,
    ...shoreTexts(view.nimiq, CLOCK),
    ...shoreTexts(view.evm, CLOCK),
    ...view.strips.flatMap((strip) => [
      strip.nimiq.title,
      strip.nimiq.text,
      strip.evm.title,
      strip.evm.text,
      strip.label,
    ]),
  ].filter((text): text is string => Boolean(text));
  return { view: view.state, texts };
}

/**
 * What the page keeps in the browser after the steps, in short: kind, status and whether the
 * transfer has a hash, for each record, sorted. `check.ts` compares it with what the browser has.
 */
export function expectedRecords(name: string): string[] {
  const state = resolve(STATES[name]!);
  return afterSteps(state, afterFirstAnswer(state.records))
    .map((record) => `${record.kind}:${record.status}:${record.hash ? "hash" : "no hash"}`)
    .sort();
}
