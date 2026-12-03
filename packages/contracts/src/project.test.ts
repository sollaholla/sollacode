import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ProjectCreateDirectoryError,
  ProjectCreateDirectoryInput,
  ProjectDeleteEntryError,
  ProjectDeleteEntryInput,
  ProjectReadFileError,
  ProjectReadFileResult,
  ProjectRenameEntryError,
  ProjectRenameEntryInput,
  ProjectSearchContentsError,
  ProjectSearchContentsInput,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";

const decodeSearchEntriesInput = Schema.decodeUnknownSync(ProjectSearchEntriesInput);
const decodeSearchContentsInput = Schema.decodeUnknownSync(ProjectSearchContentsInput);
const decodeReadFileResult = Schema.decodeUnknownSync(ProjectReadFileResult);
const decodeWriteFileInput = Schema.decodeUnknownSync(ProjectWriteFileInput);
const decodeWriteFileResult = Schema.decodeUnknownSync(ProjectWriteFileResult);
const decodeCreateDirectoryInput = Schema.decodeUnknownSync(ProjectCreateDirectoryInput);
const decodeRenameEntryInput = Schema.decodeUnknownSync(ProjectRenameEntryInput);
const decodeDeleteEntryInput = Schema.decodeUnknownSync(ProjectDeleteEntryInput);

describe("project search inputs", () => {
  it("allows an empty entries query for bounded frecency browsing", () => {
    const decoded = decodeSearchEntriesInput({
      cwd: "/workspace",
      query: "   ",
      limit: 10,
      kind: "file",
    });
    expect(decoded.query).toBe("");
  });

  it("preserves whitespace in content search queries", () => {
    const decoded = decodeSearchContentsInput({
      cwd: "/workspace",
      query: " foo ",
      limit: 10,
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });
    expect(decoded.query).toBe(" foo ");
  });
});

describe("project RPC errors", () => {
  it("derives stable messages from structured request context while retaining causes", () => {
    const cause = new Error("sensitive platform detail");
    const searchError = new ProjectSearchEntriesError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 20,
      failure: "search_index_search_failed",
      normalizedCwd: "/workspace",
      detail: "index unavailable",
      cause,
    });
    const readError = new ProjectReadFileError({
      cwd: "/workspace",
      relativePath: "src/index.ts",
      failure: "operation_failed",
      operation: "read",
      operationPath: "/workspace/src/index.ts",
      resolvedPath: "/workspace/src/index.ts",
      cause,
    });

    expect(searchError.message).toBe("Failed to search workspace entries in '/workspace'.");
    expect(searchError.message).not.toContain(cause.message);
    expect(searchError.normalizedCwd).toBe("/workspace");
    expect(searchError.queryLength).toBe("authorization: Bearer secret-token".length);
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.message).not.toMatch(/Bearer|secret-token/);
    expect(searchError.cause).toBe(cause);
    expect(readError.message).toBe("Failed to read workspace file 'src/index.ts' in '/workspace'.");
    expect(readError.message).not.toContain(cause.message);
    expect(readError.cause).toBe(cause);

    const contentSearchError = new ProjectSearchContentsError({
      cwd: "/workspace",
      queryLength: "authorization: Bearer secret-token".length,
      limit: 100,
      failure: "search_index_search_failed",
      cause,
    });
    expect(contentSearchError.message).toBe("Failed to search workspace contents in '/workspace'.");
    expect(contentSearchError.message).not.toContain(cause.message);
    expect(contentSearchError).not.toHaveProperty("query");
    expect(contentSearchError.cause).toBe(cause);
  });

  it("decodes legacy message-only errors during rolling upgrades", () => {
    const decodeSearchError = Schema.decodeUnknownSync(ProjectSearchEntriesError);
    const decodeWriteError = Schema.decodeUnknownSync(ProjectWriteFileError);

    const searchError = decodeSearchError({
      _tag: "ProjectSearchEntriesError",
      message: "Legacy project search failure.",
      query: "legacy sensitive query",
    });
    const writeError = decodeWriteError({
      _tag: "ProjectWriteFileError",
      message: "Legacy project write failure.",
    });

    expect(searchError.message).toBe("Legacy project search failure.");
    expect(searchError.cwd).toBeUndefined();
    expect(searchError.queryLength).toBeUndefined();
    expect(searchError).not.toHaveProperty("query");
    expect(searchError.failure).toBeUndefined();
    expect(writeError.message).toBe("Legacy project write failure.");
    expect(writeError.relativePath).toBeUndefined();
    expect(writeError.failure).toBeUndefined();
  });

  it("supports mtimeMs, optimistic concurrency, and CRUD schemas and tagged errors", () => {
    const readWithMtime = decodeReadFileResult({
      relativePath: "src/index.ts",
      contents: "export {};\n",
      byteLength: 11,
      truncated: false,
      mtimeMs: 1_700_000_000_000,
    });
    expect(readWithMtime.mtimeMs).toBe(1_700_000_000_000);

    const writeInput = decodeWriteFileInput({
      cwd: "/workspace",
      relativePath: "src/index.ts",
      contents: "export const a = 1;\n",
      expectedMtimeMs: 1_700_000_000_000,
      createOnly: false,
    });
    expect(writeInput.expectedMtimeMs).toBe(1_700_000_000_000);

    const writeResult = decodeWriteFileResult({
      relativePath: "src/index.ts",
      mtimeMs: 1_700_000_001_000,
    });
    expect(writeResult.mtimeMs).toBe(1_700_000_001_000);

    const conflictError = new ProjectWriteFileError({
      cwd: "/workspace",
      relativePath: "src/index.ts",
      failure: "file_conflict",
      diskMtimeMs: 1_700_000_005_000,
    });
    expect(conflictError.failure).toBe("file_conflict");
    expect(conflictError.diskMtimeMs).toBe(1_700_000_005_000);
    expect(conflictError.message).toContain("changed on disk");

    expect(
      decodeCreateDirectoryInput({
        cwd: "/workspace",
        relativePath: "src/components",
      }).relativePath,
    ).toBe("src/components");

    expect(
      decodeRenameEntryInput({
        cwd: "/workspace",
        fromRelativePath: "src/a.ts",
        toRelativePath: "src/b.ts",
      }).toRelativePath,
    ).toBe("src/b.ts");

    expect(
      decodeDeleteEntryInput({
        cwd: "/workspace",
        relativePath: "src/old",
        recursive: true,
      }).recursive,
    ).toBe(true);

    expect(
      new ProjectCreateDirectoryError({
        cwd: "/workspace",
        relativePath: "src/existing",
        failure: "target_exists",
      }).message,
    ).toContain("already exists");

    expect(
      new ProjectRenameEntryError({
        cwd: "/workspace",
        relativePath: "src/a.ts",
        fromRelativePath: "src/a.ts",
        toRelativePath: "src/b.ts",
        failure: "target_exists",
      }).message,
    ).toContain("already exists");

    expect(
      new ProjectDeleteEntryError({
        cwd: "/workspace",
        relativePath: "src/non-empty",
        failure: "directory_not_empty",
      }).message,
    ).toContain("not empty");
  });
});
