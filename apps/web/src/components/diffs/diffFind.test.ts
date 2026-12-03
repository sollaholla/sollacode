import { describe, expect, it } from "vite-plus/test";

import { getRenderablePatch, resolveFileDiffPath } from "~/lib/diffRendering";
import { findDiffMatches, getSingleFileDiffLineStat } from "./diffFind";

const SAMPLE_PATCH = [
  "diff --git a/src/Button.tsx b/src/Button.tsx",
  "index 1111111..2222222 100644",
  "--- a/src/Button.tsx",
  "+++ b/src/Button.tsx",
  "@@ -10,4 +10,5 @@ export function Button() {",
  '   const base = "inline-flex";',
  '-  return <button className="px-3 py-1">Save</button>;',
  '+  return <button className="px-4 py-1.5">Save Changes</button>;',
  "+  // Added aria-label note",
  " }",
].join("\n");

describe("diffFind", () => {
  it("finds additions, deletions, and context matches with exact line numbers", () => {
    const parsed = getRenderablePatch(SAMPLE_PATCH, "test-diff-find");
    expect(parsed?.kind).toBe("files");
    if (!parsed || parsed.kind !== "files") return;

    const entries = parsed.files.map((fileDiff) => ({
      fileKey: "k1",
      filePath: resolveFileDiffPath(fileDiff),
      fileDiff,
    }));

    const result = findDiffMatches(entries, "px-");
    expect(result.truncated).toBe(false);
    expect(result.matches).toEqual([
      {
        fileKey: "k1",
        filePath: "src/Button.tsx",
        side: "deletions",
        lineNumber: 11,
        lineText: '  return <button className="px-3 py-1">Save</button>;',
        kind: "deletion",
      },
      {
        fileKey: "k1",
        filePath: "src/Button.tsx",
        side: "additions",
        lineNumber: 11,
        lineText: '  return <button className="px-4 py-1.5">Save Changes</button>;',
        kind: "addition",
      },
    ]);

    expect(findDiffMatches(entries, "save changes", { caseSensitive: false }).matches).toHaveLength(
      1,
    );
    expect(findDiffMatches(entries, "save changes", { caseSensitive: true }).matches).toHaveLength(
      0,
    );
    expect(findDiffMatches(entries, "  return").matches).toHaveLength(2);
    expect(findDiffMatches(entries, "   ")).toEqual({ matches: [], truncated: false });
    expect(findDiffMatches(entries, "px-", { limit: 1 })).toEqual({
      matches: [result.matches[0]!],
      truncated: true,
    });
  });

  it("computes per-file addition and deletion counts", () => {
    const parsed = getRenderablePatch(SAMPLE_PATCH, "test-diff-stat");
    if (!parsed || parsed.kind !== "files") throw new Error("expected parsed patch");
    expect(getSingleFileDiffLineStat(parsed.files[0]!)).toEqual({
      additions: 2,
      deletions: 1,
    });
  });
});
