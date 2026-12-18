<script setup vapor lang="ts">
// The Transfer page: the view of the state, drawn. It decides nothing about transfers.
import { computed, nextTick, useTemplateRef } from "vue";

import type { State } from "../state.ts";
import type { Chain, Config } from "../types.ts";
import type { Button, Shore, Strip } from "../view.ts";
import AccountLine from "./AccountLine.vue";
import AccountText from "./AccountText.vue";
import ActionButton from "./ActionButton.vue";
import BridgeNumber from "./BridgeNumber.vue";
import ChainName from "./ChainName.vue";
import { useFocus } from "./focus.ts";
import { usePress } from "./press.ts";
import PressButton from "./PressButton.vue";
import RedLine from "./RedLine.vue";
import ShoreSide from "./ShoreSide.vue";
import SideTexts from "./SideTexts.vue";
import SignIcon from "./SignIcon.vue";
import StepList from "./StepList.vue";
import TransferStrip from "./TransferStrip.vue";

const { state, config } = defineProps<{ state: State; config: Config }>();

const CHAINS: Chain[] = ["nimiq", "evm"];
const view = computed(() => state.transfer.value);

// ── In which order ───────────────────────────────────────────────────

/**
 * The large buttons stand above the texts and the others below them, or all of them below. Those to
 * connect are always read below them, and the styles put the large ones above: see `connects`.
 */
const isLarge = ({ look }: Button) =>
  look === "go" || look === "later" || look === "waiting" || look === "loading";
const isBelow = ({ textsFirst, connects }: Shore) => textsFirst || connects;
const above = (shore: Shore) => (isBelow(shore) ? [] : shore.buttons.filter(isLarge));
const below = (shore: Shore) =>
  isBelow(shore) ? shore.buttons : shore.buttons.filter((button) => !isLarge(button));
const isAround = ({ textsFirst, connects }: Shore) => connects && !textsFirst;

/**
 * What a button is the same by. The first one keeps its place, and with it the focus, whatever it
 * says: it starts something, waits, and starts the next. One that asks again is another one at
 * another transfer, so that nobody confirms what was asked about the last.
 */
function keyOf(button: Button, index: number) {
  if (button.confirm) return `${view.value.id} ${button.label}`;
  if (index === 0) return "first";
  if ("href" in button) return button.href;
  return `${"does" in button ? button.does : ""} ${button.id ?? button.label}`;
}

// ── On phones ────────────────────────────────────────────────────────

/**
 * Below 740 px the sides stand one below the other. `next` has the next step, with its number, and
 * `rest` the summary. While a transfer crosses, its finished steps are at `from`, and the number and
 * the open step at `to`. `either` is a side before there is a transfer. See "Phones" in styles.css.
 */
type Part = "next" | "rest" | "from" | "to" | "either";

const parts = computed((): Record<Chain, Part> => {
  const { state: now, active, border } = view.value;
  if (active === "nimiq") return { nimiq: "next", evm: "rest" };
  if (active === "evm") return { nimiq: "rest", evm: "next" };
  if (now === "welcome") return { nimiq: "either", evm: "either" };
  return border.kind === "to-nimiq" ? { nimiq: "to", evm: "from" } : { nimiq: "from", evm: "to" };
});

/** Phones then have its heading and texts in the place of the name. */
const isArrived = (chain: Chain) => view.value.state === "done" && parts.value[chain] === "next";

/** Whether the summary of a side is not enough, and what else it says stands there, too. */
const saysMore = (chain: Chain) =>
  parts.value[chain] === "rest" && view.value[chain].summary?.text == null;

/** How many of its first texts phones say at another place. */
const movedTexts = (chain: Chain) =>
  isArrived(chain)
    ? view.value[chain].texts.length
    : (view.value[chain].underway?.texts.length ?? 0);

/** A side with only those texts that are about the open step. */
const aboutStep = (shore: Shore) => ({ ...shore, texts: shore.underway?.texts ?? [] });

/**
 * Other transfers stand between the sides, unless the sign does, or the white number. Then they are
 * at the end, as on wide screens.
 */
const between = computed(
  () =>
    view.value.active !== "both" &&
    view.value.state !== "done" &&
    view.value.border.kind !== "switch",
);

