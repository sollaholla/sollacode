import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ServerConfig } from "../../../config.ts";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as DesktopAppUpdater from "./DesktopAppUpdater.ts";
import * as DesktopAppUpdateConfirmation from "./confirmation.ts";
import { AppUpdateError, AppUpdateInput, AppUpdateResult } from "./types.ts";

export const AppUpdateTool = Tool.make("app_update", {
  description:
    "Update the running Solla Code desktop application from an absolute artifact path on its host. The artifact is verified (including code signature checks against the running application) before any prompt or shutdown. Every install waits for the user on an approval card in this chat, in every access mode: the first call returns status:pending, so end the turn (in Agent mode emit AGENT_STOP) and never install another way. Their approval starts a fresh turn; call app_update again with the same path then. A file rebuilt after the approval asks again. An approved call schedules a guarded installer that closes Solla Code, installs the artifact, and relaunches with --auto-resume. Supports macOS .app/.dmg/.zip and Windows NSIS .exe artifacts.",
  parameters: AppUpdateInput,
  success: AppUpdateResult,
  failure: AppUpdateError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    DesktopAppUpdater.DesktopAppUpdater,
    DesktopAppUpdateConfirmation.DesktopAppUpdateConfirmation,
    // The chat that installs is recorded so the new version resumes it.
    FileSystem.FileSystem,
    Path.Path,
    ServerConfig,
  ],
})
  .annotate(Tool.Title, "Update Solla Code")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const AppUpdateToolkit = Toolkit.make(AppUpdateTool);
