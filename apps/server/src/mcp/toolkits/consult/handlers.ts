import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { capToolCallWait } from "../../toolWaits.ts";
import * as ThreadHistoryQuery from "../history/ThreadHistoryQuery.ts";
import {
  type ConsultAskLog,
  type ConsultCaller,
  type ConsultDirectReplyRegistry,
  type ConsultDirectReplyWaiter,
  type ConsultWaitRegistry,
  processConsultDirectReplies,
  processConsultWaits,
} from "./context.ts";
import { consultAs, handleRemoteConsult } from "./relayDispatch.ts";
import { WorkspaceConsultToolkit } from "./tools.ts";
import { type WorkspaceConsultInput, WorkspaceConsultUnavailableError } from "./types.ts";

export {
  type ConsultAskLog,
  type ConsultCaller,
  type ConsultDirectReplyRegistry,
  type ConsultDirectReplyWaiter,
  type ConsultWaitRegistry,
  consultAs,
  handleRemoteConsult,
  processConsultDirectReplies,
  processConsultWaits,
};

/** Handles a call from a chat on this computer; see `consultAs`. */
export const handleWorkspaceConsult = Effect.fn("WorkspaceConsult.handle")(function* (
  input: WorkspaceConsultInput,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry = processConsultWaits,
  directReplies: ConsultDirectReplyRegistry = processConsultDirectReplies,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("collaboration")) {
    return yield* new WorkspaceConsultUnavailableError({ threadId: invocation.threadId });
  }
  return yield* consultAs(
    {
      threadId: invocation.threadId,
      environmentId: invocation.environmentId,
      managesAgents: invocation.capabilities.has("agent-builder"),
    },
    capToolCallWait("workspace_consult", input, invocation.toolCallLimitMs),
    askLog,
    waits,
    directReplies,
  );
});

export const WorkspaceConsultToolkitHandlersLive = WorkspaceConsultToolkit.toLayer(
  Effect.gen(function* () {
    const history = yield* ThreadHistoryQuery.ThreadHistoryQuery;
    const askLog: ConsultAskLog = new Map();
    return {
      workspace_consult: (input: WorkspaceConsultInput) =>
        handleWorkspaceConsult(input, askLog).pipe(
          Effect.provideService(ThreadHistoryQuery.ThreadHistoryQuery, history),
        ),
    } satisfies Parameters<typeof WorkspaceConsultToolkit.toLayer>[0];
  }),
);
