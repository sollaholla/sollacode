import { Tool, Toolkit } from "effect/unstable/ai";

import { SharedBackendMuxBroker } from "../../../provider/sharedBackend/SharedBackendMuxBroker.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  MuxCompleteThreadInput,
  MuxCompleteThreadResult,
  MuxGetStatusInput,
  MuxGetStatusResult,
  MuxListActiveThreadsInput,
  MuxListActiveThreadsResult,
  MuxPostUpdateInput,
  MuxPostUpdateResult,
  MuxReadThreadInput,
  MuxReadThreadResult,
  SharedBackendMuxToolError,
} from "./types.ts";

export const MuxListActiveThreadsTool = Tool.make("mux_list_active_threads", {
  description:
    "List all currently active multiplexed threads assigned to this Shared Backend pool, including each thread's prompt, previousMessages, attached image file paths, explicit workingDirectory, worktreePath, projectWorkspaceRoot, branch, and live concurrency window.",
  parameters: MuxListActiveThreadsInput,
  success: MuxListActiveThreadsResult,
  failure: SharedBackendMuxToolError,
  dependencies: [McpInvocationContext.McpInvocationContext, SharedBackendMuxBroker],
})
  .annotate(Tool.Title, "List active multiplexed threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const MuxReadThreadTool = Tool.make("mux_read_thread", {
  description:
    "Read the full active prompt, previousMessages, attached image file paths, workingDirectory, worktreePath, projectWorkspaceRoot, and branch metadata for one currently admitted multiplexed threadId in this Shared Backend pool, along with any newly admitted threads.",
  parameters: MuxReadThreadInput,
  success: MuxReadThreadResult,
  failure: SharedBackendMuxToolError,
  dependencies: [McpInvocationContext.McpInvocationContext, SharedBackendMuxBroker],
})
  .annotate(Tool.Title, "Read an active multiplexed thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const MuxPostUpdateTool = Tool.make("mux_post_update", {
  description:
    "Post a live progress or waiting status update to one currently active multiplexed threadId in this Shared Backend pool without completing its turn, and receive any newly admitted threads and updated concurrency state.",
  parameters: MuxPostUpdateInput,
  success: MuxPostUpdateResult,
  failure: SharedBackendMuxToolError,
  dependencies: [McpInvocationContext.McpInvocationContext, SharedBackendMuxBroker],
})
  .annotate(Tool.Title, "Post progress update to a multiplexed thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const MuxCompleteThreadTool = Tool.make("mux_complete_thread", {
  description:
    "Deliver the final complete assistant response for one currently active multiplexed threadId in this Shared Backend pool, releasing its concurrency slot and returning newlyAdmitted threads, live concurrency status, and whether all work is done.",
  parameters: MuxCompleteThreadInput,
  success: MuxCompleteThreadResult,
  failure: SharedBackendMuxToolError,
  dependencies: [McpInvocationContext.McpInvocationContext, SharedBackendMuxBroker],
})
  .annotate(Tool.Title, "Complete an active multiplexed thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const MuxGetStatusTool = Tool.make("mux_get_status", {
  description:
    "Read live concurrency counts (maxActiveThreads, activeCount, queuedCount, completedCount, drainingOverLimit) and any newlyAdmitted threads for this Shared Backend pool.",
  parameters: MuxGetStatusInput,
  success: MuxGetStatusResult,
  failure: SharedBackendMuxToolError,
  dependencies: [McpInvocationContext.McpInvocationContext, SharedBackendMuxBroker],
})
  .annotate(Tool.Title, "Get Shared Backend pool multiplexer status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const SharedBackendMuxToolkit = Toolkit.make(
  MuxListActiveThreadsTool,
  MuxReadThreadTool,
  MuxPostUpdateTool,
  MuxCompleteThreadTool,
  MuxGetStatusTool,
);

export const SHARED_BACKEND_MUX_TOOL_NAMES: ReadonlySet<string> = new Set(
  Object.values(SharedBackendMuxToolkit.tools).map((tool) => tool.name),
);
