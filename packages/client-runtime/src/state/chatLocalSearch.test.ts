import { describe, expect, it } from "vite-plus/test";

import {
  buildChatSearchSnippet,
  damerauLevenshteinBounded,
  pickInitialChatSearchMatchIndex,
  projectMarkdownToSearchText,
  searchChatRows,
  stepChatSearchMatchIndex,
  type ChatSearchableRow,
} from "./chatLocalSearch.ts";

const sampleRows: ReadonlyArray<ChatSearchableRow> = [
  {
    rowIndex: 0,
    rowId: "msg-1",
    kind: "message",
    rawText: "Can you check the **authentication** flow and fix the misspelling in the docs?",
  },
  {
    rowIndex: 1,
    rowId: "msg-2",
    kind: "message",
    rawText: [
      "## WebKit Jetsam Analysis",
      "",
      "The `ImageThumbnails` worker now downscales high-resolution PNGs.",
      "See [architecture guide](https://docs.example.com/webkit-memory) for details.",
      "",
      "```ts",
      "export function resolveThreadStateIdleTtlMs() {",
      "  return 60_000;",
      "}",
      "```",
    ].join("\n"),
  },
  {
    rowIndex: 2,
    rowId: "thought-1",
    kind: "thought",
    rawText: "Checking snake_case_identifier and camelCase boundaries carefully.",
  },
];

describe("chatLocalSearch", () => {
  it("projects Markdown into clean readable text while preserving snake_case and code", () => {
    const projected = projectMarkdownToSearchText(sampleRows[1]!.rawText);
    expect(projected).toContain("WebKit Jetsam Analysis");
    expect(projected).not.toContain("## ");
    expect(projected).toContain("ImageThumbnails");
    expect(projected).not.toContain("`ImageThumbnails`");
    expect(projected).toContain("See architecture guide for details.");
    expect(projected).not.toContain("https://docs.example.com");
    expect(projected).toContain("export function resolveThreadStateIdleTtlMs()");
    expect(projected).not.toContain("```ts");

    expect(projectMarkdownToSearchText(sampleRows[2]!.rawText)).toContain("snake_case_identifier");
  });

  it("handles misspellings, transpositions, missing letters, and multi-word fuzzy queries by default", () => {
    // Missing letter ("mispelling" -> "misspelling")
    const misspelling = searchChatRows(sampleRows, "mispelling", {
      mode: "fuzzy",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(misspelling.matches).toHaveLength(1);
    expect(misspelling.matches[0]?.rowId).toBe("msg-1");
    expect(misspelling.matches[0]?.matchedText).toBe("misspelling");

    // Transposition ("authenitcation" -> "authentication")
    const auth = searchChatRows(sampleRows, "authenitcation", {
      mode: "fuzzy",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(auth.matches).toHaveLength(1);
    expect(auth.matches[0]?.matchedText).toBe("authentication");

    // Multi-word typos ("webkt jetsm" -> "WebKit Jetsam") with per-word highlight spans
    const multi = searchChatRows(sampleRows, "webkt jetsm", {
      mode: "fuzzy",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(multi.matches).toHaveLength(1);
    expect(multi.matches[0]?.rowId).toBe("msg-2");
    expect(multi.matches[0]?.spans.map((s) => s.text)).toEqual(["WebKit", "Jetsam"]);

    // VS Code camelCase subsequence ("imgThumb" -> "ImageThumbnails")
    const camel = searchChatRows(sampleRows, "imgThumb", {
      mode: "fuzzy",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(camel.matches).toHaveLength(1);
    expect(camel.matches[0]?.matchedText).toBe("ImageThumb");
  });

  it("supports VS Code raw Markdown source search and offers a fallback hint from rendered mode", () => {
    // Searching a link href in rendered mode reports 0 visible matches + rawMarkdownFallbackCount > 0.
    const renderedUrl = searchChatRows(sampleRows, "webkit-memory", {
      mode: "exact",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(renderedUrl.matches).toHaveLength(0);
    expect(renderedUrl.rawMarkdownFallbackCount).toBe(1);

    // Switching to Markdown source mode matches `## WebKit`, `**authentication**`, ` ```ts `, and URLs.
    const mdHeading = searchChatRows(sampleRows, "## WebKit", {
      mode: "exact",
      caseSensitive: false,
      markdownSource: true,
    });
    expect(mdHeading.matches).toHaveLength(1);
    expect(mdHeading.matches[0]?.source).toBe("markdown");
    expect(mdHeading.matches[0]?.snippet.lineNumber).toBe(1);
    expect(mdHeading.matches[0]?.snippet.match).toBe("## WebKit");

    const mdUrl = searchChatRows(sampleRows, "docs.example.com", {
      mode: "exact",
      caseSensitive: false,
      markdownSource: true,
    });
    expect(mdUrl.matches).toHaveLength(1);
    expect(mdUrl.matches[0]?.snippet.lineNumber).toBe(4);
  });

  it("supports exact case-sensitive and safe regex modes", () => {
    const exactCs = searchChatRows(sampleRows, "WebKit", {
      mode: "exact",
      caseSensitive: true,
      markdownSource: false,
    });
    expect(exactCs.matches).toHaveLength(1);
    const exactCsMiss = searchChatRows(sampleRows, "webkit", {
      mode: "exact",
      caseSensitive: true,
      markdownSource: false,
    });
    expect(exactCsMiss.matches).toHaveLength(0);

    const regexResult = searchChatRows(sampleRows, "60_000|misspelling", {
      mode: "regex",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(regexResult.invalidRegexMessage).toBeNull();
    expect(regexResult.matches).toHaveLength(2);

    const badRegex = searchChatRows(sampleRows, "[unclosed", {
      mode: "regex",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(badRegex.matches).toHaveLength(0);
    expect(badRegex.invalidRegexMessage).not.toBeNull();

    // Zero-length regex never hangs.
    const zeroLen = searchChatRows(sampleRows, "^", {
      mode: "regex",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(zeroLen.matches).toHaveLength(0);
  });

  it("computes bounded Damerau-Levenshtein, picks best initial match, and wraps navigation cleanly", () => {
    expect(damerauLevenshteinBounded("mardkown", "markdown", 2)).toBe(1);
    expect(damerauLevenshteinBounded("totally", "different", 2)).toBe(3);

    const rows: ChatSearchableRow[] = [
      { rowIndex: 0, rowId: "r0", kind: "message", rawText: "mispeling once" },
      { rowIndex: 1, rowId: "r1", kind: "message", rawText: "misspelling exact match" },
    ];
    const result = searchChatRows(rows, "misspelling", {
      mode: "fuzzy",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(result.matches).toHaveLength(2);
    expect(pickInitialChatSearchMatchIndex(result.matches)).toBe(1);

    expect(stepChatSearchMatchIndex(0, 3, 1)).toBe(1);
    expect(stepChatSearchMatchIndex(2, 3, 1)).toBe(0);
    expect(stepChatSearchMatchIndex(0, 3, -1)).toBe(2);
    expect(stepChatSearchMatchIndex(-1, 0, 1)).toBe(-1);

    const snippet = buildChatSearchSnippet("a".repeat(80) + "NEEDLE" + "b".repeat(80), 80, 86);
    expect(snippet.match).toBe("NEEDLE");
    expect(snippet.before.startsWith("…")).toBe(true);
    expect(snippet.after.endsWith("…")).toBe(true);
  });
});
