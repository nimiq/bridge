// What runs inside the page: the layout rules, the wait until it has settled, and the lookup of
// what a step names. Each function is sent to the browser as its source, so none of them may use
// anything from outside itself.

export interface Found {
  rule: string;
  text: string;
}

export interface Measured {
  found: Found[];
  /** Rules that could not run, as the page lacks what they look at. */
  skipped: { rule: string; because: string }[];
}

/**
 * Look at what is visible, and name what breaks a rule:
 *
 * - `page-wider`: the page scrolls sideways, or an open dialog does.
 * - `tiny`: text under 10 px, or an ellipsis that leaves nothing of its text.
 * - `outside-window`: visible text or a target lies left of the window, or right of it where the
 *   page does not scroll to it, unless a scroll container holds it.
 * - `outside-side`: the text, or a button, of a `[data-shore]` reaches beyond it. By the rectangles
 *   of the text itself (`Range.getClientRects`, cut down to the line's box where that is smaller),
 *   as far as nothing clips them.
 * - `under-sign`: the same, into the `[data-sign]` on the border.
 * - `cut`: an element clips its content at any edge, without dots that are drawn. Dots count only
 *   for text directly in a block, in one line. A field is cut by the width of what is in it, or if
 *   it is lower than its line. Boxes that clip only a decoration are not told.
 * - `small-target`: a link, button, field, summary, `[role=button|menuitem|tab]` or tick box (with
 *   its label) under 44 px in either direction. A link is left out only on a line of running text.
 */
