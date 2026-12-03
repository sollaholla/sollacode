import { describe, expect, it } from "@effect/vitest";
import { ThreadId, VmAgentId, type VmAgent } from "@t3tools/contracts";

import {
  activityLabel,
  agentStatusOf,
  INITIAL_SPARK_STREAM_PIECE_STATE,
  isConversationMessage,
  type SparkMessageRow,
  sparkAttachmentsOf,
  sparkReplyText,
  sparkStreamPiece,
  type SparkStreamPieceState,
  toSparkMessage,
} from "./sparkFeed.ts";
import { replyPreview, replyToNotify } from "./SparkReplyReactor.ts";
import { streamReactionFor } from "./SparkStream.ts";

const ada = {
  vmAgentId: VmAgentId.make("agent-ada"),
  name: "Ada",
  threadId: ThreadId.make("thread-ada"),
  avatarColor: 3,
  status: "running",
} as unknown as VmAgent;
const agents = { byThreadId: (id: string) => (id === "thread-ada" ? ada : undefined) };
const owner = {
  kind: "agent" as const,
  name: "Ada",
  threadId: ada.threadId,
  vmAgentId: ada.vmAgentId,
  avatarColor: 3,
};

const row = (overrides: Partial<SparkMessageRow>): SparkMessageRow => ({
  messageId: "m1",
  threadId: "thread-ada",
  role: "user",
  text: "Can you check the build?",
  isStreaming: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  inputOrigin: null,
  senderThreadId: null,
  senderThreadTitle: null,
  ...overrides,
});

describe("Spark conversations", () => {
  it("reads a message's photos and voice notes by kind and name", () => {
    expect(sparkAttachmentsOf(null)).toEqual([]);
    expect(sparkAttachmentsOf("not json")).toEqual([]);
    expect(
      sparkAttachmentsOf(
        JSON.stringify([
          { type: "image", id: "a", name: "photo.jpg", mimeType: "image/jpeg", sizeBytes: 1 },
          { type: "audio", id: "b", name: "note.wav" },
          { type: "file", id: "c", name: "x" },
        ]),
      ),
    ).toEqual([
      { kind: "image", name: "photo.jpg" },
      { kind: "audio", name: "note.wav" },
    ]);
  });

  it("keeps what people and agents said, not the app's own prompts", () => {
    expect(isConversationMessage(row({}))).toBe(true);
    expect(isConversationMessage(row({ role: "assistant", text: "" }))).toBe(false);
    expect(isConversationMessage(row({ role: "assistant", text: "", isStreaming: 1 }))).toBe(true);
    expect(isConversationMessage(row({ inputOrigin: "agent-loop" }))).toBe(false);
    expect(isConversationMessage(row({ messageId: "browser-tab-cleanup-message:x" }))).toBe(false);
    expect(isConversationMessage(row({ role: "system" }))).toBe(false);
  });

  it("carries an agent's reply-to so Spark can show what it answers", () => {
    const reply = toSparkMessage(
      row({
        role: "assistant",
        text: "Yes, that one.",
        replyToMessageId: "message-1",
        replyToExcerpt: "Which build should I use?",
      }),
      owner,
      agents,
    );
    expect(reply.replyTo).toEqual({ messageId: "message-1", excerpt: "Which build should I use?" });
    expect(toSparkMessage(row({ role: "assistant", text: "Hi" }), owner, agents).replyTo).toBe(
      undefined,
    );
  });

  it("names the author and hides another chat's self-introduction", () => {
    expect(toSparkMessage(row({}), owner, agents).author.kind).toBe("you");
    expect(
      toSparkMessage(row({ role: "assistant", text: "Done." }), owner, agents).author.name,
    ).toBe("Ada");
    const fromChat = toSparkMessage(
      row({
        text: "From the garden chat: the tiles are in.",
        senderThreadId: "thread-garden",
        senderThreadTitle: "Garden",
      }),
      owner,
      agents,
    );
    expect(fromChat.author).toMatchObject({ kind: "chat", name: "Garden" });
    expect(fromChat.text).toBe("The tiles are in.");
    const fromAgent = toSparkMessage(
      row({ senderThreadId: "thread-ada", senderThreadTitle: "Ada" }),
      owner,
      agents,
    );
    expect(fromAgent.author).toMatchObject({ kind: "agent", vmAgentId: "agent-ada" });
  });

  it("reads status with questions first, then work", () => {
    const base = {
      agentStatus: "running" as const,
      sessionStatus: "ready",
      pendingApprovals: 0,
      pendingInputs: 0,
      pendingWorkState: null,
      backgroundTasks: 0,
    };
    expect(agentStatusOf(base)).toBe("idle");
    expect(agentStatusOf({ ...base, sessionStatus: "running" })).toBe("working");
    expect(agentStatusOf({ ...base, sessionStatus: "running", pendingInputs: 1 })).toBe("waiting");
    expect(agentStatusOf({ ...base, agentStatus: "stopped", sessionStatus: "running" })).toBe(
      "stopped",
    );
  });

  it("says what a working agent is doing in a few words", () => {
    expect(activityLabel("tool.started", "Command run started")).toBe("Running commands");
    expect(activityLabel("tool.updated", "File change")).toBe("Editing files");
    expect(activityLabel("tool.updated", "t3-code · preview_snapshot")).toBe("Using the browser");
    expect(activityLabel("tool.updated", "t3-code · workspace_consult")).toBe(
      "Talking to other chats",
    );
    expect(activityLabel("reasoning.updated", "")).toBe("Thinking");
    expect(activityLabel("tool.updated", "acme · lookup")).toBe("Using tools");
  });
});

