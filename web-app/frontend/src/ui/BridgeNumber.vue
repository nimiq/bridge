<script setup vapor lang="ts">
// The amount on one side of the band: a field where it can be changed, and a red line below it.
import { computed, nextTick, onUnmounted, useTemplateRef, watch } from "vue";

import type { ShoreNumber } from "../view.ts";
import RedLine from "./RedLine.vue";

const { number } = defineProps<{ number: ShoreNumber }>();
const emit = defineEmits<{
  input: [text: string];
  /** The field is left. */
  leave: [];
  /** Enter was pressed in it, or is held down, or ends a word of an input method. */
  enter: [event: KeyboardEvent];
}>();

/** How many characters have to fit into the column. */
const fit = computed(() => ({ "--chars": Math.max(number.text.length, 1) }));

// Once the field is left, a line may appear below it, which moves the rest of the page. It must not
// do so between the press and the release of a click, or the click would miss its button. So the
// field counts as left when the pointer is up and the click is done, if it is still there then.
const field = useTemplateRef<HTMLInputElement>("field");
let pressed = false;
let left = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function settle() {
  if (pressed || !left) return;
  left = false;
  if (field.value && field.value !== document.activeElement) emit("leave");
}
const settleSoon = () => {
  clearTimeout(timer);
  timer = setTimeout(settle);
};
const onBlur = () => {
  left = true;
  settleSoon();
};
const onPress = () => {
  pressed = true;
};
const onRelease = () => {
  pressed = false;
  settleSoon();
};

/** The keyboard of a phone takes the lower half: the field and its red line stay above it. */
const all = useTemplateRef<HTMLElement>("all");
const keepInView = () => {
  // Nobody has to look at it while they have zoomed in on something else.
  if ((window.visualViewport?.scale ?? 1) > 1) return;
  if (field.value && field.value === document.activeElement) {
    all.value?.scrollIntoView({ block: "nearest" });
  }
};
watch(
  () => number.error?.text,
  () => void nextTick(keepInView),
);

window.addEventListener("pointerdown", onPress, true);
window.addEventListener("pointerup", onRelease, true);
window.addEventListener("pointercancel", onRelease, true);
window.visualViewport?.addEventListener("resize", keepInView);
onUnmounted(() => {
  clearTimeout(timer);
  window.removeEventListener("pointerdown", onPress, true);
  window.removeEventListener("pointerup", onRelease, true);
  window.removeEventListener("pointercancel", onRelease, true);
  window.visualViewport?.removeEventListener("resize", keepInView);
});
</script>

<template>
  <div
    ref="all"
    class="number"
    :class="[`number--${number.look}`, { 'number--alarm': number.alarm }]"
    :data-invalid="number.invalid || undefined"
  >
    <div class="number__label">
      <label v-if="number.look === 'edit'" for="amount">{{ number.label }}</label>
      <template v-else>{{ number.label }}</template>
    </div>
    <div class="number__line">
      <input
        v-if="number.look === 'edit'"
        id="amount"
        ref="field"
        class="number__text"
        :style="fit"
        :value="number.text"
        inputmode="decimal"
        :placeholder="number.placeholder ?? undefined"
        autocomplete="off"
        spellcheck="false"
        :aria-invalid="number.invalid || undefined"
        :aria-describedby="number.error ? 'amount-error' : undefined"
        @input="emit('input', ($event.target as HTMLInputElement).value)"
        @blur="onBlur"
        @keydown.enter="emit('enter', $event)"
      />
      <span
        v-else
        class="number__text"
        :class="{ 'number__text--none': number.placeholder }"
        :style="fit"
        >{{ number.placeholder ?? number.text }}</span
      >
    </div>
    <RedLine
      v-if="number.error"
      :id="number.look === 'edit' ? 'amount-error' : undefined"
      :error="number.error"
      :sign="!number.invalid"
    />
  </div>
</template>
