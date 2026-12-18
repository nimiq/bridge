<script setup vapor lang="ts">
// What is wrong on a side, in red. It stands on white only.
import { computed } from "vue";

import { SEE_WHY } from "../view-words.ts";
import type { ShoreNumber } from "../view.ts";

const { error, sign = true } = defineProps<{
  error: NonNullable<ShoreNumber["error"]>;
  /** With a "!" in front. The field has a red line instead. */
  sign?: boolean;
  id?: string;
}>();

/** The line, without the link that it may end with. */
const told = computed(() => {
  const linked = error.link !== null && error.text.endsWith(SEE_WHY);
  return { text: linked ? error.text.slice(0, -SEE_WHY.length).trimEnd() : error.text, linked };
});
</script>

<template>
  <p :id="id" class="number__error" :class="{ 'number__error--linked': told.linked }" role="alert">
    <span v-if="sign" class="number__sign" aria-hidden="true">!</span>
    <span>{{ told.text }}</span>
    <a v-if="told.linked" href="#status">{{ SEE_WHY }}</a>
  </p>
</template>
