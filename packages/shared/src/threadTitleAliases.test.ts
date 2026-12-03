import { describe, expect, it } from "vite-plus/test";

import {
  formatPreviousThreadTitlesTooltip,
  MAX_THREAD_PREVIOUS_TITLES,
  originalThreadTitle,
  recordPreviousThreadTitle,
  threadRenameIdentityFields,
} from "./threadTitleAliases.ts";

describe("threadTitleAliases", () => {
  it("ignores placeholder initial titles like New thread when first titled", () => {
    expect(
      recordPreviousThreadTitle({
        currentTitle: "New thread",
        nextTitle: "Auth refactor",
        previousTitles: [],
      }),
    ).toEqual([]);
  });

  it("tracks previous aliases newest-first and preserves the original title", () => {
    const afterFirstRename = recordPreviousThreadTitle({
      currentTitle: "Auth refactor",
      nextTitle: "OAuth callback",
      previousTitles: [],
    });
    expect(afterFirstRename).toEqual(["Auth refactor"]);

    const afterSecondRename = recordPreviousThreadTitle({
      currentTitle: "OAuth callback",
      nextTitle: "Session refresh",
      previousTitles: afterFirstRename,
    });
    expect(afterSecondRename).toEqual(["OAuth callback", "Auth refactor"]);
    expect(originalThreadTitle(afterSecondRename)).toBe("Auth refactor");

    const afterThirdRename = recordPreviousThreadTitle({
      currentTitle: "Session refresh",
      nextTitle: "Token rotation",
      previousTitles: afterSecondRename,
    });
    expect(afterThirdRename).toEqual(["Session refresh", "OAuth callback", "Auth refactor"]);
    expect(threadRenameIdentityFields(afterThirdRename)).toEqual({
      previousTitles: ["Session refresh", "OAuth callback", "Auth refactor"],
      originalTitle: "Auth refactor",
    });
  });

  it("preserves both the original title and recent aliases even after many renames", () => {
    let current = "Original Name";
    let previous: ReadonlyArray<string> = [];
    for (let step = 1; step <= 10; step += 1) {
      const next = `Rename ${step}`;
      previous = recordPreviousThreadTitle({
        currentTitle: current,
        nextTitle: next,
        previousTitles: previous,
      });
      current = next;
    }

    expect(previous).toHaveLength(MAX_THREAD_PREVIOUS_TITLES);
    expect(previous[0]).toBe("Rename 9");
    expect(previous[1]).toBe("Rename 8");
    expect(previous[previous.length - 1]).toBe("Original Name");
    expect(originalThreadTitle(previous)).toBe("Original Name");
  });

  it("deduplicates and removes the current title when renamed back to an older alias", () => {
    const next = recordPreviousThreadTitle({
      currentTitle: "Token rotation",
      nextTitle: "Auth refactor",
      previousTitles: ["Session refresh", "OAuth callback", "Auth refactor"],
    });
    expect(next).toEqual(["Token rotation", "Session refresh", "OAuth callback"]);
  });

  it("is a no-op when the title does not change", () => {
    expect(
      recordPreviousThreadTitle({
        currentTitle: "Auth refactor",
        nextTitle: "  Auth refactor ",
        previousTitles: ["Login fix"],
      }),
    ).toEqual(["Login fix"]);
  });

  it("formats tooltip labels cleanly", () => {
    expect(formatPreviousThreadTitlesTooltip(undefined)).toBeNull();
    expect(formatPreviousThreadTitlesTooltip(["Beta", "Alpha"])).toBe("Formerly: Beta, Alpha");
  });
});
