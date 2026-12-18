<script setup vapor lang="ts">
// The links to the parts of the page, and beside "Status" how the bridge is doing.
import { computed } from "vue";

import type { StatusView } from "../status-view.ts";

const { status } = defineProps<{
  /** The parts, by what stands after the "#". */
  pages: Record<string, string>;
  page: string;
  /** Null as long as the page does not know which bridge it is. */
  status: StatusView | null;
}>();
const emit = defineEmits<{
  /** One was chosen, perhaps that of the part that is shown. */
  go: [];
}>();

/** Read right after "Status". Null as long as nobody knows: then there is no sign. */
const said = computed(() => {
  const sign = status?.sign;
  return sign ? `: ${sign.charAt(0).toLowerCase()}${sign.slice(1)}` : null;
});
</script>

<template>
  <nav aria-label="Sections">
    <a
      v-for="(label, name) in pages"
      :key="name"
      class="top__link"
      :href="`#${name}`"
      :aria-current="name === page ? 'page' : undefined"
      @click="emit('go')"
      >{{ label
      }}<span
        v-if="name === 'status' && said"
        role="img"
        :class="status?.level === 'ok' ? 'top__dot' : 'top__alarm'"
        :aria-label="said"
        >{{ status?.level === "ok" ? "" : "!" }}</span
      ></a
    >
  </nav>
</template>
