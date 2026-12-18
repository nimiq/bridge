<script setup vapor lang="ts">
// The name of the page and the links to its four parts. Where these have no room, they are in a menu
// below a button, and on phones in one over the whole screen. Which of the three there is is for
// styles.css to say.
//
// A server with several bridges has them beside the name, in a menu named after the bridge that the
// page is on. Where the links are in a menu, the bridges are in it, too.
import { computed, useTemplateRef } from "vue";

import { withSign } from "../bridges.ts";
import type { State } from "../state.ts";
import type { Config } from "../types.ts";
import BridgeList from "./BridgeList.vue";
import BridgeSign from "./BridgeSign.vue";
import DropMenu from "./DropMenu.vue";
import PageLinks from "./PageLinks.vue";
import PhoneMenu from "./PhoneMenu.vue";
import SignIcon from "./SignIcon.vue";

const { bridge } = defineProps<{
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

/** The other bridges, if the server has any. */
const switcher = computed(() => bridge?.state.switcher.value ?? null);
const sign = computed(() => switcher.value?.sign ?? null);
/** What the menu of the bridges is called: by the bridge that the page is on. */
const bridgeName = computed(() => withSign(`Bridge: ${switcher.value?.label}`, sign.value));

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
    <template v-if="switcher">
      <span class="top__slash" aria-hidden="true">/</span>
      <DropMenu
        class="top__bridge"
        :names="{ closed: bridgeName, open: bridgeName }"
        @needless="goOn()"
      >
        <template #button>
          {{ switcher.label }}<BridgeSign :shown="switcher.sign !== null" /><SignIcon
            name="chevron"
          />
        </template>
        <BridgeList :view="switcher" :page="page" />
      </DropMenu>
    </template>
    <PageLinks
      class="top__links"
      :pages="pages"
      :page="page"
      :status="bridge?.state.status.value ?? null"
    />
    <template v-if="Object.keys(pages).length">
      <DropMenu
        class="top__drop"
        :names="{ closed: withSign('Menu', sign), open: 'Close menu' }"
        @needless="goOn()"
      >
        <template #button="{ open }">
          <SignIcon :name="open ? 'close' : 'menu'" /><BridgeSign :shown="!open && sign !== null" />
        </template>
        <template #default="{ close }">
          <PageLinks
            :pages="pages"
            :page="page"
            :status="bridge?.state.status.value ?? null"
            @go="close()"
          />
          <BridgeList v-if="switcher" :view="switcher" :page="page" />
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
