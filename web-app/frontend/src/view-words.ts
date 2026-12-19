// The words of the Transfer page, and small functions that only make words. What is shown when is
// for view.ts to say.

import { NBSP } from "./format.ts";
import type { Chain, Kind } from "./types.ts";
import type { Border, During, Problem, RecordState } from "./view.ts";

/** What the texts call the EVM chain, its coin and the user's wallet there. */
export interface Names {
  evm: string;
  gas: string;
  wallet: string;
}

export const NO_NAME = "your EVM wallet";

/** For the start of a sentence: "your EVM wallet" gets its capital there. */
const atStart = (name: string) => (name === NO_NAME ? "Your EVM wallet" : name);

/** What to do about gas that is missing now, or will be when it comes to `what`. */
export const addGas = (gas: string, what: string) =>
  `This account has no ${gas} for gas. Add some before you ${what}.`;

/** The words of one direction. "Sent" is the side a transfer leaves, "received" the other. */
export interface Words {
  sent: Chain;
  received: Chain;
  sentUnit: string;
  receivedUnit: string;

  sentLabel: string;
  receivedLabel: string;
  start: string;
  first: (names: Names, phone: boolean) => string;
  connectOther: string;
  redeem: string;
  second: (names: Names) => string;
  secondOnPhone: string;

  arrow: Border["kind"];
  arrowLabel: (names: Names) => string;

  noGas: (names: Names) => string;
  noGasText: (names: Names) => string;

  keep: string;
  take: string;
  receivedOn: (names: Names) => string;

  // A transfer that exists. The first six go before ", in NIM", and into the strips.
  gone: string;
  notGone: string;
  ready: string;
  notRedeemed: string;
  redeeming: string;
  nothing: string;

  /** The steps until it has crossed, the signature first. */
  steps: (names: Names) => StepWords[];
  redeemed: string;
  secondNow: (names: Names, phone: boolean) => string;
  onlyAccount: (address: string, names: Names) => string;
  /** `seconds`: what a transaction usually takes into a block on the chain it is sent to. */
  including: (names: Names, seconds: number) => string;
  redeemingButton: string;
}

/** What a step is called while it is open and once it is done, there also in front of a block. */
export interface StepWords {
  open: string;
  done: string;
  inBlock: string;
}
const step = (open: string, done: string, inBlock = done): StepWords => ({ open, done, inBlock });

const LOCK: Words = {
  sent: "nimiq",
  received: "evm",
  sentUnit: "NIM",
  receivedUnit: "wNIM",

  sentLabel: "You lock, in NIM",
  receivedLabel: "You receive, in wNIM",
  start: "Lock NIM",
  first: () => "First approval, in the Nimiq Hub.",
  connectOther: "Connect your EVM wallet first.",
  redeem: "Mint wNIM",
  second: ({ wallet }) =>
    `Second approval, in ${wallet}, once the lock has crossed. Minting costs gas.`,
  secondOnPhone: "Second approval: mint them here.",

  arrow: "to-evm",
  arrowLabel: ({ evm }) => `To ${evm}`,

  noGas: ({ gas }) => `You need ${gas} to mint`,
  noGasText: ({ gas }) =>
    `This account has no ${gas} for gas. You can lock now and add ${gas} before you mint.`,

  keep:
    "To keep them, mint them first. That costs gas. " +
    "If you lock more NIM before that, you give them up for good.",
  take: "Mint them first",
  receivedOn: ({ evm }) => evm,

  gone: "Locked",
  notGone: "Not locked",
  ready: "Ready to mint",
  notRedeemed: "Not minted yet",
  redeeming: "Being minted",
  nothing: "Nothing to mint",

  steps: ({ evm }) => [
    step("You sign the lock", "You signed the lock"),
    step("Nimiq includes it", "Nimiq included it"),
    step("Nimiq makes it final", "Final on Nimiq", "Final"),
    step(`The relayer proves it to ${evm}`, `The relayer proved it to ${evm}`),
  ],
  redeemed: "Minted",
  secondNow: ({ wallet }, phone) =>
    `Second approval, in ${wallet}. ${phone ? "Costs gas." : "Minting costs gas."}`,
  onlyAccount: (address, { wallet }) => `Only ${address} can mint this. Switch to it in ${wallet}.`,
  including: ({ evm }, seconds) =>
    `${evm} is including the mint. ${
      seconds <= 20 ? "This only takes a few seconds." : "This can take up to a minute."
    }`,
  redeemingButton: "Minting…",
};

