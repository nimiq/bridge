<script setup vapor lang="ts">
// Who is connected on a side and what they have, with a menu to change that on wide screens.
import type { Chain } from "../types.ts";
import type { Shore } from "../view.ts";
import AccountText from "./AccountText.vue";
import BalanceText from "./BalanceText.vue";
import DropMenu from "./DropMenu.vue";
import PressButton from "./PressButton.vue";
import SignIcon from "./SignIcon.vue";

defineProps<{
  chain: Chain;
  account: Shore["account"];
  /** Something is being asked for, so no wallet can be. */
  busy: boolean;
}>();
const emit = defineEmits<{ change: [element: HTMLElement]; disconnect: [element: HTMLElement] }>();
</script>

<template>
  <p v-if="!account" class="account__none">Not connected</p>
  <template v-else>
    <AccountText class="narrow" :account="account" />
    <DropMenu class="wide" :label="chain === 'nimiq' ? 'Nimiq account' : 'EVM account'">
      <template #button>
        <span class="account__name" :title="account.title"
          ><span v-if="account.name" class="account__label">{{ account.name }}</span
          ><span class="account__address">{{
            account.name ? `, ${account.address}` : account.address
          }}</span></span
        >
        <SignIcon name="chevron" />
      </template>
      <template #default="{ close }">
        <p v-if="account.hint" class="menu__hint">{{ account.hint }}</p>
        <PressButton
          v-else
          class="menu__item"
          asks="change"
          at-once
          :off="busy"
          @press="
            (element) => {
              emit('change', element);
              close();
            }
          "
          >Change account</PressButton
        >
        <PressButton
          class="menu__item"
          asks="disconnect"
          at-once
          @press="
            (element) => {
              close();
              emit('disconnect', element);
            }
          "
          >Disconnect</PressButton
        >
      </template>
    </DropMenu>
    <p class="account__balance wide"><BalanceText :account="account" /></p>
  </template>
</template>
