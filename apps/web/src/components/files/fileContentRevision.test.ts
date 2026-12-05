import { describe, expect, it } from "vite-plus/test";

import {
  fileContentRevision,
  projectFileCacheKey,
  projectFileEditorCacheKey,
} from "./fileContentRevision";

describe("fileContentRevision", () => {
  it("changes for same-length edits", () => {
    expect(fileContentRevision("nodeVersion")).not.toBe(fileContentRevision("nodeVeasdrs"));
  });

  it("keeps identical contents stable", () => {
    expect(projectFileCacheKey("/repo", "file.json", "contents")).toBe(
      projectFileCacheKey("/repo", "file.json", "contents"),
    );
  });

  it("keeps editor identity stable for locally edited contents", () => {
    const cacheKey = projectFileEditorCacheKey("local", "/repo", "file.json", "after", undefined);

    expect(
      projectFileEditorCacheKey("local", "/repo", "file.json", "after edit", {
        cacheKey,
        contents: "after edit",
      }),
    ).toBe(cacheKey);
  });

  it("rotates editor identity for external contents and environments", () => {
    const cacheKey = projectFileEditorCacheKey("local", "/repo", "file.json", "before", undefined);
    const editorFile = { cacheKey, contents: "before" };

    expect(
      projectFileEditorCacheKey("local", "/repo", "file.json", "external edit", editorFile),
    ).not.toBe(cacheKey);
    expect(projectFileEditorCacheKey("remote", "/repo", "file.json", "before", undefined)).not.toBe(
      cacheKey,
    );
  });

  it("rotates file and editor cache keys when diff theme changes", () => {
    expect(projectFileCacheKey("/repo", "file.ts", "const x = 1;", "pierre-dark")).not.toBe(
      projectFileCacheKey("/repo", "file.ts", "const x = 1;", "pierre-light"),
    );
    const darkKey = projectFileEditorCacheKey(
      "local",
      "/repo",
      "file.ts",
      "const x = 1;",
      undefined,
      "pierre-dark",
    );
    const lightKey = projectFileEditorCacheKey(
      "local",
      "/repo",
      "file.ts",
      "const x = 1;",
      { cacheKey: darkKey, contents: "const x = 1;" },
      "pierre-light",
    );
    expect(lightKey).not.toBe(darkKey);
  });
});
