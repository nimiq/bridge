<script setup vapor lang="ts">
// What a side says below its band.
import type { Shore } from "../view.ts";

defineProps<{
  shore: Pick<Shore, "heading" | "strong" | "texts" | "bold">;
  /** So many of the first ones phones say somewhere else. */
  wide?: number;
}>();

/** A text, in front of what is bold in it, that, and the rest. */
function pieces(text: string, bold: string | null) {
  const at = bold === null ? -1 : text.indexOf(bold);
  if (bold === null || at < 0) return [text];
  return [text.slice(0, at), bold, text.slice(at + bold.length)];
}
</script>

<template>
  <p
    v-for="(text, index) in shore.texts"
    :key="index"
    class="side__text"
    :class="{ wide: index < (wide ?? 0) }"
  >
    <template v-if="index === 0 && !shore.heading && shore.strong"
      ><b>{{ shore.strong }}</b>{{ " " }}</template
    ><template v-for="(piece, place) in pieces(text, shore.bold)" :key="place"
      ><b v-if="place === 1">{{ piece }}</b><template v-else>{{ piece }}</template></template
    >
  </p>
</template>
