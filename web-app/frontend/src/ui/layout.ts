// What depends on how the page is laid out.

/**
 * Be told whenever the page has been laid out in another size, and once right away.
 *
 * Not `resize`: some browsers fire that before they lay out anything, as when a phone is turned.
 *
 * @returns stops it
 */
export function onLayout(listener: () => void): () => void {
  const observer = new ResizeObserver(listener);
  observer.observe(document.documentElement);
  return () => observer.disconnect();
}
