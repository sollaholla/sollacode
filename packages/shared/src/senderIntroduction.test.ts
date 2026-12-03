import { describe, expect, it } from "vite-plus/test";

import { hasChatSender, stripSenderIntroduction } from "./senderIntroduction.ts";

describe("stripSenderIntroduction", () => {
  it("drops a leading 'From the X chat' clause and capitalizes what is left", () => {
    expect(stripSenderIntroduction("From the garden chat: thanks, step 1 starts now.")).toBe(
      "Thanks, step 1 starts now.",
    );
    expect(stripSenderIntroduction("From the docs chat. The user asked me to check in.")).toBe(
      "The user asked me to check in.",
    );
    expect(
      stripSenderIntroduction("From the map chat (0a1b2c3d), re tiling: no conflict, go ahead."),
    ).toBe("Re tiling: no conflict, go ahead.");
    expect(stripSenderIntroduction("From the build/release chat, FYI: the zip is ready.")).toBe(
      "FYI: the zip is ready.",
    );
  });

  it("drops greetings that introduce the sender, with a computer or a quoted name", () => {
    expect(
      stripSenderIntroduction(
        "Ada, from the bench chat on the Studio PC. Early note on the route.",
      ),
    ).toBe("Early note on the route.");
    expect(
      stripSenderIntroduction("Ada, this is the editor chat, passing on a request from Sam."),
    ).toBe("Passing on a request from Sam.");
    expect(stripSenderIntroduction('From the side chat "Customer intake": I just rang Sam.')).toBe(
      "I just rang Sam.",
    );
    expect(
      stripSenderIntroduction("Hello from the new terrain side chat (thread 03632d33). Sam asked."),
    ).toBe("Sam asked.");
  });

  it("keeps the word in front when it says something: Heads-up, FYI, Note", () => {
    expect(stripSenderIntroduction("Heads-up from the editor chat. Tests panic now.")).toBe(
      "Heads-up. Tests panic now.",
    );
    expect(stripSenderIntroduction("FYI from the map chat (0a1b2c3d). No reply needed.")).toBe(
      "FYI. No reply needed.",
    );
    expect(
      stripSenderIntroduction("Note from the engine chat (no action needed): it builds."),
    ).toBe("Note: it builds.");
  });

  it("leaves text alone when the chat's name runs into more words, or nothing would remain", () => {
    const descriptive =
      "Heads-up from the dev chat building your request: in a minute I send one test.";
    expect(stripSenderIntroduction(descriptive)).toBe(descriptive);
    expect(stripSenderIntroduction("From the garden chat:")).toBe("From the garden chat:");
    expect(stripSenderIntroduction("Thanks, from the garden chat: done.")).toBe(
      "Thanks, from the garden chat: done.",
    );
    expect(stripSenderIntroduction("Can you check the garden chat?")).toBe(
      "Can you check the garden chat?",
    );
  });
});

describe("hasChatSender", () => {
  it("is true only for messages another chat sent, not texts the Messages bridge recorded", () => {
    expect(hasChatSender({})).toBe(false);
    expect(hasChatSender({ senderThreadId: null })).toBe(false);
    expect(hasChatSender({ senderThreadId: "t1", senderThreadTitle: "Garden" })).toBe(true);
    expect(hasChatSender({ senderThreadId: "t1", senderThreadTitle: "Ada · Messages" })).toBe(
      false,
    );
  });
});
