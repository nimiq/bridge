// Where the focus goes when the button that had it is gone, as after a lock was signed. Otherwise
// the browser puts it nowhere, and the keyboard has lost its place.

import { onUnmounted, watch, type Ref } from "vue";

import type { Chain } from "../types.ts";
import type { View } from "../view.ts";

/**
 * Put the focus on something that is no button, so that the keyboard goes on from there. It can have
 * the focus only until it loses it, or somebody clicks: otherwise each click on it would give it the
 * focus, and the next key would draw a ring there.
 */
export function focusOn(element: HTMLElement) {
  if (document.activeElement === element) return;
  const leave = () => {
    // Not if only the window has lost it.
    if (document.activeElement === element) return;
    element.removeAttribute("tabindex");
    element.removeEventListener("blur", leave);
    window.removeEventListener("pointerdown", drop, true);
  };
  const drop = () => {
    element.blur();
    // It may have left the page without a word.
    leave();
  };
  element.tabIndex = -1;
  element.addEventListener("blur", leave);
  window.addEventListener("pointerdown", drop, true);
  element.focus({ preventScroll: true });
}

interface Pressed {
  element: HTMLElement;
  /** The side to go on at: null for the one where the next step is. */
  chain: Chain | null;
  /** Go on in the amount, if there is one to enter, also if the button is still there. */
  toField: boolean;
}

/**
 * @param page  what the sides are in
 * @returns to be told of each press. It never moves the focus if the user has put it elsewhere.
 */
export function useFocus(view: Ref<View>, page: Ref<HTMLElement | null>) {
  let pressed: Pressed | null = null;

  const moved = ({ target }: Event) => {
    if (target !== pressed?.element) pressed = null;
  };
  window.addEventListener("pointerdown", moved, true);
  window.addEventListener("focusin", moved, true);
  onUnmounted(() => {
    window.removeEventListener("pointerdown", moved, true);
    window.removeEventListener("focusin", moved, true);
  });

  function goOn() {
    if (!pressed) return;
    const { element, chain, toField } = pressed;
    const focused = document.activeElement ?? document.body;
    if (focused !== document.body && focused !== element) return;
    const field = toField ? page.value?.querySelector<HTMLElement>("#amount") : null;
    if (!field && element.isConnected) return;
    pressed = null;
    if (field) return field.focus();
    const { active } = view.value;
    const at = chain ?? (active === "both" ? "nimiq" : active);
    const side = page.value?.querySelector<HTMLElement>(`[data-shore="${at}"]`);
    const next = side?.querySelector<HTMLElement>(".side__act :is(button, a):not([aria-disabled])");
    if (next) next.focus();
    else if (side) focusOn(side);
  }
  watch(view, goOn, { flush: "post" });

  return (element: HTMLElement, chain: Chain | null, toField = false) => {
    pressed = { element, chain, toField };
  };
}