const BURN: Words = {
  sent: "evm",
  received: "nimiq",
  sentUnit: "wNIM",
  receivedUnit: "NIM",

  sentLabel: "You burn, in wNIM",
  receivedLabel: "You receive, in NIM",
  start: "Burn wNIM",
  first: ({ wallet }, phone) =>
    `First approval, in ${wallet}. ${phone ? "Costs gas." : "Burning costs gas."}`,
  connectOther: "Connect the Nimiq Hub first.",
  redeem: "Release NIM",
  second: () => "Second approval, in the Nimiq Hub, once the burn has crossed.",
  secondOnPhone: "Second approval: release them here.",

  arrow: "to-nimiq",
  arrowLabel: () => "To Nimiq",

  noGas: ({ gas }) => `You need ${gas} to burn`,
  noGasText: ({ gas }) => addGas(gas, "burn"),

  keep:
    "To keep them, release them first. " +
    "If you burn more wNIM before that, you give them up for good.",
  take: "Release them first",
  receivedOn: () => "Nimiq",

  gone: "Burned",
  notGone: "Not burned",
  ready: "Ready to release",
  notRedeemed: "Not released yet",
  redeeming: "Being released",
  nothing: "Nothing to release",

  steps: ({ evm }) => [
    step("You sign the burn", "You signed the burn"),
    step(`${evm} includes it`, `${evm} included it`),
    step(`${evm} makes it final`, `Final on ${evm}`),
    step("The relayer proves it to Nimiq", "The relayer proved it to Nimiq"),
  ],
  redeemed: "Released",
  secondNow: () => "Second approval, in the Nimiq Hub.",
  onlyAccount: (address) => `Only ${address} can release this. Change to it in the Nimiq Hub.`,
  including: () => "Nimiq is including the release. This only takes a few seconds.",
  redeemingButton: "Releasing…",
};

export const WORDS: Record<Kind, Words> = { lock: LOCK, burn: BURN };

// ── Asking a wallet ──────────────────────────────────────────────────

/** The red line while the EVM wallet is on another network than the bridge's. */
export const otherNetwork = (wallet: string) => `${atStart(wallet)} is on another network`;

/** What a wallet on another network does not have. */
export const needsNetwork = ({ evm }: Names) => `The bridge is on ${evm}.`;

export const switchTo = ({ evm }: Names) => `Switch to ${evm}`;

/** What the switch of the direction leads to, from `direction`. */
export const switchDirection = (direction: Kind, { evm }: Names) =>
  direction === "lock"
    ? "Switch direction: burn wNIM to get NIM back"
    : `Switch direction: lock NIM to get wNIM on ${evm}`;

/** What a red line ends with if it leads to the Status page: there it is a link. */
export const SEE_WHY = "See why";

/** While the server prepares what a wallet is then asked to send. */
export const PREPARING = "Preparing…";

/** On the button, while the wallet of `chain` is asked. */
export const waitingFor = (chain: Chain, { wallet }: Names) =>
  `Waiting for ${chain === "nimiq" ? "the Nimiq Hub" : wallet}…`;

/** Below it. `what` is the lock, burn, mint or release. */
export const approveIn = (chain: Chain, what: string, { wallet }: Names) =>
  chain === "nimiq"
    ? `Approve the ${what} in the Hub.`
    : `Approve the ${what} in ${wallet}. Decline it there to cancel.`;

