// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import githubDarkDefault from "@shikijs/themes/github-dark-default";
import githubLightDefault from "@shikijs/themes/github-light-default";
import { SENDER_AVATAR_HUES } from "@t3tools/client-runtime/state/thread-provenance";
import { describe, expect, it } from "vite-plus/test";

import {
  MOBILE_CODE_SURFACE_BACKGROUNDS,
  resolveMobileSyntaxTokenColor,
  type MobileCodeSurface,
} from "../features/review/shikiReviewHighlighter";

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
          contrastRatio(t["--color-switch-track"]!, surface),
          `${variant} --color-switch-track on ${surface}`,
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

      const userCodeSurface = composite(
        parseColor(t["--color-md-user-code-bg"]!),
        parseColor(t["--color-user-bubble"]!),
      );
      const userCodeBg = `rgb(${userCodeSurface.r}, ${userCodeSurface.g}, ${userCodeSurface.b})`;
      expect(
        contrastRatio(t["--color-md-user-code-text"]!, userCodeBg),
        `${variant} md-user-code-text on md-user-code-bg over user-bubble`,
      ).toBeGreaterThanOrEqual(4.5);

      const userFenceSurface = composite(
        parseColor(t["--color-md-user-fence-bg"]!),
        parseColor(t["--color-user-bubble"]!),
      );
      const userFenceBg = `rgb(${userFenceSurface.r}, ${userFenceSurface.g}, ${userFenceSurface.b})`;
      expect(
        contrastRatio(t["--color-md-user-fence-text"]!, userFenceBg),
        `${variant} md-user-fence-text on md-user-fence-bg over user-bubble`,
      ).toBeGreaterThanOrEqual(4.5);

      for (const surface of [t["--color-screen"]!, t["--color-card"]!]) {
        expect(
          contrastRatio(t["--color-md-link"]!, surface),
          `${variant} md-link on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);

        const mdCodeSurface = composite(parseColor(t["--color-md-code-bg"]!), parseColor(surface));
        const mdCodeBg = `rgb(${mdCodeSurface.r}, ${mdCodeSurface.g}, ${mdCodeSurface.b})`;
        expect(
          contrastRatio(t["--color-md-code-text"]!, mdCodeBg),
          `${variant} md-code-text on md-code-bg over ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);

        const skillSurface = composite(
          parseColor(t["--color-inline-skill-background"]!),
          parseColor(surface),
        );
        const skillBg = `rgb(${skillSurface.r}, ${skillSurface.g}, ${skillSurface.b})`;
        expect(
          contrastRatio(t["--color-inline-skill-foreground"]!, skillBg),
          `${variant} inline-skill-foreground on inline-skill-background over ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps threadFeedMarkdown MARKDOWN_COLORS synced with global.css and WCAG AA >= 4.5:1", () => {
    expect(cssPath).toBeDefined();
    const css = NodeFS.readFileSync(cssPath!, "utf8");
    const markdownPath = NodePath.join(
      NodePath.dirname(cssPath!),
      "src/features/threads/feed/threadFeedMarkdown.tsx",
    );
    const markdownSource = NodeFS.readFileSync(markdownPath, "utf8");

    // Guard against user-bubble links falling back to outer `markdownLinkColor`
    // (1.05:1 light / 2.13:1 dark on `#0066d6`) or low-contrast fuchsia skill text.
    const createRendererStart = markdownSource.indexOf("const createMarkdownRenderers");
    const createRendererEnd = markdownSource.indexOf("const userTheme:", createRendererStart);
    expect(createRendererStart).toBeGreaterThan(-1);
    expect(createRendererEnd).toBeGreaterThan(createRendererStart);
    const rendererBody = markdownSource.slice(createRendererStart, createRendererEnd);
    expect(rendererBody).not.toContain("markdownLinkColor");
    expect(markdownSource).not.toContain('skillTextColor: "#f0abfc"');

    const extractPalette = (variant: "light" | "dark"): Record<string, string> => {
      const marker = `  ${variant}: {`;
      const start = markdownSource.indexOf(marker);
      expect(start, `expected ${variant} in MARKDOWN_COLORS`).toBeGreaterThan(-1);
      const end = markdownSource.indexOf("  },", start);
      const block = markdownSource.slice(start, end);
      const entries: Record<string, string> = {};
      for (const match of block.matchAll(/(\w+):\s*"([^"]+)"/gu)) {
        entries[match[1]!] = match[2]!;
      }
      return entries;
    };

    for (const variant of ["light", "dark"] as const) {
      const t = extractVariantTokens(css, variant);
      const m = extractPalette(variant);
      const userBubble = t["--color-user-bubble"]!;
      const screen = t["--color-screen"]!;

      expect(m.userCodeBackground).toBe(t["--color-md-user-code-bg"]);
      expect(m.userCodeText).toBe(t["--color-md-user-code-text"]);
      expect(m.userFenceBackground).toBe(t["--color-md-user-fence-bg"]);
      expect(m.userFenceText).toBe(t["--color-md-user-fence-text"]);

      expect(contrastRatio(m.userBody!, userBubble)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(m.link!, screen)).toBeGreaterThanOrEqual(4.5);

      const userCodeSurface = composite(parseColor(m.userCodeBackground!), parseColor(userBubble));
      const userCodeBg = `rgb(${userCodeSurface.r}, ${userCodeSurface.g}, ${userCodeSurface.b})`;
      expect(
        contrastRatio(m.userCodeText!, userCodeBg),
        `${variant} userCodeText on userCodeBackground`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(m.userInlineCodeText!, userCodeBg),
        `${variant} userInlineCodeText on userCodeBackground`,
      ).toBeGreaterThanOrEqual(4.5);

      const userFenceSurface = composite(
        parseColor(m.userFenceBackground!),
        parseColor(userBubble),
      );
      const userFenceBg = `rgb(${userFenceSurface.r}, ${userFenceSurface.g}, ${userFenceSurface.b})`;
      expect(
        contrastRatio(m.userFenceText!, userFenceBg),
        `${variant} userFenceText on userFenceBackground`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(t["--color-user-bubble-foreground-muted"]!, userFenceBg),
        `${variant} user code header on userFenceBackground`,
      ).toBeGreaterThanOrEqual(4.5);

      const codeSurface = composite(parseColor(m.codeBackground!), parseColor(screen));
      const codeBg = `rgb(${codeSurface.r}, ${codeSurface.g}, ${codeSurface.b})`;
      expect(
        contrastRatio(m.inlineCodeText!, codeBg),
        `${variant} inlineCodeText on codeBackground`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(t["--color-foreground-muted"]!, codeBg),
        `${variant} assistant code header on codeBackground`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    // Code block language headers must use semantic muted tokens rather than stacking `opacity-70`.
    expect(markdownSource).not.toContain("uppercase opacity-70");
  });

  it("keeps every mobile Shiki token and sender avatar hue >= 4.5:1 across all light and dark surfaces", () => {
    const collectThemeColors = (theme: {
      readonly fg?: string;
      readonly tokenColors?: ReadonlyArray<{
        readonly settings?: { readonly foreground?: string };
      }>;
    }): string[] => {
      const colors = new Set<string>();
      if (theme.fg) colors.add(theme.fg);
      for (const entry of theme.tokenColors ?? []) {
        if (entry.settings?.foreground) {
          colors.add(entry.settings.foreground);
        }
      }
      return [...colors];
    };

    const surfaces = Object.keys(MOBILE_CODE_SURFACE_BACKGROUNDS.light) as Array<MobileCodeSurface>;
    for (const [variant, theme] of [
      ["light", githubLightDefault],
      ["dark", githubDarkDefault],
    ] as const) {
      const rawColors = collectThemeColors(theme);
      expect(rawColors.length).toBeGreaterThan(10);
      for (const surface of surfaces) {
        const bg = MOBILE_CODE_SURFACE_BACKGROUNDS[variant][surface];
        for (const rawColor of rawColors) {
          const resolved = resolveMobileSyntaxTokenColor({
            color: rawColor,
            theme: variant,
            surface,
          });
          expect(resolved).toBeDefined();
          expect(
            contrastRatio(resolved!, bg),
            `${variant} Shiki token ${rawColor} -> ${resolved} on ${surface} (${bg})`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }

    const hslToRgb = (h: number, sPercent: number, lPercent: number): string => {
      const s = sPercent / 100;
      const l = lPercent / 100;
      const c = (1 - Math.abs(2 * l - 1)) * s;
      const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
      const m = l - c / 2;
      const [r1, g1, b1] =
        h < 60
          ? [c, x, 0]
          : h < 120
            ? [x, c, 0]
            : h < 180
              ? [0, c, x]
              : h < 240
                ? [0, x, c]
                : h < 300
                  ? [x, 0, c]
                  : [c, 0, x];
      return `rgb(${Math.round((r1 + m) * 255)}, ${Math.round((g1 + m) * 255)}, ${Math.round((b1 + m) * 255)})`;
    };

    for (const hue of SENDER_AVATAR_HUES) {
      const bg = hslToRgb(hue, 35, 35);
      expect(
        contrastRatio("#ffffff", bg),
        `sender avatar hsl(${hue}, 35%, 35%) with white monogram`,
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

      // Guard against text-emerald-700 / text-rose-700 over translucent fills (< 4.5:1 on light #f2f2f7).
      if (
        (/\bbg-emerald-500\/\d+/u.test(source) || /\bbg-subtle-strong\b/u.test(source)) &&
        /(?<!dark:)\btext-emerald-700\b/u.test(source)
      ) {
        issues.push(
          `${rel} combines bg-emerald-500/* or bg-subtle-strong with text-emerald-700 (< 4.5:1 on light #f2f2f7; use text-emerald-800)`,
        );
      }
      if (/\bbg-rose-500\/\d+/u.test(source) && /(?<!dark:)\btext-rose-700\b/u.test(source)) {
        issues.push(
          `${rel} combines bg-rose-500/* with text-rose-700 (< 4.5:1 on stacked light tints; use text-rose-800)`,
        );
      }

      // Guard against translucent white scrim pills over `--color-user-bubble` (3.78:1 with white text).
      if (/--color-user-bubble|\bbg-user-bubble\b/u.test(source)) {
        lines.forEach((lineText, idx) => {
          if (/\bbg-white\/\d+/u.test(lineText) && /\btext-white\b/u.test(lineText)) {
            issues.push(
              `${rel}:${idx + 1} bg-white/* pill with text-white over user-bubble (< 4.5:1; use bg-black/20)`,
            );
          }
        });
      }

      // Guard against hardcoded white icon tint inside a `bg-primary` surface (2.17:1 on dark gold).
      lines.forEach((lineText, idx) => {
        if (!/\bbg-primary\b/u.test(lineText)) return;
        const nearby = lines.slice(idx, Math.min(lines.length, idx + 8)).join("\n");
        if (/tintColor\s*=\s*["'](?:#fff|#ffffff|white)["']/iu.test(nearby)) {
          issues.push(
            `${rel}:${idx + 1} hardcoded white tintColor inside bg-primary (2.17:1 on dark gold; use --color-primary-foreground)`,
          );
        }
      });

      // Every React Native <Switch> must declare an explicit accessibilityLabel.
      for (const switchMatch of source.matchAll(/<Switch\b[\s\S]*?\/>/gu)) {
        if (!/\baccessibilityLabel\s*=/u.test(switchMatch[0])) {
          const line = source.slice(0, switchMatch.index).split("\n").length;
          issues.push(`${rel}:${line} <Switch> is missing accessibilityLabel`);
        }
      }

      // Guard against hardcoded neutral-500 icon tints that ignore theme tokens.
      lines.forEach((lineText, idx) => {
        if (/tintColor\s*=\s*["']#737373["']/iu.test(lineText)) {
          issues.push(
            `${rel}:${idx + 1} hardcoded tintColor="#737373" (use useThemeColor("--color-icon-subtle"))`,
          );
        }
      });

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

  it("ensures native diff chrome, Shiki palettes, and markdown blockquote links meet WCAG 2.2 AA (>= 4.5:1)", async () => {
    const { compositeCssColors, contrastRatioRgb, parseCssColor } =
      await import("@t3tools/shared/colorContrast");
    const { createNativeReviewDiffTheme } =
      await import("../features/review/nativeReviewDiffAdapter");
    const {
      NATIVE_REVIEW_DIFF_SURFACE_BACKGROUNDS,
      PIERRE_DARK_SHIKI_THEME,
      PIERRE_LIGHT_SHIKI_THEME,
    } = await import("../features/diffs/nativeReviewDiffHighlighter");

    const checkContrast = (label: string, fgHex: string, bgHex: string) => {
      const ratio = contrastRatioRgb(parseCssColor(fgHex)!, parseCssColor(bgHex)!);
      expect(ratio, `${label} (${fgHex} on ${bgHex})`).toBeGreaterThanOrEqual(4.5);
    };

    for (const scheme of ["light", "dark"] as const) {
      const theme = createNativeReviewDiffTheme(scheme);
      const surfaces = NATIVE_REVIEW_DIFF_SURFACE_BACKGROUNDS[scheme];
      checkContrast(`${scheme} native diff text on bg`, theme.text, theme.background);
      checkContrast(`${scheme} native diff text on addBg`, theme.text, surfaces.add);
      checkContrast(`${scheme} native diff text on deleteBg`, theme.text, surfaces.delete);
      checkContrast(`${scheme} native diff text on addWord`, theme.text, surfaces.addWord);
      checkContrast(`${scheme} native diff text on deleteWord`, theme.text, surfaces.deleteWord);
      checkContrast(`${scheme} native diff mutedText on bg`, theme.mutedText, theme.background);
      checkContrast(
        `${scheme} native diff hunkText on hunkBg`,
        theme.hunkText,
        theme.hunkBackground,
      );
      checkContrast(`${scheme} native diff addText on addBg`, theme.addText, theme.addBackground);
      checkContrast(`${scheme} native diff addText on bg`, theme.addText, theme.background);
      checkContrast(
        `${scheme} native diff deleteText on deleteBg`,
        theme.deleteText,
        theme.deleteBackground,
      );
      checkContrast(`${scheme} native diff deleteText on bg`, theme.deleteText, theme.background);

      const shikiTheme = scheme === "light" ? PIERRE_LIGHT_SHIKI_THEME : PIERRE_DARK_SHIKI_THEME;
      for (const entry of shikiTheme.settings) {
        const fg = entry.settings.foreground;
        if (!fg) continue;
        checkContrast(`${scheme} shiki ${entry.scope ?? "base"} on bg`, fg, theme.background);
        checkContrast(`${scheme} shiki ${entry.scope ?? "base"} on addBg`, fg, theme.addBackground);
        checkContrast(
          `${scheme} shiki ${entry.scope ?? "base"} on deleteBg`,
          fg,
          theme.deleteBackground,
        );
      }
    }

    // Light markdown link over blockquote tint (`rgba(0,0,0,0.02)` over `#f2f2f7`).
    const lightBlockquoteBg = compositeCssColors("#f2f2f7", ["rgba(0, 0, 0, 0.02)"]);
    checkContrast("light --color-md-link on blockquote", "#1d4ed8", lightBlockquoteBg);
  });
});
