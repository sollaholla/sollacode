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

  it("ensures all mobile className bg/text/border/font-t3 tokens resolve to global.css or Tailwind v4 built-ins", () => {
    expect(cssPath).toBeDefined();
    const css = NodeFS.readFileSync(cssPath!, "utf8");
    const mobileRoot = NodePath.dirname(cssPath!);
    const srcDir = NodePath.join(mobileRoot, "src");

    const lightColors = new Set(
      Object.keys(extractVariantTokens(css, "light")).map((name) => name.slice("--color-".length)),
    );
    const darkColors = new Set(
      Object.keys(extractVariantTokens(css, "dark")).map((name) => name.slice("--color-".length)),
    );
    // Light and dark token sets must stay symmetric so no surface renders transparent in one theme.
    expect([...lightColors].toSorted()).toEqual([...darkColors].toSorted());

    const definedTextSizes = new Set(
      [...css.matchAll(/--text-([a-z0-9-]+)\s*:/gu)]
        .map((match) => match[1]!)
        .filter((name) => !name.endsWith("--line-height")),
    );
    const definedFontUtilities = new Set(
      [...css.matchAll(/@utility\s+(font-t3-[a-z0-9-]+)\s*\{/gu)].map((match) => match[1]!),
    );

    const tailwindPaletteColor =
      /^(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950)$|^(?:white|black|transparent|current|inherit)$/u;
    const tailwindTextNonColor =
      /^(?:left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|xs|sm|base|lg|xl|[2-9]xl|\[.+\])$/u;
    const tailwindBgNonColor =
      /^(?:none|clip-[a-z]+|origin-[a-z]+|auto|cover|contain|center|top|bottom|left|right|repeat(?:-[xy]|-round|-space)?|no-repeat|fixed|local|scroll|linear-.*|radial-.*|conic-.*|\[.+\])$/u;
    const tailwindBorderNonColor =
      /^(?:0|2|4|8|t|r|b|l|x|y|s|e|solid|dashed|dotted|double|hidden|none|collapse|separate|continuous|spacing-.*|[trblxyse]-(?:0|2|4|8|\[.+\])|\[.+\])$/u;

    const isKnownColor = (value: string) =>
      lightColors.has(value) || tailwindPaletteColor.test(value);

    const walkSourceFiles = (dir: string, out: string[] = []): string[] => {
      for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = NodePath.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkSourceFiles(fullPath, out);
        } else if (/\.(?:ts|tsx)$/u.test(entry.name) && !/\.test\.(?:ts|tsx)$/u.test(entry.name)) {
          out.push(fullPath);
        }
      }
      return out;
    };

    // Extract string literals inside JSX `className=`/`*ClassName=` attributes
    // as well as standalone object properties like `pillClassName: "..."` / `textClassName: "..."`.
    const extractClassNameStrings = (source: string): Array<{ text: string; line: number }> => {
      const results: Array<{ text: string; line: number }> = [];
      const attrRegex = /\b(?:[a-zA-Z0-9_]*[Cc]lassName)\s*(?:=|:)\s*/gu;
      let match: RegExpExecArray | null;
      while ((match = attrRegex.exec(source)) !== null) {
        let index = match.index + match[0].length;
        const line = source.slice(0, match.index).split("\n").length;
        const first = source[index];
        if (first === '"' || first === "'" || first === "`") {
          const end = source.indexOf(first, index + 1);
          if (end > index) {
            const raw =
              first === "`"
                ? source.slice(index + 1, end).replace(/\$\{[^}]*\}/gu, " ")
                : source.slice(index + 1, end);
            results.push({ text: raw, line });
          }
          continue;
        }
        if (first === "{") {
          let depth = 1;
          index += 1;
          const start = index;
          let quote: string | null = null;
          while (index < source.length && depth > 0) {
            const ch = source[index]!;
            if (quote !== null) {
              if (ch === "\\") {
                index += 2;
                continue;
              }
              if (ch === quote) quote = null;
            } else if (ch === "/" && source[index + 1] === "/") {
              const nl = source.indexOf("\n", index + 2);
              index = nl === -1 ? source.length : nl + 1;
              continue;
            } else if (ch === "/" && source[index + 1] === "*") {
              const endComment = source.indexOf("*/", index + 2);
              index = endComment === -1 ? source.length : endComment + 2;
              continue;
            } else if (ch === '"' || ch === "'" || ch === "`") {
              quote = ch;
            } else if (ch === "{") {
              depth += 1;
            } else if (ch === "}") {
              depth -= 1;
            }
            index += 1;
          }
          const expr = source
            .slice(start, index - 1)
            .replace(/\/\/[^\n]*/gu, "")
            .replace(/\/\*[\s\S]*?\*\//gu, "");
          // Collect all quoted string segments & static template literal chunks.
          for (const lit of expr.matchAll(/"([^"]*)"|'([^']*)'|`([^`]*)`/gu)) {
            const raw = lit[1] ?? lit[2] ?? (lit[3] ?? "").replace(/\$\{[^}]*\}/gu, " ");
            results.push({ text: raw, line });
          }
        }
      }
      return results;
    };

    // Extract balanced JSX opening tags for container primitives (`<View>`, `<Pressable>`, `<Animated.View>`).
    const extractContainerClassNames = (
      source: string,
    ): Array<{ tag: string; classText: string; line: number }> => {
      const results: Array<{ tag: string; classText: string; line: number }> = [];
      const openRegex = /<(View|Pressable|Animated\.View)\b/gu;
      let match: RegExpExecArray | null;
      while ((match = openRegex.exec(source)) !== null) {
        const tagName = match[1]!;
        let index = match.index + match[0].length;
        let braceDepth = 0;
        let quote: string | null = null;
        while (index < source.length) {
          const ch = source[index]!;
          if (quote !== null) {
            if (ch === "\\") {
              index += 2;
              continue;
            }
            if (ch === quote) quote = null;
          } else if (ch === "/" && source[index + 1] === "/") {
            const nl = source.indexOf("\n", index + 2);
            index = nl === -1 ? source.length : nl + 1;
            continue;
          } else if (ch === "/" && source[index + 1] === "*") {
            const endComment = source.indexOf("*/", index + 2);
            index = endComment === -1 ? source.length : endComment + 2;
            continue;
          } else if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
          } else if (ch === "{") {
            braceDepth += 1;
          } else if (ch === "}") {
            braceDepth = Math.max(0, braceDepth - 1);
          } else if (ch === ">" && braceDepth === 0) {
            break;
          }
          index += 1;
        }
        const openTag = source.slice(match.index, index + 1);
        for (const entry of extractClassNameStrings(openTag)) {
          results.push({
            tag: tagName,
            classText: entry.text,
            line: source.slice(0, match.index).split("\n").length,
          });
        }
      }
      return results;
    };

    const issues: string[] = [];
    for (const filePath of walkSourceFiles(srcDir)) {
      const rel = NodePath.relative(mobileRoot, filePath);
      const source = NodeFS.readFileSync(filePath, "utf8");

      // Check for any custom `font-t3-*` token anywhere in source strings.
      for (const fontMatch of source.matchAll(/\b(font-t3-[a-z0-9-]+)\b/gu)) {
        const utility = fontMatch[1]!;
        if (!definedFontUtilities.has(utility)) {
          const line = source.slice(0, fontMatch.index).split("\n").length;
          issues.push(`${rel}:${line} undefined font utility "${utility}"`);
        }
      }

      // Reject known web-only token regressions even inside helper functions/objects.
      for (const webOnly of source.matchAll(
        /\b(?:bg-surface(?:-subtle|-muted)?|bg-background|bg-accent|text-muted-foreground|border-surface)\b/gu,
      )) {
        const line = source.slice(0, webOnly.index).split("\n").length;
        issues.push(
          `${rel}:${line} web-only token "${webOnly[0]}" is undefined in mobile global.css`,
        );
      }

      // React Native container primitives ignore text-* color classes; ensure text colors live on <Text>.
      for (const { tag, classText, line } of extractContainerClassNames(source)) {
        if (
          /\btext-(?:foreground|primary|danger|white|black|neutral|zinc|emerald|red|amber|sky|blue)/u.test(
            classText,
          )
        ) {
          issues.push(`${rel}:${line} <${tag}> has text-* color class (React Native ignores it)`);
        }
      }

      // Guard against low-contrast light-mode fills/text colors on mobile surfaces.
      const lines = source.split("\n");
      lines.forEach((lineText, idx) => {
        if (/\bbg-(?:emerald-600|green-500)(?!\/)\b/u.test(lineText)) {
          issues.push(
            `${rel}:${idx + 1} low-contrast fill "${lineText.trim()}" (use emerald-700/green-700 for white text/icons)`,
          );
        }
        if (/(?<!dark:)\btext-red-600\b/u.test(lineText)) {
          issues.push(
            `${rel}:${idx + 1} low-contrast light text-red-600 (4.27:1 on #f2f2f7; use text-danger-foreground)`,
          );
        }
      });

      // Guard against text-emerald-700 over translucent bg-emerald-500/* fills (4.34-4.42:1 on light #f2f2f7).
      if (/\bbg-emerald-500\/\d+/u.test(source) && /(?<!dark:)\btext-emerald-700\b/u.test(source)) {
        issues.push(
          `${rel} combines bg-emerald-500/* with text-emerald-700 (< 4.5:1 on light #f2f2f7; use text-emerald-800)`,
        );
      }

      for (const { text, line } of extractClassNameStrings(source)) {
        for (const rawToken of text.split(/\s+/u)) {
          if (!rawToken) continue;
          // Strip responsive/state variants like `dark:`, `active:`, `disabled:`.
          const base = rawToken.split(":").at(-1) ?? rawToken;
          // Strip opacity modifier like `/12`, `/45`, `/[0.08]`.
          const withoutOpacity = base.replace(/\/(?:\d+|\[[^\]]+\])$/u, "");

          if (withoutOpacity.startsWith("bg-")) {
            const value = withoutOpacity.slice(3);
            if (!isKnownColor(value) && !tailwindBgNonColor.test(value)) {
              issues.push(`${rel}:${line} undefined bg token "${rawToken}"`);
            }
          } else if (withoutOpacity.startsWith("text-")) {
            const value = withoutOpacity.slice(5);
            if (
              !isKnownColor(value) &&
              !definedTextSizes.has(value) &&
              !tailwindTextNonColor.test(value)
            ) {
              issues.push(`${rel}:${line} undefined text token "${rawToken}"`);
            }
          } else if (withoutOpacity.startsWith("border-")) {
            const value = withoutOpacity.slice(7);
            const sideColor = /^(?:t|r|b|l|x|y|s|e)-(.+)$/u.exec(value);
            const colorCandidate = sideColor ? sideColor[1]! : value;
            if (
              !isKnownColor(value) &&
              !isKnownColor(colorCandidate) &&
              !tailwindBorderNonColor.test(value)
            ) {
              issues.push(`${rel}:${line} undefined border token "${rawToken}"`);
            }
          }
        }
      }
    }

    expect(issues).toEqual([]);
  });
});
