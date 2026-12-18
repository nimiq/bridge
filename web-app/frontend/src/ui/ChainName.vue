<script setup vapor lang="ts">
// The name of a chain, and below it the network if that is not the main one.
defineProps<{ name: string; suffix: string }>();
</script>

<template>
  <span class="side__title"><span>{{ name }}</span></span>
  <span v-if="suffix" class="side__suffix">{{ suffix }}</span>
</template>
