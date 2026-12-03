// @effect-diagnostics globalDate:off - Browser preload helper runs outside Effect.

export interface CssVariableToken {
  readonly name: string;
  readonly resolvedValue: string;
  readonly kind: "color" | "length";
}

export interface DiscoveredCssVariables {
  readonly colors: ReadonlyArray<CssVariableToken>;
  readonly lengths: ReadonlyArray<CssVariableToken>;
}

const MAX_DISCOVERED_FONTS = 24;
const MAX_DISCOVERED_COLOR_VARS = 48;
const MAX_DISCOVERED_LENGTH_VARS = 48;
const MAX_ELEMENT_CLASSES = 200;

const STANDARD_FONT_FALLBACKS = [
  "inherit",
  "system-ui",
  "sans-serif",
  "serif",
  "monospace",
] as const;

const CSS_COLOR_FUNCTION_PATTERN =
  /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix)\()/i;

const CSS_COLOR_KEYWORD_SET = new Set([
  "transparent",
  "currentcolor",
  "black",
  "white",
  "red",
  "green",
  "blue",
  "yellow",
  "orange",
  "purple",
  "pink",
  "gray",
  "grey",
  "cyan",
  "magenta",
  "rebeccapurple",
]);

const CSS_LENGTH_VALUE_PATTERN =
  /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|%|vw|vh|dvh|svh|lvh|ch|ex|vmin|vmax)$/i;

const CSS_BARE_NUMBER_PATTERN = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

const CSS_LENGTH_KEYWORD_SET = new Set([
  "auto",
  "fit-content",
  "min-content",
  "max-content",
  "none",
  "normal",
  "inherit",
  "initial",
  "unset",
]);

const CSS_VALUE_FUNCTION_PATTERN = /^(?:var|calc|clamp|min|max)\(.+\)$/i;

function unquoteFontFamily(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Discover font families loaded on the inspected page plus the selected
 * element's computed font family and generic CSS fallbacks.
 */
export function discoverPageFontFamilies(input: {
  readonly documentFonts?: Iterable<{ readonly family?: string; readonly status?: string }> | null;
  readonly computedFontFamily?: string | null;
}): string[] {
  const results: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (value: string | null | undefined, maxCount: number): void => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key) || results.length >= maxCount) return;
    seen.add(key);
    results.push(trimmed);
  };

  if (input.computedFontFamily) {
    pushUnique(input.computedFontFamily, MAX_DISCOVERED_FONTS);
    const primaryToken = input.computedFontFamily.split(",")[0];
    if (primaryToken) {
      pushUnique(unquoteFontFamily(primaryToken), MAX_DISCOVERED_FONTS);
    }
  }

  if (input.documentFonts) {
    try {
      for (const face of input.documentFonts) {
        if (face.status && face.status !== "loaded" && face.status !== "loading") {
          continue;
        }
        if (face.family) {
          pushUnique(unquoteFontFamily(face.family), MAX_DISCOVERED_FONTS);
        }
      }
    } catch {
      // Ignore host document font enumeration errors.
    }
  }

  for (const fallback of STANDARD_FONT_FALLBACKS) {
    pushUnique(fallback, MAX_DISCOVERED_FONTS + STANDARD_FONT_FALLBACKS.length);
  }

  return results;
}

export function classifyCssVariableValue(value: string): "color" | "length" | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (
    CSS_COLOR_FUNCTION_PATTERN.test(trimmed) ||
    CSS_COLOR_KEYWORD_SET.has(trimmed.toLowerCase())
  ) {
    return "color";
  }
  if (trimmed === "0" || CSS_LENGTH_VALUE_PATTERN.test(trimmed)) {
    return "length";
  }
  return null;
}

function isRootSelectorText(selectorText: string): boolean {
  return selectorText.split(",").some((part) => {
    const normalized = part.trim().toLowerCase();
    return (
      normalized === ":root" ||
      normalized === "html" ||
      normalized.startsWith(":root[") ||
      normalized.startsWith(":root.") ||
      normalized.startsWith("html[") ||
      normalized.startsWith("html.")
    );
  });
}

interface StyleDeclarationLike {
  readonly length: number;
  item(index: number): string;
}

function isStyleDeclarationLike(value: unknown): value is StyleDeclarationLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "length" in value &&
    typeof value.length === "number" &&
    "item" in value &&
    typeof value.item === "function"
  );
}

