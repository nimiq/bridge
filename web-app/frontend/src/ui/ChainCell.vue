<script setup vapor lang="ts">
// One chain's half of a transfer in the history: what moved, and its transaction.
import type { Cell } from "../history-view.ts";
import FittedAmount from "./FittedAmount.vue";

defineProps<{ cell: Cell }>();
</script>

<template>
  <div class="cell">
    <FittedAmount class="cell__title" :text="cell.title" />
    <span v-if="cell.text">{{ cell.text }}</span>
    <template v-if="cell.hash">
      <a
        v-if="cell.hash.url"
        class="cell__link"
        :href="cell.hash.url"
        :title="cell.hash.full"
        target="_blank"
        rel="noreferrer"
        ><span>{{ cell.hash.short }}</span></a
      >
      <span v-else :title="cell.hash.full">{{ cell.hash.short }}</span>
    </template>
  </div>
</template>