/** How to get to another account there: the page cannot ask for one. */
export const switchIn = (wallet: string) => `Switch accounts in ${wallet}. This page follows.`;

// ── What a wallet answered ───────────────────────────────────────────

/** Where something is asked, how to ask it again, and what did not happen if it failed. */
export interface Asked {
  /** Null: where a transfer of the page's direction arrives. */
  at: Chain | null;
  verb: string;
  undone: string | null;
}

export const ASKED: Record<During, Asked> = {
  lock: { at: "nimiq", verb: "lock", undone: "Nothing was locked." },
  burn: { at: "evm", verb: "burn", undone: "Nothing was burned." },
  mint: { at: "evm", verb: "mint", undone: "Nothing was minted." },
  release: { at: "nimiq", verb: "release", undone: "Nothing was released." },
  // The next three ask no wallet, so none of the wallets' answers applies to them.
  resend: { at: "nimiq", verb: "send it", undone: null },
  find: { at: null, verb: "try", undone: null },
  dismiss: { at: null, verb: "try", undone: null },
  "connect-nimiq": { at: "nimiq", verb: "connect", undone: null },
  "connect-evm": { at: "evm", verb: "connect", undone: null },
  "switch-evm": { at: "evm", verb: "try", undone: null },
};

/** Something that is wrong: the red line under the number, and what stands below the button. */
export interface Trouble {
  error: string | null;
  /** The bold start of `text`, a sentence of its own. */
  strong: string | null;
  text: string;
}

export const sentences = (...parts: (string | null)[]) => parts.filter(Boolean).join(" ");

/** What was sent when it was asked for this. */
const SENT: Partial<Record<During, string>> = {
  lock: "lock",
  resend: "lock",
  burn: "burn",
  mint: "mint",
  release: "release",
};

const alreadyAsking = (wallet: string) => `${wallet} is already asking you something`;
const OPEN_IT = "Open it to answer.";

/** A mint whose wallet failed after it was asked to send it. `busy`: there is a question to answer. */
const mintMaybeSent = (wallet: string, busy: boolean): Trouble => ({
  error: "It is not certain that the mint was sent",
  strong: null,
  text: sentences(
    busy ? `${alreadyAsking(wallet)}. ${OPEN_IT}` : null,
    `${wallet} did not say. If it sent it, your wNIM arrive by themselves.`,
    "You can safely try it again.",
  ),
});

/**
 * What a wallet answered when it was asked for `during`. `message` is for an answer without a code,
 * and `undone` is what certainly did not happen, if anything is certain.
 */
export function answerWords(
  { during, code, message, maybeSent }: Problem,
  { evm, wallet }: Names,
  phone: boolean,
  undone = ASKED[during].undone,
): Trouble {
  if (code === "unkept") {
    const what = SENT[during] ?? "transfer";
    return { error: `This browser could not store the ${what}`, strong: null, text: message };
  }
  // Nothing else says so then: a burn is kept before its wallet is asked, and a release counts as
  // sent.
  if (during === "mint" && maybeSent) return mintMaybeSent(atStart(wallet), code === "evm-busy");
  const { verb } = ASKED[during];
  switch (code) {
    case "hub-closed": {
      const before = during === "connect-nimiq" ? "choosing an account" : "signing";
      return {
        error: null,
        strong: undone,
        text: `You canceled the Nimiq Hub before ${before}.`,
      };
    }
    case "hub-blocked": {
      const again = phone ? `${verb} again` : `click${NBSP}again`;
      return {
        error: "Your browser blocked the Nimiq Hub",
        strong: null,
        text: sentences(`Allow pop-ups for this page, then ${again}.`, undone),
      };
    }
    case "hub-unopened":
      return {
        error: "The Nimiq Hub did not open",
        strong: null,
        text: sentences("Try again.", undone),
      };
    case "evm-declined":
      return { error: null, strong: undone, text: `You declined it in ${wallet}.` };
    case "evm-network":
      return {
        error: otherNetwork(wallet),
        strong: null,
        text: sentences(`Switch it to ${evm}, then ${verb} again.`, undone),
      };
    case "evm-busy":
      return {
        error: alreadyAsking(atStart(wallet)),
        strong: null,
        text: OPEN_IT,
      };
    case "evm-unauthorized":
      return {
        error: `${atStart(wallet)} refused it`,
        strong: null,
        text: sentences(`Try disconnecting and reconnecting ${wallet}.`, undone),
      };
    default:
      return { error: "That did not work", strong: null, text: message };
  }
}