function isRuleListLike(value: unknown): value is ArrayLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "length" in value &&
    typeof value.length === "number"
  );
}

function collectRootVarNamesFromRules(
  rules: ArrayLike<unknown>,
  names: Set<string>,
  depth = 0,
): void {
  if (depth > 4) return;
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (typeof rule !== "object" || rule === null) continue;
    const selectorText =
      "selectorText" in rule && typeof rule.selectorText === "string" ? rule.selectorText : null;
    const style = "style" in rule && isStyleDeclarationLike(rule.style) ? rule.style : null;
    if (selectorText !== null && style !== null && isRootSelectorText(selectorText)) {
      for (let styleIndex = 0; styleIndex < style.length; styleIndex += 1) {
        const property = style.item(styleIndex);
        if (property.startsWith("--") && !property.startsWith("--t3-")) {
          names.add(property);
        }
      }
    }
    if ("cssRules" in rule && isRuleListLike(rule.cssRules)) {
      collectRootVarNamesFromRules(rule.cssRules, names, depth + 1);
    }
  }
}

/**
 * Discover `:root` / `html` CSS custom properties from same-origin stylesheets,
 * safely skipping cross-origin stylesheets that throw `SecurityError`.
 */
export function discoverRootCssVariables(input: {
  readonly styleSheets: ArrayLike<{ readonly cssRules?: ArrayLike<unknown> }>;
  readonly resolveVariable: (name: string) => string;
}): DiscoveredCssVariables {
  const names = new Set<string>();
  for (let sheetIndex = 0; sheetIndex < input.styleSheets.length; sheetIndex += 1) {
    const sheet = input.styleSheets[sheetIndex];
    if (!sheet) continue;
    try {
      const rules = sheet.cssRules;
      if (rules) {
        collectRootVarNamesFromRules(rules, names);
      }
    } catch {
      // Cross-origin stylesheets throw SecurityError on `.cssRules`; skip safely.
    }
  }

  const colors: CssVariableToken[] = [];
  const lengths: CssVariableToken[] = [];
  for (const name of names) {
    const resolvedValue = input.resolveVariable(name).trim();
    if (!resolvedValue) continue;
    const kind = classifyCssVariableValue(resolvedValue);
    if (kind === "color" && colors.length < MAX_DISCOVERED_COLOR_VARS) {
      colors.push({ name, resolvedValue, kind });
    } else if (kind === "length" && lengths.length < MAX_DISCOVERED_LENGTH_VARS) {
      lengths.push({ name, resolvedValue, kind });
    }
  }

  return { colors, lengths };
}

/**
 * Normalize a flexible CSS length input:
 * - bare numbers (`16`, `1.5`) receive `defaultUnit` (e.g. `16px`)
 * - explicit CSS length units (`px`, `rem`, `em`, `%`, `vw`, `vh`, ...) pass through
 * - keywords (`auto`, `fit-content`, ...) and functions (`var(--...)`, `calc(...)`) pass through
 */
export function normalizeCssLengthInput(
  raw: string,
  defaultUnit = "px",
  options?: { readonly allowNegative?: boolean },
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const allowNegative = options?.allowNegative ?? false;
  if (!allowNegative && trimmed.startsWith("-")) {
    return null;
  }
  if (CSS_BARE_NUMBER_PATTERN.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || (!allowNegative && numeric < 0)) return null;
    return `${trimmed}${defaultUnit}`;
  }
  if (
    CSS_LENGTH_VALUE_PATTERN.test(trimmed) ||
    CSS_LENGTH_KEYWORD_SET.has(trimmed.toLowerCase()) ||
    CSS_VALUE_FUNCTION_PATTERN.test(trimmed)
  ) {
    return trimmed;
  }
  return null;
}

/**
 * Parse a positive pixel number from a bare numeric or `px`-suffixed string
 * (returns `null` for relative units like `%`, `rem`, `auto`, or `var(...)`).
 */
export function parsePositivePxValue(raw: string): number | null {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?|\.\d+)(?:px)?$/i.exec(trimmed);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function extractElementClassNames(classList: Iterable<string> | null | undefined): string[] {
  if (!classList) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  for (const entry of classList) {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    results.push(trimmed);
    if (results.length >= MAX_ELEMENT_CLASSES) break;
  }
  return results;
}