const nameOf = (chain: Chain) => (chain === "nimiq" ? "Nimiq" : config.evm.short_label);

// ── What the user does ───────────────────────────────────────────────

const page = useTemplateRef<HTMLElement>("page");
const goOnAfter = useFocus(view, page);

const isStart = (button: Button) =>
  "does" in button && (button.does === "lock" || button.does === "burn");

function press(chain: Chain, button: Button, element: HTMLElement) {
  // First of all, as the Hub's window has to open within the click.
  state.press(button);
  goOnAfter(
    element,
    chain,
    "does" in button && (button.does === "new" || button.does === "meanwhile"),
  );
  if (!isStart(button) || !view.value[chain].number.invalid) return;
  // It asked for nothing, as the amount is wrong.
  void nextTick(() => document.getElementById("amount")?.focus());
}

/** The side whose amount can be typed in, if one can. */
const typedOn = computed(
  () => CHAINS.find((chain) => view.value[chain].number.look === "edit") ?? null,
);
/** A field that has just appeared takes Enter at once. On the other side it is another transfer. */
const isEnter = usePress(() => typedOn.value, true);

/** Enter in the field presses the button below it, which stays when the field does not. */
function enter(chain: Chain, event: KeyboardEvent) {
  if (!isEnter(event)) return;
  const button = view.value[chain].buttons.find(isStart);
  const element = page.value?.querySelector<HTMLElement>(`[data-shore="${chain}"] .button`);
  if (!button || !element) return;
  press(chain, button, element);
  if (view.value.busy) element.focus();
}

function show({ id, direction }: Strip, element: HTMLElement) {
  if (id !== null) state.show(id);
  else if (direction) state.startNew(direction);
  goOnAfter(element, null, id === null);
}

function change(chain: Chain, element: HTMLElement) {
  state.change(chain);
  goOnAfter(element, chain);
}

function disconnect(chain: Chain, element: HTMLElement) {
  state.disconnect(chain);
  goOnAfter(element, chain);
}
</script>

