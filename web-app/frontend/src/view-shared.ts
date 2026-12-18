// What both halves of the Transfer page need: what is wrong, who is connected, what an amount may
// be, and the transfers that stand in the way of a new one.

import { evmBalance, lunaToNim, parseNim, shortAddress } from "./format.ts";
import { openTransfer, otherWay } from "./store.ts";
import type { Chain, Kind, Session, Transfer, TransferRecord } from "./types.ts";
import {
  answerWords,
  ASKED,
  needsNetwork,
  NO_NAME,
  otherNetwork,
  SEE_WHY,
  sentences,
  switchIn,
  switchTo,
  waitingFor,
  WORDS,
  type Names,
  type Trouble,
} from "./view-words.ts";
import type { Button, Input, Problem, Shore, ShoreNumber, Strip } from "./view.ts";

// ── What is wrong ──────────────────────────────────────────────────────

/**
 * Whether the page tells a problem while it shows the record `here`, or null if none. One about a
 * record is told there. If that is gone, as that of a burn which the wallet declined, it is told
 * before the next transfer.
 */
export function isToldAt(
  { id }: Problem,
  here: string | null,
  records: Pick<TransferRecord, "id">[],
): boolean {
  if (id === undefined) return true;
  return here === null ? !records.some((record) => record.id === id) : here === id;
}

/** What went wrong when a wallet was asked, in words, and the side on which it was asked. */
export function answerTo(input: Input): (Trouble & { at: Chain }) | null {
  const { problem, phone, direction } = input;
  // A dismissal that failed is only told where its button stands, as view-record.ts knows.
  if (!problem || problem.during === "dismiss") return null;
  const at = ASKED[problem.during].at ?? WORDS[direction].received;
  return { at, ...answerWords(problem, namesOf(input), phone) };
}

/** What is wrong on a side. There is only one red line, and what did not get it goes below. */
export interface Wrong {
  redLine: ShoreNumber["error"];
  /** Come first below the button. */
  lines: string[];
  troubles: (Trouble | null)[];
}

/**
 * The texts below the button: the lines, then each trouble's text, with its own line in front
 * unless that is the red one. `otherwise` stands there if no trouble has anything to say.
 */
export function tell(
  { redLine, lines, troubles }: Wrong,
  otherwise: string[],
): Pick<Shore, "strong" | "texts"> {
  const told = troubles.filter((trouble) => trouble !== null);
  const texts = told.flatMap(({ error, strong, text }) => [
    ...(error && error !== redLine?.text ? [`${error}.`] : []),
    sentences(strong, text),
  ]);
  const first = told[0];
  // Only what is read first can start in bold; elsewhere it stays in its sentence.
  if (!lines.length && first?.strong && first.error === null) {
    return { strong: first.strong, texts: [first.text, ...texts.slice(1)] };
  }
  return { strong: null, texts: [...lines, ...(texts.length ? texts : otherwise)] };
}

/** The EVM wallet is on another network: nothing can be sent on that side until it switches. */
export function otherNetworkOn(input: Input, chain: Chain): Trouble | null {
  if (chain !== "evm" || !input.session.evm || !input.session.wrongNetwork) return null;
  const names = namesOf(input);
  return { error: otherNetwork(names.wallet), strong: null, text: needsNetwork(names) };
}

/** The button that asks the EVM wallet to switch, where it is on another network. */
export function switchButtons(input: Input, chain: Chain): Button[] {
  if (!otherNetworkOn(input, chain)) return [];
  return input.busy?.during === "switch-evm"
    ? [{ label: waitingFor("evm", namesOf(input)), look: "waiting", does: null }]
    : [{ label: switchTo(namesOf(input)), look: "go", does: "switch-evm" }];
}

export const red = (text: string | null | undefined): ShoreNumber["error"] =>
  text ? { text, link: null } : null;

export const seeWhy = (text: string): ShoreNumber["error"] => ({
  text: `${text} ${SEE_WHY}`,
  link: "status",
});

// ── Accounts, amounts and other transfers ──────────────────────────────

/** What the texts call the EVM chain, its coin and the user's wallet there. */
export const namesOf = ({ config, session }: Input): Names => ({
  evm: config.evm.short_label,
  gas: config.evm.native_symbol,
  wallet: (session.evm && session.walletName) || NO_NAME,
});