export function measure(): Measured {
  const found: Found[] = [];
  const skipped: Measured["skipped"] = [];
  const SLACK = 0.5;
  const TARGET = 44;

  interface Box {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }

  const box = (rect: DOMRect | Box): Box => ({
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
  });
  const meet = (a: Box, b: Box): Box | null => {
    const result = {
      left: Math.max(a.left, b.left),
      top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right),
      bottom: Math.min(a.bottom, b.bottom),
    };
    return result.right > result.left && result.bottom > result.top ? result : null;
  };
  const words = (text: string | null | undefined) =>
    (text ?? "").replace(/\s+/g, " ").trim().slice(0, 70);
  const name = (element: Element) => {
    const input = element as HTMLInputElement;
    const text =
      words(element.textContent) ||
      words(element.getAttribute("aria-label")) ||
      words(input.value) ||
      words(input.placeholder);
    return `<${element.localName}> "${text}"`;
  };
  const visible = (element: Element) => {
    if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  /** Where `inside` of something in `element` can be seen: what clipping parents leave of it. */
  const seen = (inside: Box, element: Element | null, stop: Element | null): Box | null => {
    let result: Box | null = inside;
    for (let parent = element; parent && parent !== stop && result; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const clips = (value: string) => value !== "visible";
      if (
        parent !== document.documentElement &&
        (clips(style.overflowX) || clips(style.overflowY))
      ) {
        result = meet(result, box(parent.getBoundingClientRect()));
      }
      // It clips what is in it, as a menu that scrolls by itself, but nothing around it clips it.
      if (style.position === "fixed") break;
    }
    return result;
  };
  const textNodes = (root: Element) => {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (words(node.nodeValue)) nodes.push(node as Text);
    }
    return nodes;
  };
  /** The boxes of a text: the font's, or the line's where a tight line height makes that smaller. */
  const textBoxes = (node: Text) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const line = node.parentElement
      ? Number.parseFloat(getComputedStyle(node.parentElement).lineHeight)
      : Number.NaN;
    return [...range.getClientRects()]
      .filter((rect) => rect.width > 0 && rect.height > 0)
      .map((rect): Box => {
        if (!(line > 0 && line < rect.height)) return box(rect);
        const middle = (rect.top + rect.bottom) / 2;
        return {
          left: rect.left,
          right: rect.right,
          top: middle - line / 2,
          bottom: middle + line / 2,
        };
      });
  };
  const doors =
    "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=menuitem], [role=tab]";
  /** Everything that is seen inside `root`: pieces of text, and the boxes of targets. */
  const fixedIn = (element: Element | null) => {
    for (let item = element; item; item = item.parentElement) {
      if (getComputedStyle(item).position === "fixed") return true;
    }
    return false;
  };
  const piecesIn = (root: Element, stop: Element | null, skip: (element: Element) => boolean) => {
    const pieces: { box: Box; text: string; fixed: boolean }[] = [];
    for (const node of textNodes(root)) {
      const parent = node.parentElement;
      if (!parent || !visible(parent) || skip(parent)) continue;
      for (const rect of textBoxes(node)) {
        const shown = seen(rect, parent, stop);
        if (shown) pieces.push({ box: shown, text: words(node.nodeValue), fixed: fixedIn(parent) });
      }
    }
    for (const element of root.querySelectorAll(doors)) {
      if (!visible(element) || skip(element)) continue;
      const shown = seen(box(element.getBoundingClientRect()), element, stop);
      if (shown) {
        pieces.push({
          box: shown,
          text: words(element.textContent) || name(element),
          fixed: fixedIn(element),
        });
      }
    }
    return pieces;
  };

  // The page is wider than the window.
  const root = document.documentElement;
  const wider = root.scrollWidth > root.clientWidth;
  if (wider) {
    const reaching = [...document.body.querySelectorAll("*")].filter((element) => {
      if (!visible(element)) return false;
      const shown = seen(box(element.getBoundingClientRect()), element, null);
      return shown !== null && shown.right > root.clientWidth + SLACK;
    });
    // The innermost: what a parent reaches, it reaches by one of these.
    const innermost = reaching.filter(
      (element) => !reaching.some((other) => other !== element && element.contains(other)),
    );
    const names = innermost.slice(0, 4).map(name).join(", ");
    found.push({
      rule: "page-wider",
      text: `${root.scrollWidth} px wide in a window of ${root.clientWidth} px${names ? `: ${names}` : ""}`,
    });
  }

  for (const dialog of document.querySelectorAll("dialog[open]")) {
    if (dialog.scrollWidth <= dialog.clientWidth) continue;
    const widths = `${dialog.scrollWidth} px wide in ${dialog.clientWidth} px`;
    found.push({ rule: "page-wider", text: `the dialog "${name(dialog)}" is ${widths}` });
  }

  // Text that is there, but cannot be read.
  const unread = new Set<string>();
  for (const node of textNodes(document.body)) {
    const parent = node.parentElement;
    const text = words(node.nodeValue);
    if (!parent?.checkVisibility() || !text || unread.has(text)) continue;
    const { fontSize, textOverflow } = getComputedStyle(parent);
    // What has no width at all is only looked at for its dots.
    if (!visible(parent) && textOverflow !== "ellipsis") continue;
    const size = Number.parseFloat(fontSize);
    // Not what is there for screen readers only, which has a box of 1 px, but no dots.
    const lost = textOverflow === "ellipsis" && parent.clientWidth < size;
    if (size >= 10 && !(lost && parent.scrollWidth > parent.clientWidth)) continue;
    unread.add(text);
    const why = size < 10 ? `has ${size.toFixed(1)} px` : `has ${parent.clientWidth} px of width`;
    found.push({ rule: "tiny", text: `"${text}" ${why}` });
  }

  // Text and targets outside the window, which the page does not scroll to.
  const gone = new Set<string>();
  for (const { box: shown, text, fixed } of piecesIn(document.body, null, () => false)) {
    // Above the page, or, for what stays in the window, below it. Below the page is just more page.
    const top = shown.top + (fixed ? 0 : window.scrollY) < -SLACK;
    const bottom = fixed && shown.bottom > window.innerHeight + SLACK;
    const left = shown.left < -SLACK;
    const right = !wider && shown.right > root.clientWidth + SLACK;
    const where = left ? "left of" : right ? "right of" : top ? "above" : bottom ? "below" : null;
    if (where && !gone.has(text)) {
      gone.add(text);
      found.push({ rule: "outside-window", text: `"${text}" is ${where} the window` });
    }
  }

  // Text and buttons against their side and the sign on the border.
  const shores = [...document.querySelectorAll("[data-shore]")];
  const signs = [...document.querySelectorAll("[data-sign]")].filter(visible);
  if (!shores.length) {
    const because = "the page has no [data-shore]";
    skipped.push({ rule: "outside-side", because }, { rule: "under-sign", because });
  } else if (!signs.length) {
    skipped.push({ rule: "under-sign", because: "the page has no [data-sign]" });
  }
  const insideSign = (element: Element) => signs.some((sign) => sign.contains(element));
  const told = new Set<string>();
  for (const shore of shores) {
    const side = box(shore.getBoundingClientRect());
    const sideName = shore.getAttribute("data-shore");
    for (const { box: shown, text } of piecesIn(shore, shore, insideSign)) {
      const out =
        shown.left < side.left - SLACK ||
        shown.right > side.right + SLACK ||
        shown.top < side.top - SLACK ||
        shown.bottom > side.bottom + SLACK;
      const key = (rule: string) => `${rule}|${sideName}|${text}`;
      if (out && !told.has(key("outside-side"))) {
        told.add(key("outside-side"));
        found.push({
          rule: "outside-side",
          text: `${sideName}: "${text}" reaches outside its side`,
        });
      }
      for (const sign of signs) {
        const under = meet(
          {
            left: shown.left + SLACK,
            top: shown.top + SLACK,
            right: shown.right - SLACK,
            bottom: shown.bottom - SLACK,
          },
          box(sign.getBoundingClientRect()),
        );
        if (under && !told.has(key("under-sign"))) {
          told.add(key("under-sign"));
          found.push({ rule: "under-sign", text: `${sideName}: "${text}" is under the sign` });
        }
      }
    }
  }

  // Cut.
  const contentful = (element: Element) => {
    const boxes: Box[] = [];
    for (const node of textNodes(element)) boxes.push(...textBoxes(node));
    for (const inner of element.querySelectorAll(
      "img, svg, button, input, select, textarea, video, canvas",
    )) {
      if (visible(inner)) boxes.push(box(inner.getBoundingClientRect()));
    }
    return boxes;
  };
  /** Whether the browser draws dots where this block cuts its text: only for text in one line, in the block itself or in inline boxes in it. */
  const dotted = (element: Element) => {
    const style = getComputedStyle(element);
    if (!style.textOverflow.includes("ellipsis")) return false;
    if (!["block", "inline-block", "flow-root", "list-item"].includes(style.display)) return false;
    const nodes = textNodes(element);
    for (const node of nodes) {
      for (
        let parent = node.parentElement;
        parent && parent !== element;
        parent = parent.parentElement
      ) {
        if (getComputedStyle(parent).display !== "inline") return false;
      }
    }
    // One line: every piece lies on the first one's, whatever its size.
    const pieces = nodes.flatMap((node) => textBoxes(node));
    const [first] = pieces;
    return pieces.every(
      (piece) =>
        Math.min(piece.bottom, first!.bottom) - Math.max(piece.top, first!.top) >
        Math.min(piece.bottom - piece.top, first!.bottom - first!.top) / 2,
    );
  };
  /** The height of a line of this field's text, as the browser sets it. */
  const lineOf = (element: Element, style: CSSStyleDeclaration) => {
    const probe = document.createElement("span");
    probe.textContent = "Hg";
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.whiteSpace = "nowrap";
    // Each part by itself: the shorthand is empty where one has no place in it, as a stretch of
    // 125% or variation settings have not.
    for (const property of [
      "fontFamily",
      "fontSize",
      "fontWeight",
      "fontStyle",
      "fontStretch",
      "fontVariationSettings",
      "fontFeatureSettings",
      "fontVariantNumeric",
      "fontVariantCaps",
      "fontKerning",
      "lineHeight",
      "letterSpacing",
      "textTransform",
    ] as const) {
      probe.style[property] = style[property];
    }
    element.parentElement?.append(probe);
    const height = probe.getBoundingClientRect().height;
    probe.remove();
    return height;
  };
  for (const element of [document.body, ...document.body.querySelectorAll("*")]) {
    const style = getComputedStyle(element);
    const field =
      element instanceof HTMLInputElement &&
      ![
        "checkbox",
        "radio",
        "range",
        "color",
        "file",
        "button",
        "submit",
        "reset",
        "image",
      ].includes(element.type);
    const clipsX = ["hidden", "clip"].includes(style.overflowX) || field;
    const clipsY = ["hidden", "clip"].includes(style.overflowY);
    if (!clipsX && !clipsY && !field) continue;
    // Something clipped to nothing, as the text for screen readers is, is not seen.
    if (!visible(element) || element.clientWidth <= 1 || element.clientHeight <= 1) continue;
    const clamped = style.webkitLineClamp !== "none" && style.webkitLineClamp !== "";
    let cut = false;
    if (field) {
      const inner =
        element.clientHeight -
        Number.parseFloat(style.paddingTop) -
        Number.parseFloat(style.paddingBottom);
      cut =
        (!style.textOverflow.includes("ellipsis") &&
          element.scrollWidth > element.clientWidth + 1) ||
        inner < lineOf(element, style) - 1;
    } else {
      const frame = element.getBoundingClientRect();
      const [left, top] = [frame.left + element.clientLeft, frame.top + element.clientTop];
      const edge = {
        left,
        top,
        right: left + element.clientWidth,
        bottom: top + element.clientHeight,
      };
      const dots = dotted(element);
      cut = contentful(element).some(
        (piece) =>
          (clipsX && !dots && (piece.right > edge.right + 1 || piece.left < edge.left - 1)) ||
          (clipsY && !clamped && (piece.bottom > edge.bottom + 1 || piece.top < edge.top - 1)),
      );
    }
    if (cut) found.push({ rule: "cut", text: `${name(element)} cuts its content` });
  }

  // Targets of 44 px.
  const isTick = (element: Element): element is HTMLInputElement =>
    element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type);
  const wordCount = (text: string | null) => (text?.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  /**
   * Whether a link stands in running text: three words or more in its flow, which only a `<br>` or
   * a block ends, so a link that wrapped onto a line of its own is still in it.
   */
  const inText = (link: Element) => {
    let block = link.parentElement;
    while (block && getComputedStyle(block).display === "inline") block = block.parentElement;
    if (!block) return false;
    const display = getComputedStyle(block).display;
    if (display.includes("flex") || display.includes("grid")) return false;
    const breaks = [...block.querySelectorAll("br")];
    /** What flow a node is in: the nearest block, and how many breaks of it come before. */
    const flowOf = (node: Node) => {
      let owner = node.parentElement;
      while (owner && getComputedStyle(owner).display === "inline") owner = owner.parentElement;
      const before = breaks.filter(
        (item) =>
          owner?.contains(item) &&
          item.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).length;
      return { owner, before };
    };
    const mine = flowOf(link);
    let count = 0;
    for (const node of textNodes(block)) {
      const parent = node.parentElement;
      if (!parent || parent.closest("a[href], button, summary")) continue;
      const theirs = flowOf(node);
      if (theirs.owner === mine.owner && theirs.before === mine.before) {
        count += wordCount(node.nodeValue);
      }
    }
    return count >= 3;
  };
  const targets =
    "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=menuitem], [role=tab]";
  for (const element of document.querySelectorAll(targets)) {
    let wide: Box | null = null;
    let text = name(element);
    if (isTick(element)) {
      // With its label, which is what is clicked.
      const parts = [element, ...(element.labels ?? [])].filter(visible);
      if (!parts.length) continue;
      const boxes = parts.map((part) => box(part.getBoundingClientRect()));
      wide = {
        left: Math.min(...boxes.map((b) => b.left)),
        top: Math.min(...boxes.map((b) => b.top)),
        right: Math.max(...boxes.map((b) => b.right)),
        bottom: Math.max(...boxes.map((b) => b.bottom)),
      };
      text = `<input ${element.type}> "${words(element.labels?.[0]?.textContent)}"`;
    } else {
      if (!visible(element)) continue;
      if (element.localName === "a" && inText(element)) continue;
      wide = box(element.getBoundingClientRect());
    }
    const [width, height] = [wide.right - wide.left, wide.bottom - wide.top];
    if (width < TARGET - 0.1 || height < TARGET - 0.1) {
      found.push({
        rule: "small-target",
        text: `${text} is ${Math.round(width)} x ${Math.round(height)} px`,
      });
    }
  }

  return { found, skipped };
}

