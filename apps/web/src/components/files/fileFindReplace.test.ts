import { describe, expect, it } from "vite-plus/test";

import {
  findFileMatches,
  findNextMatchIndexAfterReplacement,
  replaceAllFileMatches,
  replaceFileMatch,
  toPierreTextEdit,
} from "./fileFindReplace";

describe("fileFindReplace", () => {
  it("finds case-insensitive and case-sensitive matches with 1-based line and column", () => {
    const text = "alpha beta\nAlpha gamma\nDELTA alpha";
    const insensitive = findFileMatches(text, "alpha", { caseSensitive: false });
    expect(insensitive.truncated).toBe(false);
    expect(insensitive.matches).toEqual([
      { index: 0, start: 0, end: 5, lineNumber: 1, column: 1, endLineNumber: 1, endColumn: 6 },
      { index: 1, start: 11, end: 16, lineNumber: 2, column: 1, endLineNumber: 2, endColumn: 6 },
      { index: 2, start: 29, end: 34, lineNumber: 3, column: 7, endLineNumber: 3, endColumn: 12 },
    ]);

    const sensitive = findFileMatches(text, "Alpha", { caseSensitive: true });
    expect(sensitive.matches).toEqual([
      { index: 0, start: 11, end: 16, lineNumber: 2, column: 1, endLineNumber: 2, endColumn: 6 },
    ]);
  });

  it("caps matches at maxMatches and flags truncation", () => {
    const result = findFileMatches("aaaaaa", "a", { caseSensitive: true, maxMatches: 3 });
    expect(result.truncated).toBe(true);
    expect(result.matches).toHaveLength(3);
    expect(result.matches.map((m) => m.column)).toEqual([1, 2, 3]);
  });

  it("replaces a single match span accurately and converts to 0-based Pierre TextEdit", () => {
    const text = "const foo = 1;\nconst bar = foo + 2;\n";
    const { matches } = findFileMatches(text, "foo", { caseSensitive: true });
    expect(matches).toHaveLength(2);
    expect(replaceFileMatch(text, matches[1]!, "baz")).toBe(
      "const foo = 1;\nconst bar = baz + 2;\n",
    );
    expect(toPierreTextEdit(matches[1]!, "baz")).toEqual({
      range: {
        start: { line: 1, character: 12 },
        end: { line: 1, character: 15 },
      },
      newText: "baz",
    });
  });

  it("advances past self-matching replacements instead of looping on match 0", () => {
    const initial = "foo bar foo";
    const { matches } = findFileMatches(initial, "foo", { caseSensitive: false });
    const first = matches[0]!;
    const afterFirst = replaceFileMatch(initial, first, "foobar");
    expect(afterFirst).toBe("foobar bar foo");

    const remaining = findFileMatches(afterFirst, "foo", { caseSensitive: false }).matches;
    expect(remaining).toHaveLength(2);
    const nextIndex = findNextMatchIndexAfterReplacement(remaining, first.start + "foobar".length);
    expect(nextIndex).toBe(1);
    expect(remaining[nextIndex]?.start).toBe(11);
  });

  it("handles Unicode case-folding and CRLF / CR line breaks without offset drift", () => {
    const text = "İfoo\r\nbar\rFOO";
    const { matches } = findFileMatches(text, "foo", { caseSensitive: false });
    expect(matches).toEqual([
      { index: 0, start: 1, end: 4, lineNumber: 1, column: 2, endLineNumber: 1, endColumn: 5 },
      { index: 1, start: 10, end: 13, lineNumber: 3, column: 1, endLineNumber: 3, endColumn: 4 },
    ]);
    expect(replaceFileMatch(text, matches[1]!, "baz")).toBe("İfoo\r\nbar\rbaz");
  });

  it("replaces all matches without re-matching replacement text", () => {
    const result = replaceAllFileMatches("Foo foo FOO", "foo", "foobar", {
      caseSensitive: false,
    });
    expect(result).toEqual({
      contents: "foobar foobar foobar",
      count: 3,
    });
  });

  it("returns original text when query is empty or has no matches", () => {
    expect(findFileMatches("hello", "", { caseSensitive: false })).toEqual({
      matches: [],
      truncated: false,
    });
    expect(replaceAllFileMatches("hello", "xyz", "abc", { caseSensitive: true })).toEqual({
      contents: "hello",
      count: 0,
    });
  });
});
