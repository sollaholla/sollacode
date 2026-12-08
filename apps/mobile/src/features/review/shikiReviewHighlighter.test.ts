import { contrastRatioRgb, parseCssColor } from "@t3tools/shared/colorContrast";
import { describe, expect, it } from "vite-plus/test";

import type { ReviewRenderableFile } from "./reviewModel";
import {
  highlightCodeSnippet,
  highlightReviewFile,
  highlightSourceFile,
  MOBILE_CODE_SURFACE_BACKGROUNDS,
} from "./shikiReviewHighlighter";

function makeRenderableFile(
  input: Partial<ReviewRenderableFile> & Pick<ReviewRenderableFile, "path">,
): ReviewRenderableFile {
  return {
    id: input.path,
    cacheKey: input.path,
    previousPath: null,
    changeType: "new",
    additions: 0,
    deletions: 0,
    languageHint: null,
    additionLines: [],
    deletionLines: [],
    rows: [],
    ...input,
  };
}

describe("highlightReviewFile", () => {
  it("preserves one highlighted token row per diff line even without trailing newlines", async () => {
    const file = makeRenderableFile({
      path: "apps/mobile/src/example.txt",
      additionLines: [
        'const items = ["a"];',
        'expect(items).toEqual(["a"]);',
        "const next = items.map((item) => item.toUpperCase());",
        'expect(next).toContain("A");',
      ],
    });

    const highlighted = await highlightReviewFile(file, "light");

    expect(highlighted.additionLines).toHaveLength(file.additionLines.length);
    expect(highlighted.additionLines[0]?.map((token) => token.content).join("")).toBe(
      file.additionLines[0],
    );
    expect(highlighted.additionLines[1]?.map((token) => token.content).join("")).toBe(
      file.additionLines[1],
    );
    expect(highlighted.additionLines[2]?.map((token) => token.content).join("")).toBe(
      file.additionLines[2],
    );
    expect(highlighted.additionLines[3]?.map((token) => token.content).join("")).toBe(
      file.additionLines[3],
    );
  });

  it("adds word-alt diff emphasis for paired deletion and addition lines", async () => {
    const file = makeRenderableFile({
      path: "apps/mobile/src/example-inline-diff.txt",
      additionLines: ["const after = 2;"],
      deletionLines: ["const before = 1;"],
      rows: [
        {
          kind: "line",
          id: "delete-1",
          change: "delete",
          oldLineNumber: 1,
          newLineNumber: null,
          content: "const before = 1;",
          additionTokenIndex: null,
          deletionTokenIndex: 0,
          comparison: { change: "add", tokenIndex: 0 },
        },
        {
          kind: "line",
          id: "add-1",
          change: "add",
          oldLineNumber: null,
          newLineNumber: 1,
          content: "const after = 2;",
          additionTokenIndex: 0,
          deletionTokenIndex: null,
          comparison: { change: "delete", tokenIndex: 0 },
        },
      ],
    });

    const highlighted = await highlightReviewFile(file, "light");

    expect(highlighted.deletionLines[0]?.some((token) => token.diffHighlight === true)).toBe(true);
    expect(highlighted.additionLines[0]?.some((token) => token.diffHighlight === true)).toBe(true);
  });

  it("falls back to plain tokens for very long lines", async () => {
    const longLine = `const value = "${"a".repeat(1_100)}";`;
    const file = makeRenderableFile({
      path: "apps/mobile/src/example-long-line.txt",
      additionLines: [longLine],
      rows: [
        {
          kind: "line",
          id: "add-1",
          change: "add",
          oldLineNumber: null,
          newLineNumber: 1,
          content: longLine,
          additionTokenIndex: 0,
          deletionTokenIndex: null,
          comparison: null,
        },
      ],
    });

    const highlighted = await highlightReviewFile(file, "light");

    expect(highlighted.additionLines).toHaveLength(1);
    expect(highlighted.additionLines[0]).toEqual([
      {
        content: longLine,
        color: null,
        fontStyle: null,
      },
    ]);
  });
});

describe("highlightCodeSnippet", () => {
  it("resolves language aliases and returns syntax-colored tokens", async () => {
    const source = "const answer: number = 42;";
    const highlighted = await highlightCodeSnippet({
      code: source,
      language: "ts",
      theme: "dark",
    });

    expect(
      highlighted
        .flat()
        .map((token) => token.content)
        .join(""),
    ).toBe(source);
    expect(highlighted.flat().some((token) => token.color !== null)).toBe(true);
  });

  it("enforces WCAG 2.2 AA (>= 4.5:1) syntax token contrast on light markdown code blocks", async () => {
    const source = "// comment\nexport function greet(name: string) { return `hi ${name}`; }";
    const highlighted = await highlightCodeSnippet({
      code: source,
      language: "ts",
      theme: "light",
    });

    const bg = parseCssColor(MOBILE_CODE_SURFACE_BACKGROUNDS.light.markdownCode)!;
    const coloredTokens = highlighted.flat().filter((token) => token.color !== null);
    expect(coloredTokens.length).toBeGreaterThan(0);
    for (const token of coloredTokens) {
      const fg = parseCssColor(token.color!)!;
      expect(
        contrastRatioRgb(fg, bg),
        `light token "${token.content}" (${token.color}) on ${MOBILE_CODE_SURFACE_BACKGROUNDS.light.markdownCode}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("enforces WCAG 2.2 AA (>= 4.5:1) source-file token contrast on sheet and highlighted target rows in both themes", async () => {
    const contents = "// comment\nexport function greet(name: string) { return `hi ${name}`; }";
    for (const theme of ["light", "dark"] as const) {
      const highlighted = await highlightSourceFile({
        path: "src/example.ts",
        contents,
        theme,
      });
      const surfaces = [
        MOBILE_CODE_SURFACE_BACKGROUNDS[theme].sheet,
        MOBILE_CODE_SURFACE_BACKGROUNDS[theme].sheetHighlight,
      ];
      const coloredTokens = highlighted.flat().filter((token) => token.color !== null);
      expect(coloredTokens.length).toBeGreaterThan(0);
      for (const token of coloredTokens) {
        const fg = parseCssColor(token.color!)!;
        for (const bgHex of surfaces) {
          expect(
            contrastRatioRgb(fg, parseCssColor(bgHex)!),
            `${theme} source token "${token.content}" (${token.color}) on ${bgHex}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});