/**
 * Wait until nothing moves: no change of the page for `quiet` ms, no running transition, no
 * request of the stand-in server left, and every font loaded. Gives up after `limit` ms and says
 * so.
 */
export async function settle(quiet: number, limit: number): Promise<{ ok: boolean }> {
  const started = performance.now();
  const pending = () => {
    const preview = (window as unknown as { __preview?: { pending: number } }).__preview;
    return preview ? preview.pending > 0 : false;
  };
  const moving = () =>
    document.getAnimations().some((animation) => {
      const timing = animation.effect?.getComputedTiming();
      return animation.playState === "running" && timing?.iterations !== Infinity;
    });
  const loading = () => [...document.fonts].some((font) => font.status === "loading");
  let changed = performance.now();
  const watcher = new MutationObserver(() => {
    changed = performance.now();
  });
  watcher.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  try {
    await document.fonts.ready;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const calm = performance.now() - changed >= quiet && !pending() && !moving() && !loading();
      if (calm) return { ok: true };
      if (performance.now() - started > limit) return { ok: false };
    }
  } finally {
    watcher.disconnect();
  }
}

/**
 * The centre of what a step names, scrolled into view; null if nothing shows that. A click takes a
 * button, link or the like by the whole of its text or label, else by its beginning. A field is
 * named after "into": by a button of its form, else by a side (`nimiq` or `evm`, as `data-shore`
 * says), else by its label. Without "into" it is the first field. `disabled` says the target cannot
 * be used.
 */
