<script setup vapor lang="ts">
// The Status page: how both chains and the relayer between them are doing.
import { computed } from "vue";

import { refresh } from "../health.ts";
import type { State } from "../state.ts";
import type { Config } from "../types.ts";
import RefreshButton from "./RefreshButton.vue";
import RelayFact from "./RelayFact.vue";
import ShoreSide from "./ShoreSide.vue";
import SignIcon from "./SignIcon.vue";

const { state, config } = defineProps<{ state: State; config: Config }>();

const view = computed(() => state.status.value);

const sides = computed(() => {
  const { short_label: evm } = config.evm;
  return [
    {
      chain: "nimiq",
      name: "Nimiq",
      node: view.value.nimiq,
      label: `Relayer: Nimiq blocks carried to ${evm}`,
      short: `Relayer: Nimiq blocks to ${evm}`,
      towards: "to-evm",
      relay: view.value.left,
    },
    {
      chain: "evm",
      name: evm,
      node: view.value.evm,
      label: "Relayer: burns carried to Nimiq",
      short: "Relayer: burns to Nimiq",
      towards: "to-nimiq",
      relay: view.value.right,
    },
  ] as const;
});
</script>

<template>
  <main
    class="shores shores--facts shores--status"
    data-lean="even"
    data-active="both"
    :data-evm="config.evm.short_label.toLowerCase()"
  >
    <h1 class="unseen">Status</h1>

    <ShoreSide
      v-for="{ chain, name, node, label, short, towards, relay } in sides"
      :key="chain"
      :chain="chain"
      :name="name"
      :suffix="config[chain].suffix"
    >
      <!-- Phones have what is said about both sides at the top, and both numbers in one band. -->
      <template v-if="chain === 'nimiq'" #first>
        <div class="side__head narrow">
          <h2 class="side__heading">
            <span role="status">{{ view.heading }}</span>
          </h2>
          <p>{{ view.short }}</p>
        </div>
      </template>

      <template #about>
        <p class="side__fact">
          <b>{{ node.word }}</b>
        </p>
        <p>Head block {{ node.head }}</p>
      </template>

      <template #band>
        <RelayFact :label="label" :short="short" :towards="towards" :relay="relay" />
        <RelayFact
          v-if="chain === 'nimiq'"
          class="narrow"
          :label="sides[1].label"
          :short="sides[1].short"
          :towards="sides[1].towards"
          :relay="sides[1].relay"
        />
      </template>

      <template #act>
        <template v-if="chain === 'nimiq'">
          <!-- Only this is read out when it changes: the numbers do so all the time. -->
          <h3 class="side__heading wide">
            <span role="status">{{ view.heading }}</span>
          </h3>
          <p class="side__text wide">{{ view.text }}</p>
          <RefreshButton class="wide" :ask="refresh" :busy="view.level === null" />
        </template>
        <RefreshButton v-else class="narrow" :ask="refresh" :busy="view.level === null" />
      </template>
    </ShoreSide>

    <span
      v-if="view.sign"
      class="sign sign--border wide"
      :class="{ 'sign--alarm': view.level !== 'ok' }"
      data-sign
      role="img"
      :aria-label="view.sign"
    >
      <SignIcon :name="view.level === 'ok' ? 'done' : 'failed'" />
    </span>
  </main>
</template>
