<script setup vapor lang="ts">
// The Configuration page: which bridge this is, for users to compare with what their wallets show.
import { computed } from "vue";

import { nimiqGroups } from "../format.ts";
import type { Config } from "../types.ts";
import CopyButton from "./CopyButton.vue";
import ShoreSide from "./ShoreSide.vue";

const YOURSELF = "Select the address and copy it yourself.";

const COMPARE = {
  heading: "Compare before you sign",
  text:
    "Compare these two contracts with what your wallets show before you sign. They are set on " +
    "the server and cannot be changed here.",
};

const { config } = defineProps<{ config: Config }>();

const evm = computed(() => config.evm.short_label);
const bridge = computed(() => nimiqGroups(config.contracts.nimiq_bridge));

/** Two groups at a time, which stay together where the line ends. */
const oracle = computed(() => {
  const groups = nimiqGroups(config.contracts.nimiq_oracle);
  return groups.flatMap((group, at) => (at % 2 ? [] : [groups.slice(at, at + 2).join(" ")]));
});
</script>

<template>
  <main
    class="shores shores--facts shores--config"
    data-lean="even"
    data-active="both"
    :data-evm="config.evm.short_label.toLowerCase()"
  >
    <h1 class="unseen">Configuration</h1>

    <ShoreSide chain="nimiq" name="Nimiq" :suffix="config.nimiq.suffix">
      <template #first>
        <div class="side__head narrow">
          <h2 class="side__heading">{{ COMPARE.heading }}</h2>
          <p>{{ COMPARE.text }}</p>
        </div>
      </template>
      <template #about>
        <p class="side__fact">
          <b>Network: {{ config.network_id }}</b>
        </p>
        <p class="side__long wide">Hub: {{ config.hub_url }}</p>
      </template>
      <template #band>
        <p id="nimiq-contract" class="number__label">Bridge contract on Nimiq</p>
        <!-- Texts with spaces between them, so that it is selected and copied as one. -->
        <p class="address address--nimiq">
          <template v-for="(group, at) in bridge" :key="at"
            >{{ at ? " " : "" }}<span class="address__group">{{ group }}</span></template
          >
        </p>
        <CopyButton :text="bridge.join(' ')" :otherwise="YOURSELF" of="nimiq-contract" />
      </template>
      <template #act>
        <h3 class="side__heading wide">{{ COMPARE.heading }}</h3>
        <p class="side__text wide">{{ COMPARE.text }}</p>
        <p class="narrow">Oracle: <span class="side__all">{{ oracle.join(" ") }}</span></p>
      </template>
    </ShoreSide>

    <ShoreSide chain="evm" :name="evm" :suffix="config.evm.suffix">
      <template #about>
        <p class="side__fact">
          <b>Chain id: {{ config.evm.chain_id }}</b>
        </p>
        <p class="wide">Gas is paid in {{ config.evm.native_symbol }}</p>
      </template>
      <template #band>
        <p id="evm-contract" class="number__label">
          <span class="wide">Bridge contract on {{ evm }}, also the wNIM token</span
          ><span class="narrow">Bridge contract, also the wNIM token</span>
        </p>
        <p class="address">{{ config.contracts.evm_bridge }}</p>
        <CopyButton :text="config.contracts.evm_bridge" :otherwise="YOURSELF" of="evm-contract" />
      </template>
      <template #act>
        <p class="narrow">
          Oracle:<br /><span class="side__all side__oracle-evm">{{
            config.contracts.evm_oracle
          }}</span>
        </p>
        <table class="facts wide">
          <tbody>
            <tr>
              <th scope="row">Oracle on {{ evm }}</th>
              <td>
                <span class="facts__evm">{{ config.contracts.evm_oracle }}</span>
              </td>
            </tr>
            <tr>
              <th scope="row">Oracle on Nimiq</th>
              <td>
                <template v-for="(pair, at) in oracle" :key="at"
                  >{{ at ? " " : "" }}<span class="facts__pair">{{ pair }}</span></template
                >
              </td>
            </tr>
          </tbody>
        </table>
      </template>
    </ShoreSide>
  </main>
</template>
