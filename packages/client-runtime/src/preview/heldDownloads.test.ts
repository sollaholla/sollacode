import { describe, expect, it } from "vite-plus/test";

import { hasHeldDownloads, sameHeldDownloads, summarizeHeldDownloads } from "./heldDownloads.ts";

const approval = (id: string) => ({ id, domain: "example.com", fileName: `${id}.zip` });

describe("held downloads", () => {
  it("sums a tab's holds into a count and the oldest", () => {
    expect(summarizeHeldDownloads([])).toBeNull();
    expect(summarizeHeldDownloads([approval("a"), approval("b")])).toEqual({
      count: 2,
      first: approval("a"),
    });
    const many = Array.from({ length: 1_500 }, (_, index) => approval(`d${index}`));
    expect(summarizeHeldDownloads(many)?.count).toBe(1_000);
    expect(
      summarizeHeldDownloads([{ id: "x", domain: "d".repeat(900), fileName: "f" }])?.first.domain,
    ).toHaveLength(500);
  });

  it("tells a new count or a new oldest download from a repeat", () => {
    const one = summarizeHeldDownloads([approval("a")]);
    expect(sameHeldDownloads(one, summarizeHeldDownloads([approval("a")]))).toBe(true);
    expect(sameHeldDownloads(one, summarizeHeldDownloads([approval("a"), approval("b")]))).toBe(
      false,
    );
    expect(sameHeldDownloads(one, summarizeHeldDownloads([approval("b")]))).toBe(false);
    expect(sameHeldDownloads(null, null)).toBe(true);
    expect(sameHeldDownloads(one, null)).toBe(false);
  });

  it("says whether any tab of a chat holds one", () => {
    expect(hasHeldDownloads({})).toBe(false);
    expect(hasHeldDownloads({ tab: {} })).toBe(false);
    expect(
      hasHeldDownloads({
        tab: {},
        other: { pendingDownloads: { count: 1, first: approval("a") } },
      }),
    ).toBe(true);
  });
});
