<script setup vapor lang="ts">
// A button that only takes what is meant for it: see press.ts.
//
// One that is off keeps the focus, so that the keyboard does not lose its place meanwhile.
import { useTemplateRef } from "vue";

import { usePress } from "./press.ts";

const {
  asks,
  off = false,
  atOnce = false,
  submit = false,
} = defineProps<{
  /** What it asks for. With other words it is another button. */
  asks: string;
  off?: boolean;
  /** It may be pressed as soon as it is there. */
  atOnce?: boolean;
  /** Enter in a field of its form presses it. */
  submit?: boolean;
}>();
const emit = defineEmits<{ press: [element: HTMLElement] }>();

const button = useTemplateRef<HTMLButtonElement>("button");
const isPress = usePress(() => asks, atOnce);

function click(event: MouseEvent) {
  // Within the click, as the Hub's window has to open in it.
  if (!off && isPress(event)) emit("press", button.value!);
}

/** Enter clicks again and again while it is held. */
function keydown(event: KeyboardEvent) {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
}
</script>

<template>
  <button
    ref="button"
    :type="submit ? 'submit' : 'button'"
    :aria-disabled="off || undefined"
    @click="click"
    @keydown="keydown"
  >
    <slot />
  </button>
</template>
