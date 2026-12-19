// How the tests of the Transfer page read a view, and what several of them ask with.

import type { Chain, Session, TransferRecord } from "../../frontend/src/types.ts";
import type { During, View } from "../../frontend/src/view.ts";
import type { WalletCode } from "../../frontend/src/wallets.ts";
import { input, METAMASK, NOW, SAVINGS } from "./view-fixtures.ts";

export const side = (view: View, name: Chain) => [
  view[name].number.label,
  view[name].number.look,
  view[name].number.size,
];

export const labels = (view: View, name: Chain) =>
  view[name].buttons.map((b) => `${b.look}: ${b.label}`);

/** What pressing each button does: the action, the link, or null for one that is disabled. */
export const effects = (view: View, name: Chain) =>
  view[name].buttons.map((b) => ("href" in b ? b.href : "copies" in b ? b.copies : b.does));

export const alarm = (text: string) => ({ text, link: null });

export const CONNECTED = input().session;

export const NOBODY: Session = { nimiq: null, evm: null, walletName: null, wrongNetwork: false };

export const NO_NIMIQ: Session = { ...CONNECTED, nimiq: null };

export const NO_EVM: Session = { ...CONNECTED, evm: null, walletName: null };

export const UNNAMED: Session = { ...CONNECTED, walletName: null };

/** The EVM wallet is on another network than the bridge's. */
export const WRONG_NETWORK: Session = { ...CONNECTED, wrongNetwork: true };

export const NO_GAS = { ...input().balances, native_wei: "0" };

export const record = (changes: Partial<TransferRecord> = {}): TransferRecord => ({
  id: "mine",
  kind: "lock",
  status: "open",
  created_at: NOW,
  nimiq: SAVINGS,
  evm: METAMASK,
  ...changes,
});

/** Every `During`, with the direction whose words belong to it. */
export const DURING: Record<During, "lock" | "burn" | null> = {
  lock: "lock",
  burn: "burn",
  mint: "lock",
  release: "burn",
  resend: "lock",
  find: null,
  dismiss: null,
  "connect-nimiq": null,
  "connect-evm": null,
  "switch-evm": null,
};

export const CODES: Record<WalletCode, true> = {
  "hub-closed": true,
  "hub-blocked": true,
  "hub-unopened": true,
  "evm-declined": true,
  "evm-network": true,
  "evm-account": true,
  "evm-busy": true,
  "evm-unauthorized": true,
  unkept: true,
};

/** Told in either direction: the hash of something that was sent stands nowhere else. */
export const isUnkept = (text: string) => text.startsWith("This browser could not store the ");

export const HUB_BLOCKED = "Your browser blocked the Nimiq Hub";

export const OTHER_NETWORK = "MetaMask is on another network";

export const BUSY = "MetaMask is already asking you something";

export const REFUSED = "MetaMask refused it";

export const ELSE = "That did not work";

export const ATTENTION = { level: "attention", reading: false } as const;

/** The server still reads past burns. */
export const READING = { level: "reading", reading: true } as const;

/** A deep reorg while it does. */
export const BOTH = { level: "attention", reading: true } as const;

export const WAIT = "Wait before you transfer.";

/** Words that only the other direction has. */
export const FOREIGN_WORDS = {
  lock: /\b(burn(s|ed|ing)?|releas(e|es|ed|ing))\b/i,
  burn: /\b((un)?lock(s|ed|ing)?|mint(s|ed|ing)?)\b/i,
};

/** Every word that `view` shows or reads out, but not what its buttons do. */
export function wordsOf(view: View): string[] {
  const ofShore = (shore: View["nimiq"]) => [
    ...Object.values({ ...shore.account, topUp: shore.account?.topUp?.text }),
    shore.number.label,
    shore.number.text,
    shore.number.error?.text,
    shore.summary?.title,
    shore.summary?.account,
    shore.underway?.step.label,
    shore.summary?.text,
    shore.heading,
    shore.strong,
    ...shore.texts,
    ...shore.steps.flatMap((step) => [step.label, step.detail]),
    shore.check?.label,
    ...shore.buttons.flatMap((button) => [button.label, button.confirm]),
  ];
  const ofStrip = ({ nimiq, evm }: View["strips"][number]) =>
    [nimiq, evm].flatMap(({ title, text }) => [title, text]);
  return [
    view.border.label,
    ...ofShore(view.nimiq),
    ...ofShore(view.evm),
    ...view.strips.flatMap(ofStrip),
  ].filter((text) => text != null);
}
