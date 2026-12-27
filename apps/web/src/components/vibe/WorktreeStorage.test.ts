import {
  NonNegativeInt,
  VIBE_KNOWN_KEPT_WORKTREE_CAUSES,
  VibeItemId,
  type VibeKeptWorktreeDetail,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { statusLabel, storageRows } from "./WorktreeStorage";
import { keptWorktreeReason } from "./worktreeReasons";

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

  it("sorts every reason into one that clears itself, needs a person, or can't be told", () => {
    const states = VIBE_KNOWN_KEPT_WORKTREE_CAUSES.map((cause) => {
      const { state, label } = labelFor(
        detail({ cause, reason: "remove-failed", keepWorktree: cause === "keep-worktree" }),
      );
      return [cause, state, label];
    });
    expect(states).toEqual([
      ["keep-worktree", "protected", "Kept by you"],
      ["git-flags", "review", "Hidden Git settings"],
      ["git-state", "review", "Unfinished Git work"],
      ["git-lock", "review", "Locked in Git"],
      ["sensitive-files", "review", "Private files"],
      ["unlanded-commits", "review", "Unmerged commits"],
      ["local-changes", "review", "Uncommitted changes"],
      ["unrecognized-folder", "review", "Manual cleanup"],
      ["folder-unavailable", "review", "Folder not found"],
      ["rechecking", "protected", "Will be checked again"],
      ["deploy", "protected", "Waits for a deploy"],
      ["failed-deploy", "review", "Held by a failed deploy"],
      ["background-job", "protected", "Waits for a background job"],
      ["helper-chat", "protected", "Waits for a chat to finish"],
      ["chat", "review", "Open in a chat"],
      ["no-merge-record", "review", "No merge on record"],
      ["unknown", "unverified", "Reason unknown"],
    ]);
  });

  it("keeps the reason of a row the board also protects", () => {
    const worktreePath = "/Users/me/worktrees/acme/vibe-held";
    const [row] = storageRows(
      [
        {
          worktreePath,
          title: "Held card",
          bytes: NonNegativeInt.make(4096),
          state: "protected",
          cause: "failed-deploy",
        },
      ],
      [],
      new Set([worktreePath]),
    );
    expect(row?.state).toBe("review");
    expect(statusLabel(row!)).toBe("Held by a failed deploy");
  });

  it("sorts rows by the freed amount shown, breaking ties by folder size", () => {
    const GB = 1024 ** 3;
    const rows = storageRows(
      [
        {
          worktreePath: "/Users/me/worktrees/acme/vibe-huge-cloned",
          title: "Huge cloned",
          bytes: NonNegativeInt.make(75 * GB),
          privateBytes: NonNegativeInt.make(5 * GB),
          state: "clean",
        },
        {
          worktreePath: "/Users/me/worktrees/acme/vibe-mostly-private",
          title: "Mostly private",
          bytes: NonNegativeInt.make(12 * GB),
          privateBytes: NonNegativeInt.make(11 * GB),
          state: "clean",
        },
        {
          worktreePath: "/Users/me/worktrees/acme/vibe-small-tie",
          title: "Small tie",
          bytes: NonNegativeInt.make(10 * GB),
          privateBytes: NonNegativeInt.make(5 * GB),
          state: "clean",
        },
      ],
      [],
      new Set(),
    );
    expect(rows.map((row) => row.title)).toEqual(["Mostly private", "Huge cloned", "Small tie"]);
  });
});

describe("why a worktree is kept", () => {
  const plain = { canDiscard: false, canStopKeeping: false, canOpenTicket: true };

  it("points to the ticket where the row has no Keep worktree switch", () => {
    const next = (context: object) =>
      keptWorktreeReason("keep-worktree", { ...plain, ...context }).next;
    expect(next({ canStopKeeping: true })).toBe("Turn it off to let cleanup remove the folder.");
    expect(next({})).toContain("open the ticket and turn it off there");
    // A cleared ticket can't be opened.
    expect(next({ canOpenTicket: false })).toContain("Once that ends, you can turn it off here.");
  });

  it("offers discarding only where the row has that button", () => {
    const flags = (canDiscard: boolean) =>
      keptWorktreeReason("git-flags", { ...plain, canDiscard }).next;
    expect(flags(true)).toContain("choose Discard worktree");
    expect(flags(false)).toContain("delete the folder yourself");
  });

  it("sends a failed deploy to the ticket, where deleting it is what lets go", () => {
    const { why, next } = keptWorktreeReason("failed-deploy", plain);
    expect(next).toContain("open it and choose Delete item");
    expect(why + next).not.toMatch(/Release History|[Rr]etry|[Aa]bandon/u);
  });

  it("names the chat to close", () => {
    const next = (chatTitle?: string) => keptWorktreeReason("chat", { ...plain, chatTitle }).next;
    expect(next("Poke at the result")).toContain(
      "Answer anything the chat “Poke at the result” still asks, and archive it",
    );
    expect(next()).toContain("Answer anything that chat still asks");
  });

  it("tells what a folder that goes by itself waits for", () => {
    const next = (cause: string) => keptWorktreeReason(cause, plain).next;
    expect(next("deploy")).toContain("When the deploy is done, cleanup removes it");
    expect(next("helper-chat")).toContain("When that chat closes, cleanup removes it");
    expect(next("background-job")).toContain("When the job ends, cleanup removes it");
  });

  it("says so when it can't tell, also for a reason only a newer server knows", () => {
    const unknown = keptWorktreeReason("unknown", plain);
    expect(unknown.why).toBe("Vibe can't tell why this folder is still here.");
    expect(keptWorktreeReason("moon-phase", plain)).toEqual(unknown);
    expect(keptWorktreeReason("toString", plain)).toEqual(unknown);
  });
});
