<script setup vapor lang="ts">
// The page's few signs, drawn in the colour of the text around them.
defineProps<{
  name:
    | "switch"
    | "both"
    | "to-evm"
    | "to-nimiq"
    | "done"
    | "unclear"
    | "failed"
    | "chevron"
    | "menu"
    | "close";
}>();

/** Phones have one chain above the other: there these are turned. */
const WAYS = ["switch", "both", "to-evm", "to-nimiq"];
</script>

<template>
  <svg v-if="name === 'chevron'" class="icon icon--chevron" viewBox="0 0 14 14" aria-hidden="true">
    <path d="M2.5 5l4.5 4.5L11.5 5" stroke-width="2.5" />
  </svg>
  <svg
    v-else-if="name === 'menu' || name === 'close'"
    class="icon icon--menu"
    viewBox="0 0 26 26"
    aria-hidden="true"
  >
    <path
      :d="name === 'menu' ? 'M2 5h22M2 13h22M2 21h22' : 'M4 4l18 18M22 4L4 22'"
      stroke-width="3"
    />
  </svg>
  <svg
    v-else
    class="icon"
    :class="{ 'icon--way': WAYS.includes(name) }"
    viewBox="0 0 30 30"
    aria-hidden="true"
  >
    <template v-if="name === 'switch' || name === 'both'">
      <path class="icon__to-evm" d="M4 10h20M18 4l6 6-6 6" stroke-width="2.5" />
      <path class="icon__to-nimiq" d="M26 21H6M12 15l-6 6 6 6" stroke-width="2.5" />
    </template>
    <path v-else-if="name === 'to-evm'" d="M5 15h19M17 8l7 7-7 7" stroke-width="3" />
    <path v-else-if="name === 'to-nimiq'" d="M25 15H6M13 8l-7 7 7 7" stroke-width="3" />
    <path v-else-if="name === 'done'" d="M7 15.5l5.5 5.5L23 10" stroke-width="3.5" />
    <template v-else-if="name === 'unclear'">
      <path d="M10 11a5 5 0 1 1 7.5 4.3c-1.7 1-2.5 1.9-2.5 3.7" stroke-width="3.5" />
      <circle cx="15" cy="24.5" r="2.3" />
    </template>
    <template v-else-if="name === 'failed'">
      <path d="M15 6v11" stroke-width="4" />
      <circle cx="15" cy="23.5" r="2.5" />
    </template>
  </svg>
</template>
