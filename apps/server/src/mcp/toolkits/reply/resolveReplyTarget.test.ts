import { describe, expect, it } from "vite-plus/test";

import {
  containsAsWords,
  resolveReplyTarget,
  type ReplyThreadMessage,
} from "./resolveReplyTarget.ts";

let clock = 0;
const person = (messageId: string, text: string): ReplyThreadMessage => ({
  messageId,
  role: "user",
  text,
  createdAt: `2026-11-19T10:00:${String(++clock).padStart(2, "0")}.000Z`,
  fromPerson: true,
});
const agent = (messageId: string, text: string): ReplyThreadMessage => ({
  ...person(messageId, text),
  role: "assistant",
  fromPerson: false,
});

const chat: ReadonlyArray<ReplyThreadMessage> = [
  agent("a1", "Should I delete the old migrations?"),
  person("p1", "no"),
  agent("a2", "Do you know why the login button is grey?"),
  person("p2", "I don't know, can you check the login button styles"),
  agent("a3", "Ship the release now?"),
  person("p3", "No"),
  person("p4", "Also fix the  “Save” button on the settings page"),
  { ...person("other", "no"), fromPerson: false },
];

describe("resolveReplyTarget", () => {
  it("finds a message by id, but only one the person wrote", () => {
    expect(resolveReplyTarget(chat, { messageId: "p2" })).toMatchObject({
      _tag: "Found",
      messageId: "p2",
    });
    expect(resolveReplyTarget(chat, { messageId: "a1" })._tag).toBe("NotFound");
    expect(resolveReplyTarget(chat, { messageId: "other" })._tag).toBe("NotFound");
  });

  it("never matches a short quote inside longer messages, and asks which one when it repeats", () => {
    const result = resolveReplyTarget(chat, { quote: "no" });
    // "know" and "not" in p2 never match; the two whole "no" messages do.
    expect(result).toEqual({
      _tag: "Ambiguous",
      candidates: [
        {
          messageId: "p3",
          createdAt: chat[5]!.createdAt,
          preview: "No",
          after: "Ship the release now?",
        },
        {
          messageId: "p1",
          createdAt: chat[1]!.createdAt,
          preview: "no",
          after: "Should I delete the old migrations?",
        },
      ],
    });
    expect(resolveReplyTarget(chat, { quote: "login" })._tag).toBe("NotFound");
  });

  it("matches a longer quote on word boundaries, forgiving quotes, case and spacing", () => {
    expect(resolveReplyTarget(chat, { quote: '"the login button styles…"' })).toMatchObject({
      _tag: "Found",
      messageId: "p2",
    });
    expect(resolveReplyTarget(chat, { quote: 'fix the "save" button' })).toMatchObject({
      _tag: "Found",
      messageId: "p4",
    });
    expect(resolveReplyTarget(chat, { quote: "the login butt" })._tag).toBe("NotFound");
  });

  it("explains what to do when nothing matches", () => {
    const result = resolveReplyTarget(chat, { quote: "deploy it" });
    expect(result._tag).toBe("NotFound");
    expect(result._tag === "NotFound" ? result.reason : "").toContain("pass messageId");
    expect(resolveReplyTarget(chat, {})._tag).toBe("NotFound");
  });
});

describe("containsAsWords", () => {
  it("does not start or end inside a word", () => {
    expect(containsAsWords("i don't know", "no")).toBe(false);
    expect(containsAsWords("no, not that", "no")).toBe(true);
    expect(containsAsWords("fix it (now)", "(now)")).toBe(true);
  });
});
