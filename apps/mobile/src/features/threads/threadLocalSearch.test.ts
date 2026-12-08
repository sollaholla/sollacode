import { searchChatRows } from "@t3tools/client-runtime/state/chat-local-search";
import { MessageId, TurnId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadFeedEntry } from "../../lib/threadActivity";
import {
  buildMobileSearchableRows,
  collectCollapsedFoldTurnIds,
  collectCollapsedWorkGroupIds,
} from "./threadLocalSearch";

describe("mobile threadLocalSearch helpers", () => {
  it("maps rowIndex strictly onto presentedFeed indices when turns and work groups are folded", () => {
    const turn1 = TurnId.make("turn-1");
    const turn2 = TurnId.make("turn-2");
    const turn3 = TurnId.make("turn-3");
    const now = "2026-10-01T12:00:00.000Z";
    const presentedFeed: ReadonlyArray<ThreadFeedEntry> = [
      {
        type: "turn-fold",
        id: "turn-fold:turn-1",
        createdAt: now,
        turnId: turn1,
        turnIds: [turn1, turn2],
        label: "2 earlier turns",
        expanded: false,
        elapsedMs: null,
        mergeable: false,
      },
      {
        type: "work-toggle",
        id: "work-toggle:g1",
        createdAt: now,
        turnId: turn3,
        groupId: "g1",
        expanded: false,
        hiddenCount: 3,
        onlyToolActivities: true,
        images: [],
      },
      {
        type: "message",
        id: "msg-latest",
        createdAt: now,
        message: {
          id: MessageId.make("msg-latest"),
          role: "assistant",
          text: "Verification complete for **authentication** flow.",
          turnId: turn3,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
    ];

    const rows = buildMobileSearchableRows(presentedFeed);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.rowIndex).toBe(2);
    expect(rows[0]?.rowId).toBe("msg-latest");

    const result = searchChatRows(rows, "authenitcation", {
      mode: "fuzzy",
      caseSensitive: false,
      markdownSource: false,
    });
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.rowIndex).toBe(2);
    expect(result.matches[0]?.rowIndex).toBeLessThan(presentedFeed.length);

    expect(collectCollapsedFoldTurnIds(presentedFeed)).toEqual([turn1, turn2]);
    expect(collectCollapsedWorkGroupIds(presentedFeed)).toEqual(["g1"]);
  });
});