// ── Strangers' transfers ─────────────────────────────────────────────

/** Of `more` transfers besides the one that is shown. */
export const sameNumber = (more: number) =>
  `${more} more ${more > 1 ? "have" : "has"} the same number, and only one of them can be kept.`;

/** The tick box. `amount` is that of the only one. */
export const giveUp = (count: number, amount: string, receivedOn: string) =>
  `Give up the ${count > 1 ? `${count} transfers` : amount} waiting for me on ${receivedOn}`;

// ── A transfer that exists ───────────────────────────────────────────

/** What the two numbers are called in each state, without their units. */
export function labelsOf(state: RecordState, words: Words): { sent: string; received: string } {
  const { gone } = words;
  switch (state) {
    case "again":
    case "unsure":
      return { sent: "Maybe not sent", received: "Not on its way yet" };
    case "crossing":
    case "long":
      return { sent: gone, received: "On its way" };
    case "ready":
      return { sent: gone, received: words.ready };
    case "retry":
      return { sent: gone, received: words.notRedeemed };
    case "redeeming":
      return { sent: gone, received: words.redeeming };
    case "done":
      return { sent: gone, received: "You received" };
    case "unclear":
      return { sent: gone, received: "Unclear if it arrived" };
    case "failed":
      return { sent: words.notGone, received: words.nothing };
  }
}

/** A lock that Nimiq does not know, and that can be sent once more. */
export const SEND_AGAIN = {
  heading: "Send the lock again",
  unconfirmed: "Nimiq has not confirmed that it got your lock.",
  safe: "Sending it again is safe: it is the same transaction, so it cannot lock twice.",
};

/** A mint or release that no block has had for so long that it can be sent anew. */
export const takingLong = (what: string) =>
  `The ${what} is taking long. You can safely try it again.`;

/** A burn whose wallet did not say whether it sent it. */
export const CHECK_WALLET = {
  heading: ({ wallet }: Names) => `Check ${wallet}`,
  text: ({ wallet }: Names) =>
    `${atStart(wallet)} was asked to burn, but did not say whether it sent it. If it did, the ` +
    "burn shows up here by itself.",
};

/** What taking a transfer off the list says of it, for the user to confirm. */
export const DISMISS = {
  burn: ({ wallet }: Names) => `Yes, ${wallet} did not send it and is not asking me to`,
  lock: "Yes, it is gone from Nimiq",
  foreign: "Yes, take it off the list",
};

/** Whose balance to check, if the one on the page is another account's. */
export const balanceOf = (address: string) =>
  `That is the balance of ${address}. Another account is connected.`;

/** How long it can take until the second half. */
export function upTo(minutes: number, relayer: boolean, phone: boolean): string {
  const time = `up to ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
  const what = phone
    ? `Up${time.slice(2)}.`
    : `Not yet. ${relayer ? "The relayer" : "This"} can take ${time}.`;
  return `${what} You can close this page and finish later.`;
}

/** A wait of hours, which only a lock has. `until` is when its proof gets harder to get. */
export const comeBackIn = (wait: string, until: string | null) =>
  sentences(
    `That is in ${wait}. You can close this page until then.`,
    until && `Mint before about ${until}: after that the proof is harder to get.`,
  );

/** How long ago something was, or nothing if that is not known. */
export function ago(seconds: number): string {
  if (Number.isNaN(seconds)) return "";
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  const days = Math.floor(seconds / 86_400);
  return `${days} ${days > 1 ? "days" : "day"} ago`;
}
