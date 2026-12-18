<script lang="ts">
import { shallowRef } from "vue";

/** The menu that is open, as there is one at a time. */
const open = shallowRef<symbol | null>(null);
</script>

<script setup vapor lang="ts">
// A button that opens a few more below it. Escape, a click outside, and the button close it, and so
// does whoever moves on with the keyboard.
import { computed, onUnmounted, useTemplateRef, watch } from "vue";

import { onLayout } from "./layout.ts";
import PressButton from "./PressButton.vue";

defineProps<{
  /** What the opened part is called by a screen reader, unless what is in it has a name. */
  label?: string;
  /** What its button is called, if that has no words. */
  names?: { closed: string; open: string };
}>();
const emit = defineEmits<{
  /** It has closed, as the window has another width now at which there is no such menu. */
  needless: [];
}>();

const me = Symbol("menu");
const isOpen = computed(() => open.value === me);
const root = useTemplateRef<HTMLElement>("root");

function leave() {
  if (isOpen.value) open.value = null;
}

function toggle() {
  open.value = isOpen.value ? null : me;
}

/** Close it, and go on from its button. */
function close() {
  leave();
  root.value?.querySelector("button")?.focus();
}

const isOutside = (target: EventTarget | null) =>
  target instanceof Node && !root.value?.contains(target);

const onPointer = (event: PointerEvent) => {
  if (isOutside(event.target)) leave();
};
const onKey = (event: KeyboardEvent) => {
  if (event.key === "Escape") close();
};
/** Where the styles do not show it, there is no menu. So only they know the widths. */
const closeIfNeedless = () => {
  if (root.value?.getClientRects().length) return;
  leave();
  emit("needless");
};
let stop: (() => void) | undefined;
function listen(on: boolean) {
  const change = on ? "addEventListener" : "removeEventListener";
  stop?.();
  stop = on ? onLayout(closeIfNeedless) : undefined;
  // The browser's way back leads to another part of the page.
  window[change]("hashchange", leave);
  document[change]("pointerdown", onPointer as EventListener);
  document[change]("keydown", onKey as EventListener);
}
watch(isOpen, listen);
onUnmounted(() => {
  listen(false);
  leave();
});
</script>

<template>
  <div ref="root" class="menu" @focusout="isOutside($event.relatedTarget) && leave()">
    <PressButton
      class="menu__button"
      asks="menu"
      at-once
      :aria-label="names && (isOpen ? names.open : names.closed)"
      :aria-expanded="isOpen"
      @press="toggle"
    >
      <slot name="button" :open="isOpen" />
    </PressButton>
    <div v-if="isOpen" class="menu__panel" :role="label ? 'group' : undefined" :aria-label="label">
      <slot :close="close" />
    </div>
  </div>
</template>
