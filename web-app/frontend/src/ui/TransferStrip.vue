<script setup vapor lang="ts">
// Another open transfer, in a white strip across both sides.
import type { Strip } from "../view.ts";
import PressButton from "./PressButton.vue";
import SignIcon from "./SignIcon.vue";

defineProps<{ strip: Strip }>();
const emit = defineEmits<{ show: [element: HTMLElement] }>();
</script>

<template>
  <section class="strip" aria-label="Another open transfer">
    <p class="strip__half" :class="{ wide: strip.towards === 'evm' }">
      <b>{{ strip.nimiq.title }}</b><br />{{ strip.nimiq.text }}
    </p>
    <div class="strip__half strip__half--last">
      <p :class="{ wide: strip.towards === 'nimiq' }">
        <b>{{ strip.evm.title }}</b><br />{{ strip.evm.text }}
      </p>
      <PressButton
        class="strip__show"
        :asks="strip.id ?? 'stranger'"
        @press="(element) => emit('show', element)"
        >{{ strip.label }}</PressButton
      >
    </div>
    <span class="sign sign--small" aria-hidden="true">
      <SignIcon :name="strip.towards === 'evm' ? 'to-evm' : 'to-nimiq'" />
    </span>
  </section>
</template>
