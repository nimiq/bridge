// What counts as a press. Every button that asks a wallet, and Enter in the amount, goes through
// here, as a button may become another one under the finger: "Connect MetaMask", then "Burn wNIM".

import { onUnmounted, watch } from "vue";

/** For this long after a button got another meaning, a press was meant for the old one. */
const OLD_PRESS_MS = 500;

/** What is pressed down now, the pointer or a key that presses, and how many presses there were. */
const down = new Set<"pointer" | "key">();
let presses = 0;
/** The last press that is over for good: the click that it ends with, if any, has been there. */
let over = 0;

const isPressing = ({ key }: KeyboardEvent) => key === "Enter" || key === " ";
const begin = (by: "pointer" | "key") => {
  down.add(by);
  presses += 1;
};
const end = (...by: ("pointer" | "key")[]) => {
  for (const one of by) down.delete(one);
  const press = presses;
  // Its click comes right after this, but on touch screens not at once.
  setTimeout(() => {
    if (!down.size || press < presses) over = Math.max(over, press);
  }, OLD_PRESS_MS);
};
window.addEventListener("pointerdown", () => begin("pointer"), true);
window.addEventListener("pointerup", () => end("pointer"), true);
window.addEventListener("pointercancel", () => end("pointer"), true);
window.addEventListener("keydown", (e) => isPressing(e) && !e.repeat && begin("key"), true);
window.addEventListener("keyup", (event) => isPressing(event) && end("key"), true);
// A window that opened meanwhile gets the rest.
window.addEventListener("blur", () => end("pointer", "key"));

/**
 * Tell a press from what is left of the one before: the second half of a double click, a key that
 * is held down, a pointer that went down on what was there before, or the Enter that ends a word of
 * an input method.
 *
 * @param asks  what the button asks for, in words: with other ones it is another button. Null while
 *   it is not there
 * @param atOnce  it may be pressed as soon as it is there, as the user has just asked for it
 */
export function usePress(asks: () => string | null, atOnce = false) {
  let since = -Infinity;
  /** The press that was under way when the meaning changed. It was meant for the old one. */
  let old: number | null = null;
  const renew = () => {
    since = performance.now();
    old = down.size ? presses : null;
  };
  if (!atOnce) renew();
  onUnmounted(
    watch(asks, (_, before) => !(atOnce && before === null) && renew(), { flush: "sync" }),
  );

  return (event: MouseEvent | KeyboardEvent) => {
    if (old === presses && old > over) {
      // It ends with one click. What comes without a press of its own, as from a screen reader,
      // counts again after that.
      if (!down.size) old = null;
      return false;
    }
    return (
      event.detail <= 1 &&
      !("repeat" in event && (event.repeat || event.isComposing)) &&
      event.timeStamp - since >= OLD_PRESS_MS
    );
  };
}
