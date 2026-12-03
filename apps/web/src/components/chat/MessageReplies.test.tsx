import { MessageId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  repliesByMessageId,
  repliesSignature,
} from "@t3tools/client-runtime/state/message-replies";

import { MessageRepliesButton, MessageReplyQuote } from "./MessageReplies";

const reply = (id: string, target: string) => ({
  id,
  replyTo: { messageId: MessageId.make(target), excerpt: "Is the build green?" },
});

describe("message replies", () => {
  it("groups agent replies under the message they answer, oldest first", () => {
    const messages = [
      { id: "p1" },
      reply("r1", "p1"),
      { id: "a1" },
      reply("r2", "p1"),
      reply("r3", "p2"),
    ];
    const byTarget = repliesByMessageId(messages);
    expect(byTarget.get("p1")?.map((message) => message.id)).toEqual(["r1", "r2"]);
    expect(byTarget.get("p2")?.map((message) => message.id)).toEqual(["r3"]);
    expect(byTarget.has("a1")).toBe(false);
  });

  it("changes its signature only when a reply arrives", () => {
    const before = repliesSignature([{ id: "p1" }, reply("r1", "p1")]);
    expect(repliesSignature([{ id: "p1" }, reply("r1", "p1"), { id: "a2" }])).toBe(before);
    expect(repliesSignature([{ id: "p1" }, reply("r1", "p1"), reply("r2", "p1")])).not.toBe(before);
  });

  it("labels a reply with what it answers and counts replies under the message", () => {
    expect(renderToStaticMarkup(<MessageReplyQuote excerpt="Is the build green?" />)).toContain(
      "Is the build green?",
    );
    const one = renderToStaticMarkup(<MessageRepliesButton count={1}>x</MessageRepliesButton>);
    expect(one).toContain("1 reply");
    const two = renderToStaticMarkup(<MessageRepliesButton count={2}>x</MessageRepliesButton>);
    expect(two).toContain("2 replies");
  });
});
