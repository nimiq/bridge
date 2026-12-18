<script setup vapor lang="ts">
// The bridges of the server, each a link to its own page: another bridge is another address, and
// the page starts anew there. The one that the page is on is no link, and neither is another one
// while a wallet is asking the user about something.
import type { SwitcherView } from "../bridges.ts";
import SignIcon from "./SignIcon.vue";

defineProps<{
  view: SwitcherView;
  /** The part of the page that is shown, which the other bridge shows as well. */
  page: string;
}>();
</script>

<template>
  <nav class="bridges" aria-label="Bridges">
    <p class="bridges__label" aria-hidden="true">Bridge with</p>
    <a
      v-for="choice in view.choices"
      :key="choice.name"
      class="bridges__choice"
      :href="choice.current || choice.off ? undefined : `${choice.path}#${page}`"
      :aria-current="choice.current ? 'true' : undefined"
      :aria-disabled="choice.off ? 'true' : undefined"
    >
      <span class="bridges__text"
        ><span>{{ choice.label }}</span
        ><span v-if="choice.note" class="bridges__note">{{ choice.note }}</span></span
      >
      <SignIcon v-if="choice.current" name="done" />
    </a>
  </nav>
</template>