const named = (name: string | null, address: string) => (name ? `${name}, ${address}` : address);

/** Where an empty Nimiq account gets NIM: from the faucet, else in the Nimiq Wallet. */
function topUpOf({ faucet, config }: Input): NonNullable<Shore["account"]>["topUp"] | null {
  if (faucet === "asking") return { text: "Getting free NIM from the faucet…", href: null };
  const wallet = config.nimiq.wallet_url;
  if (faucet === "failed" && wallet) return { text: "Get NIM in the Nimiq Wallet", href: wallet };
  return null;
}

export function accountOn(chain: Chain, input: Input): Shore["account"] {
  const { session, balances, config } = input;
  if (chain === "nimiq") {
    if (!session.nimiq) return null;
    const { address, label } = session.nimiq;
    const held = balances.nim_luna;
    const topUp = held === 0 ? topUpOf(input) : null;
    return {
      name: label || null,
      address: shortAddress(address),
      text: named(label, shortAddress(address)),
      title: named(label, address),
      balance: held == null ? "" : lunaToNim(held),
      hint: null,
      ...(topUp && { topUp }),
    };
  }
  if (!session.evm) return null;
  return {
    name: session.walletName || null,
    address: shortAddress(session.evm),
    text: named(session.walletName, shortAddress(session.evm)),
    title: named(session.walletName, session.evm),
    balance: evmBalance(balances, config.evm.native_symbol),
    hint: switchIn(session.walletName || NO_NAME),
  };
}

/** Whether the EVM account has nothing to pay gas with. An unknown balance is no reason to warn. */
export const hasNoGas = ({ session, balances }: Input) =>
  session.evm != null && balances.native_wei != null && BigInt(balances.native_wei) === 0n;

/** What is wrong with an amount that is too large: no more typing puts it right. */
function tooMuch(input: Input, luna: bigint): string | null {
  const { config, session, balances, direction } = input;
  const { sentUnit: unit } = WORDS[direction];
  const { max_amount_luna: max } = config;
  if (luna > BigInt(max)) return `The largest amount is ${lunaToNim(max, unit)}.`;
  // What is left of an account that is no longer connected does not count.
  const held =
    direction === "lock" ? session.nimiq && balances.nim_luna : session.evm && balances.wnim_luna;
  if (typeof held === "number" && luna > BigInt(held)) return `You have ${lunaToNim(held, unit)}.`;
  return null;
}

/** What is wrong with the amount, whether it may show already or not. */
export function amountError(input: Input): string | null {
  const luna = parseNim(input.amount);
  if (luna === null) return "Enter an amount with up to 5 decimals.";
  // Below the smallest amount, a balance that is smaller still is what matters.
  const { min_amount_luna: min } = input.config;
  const { sentUnit: unit } = WORDS[input.direction];
  return (
    tooMuch(input, luna) ??
    (luna < BigInt(min) ? `The smallest amount is ${lunaToNim(min, unit)}.` : null)
  );
}

/**
 * What is wrong with the amount that shows now. Too much shows while it is typed; the rest waits
 * until the user leaves the field or presses the button, as it may be an amount half typed.
 */
export function shownAmountError(input: Input): string | null {
  if (input.touched) return amountError(input);
  const luna = parseNim(input.amount);
  return luna === null ? null : tooMuch(input, luna);
}

/** The open transfer that stands in the way of a new one in `direction`: it has its number. */
export function openIn(
  direction: Kind,
  records: TransferRecord[],
  session: Session,
): string | null {
  const destination = direction === "lock" ? session.evm : session.nimiq?.address;
  if (!destination) return null;
  return openTransfer(records, direction, destination)?.id ?? null;
}

/** The strangers' transfers that carry the number of the user's next one of `kind`. */
export const inQuestion = (kind: Kind, foreign: Transfer[]) =>
  foreign.filter((transfer) => transfer.kind === kind && transfer.next);

/**
 * Strangers' transfers that a new one of `kind` would cost the user, the largest first. Only one
 * of those that carry the same number can be redeemed.
 */
export function claimants({ foreign, records, session }: Input, kind: Kind): Transfer[] {
  // They are for the two accounts that were connected, and only matter before a new transfer.
  if (!session.nimiq || !session.evm || openIn(kind, records, session)) return [];
  return inQuestion(kind, foreign).sort((a, b) => b.amount_luna - a.amount_luna);
}

