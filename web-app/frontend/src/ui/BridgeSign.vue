<script setup vapor lang="ts">
// A dot at a button that leads to the bridges: this browser has a transfer open on another one,
// which this page does not show. The button says in its name what the dot stands for.
defineProps<{ shown: boolean }>();
</script>

<template>
  <span v-if="shown" class="top__sign" aria-hidden="true"></span>
</template>
