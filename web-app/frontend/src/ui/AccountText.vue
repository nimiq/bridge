<script setup vapor lang="ts">
// Who is connected and what they have, in words only: phones change that in the menu.
import type { Shore } from "../view.ts";
import BalanceText from "./BalanceText.vue";

defineProps<{ account: NonNullable<Shore["account"]> }>();
</script>

<template>
  <div class="account">
    <p class="account__name" :title="account.title">
      <span v-if="account.name" class="account__label">{{ account.name }}</span
      ><span class="account__address">{{
        account.name ? `, ${account.address}` : account.address
      }}</span>
    </p>
    <p><BalanceText :account="account" /></p>
  </div>
</template>
