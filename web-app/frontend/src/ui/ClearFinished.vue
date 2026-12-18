<script setup vapor lang="ts">
// Takes the finished transfers off the list, after it has asked once.
import { computed, onUnmounted, ref, useTemplateRef, watch } from "vue";

import type { State } from "../state.ts";
import PressButton from "./PressButton.vue";

const { state } = defineProps<{ state: State }>();
const emit = defineEmits<{ cleared: [] }>();

const clearable = computed(() => state.history.value.clearable);

/** The first press asks about these, the second one removes them, and no others. */
const armed = ref<string[] | null>(null);
const refused = ref<string | null>(null);
const clear = computed(() => (armed.value ? "Remove them from this browser" : "Clear finished"));

function clearFinished() {
  refused.value = null;
  const asked = armed.value;
  armed.value = asked ? null : clearable.value;
  if (!asked) return;
  try {
    state.clearFinished(asked);
  } catch (reason) {
    refused.value = reason instanceof Error ? reason.message : String(reason);
    return;
  }
  emit("cleared");
}

// The question is taken back by whoever does something else, and once it is about other ones.
const takeBack = () => {
  armed.value = null;
};
const question = useTemplateRef<HTMLElement>("question");
// Not every browser gives a button the focus that is clicked, so its blur alone does not tell.
const onPointer = ({ target }: PointerEvent) => {
  if (!(target instanceof Node && question.value?.contains(target))) takeBack();
};
const onKey = ({ key }: KeyboardEvent) => {
  if (key === "Escape") takeBack();
};
function listen(on: boolean) {
  const change = on ? "addEventListener" : "removeEventListener";
  document[change]("pointerdown", onPointer as EventListener);
  document[change]("keydown", onKey as EventListener);
}
watch(() => armed.value !== null, listen);
watch(() => clearable.value.join(), takeBack);
onUnmounted(() => listen(false));
</script>

<template>
  <div
    v-show="clearable.length || refused"
    ref="question"
    class="past__clear"
    data-shore="evm"
    @focusout="takeBack()"
  >
    <PressButton
      class="button button--plain"
      :class="{ 'button--armed': armed }"
      :asks="clear"
      @press="clearFinished()"
      >{{ clear }}</PressButton
    >
    <p v-if="refused" class="told" role="alert">{{ refused }}</p>
  </div>
</template>
