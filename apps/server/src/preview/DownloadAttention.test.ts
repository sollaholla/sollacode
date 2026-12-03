import { describe, expect, it } from "vite-plus/test";

import { heldDownloadsText, makeDownloadAttentionTracker } from "./DownloadAttention.ts";

const held = (count: number, id: string, fileName = `${id}.pdf`) => ({
  count,
  first: { id, domain: "example.com", fileName },
});

describe("held download episodes", () => {
  it("starts one episode for a chat, recounts it in place, and ends it when nothing is held", () => {
    const tracker = makeDownloadAttentionTracker();
    expect(tracker.apply("chat", "tab-a", held(1, "d1"))).toEqual({
      _tag: "Started",
      threadId: "chat",
      key: "download:chat:d1",
      held: held(1, "d1"),
    });
    // A second tab of the same chat adds to the same episode.
    expect(tracker.apply("chat", "tab-b", held(3, "d2"))).toMatchObject({
      _tag: "Updated",
      key: "download:chat:d1",
      held: { count: 4 },
    });
    // The same report again changes nothing anyone hears.
    expect(tracker.apply("chat", "tab-b", held(3, "d2"))).toBeNull();
    expect(tracker.apply("chat", "tab-a", null)).toMatchObject({
      _tag: "Updated",
      held: { count: 3 },
    });
    expect(tracker.apply("chat", "tab-b", null)).toEqual({
      _tag: "Cleared",
      threadId: "chat",
      key: "download:chat:d1",
    });
    // Nothing held and nothing new: quiet.
    expect(tracker.apply("chat", "tab-b", null)).toBeNull();
  });

  it("rings afresh for the next episode, and keeps chats apart", () => {
    const tracker = makeDownloadAttentionTracker();
    tracker.apply("chat", "tab", held(1, "d1"));
    tracker.apply("chat", "tab", null);
    expect(tracker.apply("chat", "tab", held(1, "d9"))).toMatchObject({
      _tag: "Started",
      key: "download:chat:d9",
    });
    expect(tracker.apply("other", "tab", held(2, "x1"))).toMatchObject({
      _tag: "Started",
      key: "download:other:x1",
    });
  });

  it("names one file, and counts several", () => {
    expect(heldDownloadsText(held(1, "d1", "report.pdf"))).toEqual({
      title: "Download needs approval",
      body: "example.com wants to save report.pdf. Allow or deny it in the browser tab.",
    });
    expect(heldDownloadsText(held(12, "d1", "report.pdf")).title).toBe(
      "12 downloads need approval",
    );
  });
});
