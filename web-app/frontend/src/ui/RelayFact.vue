<script setup vapor lang="ts">
// How far the relayer is in one direction.
import type { Relay } from "../status-view.ts";
import SignIcon from "./SignIcon.vue";

defineProps<{
  /** What it carries, and where to. */
  label: string;
  /** The same for phones. */
  short: string;
  towards: "to-evm" | "to-nimiq";
  relay: Relay;
}>();
</script>

<template>
  <div class="relay" :class="`relay--${relay.tone}`">
    <span
      class="sign sign--small narrow"
      :class="{ 'sign--alarm': relay.tone === 'bad' }"
      aria-hidden="true"
    >
      <SignIcon :name="relay.tone === 'bad' ? 'failed' : towards" />
    </span>
    <p class="number__label">
      <span class="wide">{{ label }}</span><span class="narrow">{{ short }}</span>
    </p>
    <p class="relay__number">
      <span :style="{ '--chars': relay.number.length }">{{ relay.number }}</span>
    </p>
    <p class="relay__word">{{ relay.word }}</p>
  </div>
</template>
