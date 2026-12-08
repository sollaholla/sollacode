export interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const MIN_WCAG_AA_TEXT_CONTRAST = 4.5;
const WHITE_HEX = "#ffffff";
const BLACK_HEX = "#000000";

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function channelToHex(value: number): string {
  return clampByte(value).toString(16).padStart(2, "0");
}

export function rgbToHex(color: Pick<RgbaColor, "r" | "g" | "b">): string {
  return `#${channelToHex(color.r)}${channelToHex(color.g)}${channelToHex(color.b)}`;
}

/**
 * Parses `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, or `rgba(...)`
 * into 0..255 RGB channels and 0..1 alpha. Returns `null` for unsupported strings.
 */
export function parseCssColor(raw: string): RgbaColor | null {
  const value = raw.trim();
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    if (/^[0-9a-fA-F]{3}$/u.test(hex)) {
      return {
        r: Number.parseInt(hex[0]! + hex[0]!, 16),
        g: Number.parseInt(hex[1]! + hex[1]!, 16),
        b: Number.parseInt(hex[2]! + hex[2]!, 16),
        a: 1,
      };
    }
    if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
      return {
        r: Number.parseInt(hex[0]! + hex[0]!, 16),
        g: Number.parseInt(hex[1]! + hex[1]!, 16),
        b: Number.parseInt(hex[2]! + hex[2]!, 16),
        a: Number.parseInt(hex[3]! + hex[3]!, 16) / 255,
      };
    }
    if (/^[0-9a-fA-F]{6}$/u.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (/^[0-9a-fA-F]{8}$/u.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: Number.parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
    return null;
  }

  const rgbaMatch =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/iu.exec(value);
  if (!rgbaMatch) return null;
  return {
    r: clampByte(Number(rgbaMatch[1])),
    g: clampByte(Number(rgbaMatch[2])),
    b: clampByte(Number(rgbaMatch[3])),
    a: rgbaMatch[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(rgbaMatch[4]))),
  };
}

/** Alpha-composites a foreground RGBA color over an opaque RGB background. */
export function compositeRgba(fg: RgbaColor, bg: Pick<RgbaColor, "r" | "g" | "b">): RgbaColor {
  const alpha = Math.max(0, Math.min(1, fg.a));
  return {
    r: clampByte(fg.r * alpha + bg.r * (1 - alpha)),
    g: clampByte(fg.g * alpha + bg.g * (1 - alpha)),
    b: clampByte(fg.b * alpha + bg.b * (1 - alpha)),
    a: 1,
  };
}

/** Alpha-composites one or more CSS colors bottom-to-top over a base opaque hex color. */
export function compositeCssColors(baseHex: string, layers: ReadonlyArray<string>): string {
  let current = parseCssColor(baseHex) ?? { r: 0, g: 0, b: 0, a: 1 };
  for (const layer of layers) {
    const parsed = parseCssColor(layer);
    if (!parsed) continue;
    current = compositeRgba(parsed, current);
  }
  return rgbToHex(current);
}

export function relativeLuminanceRgb(color: Pick<RgbaColor, "r" | "g" | "b">): number {
  const linearize = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(color.r) + 0.7152 * linearize(color.g) + 0.0722 * linearize(color.b);
}

export function contrastRatioRgb(
  fg: Pick<RgbaColor, "r" | "g" | "b">,
  bg: Pick<RgbaColor, "r" | "g" | "b">,
): number {
  const l1 = relativeLuminanceRgb(fg);
  const l2 = relativeLuminanceRgb(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function mixRgb(
  from: Pick<RgbaColor, "r" | "g" | "b">,
  to: Pick<RgbaColor, "r" | "g" | "b">,
  amount: number,
): RgbaColor {
  return {
    r: clampByte(from.r + (to.r - from.r) * amount),
    g: clampByte(from.g + (to.g - from.g) * amount),
    b: clampByte(from.b + (to.b - from.b) * amount),
    a: 1,
  };
}

/**
 * Computes a hue-preserving hex color reaching at least `minContrast` against
 * `background`, alpha-compositing translucent foregrounds (including `#rrggbbaa`
 * and `rgba(...)`) before measuring contrast. Returns `null` if already compliant
 * or if either color cannot be parsed.
 */
export function adjustTokenContrast(
  foreground: string,
  background: string,
  minContrast: number = MIN_WCAG_AA_TEXT_CONTRAST,
): string | null {
  const parsedFg = parseCssColor(foreground);
  const parsedBg = parseCssColor(background);
  if (!parsedFg || !parsedBg) return null;

  const effectiveFg = parsedFg.a < 1 ? compositeRgba(parsedFg, parsedBg) : parsedFg;
  if (contrastRatioRgb(effectiveFg, parsedBg) >= minContrast) {
    return null;
  }

  const white = { r: 255, g: 255, b: 255 };
  const black = { r: 0, g: 0, b: 0 };
  const preferred =
    relativeLuminanceRgb(effectiveFg) >= relativeLuminanceRgb(parsedBg) ? white : black;
  const target =
    contrastRatioRgb(preferred, parsedBg) >= minContrast
      ? preferred
      : preferred === white
        ? black
        : white;

  let low = 0;
  let high = 1;
  let adjusted = target === white ? WHITE_HEX : BLACK_HEX;
  for (let step = 0; step < 8; step += 1) {
    const amount = (low + high) / 2;
    const candidate = mixRgb(effectiveFg, target, amount);
    if (contrastRatioRgb(candidate, parsedBg) >= minContrast) {
      adjusted = rgbToHex(candidate);
      high = amount;
    } else {
      low = amount;
    }
  }
  return adjusted;
}

/**
 * Ensures a syntax token color achieves at least WCAG 2.2 AA contrast (4.5:1)
 * against `backgroundHex`, returning an adjusted `#rrggbb` color when needed
 * or the normalized/original color when already compliant.
 */
export function ensureTokenContrast(
  color: string | null | undefined,
  backgroundHex: string,
  minContrast: number = MIN_WCAG_AA_TEXT_CONTRAST,
): string | undefined {
  if (!color) return undefined;
  const parsed = parseCssColor(color);
  if (!parsed) return color;
  const adjusted = adjustTokenContrast(color, backgroundHex, minContrast);
  if (adjusted) return adjusted;
  if (parsed.a < 1) {
    const parsedBg = parseCssColor(backgroundHex);
    return parsedBg ? rgbToHex(compositeRgba(parsed, parsedBg)) : color;
  }
  return rgbToHex(parsed);
}

/**
 * Creates a bounded memoized token-contrast resolver for high-frequency syntax
 * token rendering (e.g. mobile diffs & markdown code blocks).
 */
export function createTokenContrastCache(
  maxEntries: number = 512,
): (color: string | null | undefined, backgroundHex: string) => string | undefined {
  const cache = new Map<string, string | undefined>();
  return (color, backgroundHex) => {
    if (!color) return undefined;
    const key = `${color}\0${backgroundHex}`;
    const existing = cache.get(key);
    if (existing !== undefined || cache.has(key)) {
      return existing;
    }
    const resolved = ensureTokenContrast(color, backgroundHex);
    if (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, resolved);
    return resolved;
  };
}
