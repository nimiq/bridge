<script setup vapor lang="ts">
// Puts a text into the clipboard, and says whether that worked.
import { onUnmounted, ref } from "vue";

import PressButton from "./PressButton.vue";

const {
  text,
  label = "Copy",
  look = "plain",
} = defineProps<{
  text: string;
  label?: string;
  look?: "plain" | "outline";
  /** What to do if the browser does not let the page. */
  otherwise: string;
  /** The id of what says what it is, if the label does not. */
  of?: string;
}>();

/** How long the button says that it has. */
const COPIED_MS = 1_200;

const outcome = ref<"copied" | "refused" | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;
onUnmounted(() => clearTimeout(timer));

async function copy() {
  clearTimeout(timer);
  try {
    // Without https there is no clipboard, which ends up below, too.
    await navigator.clipboard.writeText(text);
  } catch {
    outcome.value = "refused";
    return;
  }
  outcome.value = "copied";
  timer = setTimeout(() => {
    outcome.value = null;
  }, COPIED_MS);
}
</script>

<template>
  <PressButton
    class="button"
    :class="`button--${look}`"
    asks="copy"
    at-once
    :aria-describedby="of"
    @press="copy()"
    >{{ outcome === "copied" ? "Copied" : label }}</PressButton
  >
  <span class="unseen" role="status">{{ outcome === "copied" ? "Copied" : "" }}</span>
  <p v-if="outcome === 'refused'" class="copy__error" role="alert">
    Your browser did not let the page copy it. {{ otherwise }}
  </p>
</template>