<template>
  <main
    ref="page"
    class="shores"
    :data-lean="view.lean"
    :data-active="view.active"
    :data-state="view.state"
    :data-evm="config.evm.short_label.toLowerCase()"
  >
    <h1 class="unseen">Transfer</h1>
    <p class="unseen" role="status">{{ view.announcement }}</p>

    <template v-for="chain in CHAINS" :key="chain">
      <ShoreSide
        :chain="chain"
        :name="nameOf(chain)"
        :suffix="config[chain].suffix"
        :data-size="view[chain].number.size"
        :data-part="parts[chain]"
        :data-more="saysMore(chain) || undefined"
      >
        <template #about>
          <AccountLine
            :chain="chain"
            :account="view[chain].account"
            :busy="view.busy"
            @change="(element) => change(chain, element)"
            @disconnect="(element) => disconnect(chain, element)"
          />
        </template>

        <template #summary>
          <div v-if="isArrived(chain)" class="side__arrived narrow">
            <h2>{{ view[chain].heading ?? nameOf(chain) }}</h2>
            <SideTexts :shore="view[chain]" />
          </div>
          <p
            v-else-if="parts[chain] === 'rest' && view[chain].summary"
            class="side__summary narrow"
          >
            <b>{{ view[chain].summary!.title }}</b>
            <span v-if="view[chain].summary!.account">{{ view[chain].summary!.account }}</span>
            <span v-if="view[chain].summary!.text">{{ view[chain].summary!.text }}</span>
          </p>
          <div
            v-if="view[chain].number.error && !['next', 'to'].includes(parts[chain])"
            class="side__red narrow"
          >
            <RedLine :error="view[chain].number.error!" />
          </div>
        </template>

        <template #band>
          <BridgeNumber
            :number="view[chain].number"
            @input="state.setAmount"
            @leave="state.leaveAmount"
            @enter="(event) => enter(chain, event)"
          />
        </template>

        <template #middle>
          <div v-if="isArrived(chain) && view[chain].account" class="side__who narrow">
            <AccountText :account="view[chain].account!" />
          </div>
          <template v-if="chain === 'evm' && parts.evm === 'to'">
            <div v-if="view.evm.underway" class="side__underway narrow">
              <StepList :steps="[view.evm.underway.step]" :now="state.now.value" />
              <SideTexts :shore="aboutStep(view.evm)" />
            </div>
            <h2 class="side__late narrow">
              <ChainName :name="nameOf('evm')" :suffix="config.evm.suffix" />
            </h2>
          </template>
        </template>

        <template #act>
          <StepList
            v-if="view[chain].steps.length"
            :steps="view[chain].steps"
            :now="state.now.value"
            :elsewhere="(view.nimiq.underway ?? view.evm.underway)?.step.key"
          />
          <h3 v-if="view[chain].heading" class="side__heading" :class="{ wide: isArrived(chain) }">
            {{ view[chain].heading }}
          </h3>
          <p v-if="view[chain].heading && view[chain].strong" class="side__text">
            <b>{{ view[chain].strong }}</b>
          </p>

          <label v-if="view[chain].check" class="check">
            <input
              type="checkbox"
              :checked="view[chain].check!.checked"
              @change="
                state.accept(view[chain].check!.hashes, ($event.target as HTMLInputElement).checked)
              "
            />
            <span>{{ view[chain].check!.label }}</span>
          </label>

          <div
            v-if="above(view[chain]).length"
            class="buttons"
            :class="{ 'buttons--several': above(view[chain]).length > 1 }"
          >
            <ActionButton
              v-for="(button, index) in above(view[chain])"
              :key="keyOf(button, index)"
              :button="button"
              :about="view.id"
              :busy="view.busy"
              @press="(pressed, element) => press(chain, pressed, element)"
            />
          </div>

          <SideTexts :shore="view[chain]" :wide="movedTexts(chain)" />

          <div
            v-if="below(view[chain]).length"
            class="buttons"
            :class="{
              'buttons--row': view[chain].textsFirst,
              'buttons--around': isAround(view[chain]),
              'buttons--several':
                isAround(view[chain]) && view[chain].buttons.filter(isLarge).length > 1,
            }"
          >
            <ActionButton
              v-for="(button, index) in below(view[chain])"
              :key="keyOf(button, index)"
              :button="button"
              :about="view.id"
              :busy="view.busy"
              @press="(pressed, element) => press(chain, pressed, element)"
            />
          </div>
        </template>

        <template #last>
          <div v-if="chain === 'nimiq' && parts.nimiq === 'either'" class="side__example narrow">
            <p class="side__rate">{{ view.nimiq.summary!.title }}</p>
            <p>{{ view.nimiq.summary!.text }}</p>
          </div>
          <template v-if="chain === 'nimiq' && parts.nimiq === 'to'">
            <div v-if="view.nimiq.underway" class="side__underway narrow">
              <StepList :steps="[view.nimiq.underway.step]" :now="state.now.value" />
              <SideTexts :shore="aboutStep(view.nimiq)" />
            </div>
            <div class="side__late side__late--band narrow">
              <BridgeNumber :number="view.nimiq.number" />
            </div>
          </template>
        </template>
      </ShoreSide>

      <template v-if="chain === 'nimiq'">
        <PressButton
          v-if="view.border.kind === 'switch'"
          class="sign sign--border"
          data-sign
          :asks="view.lean"
          :aria-label="view.border.label"
          :title="view.border.title"
          @press="state.switchDirection()"
        >
          <SignIcon name="switch" />
        </PressButton>
        <span
          v-else
          class="sign sign--border wide"
          :class="{
            'sign--alarm': view.border.kind === 'unclear' || view.border.kind === 'failed',
          }"
          data-sign
          aria-hidden="true"
        >
          <SignIcon :name="view.border.kind" />
        </span>
        <div v-if="view.strips.length && between" class="strips narrow">
          <TransferStrip
            v-for="strip in view.strips"
            :key="strip.id ?? 'stranger'"
            :strip="strip"
            @show="(element) => show(strip, element)"
          />
        </div>
      </template>
    </template>

    <div v-if="view.strips.length" class="strips" :class="{ wide: between }">
      <TransferStrip
        v-for="strip in view.strips"
        :key="strip.id ?? 'stranger'"
        :strip="strip"
        @show="(element) => show(strip, element)"
      />
    </div>
  </main>
</template>
