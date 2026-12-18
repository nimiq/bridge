<script setup vapor lang="ts">
// What a transfer has been through, and how long each step took, or takes so far.
import { duration } from "../format.ts";
import type { ShoreStep } from "../view.ts";

defineProps<{
  steps: ShoreStep[];
  /** Epoch seconds. */
  now: number;
  /** The key of the one that a phone shows on the other side. */
  elsewhere?: string;
}>();
</script>

<template>
  <ol class="steps">
    <li
      v-for="step in steps"
      :key="step.key"
      class="steps__step"
      :class="{ wide: step.key === elsewhere }"
    >
      <span>{{ step.detail ? `${step.label} ${step.detail}` : step.label }}</span>
      <span v-if="step.from !== null" class="steps__time">{{
        duration((step.to ?? now) - step.from)
      }}</span>
    </li>
  </ol>
</template>
