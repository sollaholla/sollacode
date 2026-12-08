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

  it("redacts full-line PII before truncation, handles surrogate pairs, and masks credentialed/localhost URLs", () => {
    // 1. Truncation-edge emails, private hosts, and IPs must NEVER leak partial characters.
    const edgeEmail = buildChatSearchSnippet(`needle ${"x".repeat(95)} alice@example.com`, 0, 6);
    expect(`${edgeEmail.before}${edgeEmail.match}${edgeEmail.after}`).not.toContain("alice");

    const edgeHost = buildChatSearchSnippet(`needle ${"x".repeat(90)} studio-mac.ts.net`, 0, 6);
    expect(`${edgeHost.before}${edgeHost.match}${edgeHost.after}`).not.toContain("studio-mac");

    const edgeIp = buildChatSearchSnippet(`needle ${"x".repeat(95)} 192.168.1.50`, 0, 6);
    expect(`${edgeIp.before}${edgeIp.match}${edgeIp.after}`).not.toContain("192.168");

    // 2. Emoji surrogate-pair token before a split email must NOT leak the second email.
    const emojiLine = "Contact 😀@other.com or alice@example.com for access";
    const matchStart = emojiLine.indexOf("example");
    const emojiSnippet = buildChatSearchSnippet(emojiLine, matchStart, matchStart + 7);
    const renderedEmojiSnippet = `${emojiSnippet.before}${emojiSnippet.match}${emojiSnippet.after}`;
    expect(renderedEmojiSnippet).not.toContain("alice@example.com");
    expect(renderedEmojiSnippet).not.toContain("alice@");
    expect(renderedEmojiSnippet).not.toContain("other.com");

    // 3. URL credentials and localhost endpoints are redacted in Markdown snippets.
    const urlLine =
      "Open [panel](https://adminuser:secret@10.0.0.1/panel) or http://localhost:3000/secret";
    const urlSnippet = buildChatSearchSnippet(urlLine, 0, 4);
    const renderedUrlSnippet = `${urlSnippet.before}${urlSnippet.match}${urlSnippet.after}`;
    expect(renderedUrlSnippet).not.toContain("adminuser");
    expect(renderedUrlSnippet).not.toContain("secret@");
    expect(renderedUrlSnippet).not.toContain("10.0.0.1");
    expect(renderedUrlSnippet).not.toContain("localhost");
  });

  it("rejects catastrophic ReDoS regex patterns statically without hanging the main thread", () => {
    const evilRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "evil",
      kind: "message",
      rawText: `${"a".repeat(40)}!`,
    };
    const startedAt = performance.now();
    for (const pattern of ["(a+)+$", "(a*)*$", "(a|aa)+$", "([a-z]+){2,}$", "([a-z]+)\\1"]) {
      const res = searchChatRows([evilRow], pattern, {
        mode: "regex",
        caseSensitive: false,
        markdownSource: false,
      });
      expect(res.matches).toHaveLength(0);
      expect(res.invalidRegexMessage, pattern).not.toBeNull();
    }
    expect(performance.now() - startedAt).toBeLessThan(50);
  });

  it("strips GFM table delimiters, stays strictly O(n), preserves Unicode İ offsets, and supports extra-letter prefix typos", () => {
    // 1. GFM table delimiters (`| --- |`) do not falsely match in rendered mode, offering MD fallback instead.
    const tableRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "tbl",
      kind: "message",
      rawText: "| Col A | Col B |\n| --- | :---: |\n| alpha | beta |",
    };
    const projectedTable = projectMarkdownToSearchText(tableRow.rawText);
    expect(projectedTable).not.toContain("| --- |");
    expect(projectedTable).toContain("Col A Col B");
    expect(projectedTable).toContain("alpha beta");

    const renderedTableDelimiter = searchChatRows([tableRow], "| --- |", {
      mode: "exact",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(renderedTableDelimiter.matches).toHaveLength(0);
    expect(renderedTableDelimiter.rawMarkdownFallbackCount).toBeGreaterThan(0);

    // 2. Linear-time guard on pathological unmatched Markdown link delimiters.
    const mdStart = performance.now();
    projectMarkdownToSearchText("[a]((".repeat(6_000));
    expect(performance.now() - mdStart).toBeLessThan(100);

    // 3. Incremental line-number computation stays fast on dense large rows.
    const bigLines = Array.from({ length: 2_000 }, () => `line with needle ${"x".repeat(60)}`).join(
      "\n",
    );
    const bigStart = performance.now();
    const bigResult = searchChatRows(
      [{ rowIndex: 0, rowId: "big", kind: "message", rawText: bigLines, renderedText: bigLines }],
      "needle",
      { mode: "exact", caseSensitive: false, markdownSource: false },
    );
    expect(bigResult.matches).toHaveLength(2_000);
    expect(bigResult.matches[1_999]?.snippet.lineNumber).toBe(2_000);
    expect(performance.now() - bigStart).toBeLessThan(250);

    // 4. Turkish capital dotted `İ` must not shift offsets of subsequent words.
    const unicodeRes = searchChatRows(
      [{ rowIndex: 0, rowId: "uni", kind: "message", rawText: "İstanbul authentication check" }],
      "authentication",
      { mode: "fuzzy", caseSensitive: false, markdownSource: false },
    );
    expect(unicodeRes.matches).toHaveLength(1);
    expect(unicodeRes.matches[0]?.matchedText).toBe("authentication");

    // 5. Extra-letter prefix typo (`auuthent` -> `authentication`).
    const prefixExtra = searchChatRows(
      [{ rowIndex: 0, rowId: "pfx", kind: "message", rawText: "Verify authentication logic" }],
      "auuthent",
      { mode: "fuzzy", caseSensitive: false, markdownSource: false },
    );
    expect(prefixExtra.matches).toHaveLength(1);
    expect(prefixExtra.matches[0]?.matchedText).toBe("authent");
  });
});
