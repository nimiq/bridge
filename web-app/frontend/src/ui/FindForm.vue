<script lang="ts">
/** The number of the newest search, of both forms: what an older one finds is listed, not shown. */
let newest = 0;
</script>

<script setup vapor lang="ts">
// Looks a transfer up by the hash of its first transaction.
import { computed, nextTick, onUnmounted, ref, useTemplateRef } from "vue";

import type { State } from "../state.ts";
import type { Kind } from "../types.ts";
import PressButton from "./PressButton.vue";

const { kind, state } = defineProps<{
  kind: Kind;
  /** The chain that it started on. */
  chain: string;
  state: State;
}>();
const emit = defineEmits<{
  /** The state shows it now. */
  found: [];
}>();

const hash = ref("");
const error = ref<string | null>(null);
/** The search for what is in the field, while it is under way. */
const current = ref<number | null>(null);
const asking = computed(() => current.value !== null);

const form = useTemplateRef<HTMLFormElement>("form");
const field = useTemplateRef<HTMLInputElement>("field");

// Whoever has left meanwhile is not called back.
onUnmounted(() => {
  current.value = null;
});

async function lookUp() {
  newest += 1;
  const search = newest;
  current.value = search;
  error.value = null;
  let id = "";
  try {
    id = await state.find(kind, hash.value);
  } catch (reason) {
    if (current.value === search) void tell(reason);
  }
  if (current.value !== search) return;
  current.value = null;
  if (!id || newest !== search) return;
  state.show(id);
  emit("found");
}

async function tell(reason: unknown) {
  error.value = reason instanceof Error ? reason.message : String(reason);
  await nextTick();
  const focused = document.activeElement;
  if (focused === document.body || form.value?.contains(focused)) field.value?.focus();
}

/** With another text in the field, an answer would be taken for one about that. */
function type(event: Event) {
  hash.value = (event.target as HTMLInputElement).value;
  error.value = null;
  current.value = null;
}

/** Enter presses the button below, again and again while it is held. */
function enter(event: KeyboardEvent) {
  if (event.repeat || event.isComposing) event.preventDefault();
}
</script>

<template>
  <form ref="form" class="find" @submit.prevent>
    <h2 class="find__heading">A {{ kind }} is missing?</h2>
    <label :for="`find-${kind}`">Its transaction hash on {{ chain }}</label>
    <div class="find__line">
      <input
        :id="`find-${kind}`"
        ref="field"
        class="find__field"
        :value="hash"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        :aria-invalid="error !== null || undefined"
        :aria-describedby="error === null ? undefined : `find-${kind}-error`"
        @input="type"
        @keydown.enter="enter"
      />
      <PressButton submit class="find__button" :asks="kind" at-once :off="asking" @press="lookUp()"
        ><span :class="{ find__idle: asking }">Look it up</span
        ><span v-if="asking" class="find__busy">Looking it up…</span></PressButton
      >
    </div>
    <p class="unseen" role="status">{{ asking ? "Looking it up…" : "" }}</p>
    <p v-if="error !== null" :id="`find-${kind}-error`" class="told" role="alert">{{ error }}</p>
  </form>
</template>
