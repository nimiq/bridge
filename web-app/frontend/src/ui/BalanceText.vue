<script setup vapor lang="ts">
// What an account holds, and, beside an empty one, where to get NIM.
import type { Shore } from "../view.ts";

defineProps<{ account: NonNullable<Shore["account"]> }>();
</script>

<template>
  {{ account.balance
  }}<template v-if="account.topUp">
    ·
    <a v-if="account.topUp.href" :href="account.topUp.href" target="_blank" rel="noreferrer">{{
      account.topUp.text
    }}</a
    ><span v-else role="status">{{ account.topUp.text }}</span></template
  >
</template>
