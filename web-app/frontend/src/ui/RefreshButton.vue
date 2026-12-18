<script setup vapor lang="ts">
// Asks the server once more, and shows that it does.
import { computed, ref } from "vue";

import PressButton from "./PressButton.vue";

const { ask, busy = false } = defineProps<{
  /** Over once there is an answer, or none. */
  ask: () => Promise<unknown>;
  /** It is being asked already. */
  busy?: boolean;
}>();

/** An answer may be there before anybody has seen that something was asked. */
const SEEN_MS = 500;

const asking = ref(false);
const working = computed(() => asking.value || busy);

async function refresh() {
  asking.value = true;
  try {
    await Promise.all([ask(), new Promise((resolve) => setTimeout(resolve, SEEN_MS))]);
  } finally {
    asking.value = false;
  }
}
</script>

<template>
  <PressButton
    class="button button--outline button--refresh"
    asks="refresh"
    at-once
    :off="working"
    @press="refresh()"
    >{{ working ? "Refreshing…" : "Refresh" }}</PressButton
  >
</template>
