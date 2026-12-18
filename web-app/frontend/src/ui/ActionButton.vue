<script setup vapor lang="ts">
// A button of the view, or a link that looks like one. If it has something to confirm, the first
// press puts the question in its place, and only the second one does anything.
import { computed, ref } from "vue";

import type { Button } from "../view.ts";
import CopyButton from "./CopyButton.vue";
import PressButton from "./PressButton.vue";

const {
  button,
  about,
  busy = false,
} = defineProps<{
  button: Button;
  /** The transfer that it is about. */
  about: string | null;
  /** Something is being asked for: until that is answered, it does nothing. */
  busy?: boolean;
}>();
const emit = defineEmits<{ press: [button: Button, element: HTMLElement] }>();

const armed = ref(false);
const label = computed(() => (armed.value && button.confirm) || button.label);
const isOff = computed(() => busy || !("does" in button) || button.does === null);
/** Not whether it can be pressed yet: "Lock NIM" asks for the same before and after. */
const asks = computed(() => [about, button.id, label.value].join());

function press(element: HTMLElement) {
  if (button.confirm && !armed.value) {
    armed.value = true;
    return;
  }
  armed.value = false;
  emit("press", button, element);
}
</script>

<template>
  <a
    v-if="'href' in button"
    class="button"
    :class="`button--${button.look}`"
    :href="button.href"
    target="_blank"
    rel="noreferrer"
    >{{ button.label }}</a
  >
  <CopyButton
    v-else-if="'copies' in button"
    :text="button.copies"
    :label="button.label"
    :look="button.look === 'plain' ? 'plain' : 'outline'"
    :otherwise="`Copy this address yourself: ${button.copies}`"
  />
  <PressButton
    v-else
    class="button"
    :class="[`button--${button.look}`, { 'button--armed': armed }]"
    :asks="asks"
    :off="isOff"
    @press="press"
    >{{ label }}</PressButton
  >
</template>
