<script setup vapor lang="ts">
// One side of the page: a chain with its name, its part of the white band, and what is below it.
// The rows are those of `.shores`, so that both sides have theirs at the same height.
//
// Phones have some things in another order. What only they show there goes into the slots `first`,
// `middle` and `last`, so that it is also read in the order in which it is seen.
import type { Chain } from "../types.ts";
import ChainName from "./ChainName.vue";

defineProps<{
  chain: Chain;
  name: string;
  /** The network, if it is not the main one. */
  suffix: string;
}>();
</script>

<template>
  <section
    class="side"
    :class="`side--${chain}`"
    :data-shore="chain"
    :aria-labelledby="`${chain}-name`"
  >
    <slot name="first" />
    <div class="side__name">
      <h2 :id="`${chain}-name`"><ChainName :name="name" :suffix="suffix" /></h2>
      <slot name="about" />
    </div>
    <slot name="summary" />
    <div class="side__band"><slot name="band" /></div>
    <slot name="middle" />
    <div class="side__act"><slot name="act" /></div>
    <slot name="last" />
  </section>
</template>
