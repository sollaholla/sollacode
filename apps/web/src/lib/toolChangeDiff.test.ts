import { describe, expect, it } from "vite-plus/test";

import { getRenderablePatch } from "./diffRendering";
import {
  extractToolChangeDiff,
  parseUnifiedDiffLines,
  PROJECTED_TOOL_CHANGE_DIFF_OPTIONS,
  splitDisplayFilePath,
  toProjectedToolChangeDiff,
} from "./toolChangeDiff";

describe("extractToolChangeDiff", () => {
  it("extracts Codex changes[].diff with both string and v2 object kind shapes", () => {
    const result = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        item: {
          changes: [
            {
              path: "src/Button.tsx",
              kind: { type: "update", move_path: null },
              diff: "@@ -1,3 +1,3 @@\n export function Button() {\n-  return <button>Old</button>;\n+  return <button>New</button>;\n }",
            },
            {
              path: "src/NewFile.ts",
              kind: { type: "add" },
              diff: "export const created = true;\n",
            },
            {
              path: "src/OldFile.ts",
              kind: { type: "delete" },
              diff: "export const legacy = true;\n",
            },
          ],
        },
      },
    });

    expect(result).not.toBeNull();
    expect(result?.files).toHaveLength(3);
    expect(result?.files[0]).toMatchObject({ path: "src/Button.tsx", additions: 1, deletions: 1 });
    expect(result?.files[1]).toMatchObject({
      path: "src/NewFile.ts",
      kind: "write",
      additions: 1,
      deletions: 0,
    });
    expect(result?.files[1]?.patch).toContain("--- /dev/null");
    expect(result?.files[2]).toMatchObject({
      path: "src/OldFile.ts",
      kind: "delete",
      additions: 0,
      deletions: 1,
    });
    expect(result?.files[2]?.patch).toContain("+++ /dev/null");
    const parsed = getRenderablePatch(result?.patch, "test-codex-v2");
    expect(parsed?.kind).toBe("files");
  });

  it("extracts OpenCode edits, writes, and metadata diffs nested under state.input and state.metadata", () => {
    const editResult = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        tool: "edit",
        changes: [{ path: "src/App.tsx" }],
        state: {
          status: "completed",
          input: {
            filePath: "src/App.tsx",
            oldString: "const title = 'v1';\n",
            newString: "const title = 'v2';\n",
          },
        },
      },
    });
    expect(editResult).not.toBeNull();
    expect(editResult?.additions).toBe(1);
    expect(editResult?.deletions).toBe(1);
    expect(editResult?.files[0]?.path).toBe("src/App.tsx");

    const patchResult = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        tool: "apply_patch",
        state: {
          status: "completed",
          input: {
            patchText: [
              "*** Begin Patch",
              "*** Update File: src/theme.ts",
              "@@",
              " export const theme = {",
              "-  accent: 'blue',",
              "+  accent: 'gold',",
              " };",
              "*** Delete File: src/deprecated.ts",
              "*** End Patch",
            ].join("\n"),
          },
        },
      },
    });
    expect(patchResult).not.toBeNull();
    expect(patchResult?.files).toHaveLength(2);
    expect(patchResult?.files[0]?.path).toBe("src/theme.ts");
    expect(patchResult?.files[1]).toMatchObject({
      path: "src/deprecated.ts",
      kind: "delete",
    });
    expect(patchResult?.files[1]?.patch).toContain("+++ /dev/null");
  });

  it("synthesizes minimal line-level diffs for Antigravity edit_file, ReplacementChunks, and write_to_file", () => {
    const editResult = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "edit_file",
        arguments: {
          Path: "/Users/me/project/src/App.tsx",
          Target: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
          Replacement: "const a = 1;\nconst b = 20;\nconst c = 3;\n",
        },
      },
    });

    expect(editResult).not.toBeNull();
    expect(editResult?.additions).toBe(1);
    expect(editResult?.deletions).toBe(1);
    expect(editResult?.files[0]?.path).toBe("/Users/me/project/src/App.tsx");
    expect(editResult?.files[0]?.patch).toContain("-const b = 2;");
    expect(editResult?.files[0]?.patch).toContain("+const b = 20;");

    const chunksResult = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        arguments: {
          TargetFile: "/Users/me/project/src/utils.ts",
          ReplacementChunks: [
            { TargetContent: "export const a = 1;", ReplacementContent: "export const a = 2;" },
          ],
        },
      },
    });
    expect(chunksResult).not.toBeNull();
    expect(chunksResult?.files[0]?.path).toBe("/Users/me/project/src/utils.ts");
    expect(chunksResult?.additions).toBe(1);
    expect(chunksResult?.deletions).toBe(1);

    const writeToFileResult = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        arguments: {
          AbsolutePath: "/Users/me/project/src/fresh.ts",
          CodeContent: "export const ok = 1;\n",
        },
      },
    });
    expect(writeToFileResult).not.toBeNull();
    expect(writeToFileResult?.files[0]?.kind).toBe("write");
    expect(writeToFileResult?.additions).toBe(1);
  });

  it("extracts ACP full-file diff edits past line 600 with accurate line offsets", () => {
    const baseLines = Array.from({ length: 900 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
    const editedLines = [...baseLines];
    editedLines[749] = "const line_750 = 9999;";

    const result = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        content: [
          {
            type: "diff",
            path: "src/large.ts",
            oldText: `${baseLines.join("\n")}\n`,
            newText: `${editedLines.join("\n")}\n`,
          },
        ],
      },
    });

    expect(result).not.toBeNull();
    expect(result?.additions).toBe(1);
    expect(result?.deletions).toBe(1);
    expect(result?.files[0]?.truncated).toBeUndefined();
    expect(result?.files[0]?.patch).toContain("@@ -747,7 +747,7 @@");
    expect(result?.files[0]?.patch).toContain("-const line_750 = 750;");
    expect(result?.files[0]?.patch).toContain("+const line_750 = 9999;");
  });

  it("splits multi-file unified diffs, handles deleted files, and counts ---/+++ code lines accurately", () => {
    const multiFilePatch = [
      "diff --git a/db/schema.sql b/db/schema.sql",
      "--- a/db/schema.sql",
      "+++ b/db/schema.sql",
      "@@ -1,3 +1,3 @@",
      " SELECT 1;",
      "--- old sql comment",
      "+++ added plus comment",
      " SELECT 2;",
      "diff --git a/old.ts b/old.ts",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-export const gone = true;",
    ].join("\n");

    const result = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: { diff: multiFilePatch },
    });

    expect(result).not.toBeNull();
    expect(result?.files).toHaveLength(2);
    expect(result?.files[0]).toMatchObject({
      path: "db/schema.sql",
      additions: 1,
      deletions: 1,
    });
    expect(result?.files[1]).toMatchObject({
      path: "old.ts",
      kind: "delete",
      additions: 0,
      deletions: 1,
    });
  });

  it("does not drop trailing blank context lines or inject phantom lines on truncated apply_patch", () => {
    const patchWithTrailingBlankContext = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,3 @@",
      "-const a = 1;",
      "+const a = 2;",
      " ",
      " ",
    ].join("\n");

    const normalized = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: { diff: patchWithTrailingBlankContext },
    });
    expect(normalized?.files[0]?.patch.endsWith("\n \n ")).toBe(true);

    const truncatedApplyPatch = "*** Begin Patch\n*** Update File: src/b.ts\n@@\n-old\n+new\n";
    const parsed = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: { patch: truncatedApplyPatch },
    });
    expect(parsed?.files[0]?.patch).toContain("@@ -1,1 +1,1 @@");
  });

  it("caps very large file writes and oversized single-line diffs without corrupting hunk headers", () => {
    const huge = Array.from({ length: 1_500 }, (_, i) => `line ${i}`).join("\n");
    const result = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        arguments: {
          Path: "src/generated.ts",
          Content: huge,
        },
      },
    });

    expect(result).not.toBeNull();
    expect(result?.files[0]?.truncated).toBe(true);
    // Exact line counts are preserved even when the inline diff preview is truncated.
    expect(result?.additions).toBe(1_500);
    expect(result?.deletions).toBe(0);
    expect(result?.patch.length).toBeLessThanOrEqual(65_000);
    const parsed = getRenderablePatch(result?.patch, "test-huge");
    expect(parsed?.kind).toBe("files");

    const minified = "a".repeat(80_000);
    const minifiedResult = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        arguments: {
          Path: "src/bundle.min.js",
          Content: minified,
        },
      },
    });
    expect(minifiedResult).not.toBeNull();
    expect(minifiedResult?.files[0]?.truncated).toBe(true);
    expect(minifiedResult?.additions).toBe(1);
    expect(getRenderablePatch(minifiedResult?.patch, "test-minified")?.kind).toBe("files");
  });

  it("never produces false positives on non-edit tools or pathless payloads", () => {
    expect(
      extractToolChangeDiff({
        itemType: "command_execution",
        payloadData: {
          arguments: { Path: "src/index.ts", Content: "not a file write" },
        },
      }),
    ).toBeNull();

    expect(
      extractToolChangeDiff({
        itemType: "mcp_tool_call",
        payloadData: {
          arguments: { old: "foo", new: "bar", diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b" },
        },
      }),
    ).toBeNull();

    expect(
      extractToolChangeDiff({
        itemType: "dynamic_tool_call",
        payloadData: {
          arguments: { old: "foo", new: "bar" },
        },
      }),
    ).toBeNull();
  });

  it("keeps snippet-deletion edits as edit (not delete), preserves lines after >16KB clipping, and prefers real OpenCode metadata diffs", () => {
    const snippetDelete = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        toolName: "Edit",
        input: {
          file_path: "src/App.tsx",
          old_string: "import unused from './x';\n",
          new_string: "",
        },
      },
    });
    expect(snippetDelete?.files[0]?.kind).toBe("edit");
    expect(snippetDelete?.files[0]?.patch).not.toContain("+++ /dev/null");
    expect(snippetDelete?.deletions).toBe(1);

    const longOld = `const oldSvg = "${"x".repeat(35_000)}";\nconst keep = 1;\n`;
    const longNew = `const newSvg = "${"y".repeat(35_000)}";\nconst keep = 1;\n`;
    const clippedEdit = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        arguments: {
          Path: "src/icon.ts",
          Target: longOld,
          Replacement: longNew,
        },
      },
    });
    expect(clippedEdit).not.toBeNull();
    expect(clippedEdit?.files[0]?.truncated).toBe(true);
    expect(clippedEdit?.additions).toBe(1);
    expect(clippedEdit?.deletions).toBe(1);
    expect(clippedEdit?.files[0]?.patch).toContain("+const newSvg");

    const openCodeWithRealDiff = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        tool: "edit",
        state: {
          status: "completed",
          input: {
            filePath: "src/App.tsx",
            oldString: "const a = 1;\n",
            newString: "const a = 2;\n",
          },
          metadata: {
            diff: [
              "--- a/src/App.tsx",
              "+++ b/src/App.tsx",
              "@@ -42,1 +42,1 @@",
              "-const a = 1;",
              "+const a = 2;",
            ].join("\n"),
          },
        },
      },
    });
    expect(openCodeWithRealDiff?.files[0]?.kind).toBe("diff");
    expect(openCodeWithRealDiff?.files[0]?.patch).toContain("@@ -42,1 +42,1 @@");
  });

  it("reports no-op edits with noChanges: true instead of dropping them", () => {
    const noop = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: {
        name: "edit_file",
        arguments: {
          Path: "/Users/me/repo/src/actions.rs",
          Target: "fn run() {}\n",
          Replacement: "fn run() {}\n",
        },
      },
    });
    expect(noop).not.toBeNull();
    expect(noop?.noChanges).toBe(true);
    expect(noop?.additions).toBe(0);
    expect(noop?.deletions).toBe(0);
    expect(noop?.files[0]).toMatchObject({
      path: "/Users/me/repo/src/actions.rs",
      noChanges: true,
      patch: "",
    });
  });

  it("preserves exact additions/deletions across multi-thousand-line edits and projected roundtrips", () => {
    const oldLines = Array.from({ length: 2_400 }, (_, i) => `old_line_${i}();`).join("\n");
    const newLines = Array.from({ length: 3_100 }, (_, i) => `new_line_${i}();`).join("\n");
    const projected = extractToolChangeDiff(
      {
        itemType: "file_change",
        payloadData: {
          name: "edit_file",
          arguments: {
            Path: "/Users/me/repo/crates/core/src/actions.rs",
            Target: `${oldLines}\n`,
            Replacement: `${newLines}\n`,
          },
        },
      },
      PROJECTED_TOOL_CHANGE_DIFF_OPTIONS,
    );
    expect(projected).not.toBeNull();
    expect(projected?.additions).toBe(3_100);
    expect(projected?.deletions).toBe(2_400);
    expect(projected?.files[0]?.truncated).toBe(true);
    expect(projected?.files[0]?.patch.length).toBeLessThanOrEqual(24_000);

    const wirePayload = toProjectedToolChangeDiff(projected!);
    const rehydrated = extractToolChangeDiff({
      itemType: "file_change",
      payloadData: { fileChangeDiff: wirePayload },
    });
    expect(rehydrated).toEqual(projected);
  });

  it("uses patience anchoring for separated multi-hunk full-file edits so unchanged spans are not miscounted as +11k -11k", () => {
    const oldLines = Array.from({ length: 12_000 }, (_, i) => `export const line_${i + 1} = ${i};`);
    const newLines = [...oldLines];
    newLines[199] = "export const line_200 = 2000;";
    newLines.splice(11_499, 1, "export const line_11500 = 115000;", "export const added = true;");

    const summary = extractToolChangeDiff(
      {
        itemType: "file_change",
        payloadData: {
          content: [
            {
              type: "diff",
              path: "/Users/me/repo/src/largeFile.ts",
              oldText: `${oldLines.join("\n")}\n`,
              newText: `${newLines.join("\n")}\n`,
            },
          ],
        },
      },
      PROJECTED_TOOL_CHANGE_DIFF_OPTIONS,
    );

    expect(summary).not.toBeNull();
    expect(summary?.additions).toBe(3);
    expect(summary?.deletions).toBe(2);
    expect(summary?.files[0]?.truncated).toBeUndefined();
    expect(summary?.files[0]?.patch).toContain("@@ -197,7 +197,7 @@");
    expect(summary?.files[0]?.patch).toContain("@@ -11497,7 +11497,8 @@");
  });

  it("splits display paths filename-first and parses unified diff lines accurately", () => {
    expect(splitDisplayFilePath("Repo/crates/core/tests/all/actions.rs")).toEqual({
      fileName: "actions.rs",
      directory: "Repo/crates/core/tests/all",
      fullPath: "Repo/crates/core/tests/all/actions.rs",
    });
    expect(splitDisplayFilePath("Repo/src/App.tsx:42:5")).toEqual({
      fileName: "App.tsx:42:5",
      directory: "Repo/src",
      fullPath: "Repo/src/App.tsx:42:5",
    });
    expect(splitDisplayFilePath("Cargo.toml")).toEqual({
      fileName: "Cargo.toml",
      directory: null,
      fullPath: "Cargo.toml",
    });
    expect(splitDisplayFilePath("/outside/secret.ts")).toEqual({
      fileName: "secret.ts",
      directory: "/outside",
      fullPath: "/outside/secret.ts",
    });

    const parsed = parseUnifiedDiffLines(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -10,3 +10,3 @@",
        " keep();",
        "-old();",
        "+next();",
        " tail();",
      ].join("\n"),
    );
    expect(parsed).toEqual([
      {
        key: "0:hunk::",
        kind: "hunk",
        text: "@@ -10,3 +10,3 @@",
        oldLine: null,
        newLine: null,
      },
      { key: "1:context:10:10", kind: "context", text: "keep();", oldLine: 10, newLine: 10 },
      { key: "2:del:11:", kind: "del", text: "old();", oldLine: 11, newLine: null },
      { key: "3:add::11", kind: "add", text: "next();", oldLine: null, newLine: 11 },
      { key: "4:context:12:12", kind: "context", text: "tail();", oldLine: 12, newLine: 12 },
    ]);
  });
});
