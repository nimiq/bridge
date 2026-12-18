<script setup vapor lang="ts">
// The header, and below it the page that the address names after its "#".
import { computed, nextTick, onUnmounted, ref, watch } from "vue";

import { refresh as refreshHealth } from "../health.ts";
import type { State } from "../state.ts";
import type { Config } from "../types.ts";
import ConfigPage from "./ConfigPage.vue";
import { focusOn } from "./focus.ts";
import HistoryPage from "./HistoryPage.vue";
import RefreshButton from "./RefreshButton.vue";
import SiteHeader from "./SiteHeader.vue";
import StatusPage from "./StatusPage.vue";
import TransferPage from "./TransferPage.vue";

const { start } = defineProps<{
  start: {
    bridge: { config: Config; state: State } | null;
    /** The server did not say which bridge this is. It is asked again and again. */
    failed: boolean;
    /** What to say if the browser does not let the page store anything. Nothing helps but that. */
    forbidden: string | null;
    /** Ask it now. */
    load: () => Promise<void>;
  };
}>();

const PAGES = {
  transfer: "Transfer",
  history: "History",
  status: "Status",
  config: "Configuration",
} as const;
type Page = keyof typeof PAGES;

const isPage = (name: string): name is Page => Object.hasOwn(PAGES, name);

function named(): Page {
  const name = location.hash.slice(1);
  return isPage(name) ? name : "transfer";
}

const page = ref(named());
const follow = () => {
  page.value = named();
};
window.addEventListener("hashchange", follow);
onUnmounted(() => window.removeEventListener("hashchange", follow));

/** Where the keyboard goes on once the Transfer page is there, if not where it was. */
let startAt: "transfer" | "amount" | null = null;

watch(page, async (next) => {
  window.scrollTo(0, 0);
  if (next === "status" && start.bridge) void refreshHealth();
  const at = startAt;
  startAt = null;
  if (next !== "transfer" || !at) return;
  await nextTick();
  const field = at === "amount" ? document.getElementById("amount") : null;
  const heading = document.querySelector("h1");
  if (field) field.focus();
  else if (heading) focusOn(heading);
});

function goTo(next: Page) {
  if (page.value !== next) location.hash = next;
}

/** To the transfer that the state shows now. */
function toTransfer(at: "transfer" | "amount") {
  startAt = at;
  goTo("transfer");
}

/** Why there is nothing else to show. */
const trouble = computed(() => {
  if (start.bridge) return null;
  if (start.forbidden) {
    return {
      heading: "This browser does not let the page store anything",
      text: start.forbidden,
      again: false,
    };
  }
  if (!start.failed) return null;
  return {
    heading: "The bridge cannot be reached",
    text: "Check your connection, then refresh.",
    again: true,
  };
});
</script>

<template>
  <SiteHeader
    :pages="trouble ? {} : PAGES"
    :page="page"
    :bridge="start.bridge"
    @asked="goTo('transfer')"
  />
  <TransferPage
    v-if="start.bridge && page === 'transfer'"
    :state="start.bridge.state"
    :config="start.bridge.config"
  />
  <HistoryPage
    v-else-if="start.bridge && page === 'history'"
    :state="start.bridge.state"
    :config="start.bridge.config"
    @leave="toTransfer"
  />
  <StatusPage
    v-else-if="start.bridge && page === 'status'"
    :state="start.bridge.state"
    :config="start.bridge.config"
  />
  <ConfigPage v-else-if="start.bridge" :config="start.bridge.config" />
  <main v-else class="shores" data-lean="even">
    <div class="side side--nimiq" data-size="small">
      <div class="side__name"></div>
      <div v-if="trouble" class="side__act">
        <h1 class="side__heading">{{ trouble.heading }}</h1>
        <p class="side__text">{{ trouble.text }}</p>
        <RefreshButton v-if="trouble.again" :ask="start.load" />
      </div>
    </div>
    <div class="side side--evm"></div>
  </main>
</template>
