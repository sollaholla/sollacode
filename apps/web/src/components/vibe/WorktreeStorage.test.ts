import { VibeItemId, type VibeKeptWorktreeDetail } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { statusLabel, storageRows } from "./WorktreeStorage";

const detail = (overrides: Partial<VibeKeptWorktreeDetail>): VibeKeptWorktreeDetail => ({
  itemId: VibeItemId.make("item-shipped"),
  title: "Shipped card",
  worktreePath: "/Users/me/.solla-code/worktrees/acme/vibe-shipped-card",
  branch: "vibe/shipped-card",
  mergedCommit: "a".repeat(40),
  reason: null,
  detail: "",
  removableCleanly: false,
  ...overrides,
});

const labelFor = (entry: VibeKeptWorktreeDetail) => {
  const [row] = storageRows(undefined, [entry], new Set());
  return { state: row!.state, label: statusLabel(row!) };
};

describe("worktree storage rows", () => {
  it("offers removal for a shipped checkout that matches its shipped commit", () => {
    expect(labelFor(detail({ removableCleanly: true }))).toEqual({
      state: "clean",
      label: "Ready to remove",
    });
  });

  it("offers discard for a shipped checkout with local differences", () => {
    expect(
      labelFor(
        detail({
          reason: "uncommitted-changes",
          discardable: true,
          discardToken: "token",
          dirtyFiles: ["notes.txt"],
          dirtyFileCount: 1,
        }),
      ),
    ).toEqual({ state: "review", label: "Uncommitted changes" });
  });

  it("names the manual step for a folder cleanup never touches", () => {
    expect(labelFor(detail({ reason: "unregistered" }))).toEqual({
      state: "unverified",
      label: "Manual cleanup",
    });
  });
});
