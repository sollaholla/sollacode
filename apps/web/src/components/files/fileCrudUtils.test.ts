import { describe, expect, it } from "vite-plus/test";

import type { RightPanelSurface } from "~/rightPanelStore";

import {
  creationParentPrefix,
  normalizeWorkspaceEntryInput,
  resolveDeletedFileSurfaces,
  resolveRenamedFileTabTargets,
  validateWorkspaceEntryPath,
} from "./fileCrudUtils";

describe("fileCrudUtils", () => {
  it("normalizes slashes and outer whitespace", () => {
    expect(normalizeWorkspaceEntryInput("  src\\\\components//Button.tsx/ ")).toBe(
      "src/components/Button.tsx",
    );
  });

  it("rejects unsafe or protected paths", () => {
    expect(validateWorkspaceEntryPath("")).toBe("Enter a path.");
    expect(validateWorkspaceEntryPath("   ")).toBe("Enter a path.");
    expect(validateWorkspaceEntryPath("/etc/passwd")).toContain("relative");
    expect(validateWorkspaceEntryPath("C:\\windows\\win.ini")).toContain("relative");
    expect(validateWorkspaceEntryPath("../escape.ts")).toContain("'..'");
    expect(validateWorkspaceEntryPath("src/./file.ts")).toContain("'.'");
    expect(validateWorkspaceEntryPath(".git/config")).toContain("'.git'");
    expect(validateWorkspaceEntryPath("packages/app/.GIT/HEAD")).toContain("'.git'");
    expect(validateWorkspaceEntryPath("a".repeat(513))).toContain("512");
    expect(validateWorkspaceEntryPath("src/components/NewCard.tsx")).toBeNull();
  });

  it("derives creation prefix from selected file or directory", () => {
    expect(creationParentPrefix(null, undefined)).toBe("");
    expect(creationParentPrefix("README.md", "file")).toBe("");
    expect(creationParentPrefix("src/components/Button.tsx", "file")).toBe("src/components/");
    expect(creationParentPrefix("src/components", "directory")).toBe("src/components/");
  });

  it("resolves affected open file tabs on file and directory renames", () => {
    const surfaces: RightPanelSurface[] = [
      { id: "diff", kind: "diff" },
      {
        id: "file:src/old/a.ts",
        kind: "file",
        relativePath: "src/old/a.ts",
        revealLine: 10,
        revealRequestId: 1,
      },
      {
        id: "file:src/old/nested/b.ts",
        kind: "file",
        relativePath: "src/old/nested/b.ts",
        revealLine: null,
        revealRequestId: 0,
      },
      {
        id: "file:src/older/c.ts",
        kind: "file",
        relativePath: "src/older/c.ts",
        revealLine: null,
        revealRequestId: 0,
      },
    ];

    expect(resolveRenamedFileTabTargets(surfaces, "src/old", "src/new")).toEqual([
      { from: "src/old/a.ts", to: "src/new/a.ts" },
      { from: "src/old/nested/b.ts", to: "src/new/nested/b.ts" },
    ]);
    expect(resolveRenamedFileTabTargets(surfaces, "src/old/a.ts", "src/old/renamed.ts")).toEqual([
      { from: "src/old/a.ts", to: "src/old/renamed.ts" },
    ]);
  });

  it("resolves affected open file tabs on file and directory deletes", () => {
    const surfaces: RightPanelSurface[] = [
      { id: "diff", kind: "diff" },
      {
        id: "file:src/old/a.ts",
        kind: "file",
        relativePath: "src/old/a.ts",
        revealLine: null,
        revealRequestId: 0,
      },
      {
        id: "file:src/older/c.ts",
        kind: "file",
        relativePath: "src/older/c.ts",
        revealLine: null,
        revealRequestId: 0,
      },
    ];

    expect(resolveDeletedFileSurfaces(surfaces, "src/old")).toEqual([
      { surfaceId: "file:src/old/a.ts", relativePath: "src/old/a.ts" },
    ]);
  });
});
