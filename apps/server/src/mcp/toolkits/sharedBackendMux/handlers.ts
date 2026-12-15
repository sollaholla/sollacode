import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { SharedBackendMuxBroker } from "../../../provider/sharedBackend/SharedBackendMuxBroker.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { SharedBackendMuxToolkit } from "./tools.ts";
import {
  SharedBackendMuxToolError,
  type MuxCompleteThreadInput,
  type MuxGetStatusInput,
  type MuxListActiveThreadsInput,
  type MuxPostUpdateInput,
  type MuxReadThreadInput,
} from "./types.ts";

const resolvePoolBinding = Effect.fn("SharedBackendMuxToolkit.resolvePoolBinding")(function* (
  toolName: string,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("shared-backend-mux")) {
    yield* Effect.logWarning("shared-backend.mcp.unauthorized-tool-call", {
      toolName,
      threadId: invocation.threadId,
      providerSessionId: invocation.providerSessionId,
    });
    return yield* new SharedBackendMuxToolError({
      code: "CAPABILITY_DENIED",
      message: `Tool '${toolName}' requires a shared-backend-mux pool credential.`,
    });
  }
  const broker = yield* SharedBackendMuxBroker;
  const binding = yield* broker.resolveByProviderSessionId(invocation.providerSessionId);
  if (!binding) {
    yield* Effect.logWarning("shared-backend.mcp.pool-binding-missing", {
      toolName,
      providerSessionId: invocation.providerSessionId,
    });
    return yield* new SharedBackendMuxToolError({
      code: "POOL_NOT_FOUND",
      message: "No active Shared Backend pool is bound to this MCP credential.",
    });
  }
  return binding;
});

const handleListActiveThreads = Effect.fn("SharedBackendMuxToolkit.mux_list_active_threads")(
  function* (input: MuxListActiveThreadsInput) {
    const binding = yield* resolvePoolBinding("mux_list_active_threads");
    return yield* binding.multiplexer.listActiveThreads({
      includeHistory: input.includeHistory,
    });
  },
);

const handleReadThread = Effect.fn("SharedBackendMuxToolkit.mux_read_thread")(function* (
  input: MuxReadThreadInput,
) {
  const binding = yield* resolvePoolBinding("mux_read_thread");
  const trimmed = input.threadId.trim();
  if (trimmed.length === 0) {
    return yield* new SharedBackendMuxToolError({
      code: "INVALID_THREAD_ID",
      message: "threadId must be a non-empty string.",
    });
  }
  const result = yield* binding.multiplexer.readThread(ThreadId.make(trimmed));
  if (!result.ok) {
    yield* Effect.logWarning("shared-backend.mcp.routing-violation", {
      toolName: "mux_read_thread",
      poolId: binding.poolId,
      threadId: trimmed,
      errorCode: result.errorCode,
      message: result.message,
    });
  }
  return result;
});

const handlePostUpdate = Effect.fn("SharedBackendMuxToolkit.mux_post_update")(function* (
  input: MuxPostUpdateInput,
) {
  const binding = yield* resolvePoolBinding("mux_post_update");
  const trimmed = input.threadId.trim();
  if (trimmed.length === 0) {
    return yield* new SharedBackendMuxToolError({
      code: "INVALID_THREAD_ID",
      message: "threadId must be a non-empty string.",
    });
  }
  const result = yield* binding.multiplexer.postUpdate({
    threadId: ThreadId.make(trimmed),
    progress: input.progress,
    ...(input.status !== undefined ? { status: input.status } : {}),
  });
  if (!result.ok) {
    yield* Effect.logWarning("shared-backend.mcp.routing-violation", {
      toolName: "mux_post_update",
      poolId: binding.poolId,
      threadId: trimmed,
      errorCode: result.errorCode,
      message: result.message,
    });
  }
  return result;
});

const handleCompleteThread = Effect.fn("SharedBackendMuxToolkit.mux_complete_thread")(function* (
  input: MuxCompleteThreadInput,
) {
  const binding = yield* resolvePoolBinding("mux_complete_thread");
  const trimmed = input.threadId.trim();
  if (trimmed.length === 0) {
    return yield* new SharedBackendMuxToolError({
      code: "INVALID_THREAD_ID",
      message: "threadId must be a non-empty string.",
    });
  }
  const result = yield* binding.multiplexer.completeThread({
    threadId: ThreadId.make(trimmed),
    response: input.response,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
  });
  if (!result.ok) {
    yield* Effect.logWarning("shared-backend.mcp.routing-violation", {
      toolName: "mux_complete_thread",
      poolId: binding.poolId,
      threadId: trimmed,
      errorCode: result.errorCode,
      message: result.message,
    });
  }
  return result;
});

const handleGetStatus = Effect.fn("SharedBackendMuxToolkit.mux_get_status")(function* (
  input: MuxGetStatusInput,
) {
  const binding = yield* resolvePoolBinding("mux_get_status");
  return yield* binding.multiplexer.getStatus({
    includeNewlyAdmitted: input.includeNewlyAdmitted,
  });
});

export const SharedBackendMuxToolkitHandlersLive = SharedBackendMuxToolkit.toLayer({
  mux_list_active_threads: handleListActiveThreads,
  mux_read_thread: handleReadThread,
  mux_post_update: handlePostUpdate,
  mux_complete_thread: handleCompleteThread,
  mux_get_status: handleGetStatus,
});
