<script setup vapor lang="ts">
// An amount that is as large as its column allows: the styles have to know how many characters it
// has. Where a long one would get too small, it goes on in a second line, after a comma.
import { computed } from "vue";

const { text } = defineProps<{ text: string }>();

const isLong = computed(() => text.length > 15);
const pieces = computed(() => (isLong.value ? text.split(/(?<=,)/) : [text]));
</script>

<template>
  <b :class="{ 'fitted--long': isLong }" :style="{ '--chars': text.length }"
    ><template v-for="(piece, at) in pieces" :key="at"><wbr v-if="at" />{{ piece }}</template></b
  >
</template>
