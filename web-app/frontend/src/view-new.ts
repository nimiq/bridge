// The Transfer page before a transfer: the first visit, a new one, and the wallet being asked.

import { groupAmount, lunaToNim, NBSP, shortAddress } from "./format.ts";
import type { Chain, Transfer } from "./types.ts";
import { ownStrips } from "./view-record.ts";
import {
  amountError,
  announce,
  answerTo,
  claimants,
  connectOn,
  hasNoGas,
  namesOf,
  otherNetworkOn,
  red,
  seeWhy,
  shoreOn,
  shownAmountError,
  strangersStrip,
  switchButtons,
  tell,
} from "./view-shared.ts";
import {
  approveIn,
  giveUp,
  PREPARING,
  sameNumber,
  switchDirection,
  waitingFor,
  WORDS,
  type Trouble,
} from "./view-words.ts";
import type { Input, Shore, View } from "./view.ts";

// ── What is wrong ──────────────────────────────────────────────────────

/**
 * The answer to show on `chain` before a transfer: one about a transfer that exists is not, unless
 * the browser could not store that. Its hash stands nowhere else then.
 */
function answerOn(input: Input, chain: Chain): Trouble | null {
  const { during, code } = input.problem ?? {};
  if (code !== "unkept") {
    if (during === "mint" || during === "release" || during === "resend") return null;
    if ((during === "lock" || during === "burn") && during !== input.direction) return null;
  }
  const answer = answerTo(input);
  return answer?.at === chain ? answer : null;
}

/** The missing gas, on the EVM side: it keeps from burning now, and from minting later. */
const noGasOn = (input: Input, chain: Chain): Trouble | null => {
  if (chain !== "evm" || !hasNoGas(input)) return null;
  const { noGas, noGasText } = WORDS[input.direction];
  const names = namesOf(input);
  return { error: noGas(names), strong: null, text: noGasText(names) };
};

// ── The two sides ──────────────────────────────────────────────────────

const nimOf = ({ amount_luna: luna }: Transfer) => lunaToNim(luna).replace(" ", NBSP);

/** What both numbers show as long as there is no amount. */
const emptyOf = ({ amount }: Input) => (amount === "" ? "0" : null);

/** The side a new transfer leaves: the amount, and the button that starts it. */
function sentShore(input: Input): Shore {
  const { direction, phone, health } = input;
  const words = WORDS[direction];
  const names = namesOf(input);
  const shore = shoreOn(words.sent, input, {
    label: words.sentLabel,
    text: input.amount,
    look: "edit",
    size: "big",
  });
  const network = otherNetworkOn(input, words.sent);
  const noGas = noGasOn(input, words.sent);
  const answer = answerOn(input, words.sent);
  const warnings = [
    ...(health?.reading ? ["New transfers have to wait."] : []),
    ...(health?.level === "attention" ? ["Wait before you transfer."] : []),
  ];

  // What the user can put right here gets the red line first. The bridge's warnings are never
  // replaced by what is wrong with a wallet, and whatever loses the line is told below the button.
  const wrongAmount = shownAmountError(input);
  const redLine = wrongAmount
    ? red(wrongAmount)
    : warnings[0]
      ? seeWhy(warnings[0])
      : red(network?.error ?? noGas?.error ?? answer?.error);
  const lines = wrongAmount ? warnings : warnings.slice(1);
  shore.number.error = redLine;
  shore.number.invalid = wrongAmount !== null;
  shore.number.placeholder = emptyOf(input);
  if (!shore.account) {
    return { ...shore, ...connectOn(words.sent, input, { redLine, lines, troubles: [answer] }) };
  }

  const others = claimants(input, direction);
  const otherMissing = words.received === "evm" ? !input.session.evm : !input.session.nimiq;
  const wrong = {
    redLine,
    lines: otherMissing ? [...lines, words.connectOther] : lines,
    troubles: [network, noGas, answer],
  };
  const hashes = others.map((transfer) => transfer.tx_hash);
  // Agreed to for each of them by its hash: not for one that came later, or goes the other way.
  const checked = hashes.every((hash) => input.accepted.includes(hash));
  const later =
    otherMissing ||
    network !== null ||
    noGas !== null ||
    wrongAmount !== null ||
    health?.reading ||
    input.busy !== null ||
    !checked;
  return {
    ...shore,
    // Beside a stranger's transfer a phone has no room for that.
    ...tell(wrong, otherMissing || (phone && others[0]) ? [] : [words.first(names, phone)]),
    check: others[0]
      ? {
          label: giveUp(others.length, nimOf(others[0]), words.receivedOn(names)),
          checked,
          hashes,
        }
      : null,
    buttons: [
      ...switchButtons(input, words.sent),
      later
        ? { label: words.start, look: "later", does: null }
        : { label: words.start, look: "go", does: direction },
    ],
  };
}

