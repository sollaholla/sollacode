import {
  adjustTokenContrast,
  ensureTokenContrast as ensureSharedTokenContrast,
} from "@t3tools/shared/colorContrast";

export function adjustDiffTokenContrast(foreground: string, background: string): string | null {
  return adjustTokenContrast(foreground, background);
}

const SHIKI_STYLE_ATTR_REGEX = /\bstyle="([^"]*)"/g;
const INLINE_FOREGROUND_COLOR_REGEX = /(^|;\s*)(color\s*:\s*)(#[0-9a-fA-F]{3,8})\b/gi;

/**
 * Adjust a single hex token foreground color so it reaches WCAG AA (4.5:1)
 * contrast against `backgroundHex`, returning the original color if already
 * compliant or non-hex.
 */
export function ensureTokenContrast(
  color: string | undefined,
  backgroundHex: string,
): string | undefined {
  return ensureSharedTokenContrast(color, backgroundHex);
}

/**
 * Adjust inline Shiki token foreground colors in pre-rendered HTML so every
 * syntax token achieves at least WCAG AA (4.5:1) contrast against `backgroundHex`.
 */
export function adjustShikiHtmlContrast(html: string, backgroundHex: string): string {
  const adjustedCache = new Map<string, string | null>();
  return html.replace(SHIKI_STYLE_ATTR_REGEX, (_attrMatch, styleValue: string) => {
    const updatedStyle = styleValue.replace(
      INLINE_FOREGROUND_COLOR_REGEX,
      (declMatch, lead: string, prop: string, color: string) => {
        const key = color.toLowerCase();
        let adjusted = adjustedCache.get(key);
        if (adjusted === undefined) {
          adjusted = adjustDiffTokenContrast(color, backgroundHex);
          adjustedCache.set(key, adjusted);
        }
        return adjusted ? `${lead}${prop}${adjusted}` : declMatch;
      },
    );
    return `style="${updatedStyle}"`;
  });
}

const colorContexts = new WeakMap<Document, CanvasRenderingContext2D | null>();
const pendingFrames = new WeakMap<HTMLElement, number>();
const trackedDiffHosts = new WeakMap<Document, Set<HTMLElement>>();
const trackedFileHosts = new WeakMap<Document, Set<HTMLElement>>();
const themeObservers = new WeakMap<Document, MutationObserver>();

function getTrackedSet(
  map: WeakMap<Document, Set<HTMLElement>>,
  document: Document,
): Set<HTMLElement> {
  let set = map.get(document);
  if (!set) {
    set = new Set();
    map.set(document, set);
  }
  return set;
}

function ensureThemeObserver(document: Document): void {
  if (themeObservers.has(document)) return;
  const view = document.defaultView;
  const root = document.documentElement;
  if (!view || !root || typeof view.MutationObserver !== "function") return;

  // Re-evaluate Shadow DOM syntax token contrast immediately when the root theme
  // flips so dark-mode inline tokens never flash white-on-white while Shiki's
  // worker re-highlights asynchronously.
  const observer = new view.MutationObserver(() => {
    const diffHosts = trackedDiffHosts.get(document);
    if (diffHosts) {
      for (const host of diffHosts) {
        if (!host.isConnected) {
          diffHosts.delete(host);
          continue;
        }
        updateDiffTokenContrast(host, view);
      }
    }
    const fileHosts = trackedFileHosts.get(document);
    if (fileHosts) {
      for (const host of fileHosts) {
        if (!host.isConnected) {
          fileHosts.delete(host);
          continue;
        }
        updateFileTokenContrast(host, view);
      }
    }
  });
  observer.observe(root, {
    attributes: true,
    attributeFilter: ["class", "style", "data-theme"],
  });
  themeObservers.set(document, observer);
}

function maybeDisconnectThemeObserver(document: Document): void {
  const diffCount = trackedDiffHosts.get(document)?.size ?? 0;
  const fileCount = trackedFileHosts.get(document)?.size ?? 0;
  if (diffCount === 0 && fileCount === 0) {
    themeObservers.get(document)?.disconnect();
    themeObservers.delete(document);
  }
}

const WORD_HIGHLIGHT = "[data-diff-span]";
const WORD_HIGHLIGHT_CONTENT = `${WORD_HIGHLIGHT}, ${WORD_HIGHLIGHT} *`;
const TOKEN_SELECTOR = "[data-line][data-line-type] span[style]";
const CONTRAST_STYLE = "style[data-diff-token-contrast]";

function parseCssColorAlpha(color: string | undefined): number | null {
  if (!color) return 0;
  const trimmed = color.trim().toLowerCase();
  if (trimmed === "" || trimmed === "transparent") return 0;
  // CSS Color 4 slash-alpha: `oklab(0.992 0 0 / 0.7)`, `color(srgb 1 1 1 / 0)`, `rgb(0 0 0 / 50%)`.
  const slashAlpha = /\/\s*([\d.]+)(%?)\s*\)$/u.exec(trimmed);
  if (slashAlpha) {
    const raw = Number(slashAlpha[1]);
    if (!Number.isFinite(raw)) return null;
    return slashAlpha[2] === "%" ? raw / 100 : raw;
  }
  if (trimmed.startsWith("rgba(") || trimmed.startsWith("hsla(")) {
    const legacyAlpha = /,\s*([\d.]+)(%?)\s*\)$/u.exec(trimmed);
    if (legacyAlpha) {
      const raw = Number(legacyAlpha[1]);
      if (!Number.isFinite(raw)) return null;
      return legacyAlpha[2] === "%" ? raw / 100 : raw;
    }
  }
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 4) return Number.parseInt(hex[3]! + hex[3]!, 16) / 255;
    if (hex.length === 8) return Number.parseInt(hex.slice(6, 8), 16) / 255;
  }
  return 1;
}

