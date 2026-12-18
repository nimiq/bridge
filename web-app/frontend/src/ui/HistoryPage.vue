<script setup vapor lang="ts">
// The History page: this browser's transfers, and the search for one that is missing.
import { computed, nextTick, ref, useTemplateRef } from "vue";

import { NBSP } from "../format.ts";
import type { State } from "../state.ts";
import type { Config } from "../types.ts";
import ChainCell from "./ChainCell.vue";
import ClearFinished from "./ClearFinished.vue";
import FindForm from "./FindForm.vue";
import FittedAmount from "./FittedAmount.vue";
import { focusOn } from "./focus.ts";
import PressButton from "./PressButton.vue";
import SignIcon from "./SignIcon.vue";

const { state, config } = defineProps<{ state: State; config: Config }>();
const emit = defineEmits<{
  /** The state shows a transfer now, or room for a new one: go there. */
  leave: [to: "transfer" | "amount"];
}>();

const view = computed(() => state.history.value);
const evm = computed(() => config.evm.short_label);

function show(id: string) {
  state.show(id);
  emit("leave", "transfer");
}

function startNew() {
  state.startNew();
  emit("leave", "amount");
}

/** "Dec 15, 06:20 PM", which may go on in a second line only before its time. */
const withWholeTime = (when: string) => when.replace(/(?<=, \S+)\s(?=\S+$)/, NBSP);

// ── The list grows and shrinks ───────────────────────────────────────

const list = useTemplateRef<HTMLElement>("list");

/** Where the keyboard goes on when its button is gone, or the list longer. */
async function goOnAt(row: number) {
  await nextTick();
  const start = list.value?.querySelectorAll<HTMLElement>("tbody .cell--first")[row];
  const none = list.value?.querySelector<HTMLElement>(".none__title");
  const element = start ?? none;
  if (element) focusOn(element);
}

function showOlder() {
  const before = view.value.rows.length;
  state.showOlder();
  void goOnAt(before);
}

// ── The searches, on phones ──────────────────────────────────────────

/** Phones show them once they are asked for, so that the list comes first. Nor do they go when the
    window gets narrow while somebody types there. */
const finding = ref(false);
const searches = useTemplateRef<HTMLElement>("searches");

async function toggleSearches() {
  finding.value = !finding.value;
  await nextTick();
  if (finding.value) searches.value?.scrollIntoView({ block: "nearest" });
}
</script>

