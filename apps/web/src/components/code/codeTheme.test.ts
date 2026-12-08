// @effect-diagnostics nodeBuiltinImport:off - static source check on codeTheme.ts gutter opacity
import { compositeCssColors, contrastRatioRgb, parseCssColor } from "@t3tools/shared/colorContrast";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { DARK_CODE_HIGHLIGHT_COLORS, LIGHT_CODE_HIGHLIGHT_COLORS } from "./codeTheme";

describe("codeTheme WCAG 2.2 AA contrast", () => {
  const surfaces = {
    dark: {
      base: "#050505",
      activeLine: compositeCssColors("#050505", ["rgba(255, 255, 255, 0.035)"]),
      selection: compositeCssColors("#050505", ["rgba(217, 165, 67, 0.24)"]),
      activeLineSelection: compositeCssColors("#050505", [
        "rgba(255, 255, 255, 0.035)",
        "rgba(217, 165, 67, 0.24)",
      ]),
      selectionMatch: compositeCssColors("#050505", ["rgba(255, 255, 255, 0.09)"]),
      activeLineSelectionMatch: compositeCssColors("#050505", [
        "rgba(255, 255, 255, 0.035)",
        "rgba(255, 255, 255, 0.09)",
      ]),
      debugActiveLine: compositeCssColors("#050505", ["rgba(245, 158, 11, 0.22)"]),
      // `--muted-foreground` in dark mode (`oklch(0.705 0.015 286.067)` ≈ `#a0a0aa`).
      gutter: "#a0a0aa",
    },
    light: {
      base: "#fcfcfc",
      activeLine: compositeCssColors("#fcfcfc", ["rgba(0, 0, 0, 0.03)"]),
      selection: compositeCssColors("#fcfcfc", ["rgba(217, 165, 67, 0.18)"]),
      activeLineSelection: compositeCssColors("#fcfcfc", [
        "rgba(0, 0, 0, 0.03)",
        "rgba(217, 165, 67, 0.18)",
      ]),
      selectionMatch: compositeCssColors("#fcfcfc", ["rgba(0, 0, 0, 0.08)"]),
      activeLineSelectionMatch: compositeCssColors("#fcfcfc", [
        "rgba(0, 0, 0, 0.03)",
        "rgba(0, 0, 0, 0.08)",
      ]),
      debugActiveLine: compositeCssColors("#fcfcfc", ["rgba(245, 158, 11, 0.16)"]),
      // `--muted-foreground` in light mode (`oklch(0.442 0.017 285.786)` ≈ `#52525c`).
      gutter: "#52525c",
    },
  } as const;

  it("keeps every dark and light CodeMirror highlight token >= 4.5:1 across all base, active, selection, match, and debug surfaces", () => {
    for (const [scheme, tokens] of [
      ["dark", DARK_CODE_HIGHLIGHT_COLORS],
      ["light", LIGHT_CODE_HIGHLIGHT_COLORS],
    ] as const) {
      const palette = surfaces[scheme];
      const editorSurfaces = [
        ["base", palette.base],
        ["activeLine", palette.activeLine],
        ["selection", palette.selection],
        ["activeLineSelection", palette.activeLineSelection],
        ["selectionMatch", palette.selectionMatch],
        ["activeLineSelectionMatch", palette.activeLineSelectionMatch],
        ["debugActiveLine", palette.debugActiveLine],
      ] as const;

      for (const [name, hex] of Object.entries(tokens)) {
        const fg = parseCssColor(hex)!;
        for (const [surfaceName, bgHex] of editorSurfaces) {
          expect(
            contrastRatioRgb(fg, parseCssColor(bgHex)!),
            `${scheme} CodeMirror ${name} (${hex}) on ${surfaceName} (${bgHex})`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const [surfaceName, bgHex] of [
        ["base", palette.base],
        ["activeLine", palette.activeLine],
      ] as const) {
        expect(
          contrastRatioRgb(parseCssColor(palette.gutter)!, parseCssColor(bgHex)!),
          `${scheme} gutter on ${surfaceName}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("does not apply sub-1 opacity to line number or fold gutters", () => {
    const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "codeTheme.ts"), "utf8");
    const lineNumbersBlock = source.slice(
      source.indexOf('".cm-lineNumbers .cm-gutterElement"'),
      source.indexOf('".cm-breakpoint-gutter"'),
    );
    expect(lineNumbersBlock).not.toMatch(/opacity\s*:/u);
  });
});
