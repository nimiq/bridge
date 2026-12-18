<script setup vapor lang="ts">
// The name of the page and the links to its four parts. Where these have no room, they are in a menu
// below a button, and on phones in one over the whole screen. Which of the three there is is for
// styles.css to say.
import { useTemplateRef } from "vue";

import type { State } from "../state.ts";
import type { Config } from "../types.ts";
import DropMenu from "./DropMenu.vue";
import PageLinks from "./PageLinks.vue";
import PhoneMenu from "./PhoneMenu.vue";
import SignIcon from "./SignIcon.vue";

defineProps<{
  /** The parts, by what stands after the "#". */
  pages: Record<string, string>;
  page: string;
  /** Null as long as the page does not know which bridge it is. */
  bridge: { config: Config; state: State } | null;
}>();
const emit = defineEmits<{
  /** A wallet is asked for an account, and the Transfer page says what came of it. */
  asked: [];
}>();

const header = useTemplateRef<HTMLElement>("header");
/** A menu has closed, as the window has another width and its button is gone: go on at what is there. */
function goOn() {
  const ways = header.value?.querySelectorAll<HTMLElement>(":scope > :not(dialog) :is(a, button)");
  [...(ways ?? [])].find((way) => way.getClientRects().length)?.focus();
}
</script>

<template>
  <header ref="header" class="top">
    <span class="top__mark">Nimiq Bridge</span>
    <PageLinks
      class="top__links"
      :pages="pages"
      :page="page"
      :status="bridge?.state.status.value ?? null"
    />
    <template v-if="Object.keys(pages).length">
      <DropMenu
        class="top__drop"
        :names="{ closed: 'Menu', open: 'Close menu' }"
        @needless="goOn()"
      >
        <template #button="{ open }"><SignIcon :name="open ? 'close' : 'menu'" /></template>
        <template #default="{ close }">
          <PageLinks
            :pages="pages"
            :page="page"
            :status="bridge?.state.status.value ?? null"
            @go="close()"
          />
        </template>
      </DropMenu>
      <PhoneMenu
        :pages="pages"
        :page="page"
        :bridge="bridge"
        @asked="emit('asked')"
        @needless="goOn()"
      />
    </template>
  </header>
</template>