<template>
  <main class="past" :data-evm="config.evm.short_label.toLowerCase()">
    <h1 id="past" class="past__title">
      <span class="unseen wide">Past transfers</span><span class="narrow">History</span>
    </h1>
    <p class="past__kept narrow">
      Kept in this browser only. Unfinished transfers are also found on the chains.
    </p>

    <div ref="list">
      <!-- The roles are said, as a table that is laid out otherwise is none to some browsers. -->
      <table v-if="view.rows.length" class="list" role="table" aria-labelledby="past">
        <thead role="rowgroup">
          <tr role="row">
            <th class="list__name" scope="col" role="columnheader">
              Nimiq<span v-if="config.nimiq.suffix" class="list__suffix">{{
                config.nimiq.suffix
              }}</span>
            </th>
            <th scope="col" role="columnheader">Started</th>
            <th scope="col" role="columnheader"><span class="unseen">Direction</span></th>
            <th class="list__name" scope="col" role="columnheader">
              {{ evm
              }}<span v-if="config.evm.suffix" class="list__suffix">{{ config.evm.suffix }}</span>
            </th>
            <th scope="col" role="columnheader">Status</th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          <tr v-for="(row, index) in view.rows" :key="row.id" class="row" role="row">
            <th :id="`past-${index}`" scope="row" role="rowheader" data-shore="nimiq">
              <div class="cell--first">
                <ChainCell class="wide" :cell="row.nimiq" />
                <div class="row__title narrow">
                  <FittedAmount :text="row.phone.title" />
                  <span
                    class="sign sign--small"
                    :class="{ 'sign--alarm': row.sign !== 'arrow' }"
                    role="img"
                    :aria-label="row.way"
                    ><SignIcon :name="row.sign === 'arrow' ? row.direction : row.sign"
                  /></span>
                </div>
              </div>
            </th>
            <td class="wide" role="cell" data-shore="nimiq">
              {{ row.when }}<template v-if="row.took"><br />{{ row.took }}</template>
            </td>
            <td class="row__way wide" role="cell">
              <span
                class="sign sign--small"
                :class="{ 'sign--alarm': row.sign !== 'arrow' }"
                data-sign
                role="img"
                :aria-label="row.way"
                ><SignIcon :name="row.sign === 'arrow' ? row.direction : row.sign"
              /></span>
            </td>
            <td class="wide" role="cell" data-shore="evm"><ChainCell :cell="row.evm" /></td>
            <td role="cell" data-shore="evm">
              <div class="row__end" :class="{ 'row__end--noted': row.note }">
                <p>
                  <b :class="{ row__alarm: row.alarm }"
                    ><span class="wide">{{ row.status }}</span
                    ><span class="narrow">{{ row.phone.status }}</span></b
                  ><span v-if="row.note" class="row__note wide"><br />{{ row.note }}</span
                  ><span class="row__date wide"><br />{{ withWholeTime(row.when) }}</span
                  ><span class="row__when narrow"><br />{{ row.phone.when }}</span>
                </p>
                <PressButton
                  class="row__show"
                  :class="{ narrow: row.show === 'phone' }"
                  :asks="row.id"
                  :aria-describedby="`past-${index}`"
                  at-once
                  @press="show(row.id)"
                  >Show</PressButton
                >
              </div>
            </td>
          </tr>
        </tbody>
      </table>

      <template v-else>
        <div class="none__names">
          <p class="list__name">
            Nimiq<span v-if="config.nimiq.suffix" class="list__suffix">{{
              config.nimiq.suffix
            }}</span>
          </p>
          <p class="list__name">
            {{ evm
            }}<span v-if="config.evm.suffix" class="list__suffix">{{ config.evm.suffix }}</span>
          </p>
        </div>
        <div class="none">
          <div data-shore="nimiq">
            <h2 class="none__title">No transfers yet</h2>
            <p>Transfers you make in this browser are listed here.</p>
          </div>
          <div data-shore="evm">
            <PressButton class="button button--go none__new" asks="new" @press="startNew()"
              >New transfer</PressButton
            >
          </div>
        </div>
      </template>
    </div>

    <PressButton v-if="view.more" class="past__older" asks="older" at-once @press="showOlder()"
      >Show older</PressButton
    >

    <div class="past__end">
      <p v-if="view.rows.length" class="past__note wide" data-shore="nimiq">
        This list is kept in this browser only. Unfinished transfers are also found on the chains,
        from any device with the same wallets.
      </p>
      <ClearFinished class="wide" :state="state" @cleared="goOnAt(0)" />
      <PressButton
        class="button button--outline past__find narrow"
        asks="find"
        at-once
        :aria-expanded="finding"
        @press="toggleSearches()"
        >Find one by its hash</PressButton
      >
      <div
        ref="searches"
        class="past__searches"
        :data-open="finding || undefined"
        @focusin="finding = true"
      >
        <FindForm
          class="past__lock"
          kind="lock"
          chain="Nimiq"
          :state="state"
          data-shore="nimiq"
          @found="emit('leave', 'transfer')"
        />
        <FindForm
          class="past__burn"
          kind="burn"
          :chain="evm"
          :state="state"
          data-shore="evm"
          @found="emit('leave', 'transfer')"
        />
      </div>
      <ClearFinished class="narrow" :state="state" @cleared="goOnAt(0)" />
    </div>
  </main>
</template>