export function locate(
  kind: "type" | "click",
  text: string,
): { x: number; y: number; disabled: boolean } | null {
  const words = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const doors =
    "a[href], button, summary, label, [role=button], [role=menuitem], [role=tab], input[type=checkbox], input[type=radio]";
  const shown = (element: Element) =>
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    element.getBoundingClientRect().width > 0;
  const label = (element: Element) =>
    words(element.getAttribute("aria-label") || element.textContent);
  const find = (wanted: string) => {
    const list = [...document.querySelectorAll(doors)].filter(shown);
    const target = words(wanted);
    return (
      list.find((element) => label(element) === target) ??
      list.find((element) => label(element).startsWith(target))
    );
  };
  const fields = (scope: ParentNode) =>
    [
      ...scope.querySelectorAll(
        "input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea",
      ),
    ].filter(shown);
  let element: Element | null | undefined;
  if (kind === "click") {
    element = find(text);
  } else {
    const at = text.lastIndexOf(" into ");
    if (at < 0) {
      element = fields(document)[0];
    } else {
      const target = words(text.slice(at + 6));
      const by = find(target);
      const shore = document.querySelector(`[data-shore="${target}"]`);
      if (by) {
        element = fields(by.closest("form, [data-shore], section, main") ?? document)[0];
      } else if (shore) {
        element = fields(shore)[0];
      } else {
        element = fields(document).find((field) => {
          const named = [
            field.getAttribute("aria-label"),
            field.getAttribute("placeholder"),
            field.getAttribute("name"),
            ...[...((field as HTMLInputElement).labels ?? [])].map((item) => item.textContent),
          ];
          return named.some((value) => words(value).includes(target));
        });
      }
    }
  }
  if (!element) return null;
  element.scrollIntoView({ block: "center", inline: "center" });
  const rect = element.getBoundingClientRect();
  const disabled = element.matches(":disabled") || element.getAttribute("aria-disabled") === "true";
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, disabled };
}