/** The same side while the wallet is asked. */
function askingShore(input: Input): Shore {
  const words = WORDS[input.direction];
  const names = namesOf(input);
  return {
    ...shoreOn(words.sent, input, {
      label: words.sentLabel,
      text: groupAmount(input.amount),
      look: "plain",
      size: "big",
    }),
    ...(input.busy?.preparing
      ? { texts: [], buttons: [{ label: PREPARING, look: "loading", does: null }] }
      : {
          texts: [approveIn(words.sent, input.direction, names)],
          buttons: [{ label: waitingFor(words.sent, names), look: "waiting", does: null }],
        }),
  };
}

/** The side a new transfer goes to: what arrives, and the second approval. */
function receivedShore(input: Input, asking: boolean): Shore {
  const words = WORDS[input.direction];
  const names = namesOf(input);
  const amount = groupAmount(input.amount);
  const shore = shoreOn(words.received, input, {
    label: words.receivedLabel,
    text: amount,
    look: "plain",
    size: "small",
  });
  const network = asking ? null : otherNetworkOn(input, words.received);
  const noGas = noGasOn(input, words.received);
  const answer = asking ? null : answerOn(input, words.received);
  const redLine = red(network?.error ?? noGas?.error ?? answer?.error);
  shore.number.error = redLine;
  shore.number.placeholder = emptyOf(input);

  const others = asking ? [] : claimants(input, input.direction);
  const largest = others[0];
  if (largest) {
    const more = others.length - 1;
    const lines = [words.keep, ...(more ? [sameNumber(more)] : [])];
    return {
      ...shore,
      heading: `${nimOf(largest)} are waiting for you`,
      strong: `Sent by ${shortAddress(largest.from)}.`,
      texts: tell({ redLine, lines, troubles: [network, answer] }, []).texts,
      textsFirst: true,
      buttons: [
        ...(asking ? [] : switchButtons(input, words.received)),
        { label: words.take, look: "outline", does: "take", id: largest.tx_hash },
      ],
    };
  }

  const wrong = { redLine, lines: [], troubles: [network, noGas, answer] };
  const wrongAmount = !asking && amountError(input) !== null;
  shore.summary = {
    title: `You receive ${wrongAmount ? "" : `${amount} `}${words.receivedUnit}`,
    account: shore.account?.text ?? null,
    text:
      !shore.account || network || noGas || answer
        ? null
        : wrongAmount && shownAmountError(input) !== null
          ? ""
          : words.secondOnPhone,
  };
  if (!shore.account) return { ...shore, ...connectOn(words.received, input, wrong) };
  return {
    ...shore,
    ...tell(wrong, [words.second(names)]),
    buttons: [
      ...(asking ? [] : switchButtons(input, words.received)),
      { label: words.redeem, look: "later", does: null },
    ],
  };
}

// ── The views ──────────────────────────────────────────────────────────

/** Nobody ever connected both sides here: what the bridge does, by the example of one NIM. */
export function welcomeView(input: Input): View {
  const { evm } = namesOf(input);
  const shore = (chain: Chain, label: string, text: string): Shore => {
    const side = shoreOn(chain, input, { label, text, look: "plain", size: "mid" });
    const network = otherNetworkOn(input, chain);
    const answer = answerOn(input, chain);
    const redLine = red(network?.error ?? answer?.error);
    side.number.error = redLine;
    const wrong = { redLine, lines: [], troubles: [network, answer] };
    if (!side.account) return { ...side, ...connectOn(chain, input, wrong) };
    return { ...side, ...tell(wrong, []), buttons: switchButtons(input, chain) };
  };
  const nimiq = shore("nimiq", "You lock NIM on Nimiq", "1 NIM");
  nimiq.summary = {
    title: `1 NIM locked on Nimiq is 1 wNIM on ${evm}`,
    account: null,
    text: "Burn it to get your NIM back.",
  };
  const wnim = shore("evm", "You get the same in wNIM. Burn it to go back.", "1 wNIM");
  return {
    state: "welcome",
    lean: "even",
    active: "both",
    border: { kind: "both", label: "Both ways" },
    id: null,
    announcement: announce("", nimiq, wnim),
    busy: input.busy !== null,
    nimiq,
    evm: wnim,
    strips: ownStrips(input, null),
  };
}

const askingWords = (input: Input) =>
  input.busy?.preparing ? PREPARING : waitingFor(WORDS[input.direction].sent, namesOf(input));

/** A transfer that does not exist yet. With `asking`, a wallet is being asked for its first half. */
export function newView(input: Input, asking: boolean): View {
  const words = WORDS[input.direction];
  const sent = asking ? askingShore(input) : sentShore(input);
  const received = receivedShore(input, asking);
  const [nimiq, evm] = words.sent === "nimiq" ? [sent, received] : [received, sent];
  return {
    state: asking ? "waiting" : "new",
    lean: words.sent,
    active: words.sent,
    border: asking
      ? { kind: words.arrow, label: words.arrowLabel(namesOf(input)) }
      : {
          kind: "switch",
          label: "Switch direction",
          title: switchDirection(input.direction, namesOf(input)),
        },
    id: null,
    announcement: announce(asking ? askingWords(input) : "", nimiq, evm),
    busy: input.busy !== null,
    nimiq,
    evm,
    strips: asking ? [] : [...ownStrips(input, null), ...strangersStrip(input)],
  };
}
