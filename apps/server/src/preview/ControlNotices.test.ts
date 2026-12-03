import { describe, expect, it } from "vite-plus/test";

import { makeTabControlTracker, tabControlNoticeText } from "./ControlNotices.ts";

describe("makeTabControlTracker", () => {
  it("tells the driving chat when the person takes its tab, and again when it is back", () => {
    const tracker = makeTabControlTracker();
    expect(
      tracker.apply("tab-1", { controller: "agent", controllerThreadId: "chat-a" }),
    ).toBeNull();
    expect(tracker.apply("tab-1", { controller: "user", controllerThreadId: "chat-a" })).toEqual({
      _tag: "Taken",
      tabId: "tab-1",
      threadId: "chat-a",
    });
    tracker.announce("tab-1", "chat-a");
    expect(tracker.awaitingReturn("tab-1")).toBe(true);
    expect(tracker.apply("tab-1", { controller: "agent", controllerThreadId: "chat-a" })).toEqual({
      _tag: "Returned",
      tabId: "tab-1",
      threadId: "chat-a",
    });
    expect(tracker.awaitingReturn("tab-1")).toBe(false);
  });

  it("sends no hand-back for a takeover nobody was told about", () => {
    const tracker = makeTabControlTracker();
    tracker.apply("tab-1", { controller: "agent", controllerThreadId: "chat-a" });
    tracker.apply("tab-1", { controller: "user", controllerThreadId: "chat-a" });
    expect(
      tracker.apply("tab-1", { controller: "agent", controllerThreadId: "chat-a" }),
    ).toBeNull();
  });

  it("ignores a tab the person takes that no agent was driving", () => {
    const tracker = makeTabControlTracker();
    expect(tracker.apply("tab-1", { controller: "user" })).toBeNull();
    expect(tracker.apply("tab-2", {})).toBeNull();
    expect(tracker.apply("tab-2", { controller: "user" })).toBeNull();
  });

  it("forgets a tab that closes while held", () => {
    const tracker = makeTabControlTracker();
    tracker.apply("tab-1", { controller: "agent", controllerThreadId: "chat-a" });
    tracker.apply("tab-1", { controller: "user", controllerThreadId: "chat-a" });
    tracker.announce("tab-1", "chat-a");
    expect(tracker.apply("tab-1", null)).toBeNull();
    expect(tracker.awaitingReturn("tab-1")).toBe(false);
  });

  it("repeats no notice while the hold is only extended", () => {
    const tracker = makeTabControlTracker();
    tracker.apply("tab-1", { controller: "agent", controllerThreadId: "chat-a" });
    tracker.apply("tab-1", { controller: "user", controllerThreadId: "chat-a" });
    expect(tracker.apply("tab-1", { controller: "user", controllerThreadId: "chat-a" })).toBeNull();
  });
});

describe("tabControlNoticeText", () => {
  it("names the tab and says to wait, then to carry on there", () => {
    const snapshot = {
      navStatus: { _tag: "Success", url: "https://login.example.com/", title: "Sign in" },
    } as never;
    const taken = tabControlNoticeText(
      { _tag: "Taken", tabId: "tab-1", threadId: "chat-a" },
      snapshot,
    );
    expect(taken).toContain('"Sign in" (tabId tab-1)');
    expect(taken).toContain("don't open a new tab");
    const back = tabControlNoticeText(
      { _tag: "Returned", tabId: "tab-1", threadId: "chat-a" },
      snapshot,
    );
    expect(back).toContain("Carry on in that same tab");
  });
});
