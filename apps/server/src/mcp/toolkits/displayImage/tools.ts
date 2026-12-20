import * as Crypto from "effect/Crypto";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Tool, Toolkit } from "effect/unstable/ai";
import { SqlClient } from "effect/unstable/sql";

import { ServerConfig } from "../../../config.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { DisplayImageError, DisplayImageInput, DisplayImageResult } from "./types.ts";

export const DisplayImageTool = Tool.make("display_image", {
  description:
    "Display a local PNG, JPEG, WebP, or GIF image inline in the chat transcript as an iMessage-style media bubble (with optional caption and lightbox support). Persists a safe durable copy into Solla's chat attachment store. In shared mode, call through the target chat's session-scoped MCP client or pass `chatId` when invoking natively on the shared host so the image forwards strictly to that chat. Use only inspected, safe visuals from that chat’s worktree or its own scratch directory. Include a short caption. Verify displayed and the exact chatId before reporting delivery.",
  parameters: DisplayImageInput,
  success: DisplayImageResult,
  failure: DisplayImageError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    OrchestrationEngineService,
    ServerConfig,
    SqlClient.SqlClient,
    FileSystem.FileSystem,
    Path.Path,
    Crypto.Crypto,
  ],
})
  .annotate(Tool.Title, "Display an image inline")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const DisplayImageToolkit = Toolkit.make(DisplayImageTool);
