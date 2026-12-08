// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

function parseColor(raw: string): RgbColor {
  const value = raw.trim();
  if (value.startsWith("#")) {
    const hex = value.slice(1);
    if (hex.length === 6) {
      const n = Number.parseInt(hex, 16);
      return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
    }
  }
  const rgbaMatch =
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/u.exec(value);
  if (rgbaMatch) {
    return {
      r: Number(rgbaMatch[1]),
      g: Number(rgbaMatch[2]),
      b: Number(rgbaMatch[3]),
      a: rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]),
    };
  }
  throw new Error(`Unsupported CSS color in global.css: ${value}`);
}

function composite(fg: RgbColor, bg: RgbColor): RgbColor {
  const a = fg.a;
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1,
  };
}

function relativeLuminance(color: RgbColor): number {
  const [r, g, b] = [color.r, color.g, color.b].map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(fgRaw: string, bgRaw: string): number {
  const bg = parseColor(bgRaw);
  const fg = composite(parseColor(fgRaw), bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractVariantTokens(css: string, variant: "light" | "dark"): Record<string, string> {
  const marker = `@variant ${variant} {`;
  const start = css.indexOf(marker);
  expect(start, `expected ${marker} in apps/mobile/global.css`).toBeGreaterThan(-1);
  let depth = 0;
  let end = -1;
  for (let i = start + marker.length - 1; i < css.length; i++) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  expect(end).toBeGreaterThan(start);
  const block = css.slice(start + marker.length, end);
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/(--color-[a-z0-9-]+)\s*:\s*([^;]+);/gu)) {
    tokens[match[1]!] = match[2]!.trim();
  }
  return tokens;
}

describe("apps/mobile global.css WCAG 2.2 AA contrast", () => {
  const cssPath = [
    NodePath.resolve(process.cwd(), "apps/mobile/global.css"),
    NodePath.resolve(process.cwd(), "global.css"),
  ].find((candidate) => NodeFS.existsSync(candidate));

  it("keeps all semantic text, primary, danger, and user-bubble tokens >= 4.5:1 in light and dark modes", () => {
    expect(cssPath).toBeDefined();
    const css = NodeFS.readFileSync(cssPath!, "utf8");

    for (const variant of ["light", "dark"] as const) {
      const t = extractVariantTokens(css, variant);
      const surfaces = [t["--color-screen"]!, t["--color-card"]!, t["--color-card-alt"]!];
      for (const surface of surfaces) {
        for (const fgName of [
          "--color-foreground",
          "--color-foreground-secondary",
          "--color-foreground-muted",
          "--color-foreground-tertiary",
        ] as const) {
          const ratio = contrastRatio(t[fgName]!, surface);
          expect(ratio, `${variant} ${fgName} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          contrastRatio(t["--color-primary"]!, surface),
          `${variant} --color-primary on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(t["--color-switch-active"]!, surface),
          `${variant} --color-switch-active on ${surface}`,
        ).toBeGreaterThanOrEqual(3.0);
        expect(
          contrastRatio(t["--color-icon-subtle"]!, surface),
          `${variant} --color-icon-subtle on ${surface}`,
        ).toBeGreaterThanOrEqual(3.0);
      }

      // Placeholder text must pass SC 1.4.3 (>= 4.5:1) on both input and screen surfaces.
      for (const inputSurface of [t["--color-input"]!, t["--color-screen"]!]) {
        expect(
          contrastRatio(t["--color-placeholder"]!, inputSurface),
          `${variant} --color-placeholder on ${inputSurface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      // Tertiary text must remain >= 4.5:1 even on `--color-subtle-strong` chips/pills.
      const subtleStrongBase = variant === "light" ? t["--color-screen"]! : t["--color-card-alt"]!;
      const subtleStrongColor = composite(
        parseColor(t["--color-subtle-strong"]!),
        parseColor(subtleStrongBase),
      );
      const subtleStrongBg = `rgb(${subtleStrongColor.r}, ${subtleStrongColor.g}, ${subtleStrongColor.b})`;
      expect(
        contrastRatio(t["--color-foreground-tertiary"]!, subtleStrongBg),
        `${variant} --color-foreground-tertiary on subtle-strong`,
      ).toBeGreaterThanOrEqual(4.5);

      expect(
        contrastRatio(t["--color-primary-foreground"]!, t["--color-primary"]!),
        `${variant} primary-foreground on primary`,
      ).toBeGreaterThanOrEqual(4.5);

      const dangerSurface = composite(
        parseColor(t["--color-danger"]!),
        parseColor(t["--color-card"]!),
      );
      const dangerBg = `rgb(${dangerSurface.r}, ${dangerSurface.g}, ${dangerSurface.b})`;
      expect(
        contrastRatio(t["--color-danger-foreground"]!, dangerBg),
        `${variant} danger-foreground on danger`,
      ).toBeGreaterThanOrEqual(4.5);

      expect(
        contrastRatio(t["--color-user-bubble-foreground"]!, t["--color-user-bubble"]!),
        `${variant} user-bubble-foreground on user-bubble`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(t["--color-user-bubble-foreground-muted"]!, t["--color-user-bubble"]!),
        `${variant} user-bubble-foreground-muted on user-bubble`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
