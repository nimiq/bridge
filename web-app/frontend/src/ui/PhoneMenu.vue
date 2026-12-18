<script setup vapor lang="ts">
// The menu of a phone, over the whole screen: the parts of the page, the other bridges if the
// server has any, and who is connected.
//
// It is a modal dialog of the browser. So the page behind it is inert, the focus goes in and comes
// back to the button, and Escape closes it, as does the way back of some phones.
import { computed, nextTick, onUnmounted, ref, useTemplateRef } from "vue";

import { withSign } from "../bridges.ts";
import type { State } from "../state.ts";
import type { Chain, Config } from "../types.ts";
import AccountText from "./AccountText.vue";
import BridgeList from "./BridgeList.vue";
import BridgeSign from "./BridgeSign.vue";
import { focusOn } from "./focus.ts";
import { onLayout } from "./layout.ts";
import PageLinks from "./PageLinks.vue";
import PressButton from "./PressButton.vue";
import SignIcon from "./SignIcon.vue";

const { bridge } = defineProps<{
  pages: Record<string, string>;
  page: string;
  bridge: { config: Config; state: State } | null;
}>();
const emit = defineEmits<{
  asked: [];
  /** It has closed, as the window is so wide now that there is no button for it. */
  needless: [];
}>();

const CHAINS: Chain[] = ["nimiq", "evm"];
const view = computed(() => bridge?.state.transfer.value ?? null);
const switcher = computed(() => bridge?.state.switcher.value ?? null);

const dialog = useTemplateRef<HTMLDialogElement>("dialog");
const opener = useTemplateRef<HTMLElement>("opener");
const isOpen = ref(false);

function open() {
  isOpen.value = true;
  dialog.value?.showModal();
}
const close = () => dialog.value?.close();

// The browser's way back leads to another part of the page.
window.addEventListener("hashchange", close);

/** Where the styles do not show the button, there is no menu. So only they know the width. */
function closeIfNeedless() {
  if (!isOpen.value || opener.value?.getClientRects().length) return;
  close();
  emit("needless");
}
const stop = onLayout(closeIfNeedless);

onUnmounted(() => {
  window.removeEventListener("hashchange", close);
  stop();
});

function change(chain: Chain) {
  // First of all, as the Hub's window has to open within the click.
  bridge?.state.change(chain);
  close();
  emit("asked");
}

async function disconnect(chain: Chain) {
  bridge?.state.disconnect(chain);
  await nextTick();
  // Its button is gone. What stands there now is the answer.
  const none = dialog.value?.querySelector<HTMLElement>(`.sheet__account--${chain} .account__none`);
  if (none) focusOn(none);
}
</script>

<template>
  <div ref="opener" class="top__menu">
    <PressButton
      class="top__button"
      asks="menu"
      at-once
      :aria-label="withSign('Menu', switcher?.sign ?? null)"
      aria-haspopup="dialog"
      :aria-expanded="isOpen"
      @press="open()"
    >
      <SignIcon name="menu" /><BridgeSign :shown="Boolean(switcher?.sign)" />
    </PressButton>
  </div>

  <dialog
    ref="dialog"
    class="sheet"
    aria-label="Menu"
    :data-evm="bridge?.config.evm.short_label.toLowerCase()"
    @close="isOpen = false"
  >
    <div class="sheet__first">
      <div class="sheet__top">
        <span class="top__mark">Nimiq Bridge</span>
        <PressButton
          class="top__button"
          asks="close"
          at-once
          aria-label="Close menu"
          @press="close()"
        >
          <SignIcon name="close" />
        </PressButton>
      </div>
      <PageLinks
        class="sheet__links"
        :pages="pages"
        :page="page"
        :status="bridge?.state.status.value ?? null"
        @go="close()"
      />
      <BridgeList v-if="switcher" :view="switcher" :page="page" />
    </div>
    <section
      v-for="chain in CHAINS"
      :key="chain"
      class="sheet__account"
      :class="`sheet__account--${chain}`"
      :aria-label="chain === 'nimiq' ? 'Nimiq account' : 'EVM account'"
    >
      <template v-if="view">
        <p v-if="!view[chain].account" class="account__none">Not connected</p>
        <template v-else>
          <AccountText :account="view[chain].account!" />
          <p v-if="view[chain].account!.hint" class="sheet__hint">
            {{ view[chain].account!.hint }}
          </p>
          <div class="sheet__buttons">
            <PressButton
              v-if="!view[chain].account!.hint"
              class="button button--plain"
              asks="change"
              at-once
              :off="view.busy"
              @press="change(chain)"
              >Change</PressButton
            >
            <PressButton
              class="button button--plain"
              asks="disconnect"
              at-once
              @press="disconnect(chain)"
              >Disconnect</PressButton
            >
          </div>
        </template>
      </template>
    </section>
  </dialog>
</template>