describe("reply notifications", () => {
  const now = Date.parse("2026-01-01T00:05:00.000Z");
  const asked = row({ messageId: "q", createdAt: "2026-01-01T00:00:00.000Z" });
  const answer = row({
    messageId: "a",
    role: "assistant",
    text: "Done.",
    createdAt: "2026-01-01T00:04:00.000Z",
  });

  it("notifies the answer to the person's newest request", () => {
    expect(replyToNotify([answer, asked], now)?.messageId).toBe("a");
  });

  it("stays quiet for another chat's request, an unanswered one, a stale or unfinished answer", () => {
    expect(
      replyToNotify([answer, { ...asked, senderThreadId: "t-x", senderThreadTitle: "X" }], now),
    ).toBeNull();
    expect(replyToNotify([asked, answer], now)).toBeNull();
    expect(replyToNotify([answer, asked], now + 60 * 60 * 1000)).toBeNull();
    expect(replyToNotify([{ ...answer, isStreaming: 1 }, asked], now)).toBeNull();
  });

  it("skips the app's continuation prompts between request and answer", () => {
    const loop = row({
      messageId: "loop",
      inputOrigin: "agent-loop",
      createdAt: "2026-01-01T00:02:00.000Z",
    });
    expect(replyToNotify([answer, loop, asked], now)?.messageId).toBe("a");
  });

  it("previews plain text", () => {
    expect(replyPreview("**Done.** See [the PR](https://x.test).\n\n```ts\nx\n```")).toBe(
      "Done. See the PR. [code]",
    );
  });
});

describe("Spark live feed", () => {
  const contact = (id: string) => id === "thread-ada";
  const sent = (payload: Record<string, unknown>) =>
    ({
      type: "thread.message-sent",
      payload: {
        threadId: "thread-ada",
        messageId: "m",
        role: "assistant",
        text: "x",
        streaming: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        turnId: null,
        ...payload,
      },
    }) as never;

  it("streams an agent's reply pieces and refreshes the agent when the reply ends", () => {
    expect(streamReactionFor(sent({}), contact)).toEqual({
      message: true,
      agentThreadId: null,
      team: false,
    });
    expect(streamReactionFor(sent({ streaming: false }), contact)).toEqual({
      message: true,
      agentThreadId: "thread-ada",
      team: false,
    });
  });

  it("marks #team changed for chats messaging chats, even outside the agents", () => {
    expect(
      streamReactionFor(
        sent({
          threadId: "thread-x",
          role: "user",
          senderThreadId: "thread-y",
          senderThreadTitle: "Y",
        }),
        contact,
      ),
    ).toEqual({ message: false, agentThreadId: null, team: true });
  });
});

describe("Agent-mode signoff in Spark", () => {
  it("drops the signoff from a finished reply", () => {
    expect(sparkReplyText("All done, tests pass.\n\nAGENT_STOP")).toBe("All done, tests pass.");
    expect(sparkReplyText("Shipped **AGENT_STOP**")).toBe("Shipped **AGENT_STOP**");
    expect(sparkReplyText("Shipped.\n**AGENT_STOP**")).toBe("Shipped.");
    expect(sparkReplyText("I end with AGENT_STOP when done, then keep going.")).toBe(
      "I end with AGENT_STOP when done, then keep going.",
    );
  });

  const stream = (pieces: ReadonlyArray<string>) => {
    let state: SparkStreamPieceState = INITIAL_SPARK_STREAM_PIECE_STATE;
    const sent: string[] = [];
    for (const piece of pieces) {
      const next = sparkStreamPiece(state, piece);
      state = next.state;
      sent.push(next.text);
    }
    return sent;
  };

  it("never streams the signoff, even split across pieces", () => {
    expect(stream(["Done. Tests", " pass.\n\nAGENT_", "STOP", "\nmore"]).join("")).toBe(
      "Done. Tests pass.",
    );
    expect(stream(["Done.\n", "**AGENT_STOP**"]).join("")).toBe("Done.");
  });

  it("releases held text once it turns out not to be the signoff", () => {
    const sent = stream(["Ask an A", "GENT about it", " now"]);
    expect(sent[0]).toBe("Ask an");
    expect(sent.join("")).toBe("Ask an AGENT about it now");
  });
});
