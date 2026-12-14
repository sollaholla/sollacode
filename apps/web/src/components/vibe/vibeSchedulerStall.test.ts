import { VibeItemId, VibeReleaseId, type VibeSchedulerStall } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { vibeSchedulerStallSubject, type VibeSchedulerStallBoard } from "./vibeSchedulerStall";

const since = "2026-06-01T12:00:00.000Z" as VibeSchedulerStall["since"];
const board: VibeSchedulerStallBoard = {
  items: [{ itemId: VibeItemId.make("item-1"), title: "Add a settings page" }],
  releaseIds: new Set([VibeReleaseId.make("release-1")]),
};

describe("vibeSchedulerStallSubject", () => {
  it("names an item on this board by title, and others only generically", () => {
    const here: VibeSchedulerStall = { since, phase: "item", itemId: VibeItemId.make("item-1") };
    const elsewhere: VibeSchedulerStall = {
      since,
      phase: "item",
      itemId: VibeItemId.make("item-elsewhere"),
    };
    expect(vibeSchedulerStallSubject(here, board)).toBe("“Add a settings page”");
    expect(vibeSchedulerStallSubject(elsewhere, board)).toBe("an item on another board");
    expect(vibeSchedulerStallSubject(here, null)).toBe("an item");
  });

  it("says whether a stuck deploy belongs to this board", () => {
    const deploy = (releaseId: string): VibeSchedulerStall => ({
      since,
      phase: "deploy",
      releaseId: VibeReleaseId.make(releaseId),
    });
    expect(vibeSchedulerStallSubject(deploy("release-1"), board)).toBe("a deploy of this board");
    expect(vibeSchedulerStallSubject(deploy("release-2"), board)).toBe("a deploy on another board");
    expect(vibeSchedulerStallSubject(deploy("release-1"), null)).toBe("a deploy");
  });

  it("describes the host-wide phases", () => {
    expect(vibeSchedulerStallSubject({ since, phase: "load" }, board)).toBe("reading the boards");
    expect(vibeSchedulerStallSubject({ since, phase: "claim" }, null)).toBe(
      "starting queued items",
    );
  });
});
