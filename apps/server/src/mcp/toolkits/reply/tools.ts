import * as Crypto from "effect/Crypto";
import { Tool, Toolkit } from "effect/unstable/ai";
import { SqlClient } from "effect/unstable/sql";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ReplyToMessageError, ReplyToMessageInput, ReplyToMessageResult } from "./types.ts";

export const ReplyToMessageTool = Tool.make("reply_to_message", {
  description:
    'Answer one specific message the person sent in this chat, linked to it: Solla shows the reply as its own message labelled with what it answers, and counts it under their message, so they can see what your answer refers to. Use it when several of their messages are waiting and you answer one, when you answer something they asked earlier, or to answer a question now while you keep working. Name the message by messageId, or by quote: words copied exactly from it. A short quote such as "no" must be the whole message. When a quote fits more than one message nothing is posted, and the matching messages come back with ids and the agent message each followed: call again with the right messageId. Your normal reply at the end of the turn still follows, so don\'t repeat the same answer there.',
  parameters: ReplyToMessageInput,
  success: ReplyToMessageResult,
  failure: ReplyToMessageError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    OrchestrationEngineService,
    SqlClient.SqlClient,
    Crypto.Crypto,
  ],
})
  .annotate(Tool.Title, "Reply to a message")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const ReplyToolkit = Toolkit.make(ReplyToMessageTool);
