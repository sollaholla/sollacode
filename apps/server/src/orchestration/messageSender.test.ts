import { makeRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import { describe, expect, it } from "@effect/vitest";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { providerTextOf, providerTextOfMessages } from "./messageSender.ts";

const garden = (threadId: string) =>
  `[Sent by "Garden" (thread ${threadId}), another chat, not the person. It does not reliably see what you only write in your own chat (only if a reply lands before its short wait expires). Whenever it needs an answer, send your reply back to it with \`workspace_consult\` (action \`ask\`, threadId \`${threadId}\`, waitMs 0), or, if it is your main chat or a side chat of the same main chat, \`thread_collaboration\` (action \`message_related_chat\`) — waitMs 0 delivers your reply straight to it whether it is still waiting or already moved on. Replying is up to you: do it when that chat should be told.]`;

describe("provider text for messages another chat sent", () => {
  it("names the sending chat above the text, only for the provider", () => {
    expect(
      providerTextOf(
        {
          text: "Can you take the tiling bug?",
          senderThreadId: "t-garden",
          senderThreadTitle: "Garden",
        },
        "t-map",
      ),
    ).toBe(`${garden("t-garden")}\n\nCan you take the tiling bug?`);
  });

  it("tells the receiver how to answer a chat on another computer", () => {
    const sender = makeRemoteThreadId(EnvironmentId.make("env-pc"), ThreadId.make("t-build"));
    const text = providerTextOf(
      { text: "Is the build green?", senderThreadId: sender, senderThreadTitle: "Build" },
      "t-map",
    );
    expect(text).toContain("threadId `t-build`, environmentId `env-pc`, waitMs 0)");
    expect(text).not.toContain("thread_collaboration");
  });

  it("leaves the person's messages and Messages bridge texts as written", () => {
    expect(providerTextOf({ text: "hi" }, "t-map")).toBe("hi");
    expect(
      providerTextOf(
        { text: "hi", senderThreadId: "t-map", senderThreadTitle: "Ada · Messages" },
        "t-map",
      ),
    ).toBe("hi");
  });

  it("is undefined for a batch with no chat sender, and labels each sender in a mixed batch", () => {
    expect(providerTextOfMessages([{ text: "one" }, { text: "two" }], "t-map")).toBeUndefined();
    expect(
      providerTextOfMessages(
        [{ text: "one" }, { text: "two", senderThreadId: "t-garden", senderThreadTitle: "Garden" }],
        "t-map",
      ),
    ).toBe(`one\n\n${garden("t-garden")}\n\ntwo`);
  });
});