/** What strangers sent the other way, where the page would not show it. */
export function strangersStrip(input: Input): Strip[] {
  const direction = otherWay(input.direction);
  const [largest] = claimants(input, direction);
  if (!largest) return [];
  const { received, receivedOn } = WORDS[direction];
  const waiting = `Waiting for you on ${receivedOn(namesOf(input))}`;
  const from = `Sent by ${shortAddress(largest.from)}`;
  const { amount_luna: luna } = largest;
  return [
    {
      id: null,
      direction,
      nimiq: { title: lunaToNim(luna), text: received === "nimiq" ? waiting : from },
      evm: { title: lunaToNim(luna, "wNIM"), text: received === "evm" ? waiting : from },
      towards: received,
      label: "Show",
    },
  ];
}

// ── A side of the page ─────────────────────────────────────────────────

/** A side with an account and a number, and nothing to do yet. */
export const shoreOn = (
  chain: Chain,
  input: Input,
  number: Omit<ShoreNumber, "alarm" | "error" | "invalid" | "placeholder">,
): Shore => ({
  account: accountOn(chain, input),
  number: { ...number, alarm: false, error: null, invalid: false, placeholder: null },
  summary: null,
  underway: null,
  heading: null,
  strong: null,
  texts: [],
  bold: null,
  textsFirst: false,
  connects: false,
  steps: [],
  check: null,
  buttons: [],
});

/** What is read out: `where` the transfer is, and what a wallet answered without a red line. */
export const announce = (where: string, ...shores: Shore[]) =>
  sentences(
    where,
    ...shores.flatMap(({ heading, strong, texts }) =>
      strong && !heading ? [strong, texts[0] ?? null] : [],
    ),
  );

/** What a side that is not connected has where its next button would be. */
export function connectOn(
  chain: Chain,
  input: Input,
  wrong: Wrong,
): Pick<Shore, "strong" | "texts" | "textsFirst" | "connects" | "buttons"> {
  const { phone, busy, wallets } = input;
  const waiting = (label: string): Button[] => [{ label, look: "waiting", does: null }];

  if (chain === "nimiq") {
    return {
      ...tell(wrong, ["Choose the account you send from or receive on."]),
      textsFirst: phone,
      connects: true,
      buttons:
        busy?.during === "connect-nimiq"
          ? waiting(waitingFor(chain, namesOf(input)))
          : [{ label: "Connect Nimiq Hub", look: "go", does: "connect-nimiq" }],
    };
  }

  const { evm } = namesOf(input);
  if (!wallets.length) {
    const { texts, buttons } = noWallet(input, evm);
    const told = tell(wrong, []);
    const all = [...told.texts, ...texts];
    return { ...told, texts: all, textsFirst: phone, connects: true, buttons };
  }
  const what = phone
    ? "Pays the gas and holds your wNIM."
    : `It pays the gas on ${evm} and holds your wNIM.`;
  return {
    ...tell(wrong, [what]),
    textsFirst: phone,
    connects: true,
    buttons:
      busy?.during === "connect-evm"
        ? waiting(waitingFor(chain, namesOf(input)))
        : wallets.map(({ id, name }) => ({
            label: `Connect ${name || NO_NAME}`,
            look: "go",
            does: "connect-evm",
            id,
          })),
  };
}

/** A phone's browser cannot get a wallet, but a wallet has a browser. */
const noWallet = ({ mobile, page }: Input, evm: string): Pick<Shore, "texts" | "buttons"> =>
  mobile
    ? {
        texts: ["This browser has no EVM wallet. Open this page in your wallet’s app to go on."],
        buttons: [
          {
            label: "Open in MetaMask",
            look: "go",
            // This takes the address without its scheme.
            href: `https://metamask.app.link/dapp/${page.replace(/^https?:\/\//, "")}`,
          },
          { label: "Copy link for another wallet", look: "outline", copies: page },
        ],
      }
    : {
        texts: [
          `This browser has no wallet for ${evm}. MetaMask or a similar one works. ` +
            "Reload this page once it is installed.",
        ],
        buttons: [
          { label: "Get MetaMask", look: "go", href: "https://metamask.io/download/" },
          { label: "Reload", look: "plain", does: "reload" },
        ],
      };