export function isTransparentCssColor(color: string | undefined): boolean {
  const alpha = parseCssColorAlpha(color);
  return alpha !== null && alpha <= 0;
}

export function isOpaqueCssColor(color: string): boolean {
  const alpha = parseCssColorAlpha(color);
  return alpha !== null && alpha >= 1;
}

/**
 * Walks up from `host` to the nearest opaque ancestor background so transparent
 * diff/file hosts in Light Mode never composite against transparent black.
 */
export function collectHostBackgroundLayers(host: HTMLElement, view: Window): string[] {
  const layers: string[] = [];
  let cursor: HTMLElement | null = host;
  while (cursor) {
    const bg = view.getComputedStyle(cursor).backgroundColor;
    if (!isTransparentCssColor(bg)) {
      layers.push(bg);
      if (isOpaqueCssColor(bg)) break;
    }
    cursor = cursor.parentElement;
  }
  if (layers.length === 0) {
    const isDark = host.ownerDocument.documentElement.classList.contains("dark");
    layers.push(isDark ? "#0a0a0a" : "#ffffff");
  }
  return layers.toReversed();
}

function compositeColor(context: CanvasRenderingContext2D, colors: readonly string[]): string {
  // Canvas resolves CSS color spaces and composites translucent word highlights in sRGB.
  context.clearRect(0, 0, 1, 1);
  for (const color of colors) {
    if (isTransparentCssColor(color)) continue;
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
  const hostBackgroundLayers = collectHostBackgroundLayers(host, view);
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
        ...hostBackgroundLayers,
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
  const document = host.ownerDocument;
  const view = document.defaultView;
  if (!view) return;

  const pending = pendingFrames.get(host);
  if (phase === "unmount") {
    if (pending !== undefined) view.cancelAnimationFrame(pending);
    pendingFrames.delete(host);
    trackedDiffHosts.get(document)?.delete(host);
    maybeDisconnectThemeObserver(document);
    host.shadowRoot?.querySelector(CONTRAST_STYLE)?.remove();
  } else {
    getTrackedSet(trackedDiffHosts, document).add(host);
    ensureThemeObserver(document);
    if (pending === undefined) {
      pendingFrames.set(
        host,
        view.requestAnimationFrame(() => {
          pendingFrames.delete(host);
          if (host.isConnected) updateDiffTokenContrast(host, view);
        }),
      );
    }
  }
}

const FILE_TOKEN_SELECTOR = "[data-line] span[style]";

function updateFileTokenContrast(host: HTMLElement, view: Window): void {
  const shadow = host.shadowRoot;
  const root = shadow?.querySelector("[data-file]") ?? shadow?.querySelector("pre");
  if (!shadow || !root) return;

  const document = host.ownerDocument;
  if (!colorContexts.has(document)) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    colorContexts.set(document, canvas.getContext("2d", { willReadFrequently: true }));
  }
  const context = colorContexts.get(document);
  if (!context) return;

  const background = compositeColor(context, [
    ...collectHostBackgroundLayers(host, view),
    view.getComputedStyle(root).backgroundColor,
  ]);
  const seen = new Set<string>();
  const rules: string[] = [];

  for (const token of root.querySelectorAll<HTMLElement>(FILE_TOKEN_SELECTOR)) {
    const originalColor = token.style.color;
    if (!originalColor) continue;
    const inlineStyle = token.getAttribute("style");
    if (!inlineStyle || seen.has(inlineStyle)) continue;
    seen.add(inlineStyle);
    const foreground = compositeColor(context, [background, originalColor]);
    const adjusted = adjustDiffTokenContrast(foreground, background);
    if (adjusted) {
      rules.push(`[data-line] span[style=${CSS.escape(inlineStyle)}]{color:${adjusted}!important}`);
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

/** Coalesce Pierre `<File>` renders into one shadow-DOM syntax token contrast pass per frame. */
export function syncFileTokenContrast(
  host: HTMLElement,
  _file: unknown,
  phase: "mount" | "update" | "unmount",
): void {
  const document = host.ownerDocument;
  const view = document.defaultView;
  if (!view) return;

  const pending = pendingFrames.get(host);
  if (phase === "unmount") {
    if (pending !== undefined) view.cancelAnimationFrame(pending);
    pendingFrames.delete(host);
    trackedFileHosts.get(document)?.delete(host);
    maybeDisconnectThemeObserver(document);
    host.shadowRoot?.querySelector(CONTRAST_STYLE)?.remove();
  } else {
    getTrackedSet(trackedFileHosts, document).add(host);
    ensureThemeObserver(document);
    if (pending === undefined) {
      pendingFrames.set(
        host,
        view.requestAnimationFrame(() => {
          pendingFrames.delete(host);
          if (host.isConnected) updateFileTokenContrast(host, view);
        }),
      );
    }
  }
}
