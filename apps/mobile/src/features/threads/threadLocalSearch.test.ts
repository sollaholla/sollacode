import { searchChatRows } from "@t3tools/client-runtime/state/chat-local-search";
import { MessageId, ThreadId, TurnId } from "@t3tools/contracts";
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

  it("strips hidden Messages bridge envelopes, sender intros, settings prompts, proposed_plan tags, and AGENT_STOP tokens", () => {
    const turnId = TurnId.make("turn-env");
    const now = "2026-10-01T12:00:00.000Z";
    const presentedFeed: ReadonlyArray<ThreadFeedEntry> = [
      {
        type: "message",
        id: "msg-bridge",
        createdAt: now,
        message: {
          id: MessageId.make("msg-bridge"),
          role: "user",
          text: [
            "Text to the user from Alex, sent Oct 1 over iMessage. It reached you because the user authorized this person for you.",
            "",
            "Can you share the sprint status?",
            "",
            "Reply by texting them back with the send_message tool using INTERNAL_BRIDGE_SECRET.",
          ].join("\n"),
          senderThreadId: ThreadId.make("messages:chat-1"),
          senderThreadTitle: "Alex · Messages",
          turnId,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        type: "message",
        id: "msg-chat-sender",
        createdAt: now,
        message: {
          id: MessageId.make("msg-chat-sender"),
          role: "user",
          text: "From the build chat: release candidate is green.",
          senderThreadId: ThreadId.make("thread-build"),
          senderThreadTitle: "Build",
          turnId,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        type: "message",
        id: "msg-settings",
        createdAt: now,
        settingsUpdate: {
          description: "fast mode off",
          completed: true,
        },
        message: {
          id: MessageId.make("msg-settings"),
          role: "user",
          text: "Settings updated: fast mode off\nINTERNAL_SETTINGS_PROMPT",
          turnId,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        type: "message",
        id: "msg-asst",
        createdAt: now,
        message: {
          id: MessageId.make("msg-asst"),
          role: "assistant",
          text: "<proposed_plan>\n## Rollout Plan\nShip safely.\n</proposed_plan>\n\nAGENT_STOP",
          turnId,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      },
    ];

    const rows = buildMobileSearchableRows(presentedFeed);
    expect(rows).toHaveLength(4);
    expect(rows[0]?.rawText).toBe("Can you share the sprint status?");
    expect(rows[1]?.rawText).toBe("Release candidate is green.");
    expect(rows[2]?.rawText).toBe("fast mode off");
    expect(rows[3]?.rawText).toBe("## Rollout Plan\nShip safely.");

    for (const hidden of [
      "INTERNAL_BRIDGE_SECRET",
      "From the build chat",
      "INTERNAL_SETTINGS_PROMPT",
      "proposed_plan",
      "AGENT_STOP",
    ]) {
      const mdSearch = searchChatRows(rows, hidden, {
        mode: "exact",
        caseSensitive: false,
        markdownSource: true,
      });
      expect(mdSearch.matches, hidden).toHaveLength(0);
    }
  });
});
