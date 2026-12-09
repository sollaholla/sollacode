// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  clearPendingAnswerDraft,
  readPendingAnswerDraft,
  writePendingAnswerDraft,
} from "./pendingAnswerDrafts";

afterEach(() => window.sessionStorage.clear());

describe("pending answer drafts", () => {
  it("brings an unsent answer back after a reload, per chat and question", () => {
    writePendingAnswerDraft("env", "chat", "req-1", { q: { customAnswer: "Fix it now" } });
    expect(readPendingAnswerDraft("env", "chat", "req-1")).toEqual({
      q: { customAnswer: "Fix it now" },
    });
    expect(readPendingAnswerDraft("env", "other-chat", "req-1")).toBeNull();
  });

  it("forgets the answer once it is sent, and stores nothing for an empty one", () => {
    writePendingAnswerDraft("env", "chat", "req-1", { q: { customAnswer: "yes" } });
    clearPendingAnswerDraft("env", "chat", "req-1");
    expect(readPendingAnswerDraft("env", "chat", "req-1")).toBeNull();
    writePendingAnswerDraft("env", "chat", "req-2", {});
    expect(window.sessionStorage.length).toBe(0);
  });

  it("ignores stored text that is not an answer", () => {
    window.sessionStorage.setItem("solla:pending-answer:env:chat:req-1", "not json");
    expect(readPendingAnswerDraft("env", "chat", "req-1")).toBeNull();
  });
});
