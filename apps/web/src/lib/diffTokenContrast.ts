import { contrastRatio, mixHex, relativeLuminance } from "../theme/colorThemes";

const MIN_DIFF_TOKEN_CONTRAST = 4.5;
const WHITE = "#ffffff";
const BLACK = "#000000";

export function adjustDiffTokenContrast(foreground: string, background: string): string | null {
  if (contrastRatio(foreground, background) >= MIN_DIFF_TOKEN_CONTRAST) return null;

  // Preserve the token's hue and its lighter/darker relationship when possible.
  const preferred = relativeLuminance(foreground) >= relativeLuminance(background) ? WHITE : BLACK;
  const target =
    contrastRatio(preferred, background) >= MIN_DIFF_TOKEN_CONTRAST
      ? preferred
      : preferred === WHITE
        ? BLACK
        : WHITE;

  let low = 0;
  let high = 1;
  let adjusted = target;
  for (let step = 0; step < 8; step += 1) {
    const amount = (low + high) / 2;
    const candidate = mixHex(foreground, target, amount);
    if (contrastRatio(candidate, background) >= MIN_DIFF_TOKEN_CONTRAST) {
      adjusted = candidate;
      high = amount;
    } else {
      low = amount;
    }
  }
  return adjusted;
}

const colorContexts = new WeakMap<Document, CanvasRenderingContext2D | null>();
const pendingFrames = new WeakMap<HTMLElement, number>();

const WORD_HIGHLIGHT = "[data-diff-span]";
const WORD_HIGHLIGHT_CONTENT = `${WORD_HIGHLIGHT}, ${WORD_HIGHLIGHT} *`;
const TOKEN_SELECTOR = "[data-line][data-line-type] span[style]";
const CONTRAST_STYLE = "style[data-diff-token-contrast]";

function compositeColor(context: CanvasRenderingContext2D, colors: readonly string[]): string {
  // Canvas resolves CSS color spaces and composites translucent word highlights in sRGB.
  context.clearRect(0, 0, 1, 1);
  for (const color of colors) {
    context.fillStyle = "transparent";
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
  }
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((channel) => channel!.toString(16).padStart(2, "0")).join("")}`;
}

function updateDiffTokenContrast(host: HTMLElement, view: Window): void {
  const shadow = host.shadowRoot;
  const diff = shadow?.querySelector("[data-diff]");
  if (!shadow || !diff) return;

  const document = host.ownerDocument;
  if (!colorContexts.has(document)) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    colorContexts.set(document, canvas.getContext("2d", { willReadFrequently: true }));
  }
  const context = colorContexts.get(document);
  if (!context) return;

  const base = view.getComputedStyle(diff).backgroundColor;
  const hostBackground = view.getComputedStyle(host).backgroundColor;
  const regions = new Map<string, { background: string; seen: Set<string> }>();
  const rules: string[] = [];

  for (const token of diff.querySelectorAll<HTMLElement>(TOKEN_SELECTOR)) {
    // The app passes a single syntax theme, which Pierre emits as inline token colors.
    const originalColor = token.style.color;
    if (!originalColor) continue;
    const row = token.closest("[data-line][data-line-type]")!;
    const highlight = token.closest(WORD_HIGHLIGHT);
    const lineType = row.getAttribute("data-line-type")!;
    const regionKey = highlight ? `${lineType}/word` : lineType;
    let region = regions.get(regionKey);
    if (!region) {
      // Pierre's inline spans inherit background-color. Each ancestor in the
      // highlighted word paints that color, including the syntax token itself.
      const wordBackgrounds: string[] = [];
      for (
        let layer: Element | null = token;
        layer && highlight?.contains(layer);
        layer = layer.parentElement
      ) {
        wordBackgrounds.push(view.getComputedStyle(layer).backgroundColor);
      }
      const background = compositeColor(context, [
        hostBackground,
        base,
        view.getComputedStyle(row).backgroundColor,
        ...wordBackgrounds.toReversed(),
      ]);
      region = { background, seen: new Set() };
      regions.set(regionKey, region);
    }

    const inlineStyle = token.getAttribute("style")!;
    if (region.seen.has(inlineStyle)) continue;
    region.seen.add(inlineStyle);
    const foreground = compositeColor(context, [region.background, originalColor]);
    const adjusted = adjustDiffTokenContrast(foreground, region.background);
    if (adjusted) {
      const regionSelector = `[data-line][data-line-type=${CSS.escape(lineType)}] span:${
        highlight ? "is" : "not"
      }(${WORD_HIGHLIGHT_CONTENT})`;
      rules.push(
        `${regionSelector}[style=${CSS.escape(inlineStyle)}]{color:${adjusted}!important}`,
      );
    }
  }

  const previous = shadow.querySelector<HTMLStyleElement>(CONTRAST_STYLE);
  if (rules.length === 0) {
    previous?.remove();
    return;
  }
  const style = previous ?? document.createElement("style");
  const css = rules.join("\n");
  if (style.textContent !== css) style.textContent = css;
  if (!previous) {
    style.setAttribute("data-diff-token-contrast", "");
    shadow.append(style);
  }
}

/** Coalesce Pierre's synchronous and worker renders into one contrast pass per frame. */
export function syncDiffTokenContrast(
  host: HTMLElement,
  _diff: unknown,
  phase: "mount" | "update" | "unmount",
): void {
  const view = host.ownerDocument.defaultView;
  if (!view) return;

  const pending = pendingFrames.get(host);
  if (phase === "unmount") {
    if (pending !== undefined) view.cancelAnimationFrame(pending);
    pendingFrames.delete(host);
    host.shadowRoot?.querySelector(CONTRAST_STYLE)?.remove();
  } else if (pending === undefined) {
    pendingFrames.set(
      host,
      view.requestAnimationFrame(() => {
        pendingFrames.delete(host);
        if (host.isConnected) updateDiffTokenContrast(host, view);
      }),
    );
  }
}
