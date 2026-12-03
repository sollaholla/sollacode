import { describe, expect, it } from "vite-plus/test";

import { changedFileName, shouldExpandChangedFileDirectories } from "./changedFilesPresentation";

describe("changed-files presentation", () => {
  it("initially expands folders only for small, low-churn latest changes", () => {
    const smallFiles = [
      { path: "src/a.ts", kind: "modified", additions: 80, deletions: 20 },
      { path: "src/b.ts", kind: "modified", additions: 60, deletions: 20 },
    ];

    expect(shouldExpandChangedFileDirectories(smallFiles, true)).toBe(true);
    expect(shouldExpandChangedFileDirectories(smallFiles, false)).toBe(false);
    expect(
      shouldExpandChangedFileDirectories(
        [{ path: "src/a.ts", kind: "modified", additions: 201, deletions: 0 }],
        true,
      ),
    ).toBe(false);
    expect(
      shouldExpandChangedFileDirectories(
        Array.from({ length: 6 }, (_, index) => ({
          path: `src/${index}.ts`,
          kind: "modified",
          additions: 1,
          deletions: 0,
        })),
        true,
      ),
    ).toBe(false);
  });

  it("extracts filenames from Windows paths", () => {
    expect(changedFileName("apps\\web\\src\\App.tsx")).toBe("App.tsx");
  });
});
