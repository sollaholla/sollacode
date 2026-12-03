import { describe, expect, it } from "vite-plus/test";

import {
  classifyCssVariableValue,
  discoverPageFontFamilies,
  discoverRootCssVariables,
  extractElementClassNames,
  normalizeCssLengthInput,
  parsePositivePxValue,
} from "./styleTweakerDiscovery.ts";

describe("styleTweakerDiscovery", () => {
  it("discovers loaded page fonts, element computed font, and generic fallbacks without duplicates", () => {
    const fonts = discoverPageFontFamilies({
      computedFontFamily: '"Inter", system-ui, sans-serif',
      documentFonts: [
        { family: '"Inter"', status: "loaded" },
        { family: "'JetBrains Mono'", status: "loaded" },
        { family: "UnloadedFont", status: "unloaded" },
        { family: "Plus Jakarta Sans", status: "loading" },
      ],
    });

    expect(fonts[0]).toBe('"Inter", system-ui, sans-serif');
    expect(fonts).toContain("Inter");
    expect(fonts).toContain("JetBrains Mono");
    expect(fonts).toContain("Plus Jakarta Sans");
    expect(fonts).not.toContain("UnloadedFont");
    expect(fonts).toContain("inherit");
    expect(fonts).toContain("monospace");
  });

  it("discovers :root CSS variables across nested rules and safely skips cross-origin stylesheets", () => {
    const crossOriginSheet = {
      get cssRules(): never {
        throw new Error("SecurityError: Cannot access rules");
      },
    };
    const sameOriginSheet = {
      cssRules: [
        {
          selectorText: ":root, html.dark",
          style: {
            length: 4,
            item: (i: number) =>
              ["--brand-accent", "--card-radius", "--t3-primary", "color"][i] ?? "",
          },
        },
        {
          cssRules: [
            {
              selectorText: "html",
              style: {
                length: 2,
                item: (i: number) => ["--surface-bg", "--space-md"][i] ?? "",
              },
            },
          ],
        },
        {
          selectorText: ".ignored-class",
          style: {
            length: 1,
            item: () => "--local-only",
          },
        },
      ],
    };

    const resolved: Record<string, string> = {
      "--brand-accent": "oklch(0.72 0.16 250)",
      "--card-radius": "0.75rem",
      "--surface-bg": "#111827",
      "--space-md": "16px",
      "--t3-primary": "#000000",
    };

    const discovered = discoverRootCssVariables({
      styleSheets: [crossOriginSheet, sameOriginSheet],
      resolveVariable: (name) => resolved[name] ?? "",
    });

    expect(discovered.colors).toEqual([
      { name: "--brand-accent", resolvedValue: "oklch(0.72 0.16 250)", kind: "color" },
      { name: "--surface-bg", resolvedValue: "#111827", kind: "color" },
    ]);
    expect(discovered.lengths).toEqual([
      { name: "--card-radius", resolvedValue: "0.75rem", kind: "length" },
      { name: "--space-md", resolvedValue: "16px", kind: "length" },
    ]);
  });

  it("normalizes flexible CSS units and parses positive px values cleanly", () => {
    expect(normalizeCssLengthInput("16")).toBe("16px");
    expect(normalizeCssLengthInput("1.25rem")).toBe("1.25rem");
    expect(normalizeCssLengthInput("50%")).toBe("50%");
    expect(normalizeCssLengthInput("auto")).toBe("auto");
    expect(normalizeCssLengthInput("var(--radius-lg)")).toBe("var(--radius-lg)");
    expect(normalizeCssLengthInput("calc(100% - 2rem)")).toBe("calc(100% - 2rem)");
    expect(normalizeCssLengthInput("-10")).toBeNull();
    expect(normalizeCssLengthInput("-1rem")).toBeNull();
    expect(normalizeCssLengthInput("-10", "px", { allowNegative: true })).toBe("-10px");
    expect(normalizeCssLengthInput("not-a-length")).toBeNull();
    expect(normalizeCssLengthInput("   ")).toBeNull();

    expect(parsePositivePxValue("120")).toBe(120);
    expect(parsePositivePxValue("120px")).toBe(120);
    expect(parsePositivePxValue("50%")).toBeNull();
    expect(parsePositivePxValue("auto")).toBeNull();
    expect(parsePositivePxValue("0")).toBeNull();

    expect(classifyCssVariableValue("rgba(0, 0, 0, 0.5)")).toBe("color");
    expect(classifyCssVariableValue("1.5rem")).toBe("length");
    expect(classifyCssVariableValue("ease-in-out")).toBeNull();
  });

  it("extracts deduplicated element classes", () => {
    expect(extractElementClassNames(["flex", "gap-2", "flex", " ", "rounded-lg"])).toEqual([
      "flex",
      "gap-2",
      "rounded-lg",
    ]);
  });
});
