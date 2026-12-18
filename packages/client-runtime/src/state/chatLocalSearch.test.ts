import { describe, expect, it } from "vite-plus/test";

import {
  buildChatSearchSnippet,
  createPendingChatSearchScrollState,
  damerauLevenshteinBounded,
  pickInitialChatSearchMatchIndex,
  projectMarkdownToSearchText,
  resolvePendingChatSearchScroll,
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

    const emphasizedLine =
      "Visit _http://10.0.0.1_ or **http://mybox.ts.net** or _fe80::1_ and **https://public.example.org/open?next=https://mybox.local**";
    const emphasizedSnippet = buildChatSearchSnippet(emphasizedLine, 0, 5);
    const renderedEmphasized = `${emphasizedSnippet.before}${emphasizedSnippet.match}${emphasizedSnippet.after}`;
    expect(renderedEmphasized).not.toContain("10.0.0.1");
    expect(renderedEmphasized).not.toContain("mybox.ts.net");
    expect(renderedEmphasized).not.toContain("fe80::1");
    expect(renderedEmphasized).not.toContain("mybox.local");

    const encodedOAuthLine =
      "Open https://auth.example.com/login?redirect_uri=http%3A%2F%2Fadmin%3Apw%40prod-box%2Fpanel%3Ftoken%3DSUPERSECRET&next=http%3A%2F%2F10.0.0.1%3A5733";
    const encodedSnippet = buildChatSearchSnippet(encodedOAuthLine, 0, 4);
    const renderedEncoded = `${encodedSnippet.before}${encodedSnippet.match}${encodedSnippet.after}`;
    expect(renderedEncoded).not.toContain("admin");
    expect(renderedEncoded).not.toContain("prod-box");
    expect(renderedEncoded).not.toContain("SUPERSECRET");
    expect(renderedEncoded).not.toContain("10.0.0.1");

    // Standalone percent-encoded URLs (containing no literal `@`, `:`, `.`, or `/api/assets/`)
    // and IPv6 %40 zone IDs must also be redacted in search snippets.
    for (const [line, secrets] of [
      [
        "http%3A%2F%2Fadmin%3Apw%40prod-box%2Fpanel%3Ftoken%3DSUPERSECRET",
        ["admin", "prod-box", "SUPERSECRET"],
      ],
      ["http%3A%2F%2Flocalhost%3A5733%2Fcb%3Fcode%3DSECRET", ["localhost", "SECRET"]],
      ["http%3A%2F%2F%5Bfe80%3A%3A1%5D%3A5733%2Fcb", ["fe80"]],
      ["Connect to fe80::1%40 or fe80::1%40eth0", ["fe80"]],
      ["alice@example.com%20bob@example.com", ["alice", "bob"]],
      ["https://docs.example.com/?q=10.0.0.1%20alice@example.com", ["10.0.0.1", "alice"]],
      ["https://docs.example.com/?q=fe80::1%26email%3Dalice%40example.com", ["fe80::1", "alice"]],
      [
        "https://docs.example.com/proxy/http%3A%2F%2F10.0.0.1?redirect=/secret/TOKEN",
        ["10.0.0.1", "TOKEN"],
      ],
      [
        "http://10.0.0.1/proxy/http%3A%2F%2F10.0.0.2%3Fnext%3Dhttp%3A%2F%2Fdocs.example.com%2Fcb%26api_key%3DSUPERSECRET",
        ["10.0.0.1", "10.0.0.2", "SUPERSECRET"],
      ],
      ["git@prod-box:/api/assets%2FSECRET_TOKEN", ["prod-box", "SECRET_TOKEN"]],
      ["http://10.0.0.1/proxy/next=%2F/admin:pw@prod-box/panel", ["10.0.0.1", "admin", "prod-box"]],
      ["https://docs.example.com/?q=corp%5C10.0.0.1%2Bbox.local", ["10.0.0.1", "box.local"]],
      [
        "| col1 | /api/assets/SECRET1|/api/assets/SECRET2|/api/assets%2FSECRET3|",
        ["SECRET1", "SECRET2", "SECRET3"],
      ],
      ["echo ok | curl http://10.0.0.1/admin?a=1|secret=SUPERSECRET", ["10.0.0.1", "SUPERSECRET"]],
      [
        "http://10.0.0.1/proxy/http%3A%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
        ["10.0.0.1", "10.0.0.2", "SUPERSECRET"],
      ],
      ["https://docs.example.com/?q=foo%5E10.0.0.1%2Dbox.local", ["10.0.0.1", "box.local"]],
      ["/api/assets/SECRET1/foo/api/assets%2FSECRET2", ["SECRET1", "SECRET2"]],
      ["/api/assets/SECRET1/foo/api/assets%252FSECRET2", ["SECRET1", "SECRET2"]],
      ["col1 | /api/assets/SECRET1|/api/assets%2FSECRET2", ["SECRET1", "SECRET2"]],
      [
        "https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
        ["10.0.0.2", "SUPERSECRET"],
      ],
      [
        "https://docs.example.com/proxy/a=%2F%2F10.0.0.2%23frag&api_key=SUPERSECRET",
        ["10.0.0.2", "SUPERSECRET"],
      ],
      [
        "https://docs.example.com/proxy/next=http%3A%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
        ["10.0.0.2", "SUPERSECRET"],
      ],
      ["| col1 | /api/assets/SECRET1\\\\|/api/assets%2FSECRET2|", ["SECRET1", "SECRET2"]],
      [
        "https://docs.example.com/a?x=1,https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET",
        ["10.0.0.2", "SUPERSECRET"],
      ],
      ["href=/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET", ["10.0.0.2", "SUPERSECRET"]],
      [
        "git@10.0.0.1:/api/assets/SECRET1/foo/api/assets%2FSECRET2%3Ft%3D1&api_key=SUPERSECRET",
        ["10.0.0.1", "SECRET1", "SECRET2", "SUPERSECRET"],
      ],
      [
        "open(https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET)",
        ["10.0.0.2", "SUPERSECRET"],
      ],
      ["url(/proxy/a=%2F%2F10.0.0.2%3Fnext%3D1&api_key=SUPERSECRET)", ["10.0.0.2", "SUPERSECRET"]],
      [
        "endpoint:https://docs.example.com/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET",
        ["10.0.0.2", "SUPERSECRET"],
      ],
      [
        "xlink:href=/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET",
        ["10.0.0.2", "SUPERSECRET"],
      ],
      [
        "git@[::1]:/proxy/a=%2F%2F10.0.0.2%3Ft%3D1&api_key=SUPERSECRET",
        ["::1", "10.0.0.2", "SUPERSECRET"],
      ],
    ] as const) {
      const snp = buildChatSearchSnippet(line, 0, 4);
      const rendered = `${snp.before}${snp.match}${snp.after}`;
      for (const secret of secrets) {
        expect(rendered, `${line} (${secret})`).not.toContain(secret);
      }
    }
  });

  it("executes catastrophic ReDoS patterns in linear time without hanging and rejects unsupported backreferences/lookarounds", () => {
    const evilShort = `${"a".repeat(45)}!`;
    const evilLong = `${"a".repeat(2_500)}!`;
    const shortRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "evil-short",
      kind: "message",
      rawText: evilShort,
      renderedText: evilShort,
    };
    const longRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "evil-long",
      kind: "message",
      rawText: evilLong,
      renderedText: evilLong,
    };

    // Unsupported backtracking-only constructs and excessive bounds return clear errors.
    for (const unsupported of [
      "([a-z]+)\\1",
      "(?=(a+)+)b",
      "(?<=foo)bar",
      "a{1,200}",
      "(a{1,60}){1,20}",
    ]) {
      const res = searchChatRows([shortRow], unsupported, {
        mode: "regex",
        caseSensitive: false,
        markdownSource: false,
      });
      expect(res.matches, unsupported).toHaveLength(0);
      expect(res.invalidRegexMessage, unsupported).not.toBeNull();
    }

    // All exponential & polynomial ReDoS classes execute in strictly linear O(S*N) time.
    const adversarialCases: ReadonlyArray<readonly [string, ChatSearchableRow]> = [
      ["(a+)+$", shortRow],
      ["(a*)*$", shortRow],
      ["(a|aa)+$", shortRow],
      ["([a-z]+){2,}$", shortRow],
      ["((a|aa))+$", shortRow],
      ["(?:(?:a|aa))+$", shortRow],
      ["(a?a)+$", shortRow],
      ["(a{0,1}a)+$", shortRow],
      ["([a-z]?[a-z])+$", shortRow],
      ["a+a+a+a+a+a+a+a+a+a+$", shortRow],
      [".*.*.*.*.*.*.*.*x", shortRow],
      ["(?:a+)(?:a+)(?:a+)(?:a+)$", shortRow],
      [`${"a{1,9}".repeat(10)}$`, shortRow],
      [`${"a?".repeat(24)}${"a".repeat(24)}$`, shortRow],
      [`${"(a|aa)".repeat(22)}$`, shortRow],
      ["(a+|b)(a+|b)(a+|b)(a+|b)$", shortRow],
      ["(?:foo|a+)(?:a+)$", longRow],
      ["(?:a+)(?:b|)(?:a+)$", longRow],
      ["a+b*a+$", longRow],
      ["\\w+\\s*\\w+$", longRow],
    ];

    for (const [pattern, targetRow] of adversarialCases) {
      const startedAt = performance.now();
      const res = searchChatRows([targetRow], pattern, {
        mode: "regex",
        caseSensitive: false,
        markdownSource: false,
      });
      expect(res.matches, pattern).toHaveLength(0);
      expect(performance.now() - startedAt, pattern).toBeLessThan(500);
    }

    // Legitimate non-capturing, named, lazy, and standard regexes all match accurately.
    const normalRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "normal",
      kind: "message",
      rawText:
        "abab foofoo 123456 Release v1.2.34 error: timeout https://example.com/docs foo middle bar TODO",
    };
    for (const [safePattern, expectedMatch] of [
      ["(?:ab)+", "abab"],
      ["(?:foo){2}", "foofoo"],
      ["(?:\\d\\d)+", "123456"],
      ["(?<word>ab)+", "abab"],
      ["v\\d+\\.\\d+\\.\\d+", "v1.2.34"],
      ["error:\\s+\\w+", "error: timeout"],
      ["https?://\\S+", "https://example.com/docs"],
      [
        "foo.*bar",
        "foofoo 123456 Release v1.2.34 error: timeout https://example.com/docs foo middle bar",
      ],
      [
        "foo.*?bar",
        "foofoo 123456 Release v1.2.34 error: timeout https://example.com/docs foo middle bar",
      ],
      ["TODO|FIXME", "TODO"],
    ] as const) {
      const result = searchChatRows([normalRow], safePattern, {
        mode: "regex",
        caseSensitive: false,
        markdownSource: false,
      });
      expect(result.invalidRegexMessage, safePattern).toBeNull();
      expect(result.matches.length, safePattern).toBeGreaterThan(0);
      expect(result.matches[0]?.matchedText, safePattern).toBe(expectedMatch);
    }

    // Nullable regexes scan past 2.5 KB without silent truncation.
    const nullableRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "nullable",
      kind: "message",
      rawText: `${"b".repeat(2_500)}aaaa`,
      renderedText: `${"b".repeat(2_500)}aaaa`,
    };
    const nullableRes = searchChatRows([nullableRow], "a*", {
      mode: "regex",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(nullableRes.invalidRegexMessage).toBeNull();
    expect(nullableRes.truncated).toBe(false);
    expect(nullableRes.matches).toHaveLength(1);
    expect(nullableRes.matches[0]?.matchedText).toBe("aaaa");

    // Empty / negated-empty char classes, bare `{2}`, and non-BMP `[\\u{1F600}]`.
    const emptyClassRes = searchChatRows(
      [{ rowIndex: 0, rowId: "cls", kind: "message", rawText: "a\nb" }],
      "[^]",
      { mode: "regex", caseSensitive: false, markdownSource: false },
    );
    expect(emptyClassRes.invalidRegexMessage).toBeNull();
    expect(emptyClassRes.matches).toHaveLength(3);

    const bareQuantRes = searchChatRows([normalRow], "{2}", {
      mode: "regex",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(bareQuantRes.invalidRegexMessage).not.toBeNull();

    const emojiClassRes = searchChatRows(
      [{ rowIndex: 0, rowId: "em", kind: "message", rawText: "😀😁😂" }],
      "[\\u{1F600}]",
      { mode: "regex", caseSensitive: false, markdownSource: false },
    );
    expect(emojiClassRes.invalidRegexMessage).toBeNull();
    expect(emojiClassRes.matches).toHaveLength(1);
    expect(emojiClassRes.matches[0]?.matchedText).toBe("😀");
    expect(emojiClassRes.matches[0]?.start).toBe(0);
    expect(emojiClassRes.matches[0]?.end).toBe(2);

    // Quantified literal emojis must never split UTF-16 surrogate pairs.
    const emojiRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "em-quant",
      kind: "message",
      rawText: "hi 😄 🚀 🔥 bye",
    };
    for (const pat of ["😀?", "😀*"]) {
      const r = searchChatRows([emojiRow], pat, {
        mode: "regex",
        caseSensitive: false,
        markdownSource: false,
      });
      expect(r.invalidRegexMessage, pat).toBeNull();
      expect(r.matches, pat).toHaveLength(0);
    }
    const doubleEmojiRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "em-dup",
      kind: "message",
      rawText: "hi 😀😀 bye",
    };
    for (const pat of ["😀+", "😀{2}"]) {
      const r = searchChatRows([doubleEmojiRow], pat, {
        mode: "regex",
        caseSensitive: false,
        markdownSource: false,
      });
      expect(r.invalidRegexMessage, pat).toBeNull();
      expect(
        r.matches.map((m) => m.matchedText),
        pat,
      ).toEqual(["😀😀"]);
    }

    // Non-BMP character-class ranges (`[😀-😎]`, `[a-😀]`, out-of-order `[😎-😀]`) and `\cA`.
    const emojiRangeRow: ChatSearchableRow = {
      rowIndex: 0,
      rowId: "em-range",
      kind: "message",
      rawText: "hi 😁 - 😎 bye",
    };
    for (const pat of ["[😀-😎]", "[\\u{1F600}-\\u{1F60E}]"]) {
      const r = searchChatRows([emojiRangeRow], pat, {
        mode: "regex",
        caseSensitive: false,
        markdownSource: false,
      });
      expect(r.invalidRegexMessage, pat).toBeNull();
      expect(
        r.matches.map((m) => m.matchedText),
        pat,
      ).toEqual(["😁", "😎"]);
    }
    const mixedRangeRes = searchChatRows(
      [{ rowIndex: 0, rowId: "em-mix", kind: "message", rawText: "x-a😀b" }],
      "[a-😀]",
      { mode: "regex", caseSensitive: false, markdownSource: false },
    );
    expect(mixedRangeRes.invalidRegexMessage).toBeNull();
    expect(mixedRangeRes.matches.map((m) => m.matchedText)).toEqual(["x", "a", "😀", "b"]);
    expect(
      searchChatRows([emojiRangeRow], "[😎-😀]", {
        mode: "regex",
        caseSensitive: false,
        markdownSource: false,
      }).invalidRegexMessage,
    ).not.toBeNull();
    expect(
      searchChatRows(
        [{ rowIndex: 0, rowId: "ctrl", kind: "message", rawText: "a\x01b cA" }],
        "\\cA",
        { mode: "regex", caseSensitive: false, markdownSource: false },
      ).matches.map((m) => m.matchedText),
    ).toEqual(["\x01"]);

    // Nullable regexes with unbounded inner branches stay strictly O(S*N) and find trailing matches.
    const nullableBranchStarted = performance.now();
    const nullableBranchRes = searchChatRows(
      [
        {
          rowIndex: 0,
          rowId: "nullable-branch",
          kind: "message",
          rawText: `${"a".repeat(20_000)} x9`,
          renderedText: `${"a".repeat(20_000)} x9`,
        },
      ],
      "(?:[a-z]+9)?",
      { mode: "regex", caseSensitive: false, markdownSource: false },
    );
    expect(nullableBranchRes.invalidRegexMessage).toBeNull();
    expect(nullableBranchRes.truncated).toBe(false);
    expect(nullableBranchRes.matches.map((m) => m.matchedText)).toEqual(["x9"]);
    expect(performance.now() - nullableBranchStarted).toBeLessThan(500);

    // BMP character-class ranges spanning `0xD800..0xDFFF` and bare lone surrogates never split emojis.
    for (const pat of [
      "[\\u0000-\\uFFFF]",
      "[\\uD7FF-\\uE000]",
      "[\\uD800-\\uDFFF]",
      "\\uD83D",
      "\\uDE00",
      "\\u{D83D}",
      "\uD83D",
    ]) {
      const bmpRes = searchChatRows(
        [
          {
            rowIndex: 0,
            rowId: "bmp-surr",
            kind: "message",
            rawText: "hi 😀 ok",
            renderedText: "hi 😀 ok",
          },
        ],
        pat,
        { mode: "regex", caseSensitive: false, markdownSource: false },
      );
      expect(bmpRes.invalidRegexMessage, pat).toBeNull();
      expect(
        bmpRes.matches.some((m) => m.start === 3 || m.start === 4),
        pat,
      ).toBe(false);
      for (const match of bmpRes.matches) {
        expect(match.matchedText.isWellFormed(), pat).toBe(true);
        expect(match.snippet.match.isWellFormed(), pat).toBe(true);
      }
    }

    // Paired `\uD83D\uDE00` surrogate escapes still match the full emoji cleanly.
    const pairedSurr = searchChatRows(
      [
        {
          rowIndex: 0,
          rowId: "pair-surr",
          kind: "message",
          rawText: "hi 😀 ok",
          renderedText: "hi 😀 ok",
        },
      ],
      "\\uD83D\\uDE00",
      { mode: "regex", caseSensitive: false, markdownSource: false },
    );
    expect(pairedSurr.matches.map((m) => m.matchedText)).toEqual(["😀"]);

    // Leading newline at index 0 produces valid snippet bounds (no inverted lineStart > lineEnd).
    const leadingNl = buildChatSearchSnippet("\nhello world", 0, 1);
    expect(leadingNl.lineNumber).toBe(1);
    expect(leadingNl.before).toBe("");
    expect(leadingNl.after).toBe("");

    // Fuzzy prefix matching never splits supplementary-plane `\p{L}` surrogate pairs.
    const deseretRes = searchChatRows(
      [{ rowIndex: 0, rowId: "deseret", kind: "message", rawText: "𐐀𐐁𐐂𐐃𐐄𐐅𐐆𐐇" }],
      "𐐀𐐁𐐉",
      { mode: "fuzzy", caseSensitive: false, markdownSource: false },
    );
    for (const match of deseretRes.matches) {
      expect(match.matchedText.isWellFormed()).toBe(true);
      expect(match.snippet.match.isWellFormed()).toBe(true);
    }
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
    expect(performance.now() - mdStart).toBeLessThan(500);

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
    expect(performance.now() - bigStart).toBeLessThan(1_000);

    // 3b. Multi-token fuzzy search stays strictly linear on a 60 KB repetitive row (no O(H^2) pairing).
    const multiFuzzyText = "alpha beta gamma delta ".repeat(2_600);
    const multiFuzzyStart = performance.now();
    const multiFuzzyRes = searchChatRows(
      [
        {
          rowIndex: 0,
          rowId: "multi-fuzzy",
          kind: "message",
          rawText: multiFuzzyText,
          renderedText: multiFuzzyText,
        },
      ],
      "alpha beta gamma delta alpha beta",
      { mode: "fuzzy", caseSensitive: false, markdownSource: false },
    );
    expect(multiFuzzyRes.matches.length).toBeGreaterThan(0);
    expect(performance.now() - multiFuzzyStart).toBeLessThan(1_000);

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

  it("redacts host-relative signed asset paths, non-HTTP credentialed/SCP URLs, preserves closing quotes on sensitive URLs, keeps snippets mobile-compact, stays O(n) on unmatched brackets, and never splits UTF-16 surrogates", () => {
    // 1. Host-relative `/api/assets/<token>` without `@`, `:`, or `.` on the line.
    const assetLine = "Image ![alt](/api/assets/secret-token-xyz123) for TARGET";
    const assetSnippet = buildChatSearchSnippet(
      assetLine,
      assetLine.indexOf("TARGET"),
      assetLine.indexOf("TARGET") + 6,
    );
    const assetCombined = `${assetSnippet.before}${assetSnippet.match}${assetSnippet.after}`;
    expect(assetCombined).not.toContain("secret-token-xyz123");
    expect(assetSnippet.match).toBe("TARGET");

    // 1b. Non-HTTP credentialed URLs (`ssh://`, `redis://`, `postgres://`) and SCP remotes.
    for (const [line, forbidden] of [
      [
        "SSH ssh://root:secretpass@prod-server:22/app TARGET",
        ["secretpass", "prod-server", "root:"],
      ],
      ["Redis redis://:supersecret@cache-node:6379/0 TARGET", ["supersecret", "cache-node"]],
      [
        "DB postgres://admin:supersecret@10.0.0.5:5432/prod TARGET",
        ["admin", "supersecret", "10.0.0.5"],
      ],
      ["SCP git@prod-box:org/repo.git TARGET", ["git@prod-box", "prod-box"]],
      [
        "postgres://admin:supersecret@[2001:db8::1]:5432/prod TARGET",
        ["admin", "supersecret", "2001:db8"],
      ],
      ["https://[::1]:8443/api?token=secret123 TARGET", ["::1", "secret123"]],
      ["redis://:my[pass]@cache-node:6379/0 TARGET", ["my[pass]", "cache-node"]],
      [
        "https://10.0.0.5/users/alice@example.com/profile TARGET",
        ["10.0.0.5", "alice@example.com", "example.com"],
      ],
      ["https://10.0.0.5/hosts/192.168.1.99/status TARGET", ["10.0.0.5", "192.168.1.99"]],
      ["git@prod-box:alice@example.com/repo.git TARGET", ["prod-box", "alice@example.com"]],
      ["git@prod-box:/api/assets/secret-token-xyz TARGET", ["prod-box", "secret-token-xyz"]],
      ["ssh:git@prod-box:org/repo.git TARGET", ["git@prod-box", "prod-box"]],
    ] as const) {
      const idx = line.indexOf("TARGET");
      const snippet = buildChatSearchSnippet(line, idx, idx + 6);
      const rendered = `${snippet.before}${snippet.match}${snippet.after}`;
      for (const secret of forbidden) {
        expect(rendered, `${line} leaked ${secret}`).not.toContain(secret);
      }
      expect(snippet.match).toBe("TARGET");
    }

    // 2. Quoted sensitive URL preserves closing quote instead of `%22`.
    const quotedLine = 'See "https://user:pass@10.0.0.1/panel" and TARGET';
    const quotedSnippet = buildChatSearchSnippet(
      quotedLine,
      quotedLine.indexOf("TARGET"),
      quotedLine.indexOf("TARGET") + 6,
    );
    const quotedCombined = `${quotedSnippet.before}${quotedSnippet.match}${quotedSnippet.after}`;
    expect(quotedCombined).not.toContain("10.0.0.1");
    expect(quotedCombined).not.toContain("pass");
    expect(quotedCombined).not.toContain("%22");
    expect(quotedCombined).toContain('/panel"');

    // 3. Even on <= 110-char lines, lead context before match stays compact for 375px screens.
    const mediumLine =
      "Read `src/parser.ts` and `src/engine.ts`, explain the current parser architecture";
    const compactSnippet = buildChatSearchSnippet(
      mediumLine,
      mediumLine.indexOf("current") + "current ".length,
      mediumLine.indexOf("current") + "current parser".length,
    );
    expect(compactSnippet.match).toBe("parser");
    expect(compactSnippet.before.length).toBeLessThanOrEqual(19);
    expect(compactSnippet.before.startsWith("…")).toBe(true);

    // 4. Unmatched `[` before trailing `](`, long unclosed backticks, CommonMark §4.5 fences, and double-underscore snake_case.
    projectMarkdownToSearchText("warmup `code`");
    const bracketStart = performance.now();
    projectMarkdownToSearchText(`${"[a".repeat(20_000)}](`);
    const longBackticks = `a ${"`".repeat(24_000)} tail`;
    expect(projectMarkdownToSearchText(longBackticks)).toBe(longBackticks);
    expect(projectMarkdownToSearchText("a ```foo``")).toBe("a ```foo``");
    expect(projectMarkdownToSearchText("a ``foo```bar``")).toBe("a foo```bar");
    expect(
      projectMarkdownToSearchText(
        "```inline code```\nSecond paragraph with **bold** and [link](https://example.com)",
      ),
    ).toBe("inline code\nSecond paragraph with bold and link");
    expect(projectMarkdownToSearchText("    ```not a fence\n**still bold**")).toBe(
      "    ```not a fence\nstill bold",
    );
    expect(projectMarkdownToSearchText("my__var__name and __dunder__ and my___var___name")).toBe(
      "my__var__name and dunder and my___var___name",
    );
    expect(projectMarkdownToSearchText("___triple___ and ***triple***")).toBe("triple and triple");
    expect(projectMarkdownToSearchText("_foo_bar_ and ___foo_bar___ and _unclosed_bar")).toBe(
      "foo_bar and foo_bar and _unclosed_bar",
    );
    expect(projectMarkdownToSearchText("> ```ts\n> const **x** = 1;\n> ```")).toBe(
      "const **x** = 1;",
    );
    expect(projectMarkdownToSearchText("> ```ts\n> const **x** = 1;\n\nOutside **bold**")).toBe(
      "const **x** = 1;\n\nOutside bold",
    );
    expect(projectMarkdownToSearchText(`_a${"_b".repeat(10_000)}`)).toHaveLength(20_002);
    expect(performance.now() - bracketStart).toBeLessThan(500);

    // 5. UTF-16 surrogate pairs are never sliced into lone surrogates.
    const emojiLine = `${"a".repeat(20)}${"🚀".repeat(60)}TARGET${"🚀".repeat(60)}`;
    const emojiSnippet = buildChatSearchSnippet(
      emojiLine,
      emojiLine.indexOf("TARGET"),
      emojiLine.indexOf("TARGET") + 6,
    );
    for (const part of [emojiSnippet.before, emojiSnippet.match, emojiSnippet.after]) {
      expect(part.isWellFormed()).toBe(true);
    }

    // 6. URLs with path-embedded emails preserve `https://•••••/users/` while masking only the email.
    const urlEmailLine = "https://10.0.0.5/users/alice@example.com/profile";
    const urlEmailSnippet = buildChatSearchSnippet(urlEmailLine, 0, 5);
    const urlEmailCombined = `${urlEmailSnippet.before}${urlEmailSnippet.match}${urlEmailSnippet.after}`;
    expect(urlEmailCombined).toContain("https://•••••/users/");
    expect(urlEmailCombined).toContain("/profile");
    expect(urlEmailCombined).not.toContain("alice@example.com");

    // 7. Shared pending post-load scroll controller selects newly uncovered matches or disarms cleanly.
    const baseline = searchChatRows(
      [{ rowIndex: 0, rowId: "r-old", kind: "message", rawText: "needle" }],
      "needle",
      { mode: "exact", caseSensitive: false, markdownSource: false },
    ).matches;
    const pending = createPendingChatSearchScrollState({
      kind: "expand",
      rowCount: 1,
      matches: baseline,
      olderHistoryLoading: false,
    });
    expect(
      resolvePendingChatSearchScroll(pending, {
        rowCount: 1,
        matches: baseline,
        hasOlderHistory: false,
        olderHistoryLoading: false,
      }).action,
    ).toBe("wait");
    const expanded = searchChatRows(
      [
        { rowIndex: 0, rowId: "r-old", kind: "message", rawText: "needle" },
        { rowIndex: 1, rowId: "r-new", kind: "message", rawText: "needle" },
      ],
      "needle",
      { mode: "exact", caseSensitive: false, markdownSource: false },
    ).matches;
    expect(
      resolvePendingChatSearchScroll(pending, {
        rowCount: 2,
        matches: expanded,
        hasOlderHistory: false,
        olderHistoryLoading: false,
      }),
    ).toEqual({ action: "select", index: 1 });
  });
});
